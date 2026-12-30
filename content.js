/* Mejores movimientos para Chess.com
   Lee el tablero del DOM, pide el analisis a Stockfish (iframe de la extension)
   y muestra los mejores movimientos en un panel y con flechas (verde = mejor,
   roja = segunda mejor). */
(function () {
  'use strict';

  if (window.top !== window) return;
  const CC_LOADED = Symbol.for("cc");
  if (window[CC_LOADED]) return;
  window[CC_LOADED] = true;

  var MOVETIME = { rapido: 250, normal: 1000, fuerte: 2000 };
  var MULTIPV = { rapido: 2, normal: 3, fuerte: 3 };
  var depthKey = 'normal';
  var styleKey = 'agresivo'; // 'agresivo' | 'preciso' | 'humano-preciso' | 'humano-agresivo'
  var humanElo = 2100; // ELO objetivo para modos humanos (Stockfish UCI_Elo)
  var paused = false;
  var engineReady = false;
  var engineFailed = '';
  var engineFrame = null;
  var retryEngineAt = 0;

  var lastState = null;      // ultimo estado valido del tablero
  var prevGrid = null;       // posicion anterior, para detectar en passant
  var requestId = 0;
  var latestRequest = null;  // {id, fen}
  var shown = null;          // {fen, lines, depth, done} resultado que se muestra
  var pendingFen = null;     // FEN en espera de que el motor cargue
  var debounceTimer = null;
  var lastTurnGuess = 'w';

  /* ------------------------- Utilidades de tablero ------------------------- */

  function cell(grid, file, rank) {
    // file 1..8 (a..h), rank 1..8
    if (file < 1 || file > 8 || rank < 1 || rank > 8) return '';
    return grid[8 - rank][file - 1] || '';
  }

  function sqName(file, rank) {
    return String.fromCharCode(96 + file) + rank;
  }

  function gridFromPieces(pcs) {
    var grid = [];
    for (var r = 0; r < 8; r++) grid.push(['', '', '', '', '', '', '', '']);
    for (var i = 0; i < pcs.length; i++) {
      var p = pcs[i];
      grid[7 - p.rank][p.file] = p.color === 'w' ? p.type.toUpperCase() : p.type;
    }
    return grid;
  }

  function placement(grid) {
    var rows = [];
    for (var r = 0; r < 8; r++) {
      var row = '';
      var empty = 0;
      for (var c = 0; c < 8; c++) {
        var p = grid[r][c];
        if (p) {
          if (empty) { row += empty; empty = 0; }
          row += p;
        } else {
          empty++;
        }
      }
      if (empty) row += empty;
      rows.push(row);
    }
    return rows.join('/');
  }

  var START_PLACEMENT = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

  function validGrid(grid) {
    var wk = 0, bk = 0, count = 0;
    for (var r = 0; r < 8; r++) {
      for (var c = 0; c < 8; c++) {
        var p = grid[r][c];
        if (!p) continue;
        count++;
        if (p === 'K') wk++;
        if (p === 'k') bk++;
        if ((p === 'P' || p === 'p') && (r === 0 || r === 7)) return false; // peon en la ultima fila
      }
    }
    return count >= 2 && wk === 1 && bk === 1;
  }

  function castlingRights(grid) {
    var s = '';
    if (cell(grid, 5, 1) === 'K' && cell(grid, 8, 1) === 'R') s += 'K';
    if (cell(grid, 5, 1) === 'K' && cell(grid, 1, 1) === 'R') s += 'Q';
    if (cell(grid, 5, 8) === 'k' && cell(grid, 8, 8) === 'r') s += 'k';
    if (cell(grid, 5, 8) === 'k' && cell(grid, 1, 8) === 'r') s += 'q';
    return s || '-';
  }

  function detectEp(prev, grid, turn) {
    if (!prev) return '-';
    var mover = turn === 'w' ? 'p' : 'P';     // pieza que acaba de mover
    var enemy = turn === 'w' ? 'P' : 'p';     // peon rival que puede comer al paso
    var newRank = turn === 'w' ? 5 : 4;       // fila donde queda el peon tras el avance doble
    for (var f = 1; f <= 8; f++) {
      if (cell(grid, f, newRank) !== mover) continue;
      if (cell(prev, f, newRank) !== '') continue;
      if (cell(prev, f, newRank === 5 ? 7 : 2) !== mover) continue;
      for (var df = -1; df <= 1; df += 2) {
        var nf = f + df;
        if (nf < 1 || nf > 8) continue;
        if (cell(grid, nf, newRank) === enemy) return sqName(f, newRank === 5 ? 6 : 3);
      }
    }
    return '-';
  }

  /* --------------------------- Lectura del DOM ----------------------------- */

  var BOARD_SELECTORS = ['chess-board', 'wc-chess-board', '#board-layout-chessboard', '.board'];

  function findBoard() {
    for (var i = 0; i < BOARD_SELECTORS.length; i++) {
      var list;
      try { list = document.querySelectorAll(BOARD_SELECTORS[i]); } catch (e) { continue; }
      for (var j = 0; j < list.length; j++) {
        var el = list[j];
        if (el.querySelector && el.querySelector('.piece')) return el;
      }
    }
    // Ultimo recurso: subir desde una pieza hasta el contenedor que tiene todas.
    var first = document.querySelector('.piece');
    if (first && /square-\d\d/.test(typeof first.className === 'string' ? first.className : '')) {
      var total = document.querySelectorAll('.piece').length;
      var node = first.parentElement;
      while (node && node !== document.body && node !== document.documentElement) {
        if (node.querySelectorAll('.piece').length >= total) return node;
        node = node.parentElement;
      }
    }
    return null;
  }

  function readPieces(board) {
    var out = [];
    var els = board.querySelectorAll('.piece');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var cls = typeof el.className === 'string' ? el.className : '';
      var m = cls.match(/square-(\d)(\d)/);
      if (!m) continue;
      var color = null, type = null;
      var dp = el.getAttribute('data-piece');
      if (dp && /^[wb][prnbqk]$/i.test(dp)) {
        color = dp[0].toLowerCase();
        type = dp[1].toLowerCase();
      }
      if (!type) {
        var sm = cls.match(/(?:^|\s)([wb])([prnbqk])(?:\s|$)/);
        if (sm) { color = sm[1]; type = sm[2]; }
      }
      if (!type) {
        var cm = cls.match(/\b(white|black)\b/);
        var tm = cls.match(/\b(pawn|rook|knight|bishop|queen|king)\b/);
        if (cm && tm) {
          color = cm[1][0];
          type = { pawn: 'p', rook: 'r', knight: 'n', bishop: 'b', queen: 'q', king: 'k' }[tm[1]];
        }
      }
      if (!color || !type) continue;
      var file = parseInt(m[1], 10) - 1;
      var rank = parseInt(m[2], 10) - 1;
      if (file < 0 || file > 7 || rank < 0 || rank > 7) continue;
      out.push({ el: el, color: color, type: type, file: file, rank: rank });
    }
    return out;
  }

  // Caja real del tablero: se calcula con las 64 casillas si se pueden medir.
  function getBoardBox(board) {
    var els = board.querySelectorAll('[class*="square-"]');
    var rects = [];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      var cls = typeof el.className === 'string' ? el.className : '';
      if (el.classList && el.classList.contains('piece')) continue;
      if (!/(^|\s)square-\d\d(\s|$)/.test(cls)) continue;
      var r = el.getBoundingClientRect();
      if (r.width > 10 && r.height > 10) rects.push(r);
    }
    if (rects.length >= 32) {
      var ws = rects.map(function (r) { return r.width; }).sort(function (a, b) { return a - b; });
      var med = ws[Math.floor(ws.length / 2)];
      var good = rects.filter(function (r) {
        return Math.abs(r.width - med) < med * 0.25 && Math.abs(r.height - med) < med * 0.25;
      });
      if (good.length >= 32) {
        var left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
        for (var k = 0; k < good.length; k++) {
          left = Math.min(left, good[k].left);
          top = Math.min(top, good[k].top);
          right = Math.max(right, good[k].right);
          bottom = Math.max(bottom, good[k].bottom);
        }
        if (right - left > 100 && bottom - top > 100) {
          return { left: left, top: top, width: right - left, height: bottom - top };
        }
      }
    }
    var br = board.getBoundingClientRect();
    return { left: br.left, top: br.top, width: br.width, height: br.height };
  }

  // Orientacion: vota con la posicion vertical real de cada pieza.
  function getOrientation(board, pcs, box) {
    var whiteVotes = 0, blackVotes = 0;
    if (box.height > 0) {
      for (var i = 0; i < pcs.length; i++) {
        var p = pcs[i];
        var r = p.el.getBoundingClientRect();
        var cy = (r.top + r.height / 2 - box.top) / box.height;
        var rank = p.rank + 1;
        var expWhite = (8 - rank + 0.5) / 8; // blancas abajo
        var expBlack = (rank - 1 + 0.5) / 8; // negras abajo
        if (Math.abs(cy - expBlack) < Math.abs(cy - expWhite)) blackVotes++;
        else whiteVotes++;
      }
    }
    if (whiteVotes || blackVotes) return blackVotes > whiteVotes ? 'b' : 'w';
    var attr = board.getAttribute && board.getAttribute('orientation');
    if (attr) return String(attr).charAt(0).toLowerCase() === 'b' ? 'b' : 'w';
    if (board.classList && board.classList.contains('flipped')) return 'b';
    return 'w';
  }

  var MOVE_SELECTORS = [
    'vertical-move-list .node-highlight-content',
    'wc-vertical-move-list .node-highlight-content',
    'vertical-move-list .node',
    'wc-vertical-move-list .node',
    '.move-list .node',
    '.move-list .move'
  ];

  function countPlies() {
    for (var i = 0; i < MOVE_SELECTORS.length; i++) {
      var els;
      try { els = document.querySelectorAll(MOVE_SELECTORS[i]); } catch (e) { continue; }
      if (!els.length) continue;
      var n = 0;
      for (var j = 0; j < els.length; j++) {
        var el = els[j];
        if (el.classList.contains('empty') || el.classList.contains('selected')) continue;
        var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (t && !/^\d+\.*$/.test(t) && t !== '...') n++;
      }
      return n;
    }
    return null;
  }

  function detectTurn(grid, place) {
    var plies = countPlies();
    if (plies !== null) {
      lastTurnGuess = plies % 2 === 0 ? 'w' : 'b';
      return lastTurnGuess;
    }
    if (place === START_PLACEMENT) {
      lastTurnGuess = 'w';
      return 'w';
    }
    // Sin lista de movimientos: se mantiene el ultimo turno conocido.
    return lastTurnGuess;
  }

  /* ----------------------------- Motor ------------------------------------ */

  function makeEngineFrame() {
    if (engineFrame && engineFrame.isConnected) return;
    engineFrame = document.createElement('iframe');
    engineFrame.src = chrome.runtime.getURL('engine.html');
    engineFrame.style.cssText = 'position:fixed;width:1px;height:1px;border:0;opacity:0;pointer-events:none;left:0;top:0;z-index:-1;';
    (document.body || document.documentElement).appendChild(engineFrame);
    retryEngineAt = 0;
  }

  function postToEngine(msg) {
    var win = engineFrame && engineFrame.contentWindow;
    if (!win) return;
    msg.source = 'cb-msg';
    win.postMessage(msg, '*');
  }

  window.addEventListener('message', function (e) {
    if (!engineFrame || e.source !== engineFrame.contentWindow) return;
    var d = e.data;
    if (!d || d.source !== 'cb-eng') return;

    if (d.type === 'ready') {
      engineReady = true;
      engineFailed = '';
      renderPanel();
      if (pendingFen) {
        var f = pendingFen;
        pendingFen = null;
        requestAnalysis(f);
      }
      return;
    }
    if (d.type === 'error') {
      engineFailed = d.message || 'Error del motor';
      engineReady = false;
      renderPanel();
      return;
    }
    if (d.type === 'partial') {
      if (!latestRequest || d.id !== latestRequest.id) return; // resultado viejo
      shown = { fen: latestRequest.fen, lines: d.lines || [], depth: d.depth || 0, done: false };
      renderPanel();
      drawArrows();
      return;
    }
    if (d.type === 'result') {
      if (!latestRequest || d.id !== latestRequest.id) return; // resultado viejo
      shown = { fen: latestRequest.fen, lines: d.lines || [], depth: d.depth || 0, done: true };
      renderPanel();
      drawArrows();
    }
  });

  function scheduleAnalysis(fen) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      requestAnalysis(fen);
    }, 80);
  }

  function requestAnalysis(fen) {
    if (paused || !fen) return;
    if (!engineReady) {
      pendingFen = fen;
      return;
    }
    latestRequest = { id: ++requestId, fen: fen };
    var human = styleKey.indexOf('humano') === 0;
    postToEngine({
      type: 'analyze',
      id: latestRequest.id,
      fen: fen,
      movetime: MOVETIME[depthKey] || 1000,
      multipv: (typeof MULTIPV === 'object' ? (MULTIPV[depthKey] || 3) : MULTIPV),
      elo: human ? humanElo : null
    });
  }

  /* ----------------------------- Formato ---------------------------------- */

  var SP_LETTER = { K: 'R', Q: 'D', R: 'T', B: 'A', N: 'C' };

  function fmtSan(uci, grid, score) {
    if (!uci || uci.length < 4) return uci || '';
    var ff = uci.charCodeAt(0) - 97, fr = parseInt(uci[1], 10);
    var tf = uci.charCodeAt(2) - 97, tr = parseInt(uci[3], 10);
    var piece = (cell(grid, ff + 1, fr) || '').toUpperCase();
    var target = cell(grid, tf + 1, tr);
    var prom = uci.length > 4 ? uci.charAt(4).toLowerCase() : '';
    var toSq = String.fromCharCode(97 + tf) + tr;
    var s;

    if (piece === 'K' && Math.abs(tf - ff) === 2) {
      s = tf > ff ? 'O-O' : 'O-O-O';
    } else if (piece === 'P' || piece === '') {
      var cap = !!target || ff !== tf;
      s = (cap ? String.fromCharCode(97 + ff) + 'x' : '') + toSq;
      if (prom) s += '=' + (SP_LETTER[prom.toUpperCase()] || prom.toUpperCase());
    } else {
      s = (SP_LETTER[piece] || piece) + (target ? 'x' : '') + toSq;
    }

    if (score && score.type === 'mate') s += score.value === 1 ? '#' : '+';
    return s;
  }

  // Evaluacion siempre desde el punto de vista de las blancas.
  function evalText(score, turn) {
    if (!score) return '';
    var sign = turn === 'w' ? 1 : -1;
    if (score.type === 'mate') {
      var m = score.value * sign;
      return m > 0 ? 'M' + m : '-M' + Math.abs(m);
    }
    var w = (score.value / 100) * sign;
    return (w > 0 ? '+' : '') + w.toFixed(2);
  }

  // Ventaja en peones desde el punto de vista de las blancas (para la barra).
  function evalWhite(score, turn) {
    if (!score) return null;
    var sign = turn === 'w' ? 1 : -1;
    if (score.type === 'mate') return score.value * sign > 0 ? 99 : -99;
    return (score.value / 100) * sign;
  }

  /* ------------------------ Modo agresivo --------------------------------- */

  // Valor en centipeones desde el punto de vista del lado que mueve.
  function toCp(score) {
    if (!score) return 0;
    if (score.type === 'mate') return score.value > 0 ? 100000 - score.value : -100000 - score.value;
    return score.value;
  }

  function kingSquare(grid, color) {
    var k = color === 'w' ? 'K' : 'k';
    for (var r = 0; r < 8; r++) {
      for (var c = 0; c < 8; c++) {
        if (grid[r][c] === k) return { file: c + 1, rank: 8 - r };
      }
    }
    return null;
  }

  // Bonus de agresividad: premia capturas, coronaciones, enroques y ataques al rey.
  // Comprueba si la casilla (f,r) ataca al rey enemigo en el tablero dado.
  function attacksKing(grid, f, r, turn, enemyKing) {
    if (!enemyKing) return false;
    var ekf = enemyKing.file, ekr = enemyKing.rank;
    var df = Math.abs(ekf - f), dr = Math.abs(ekr - r);
    var piece = (cell(grid, f, r) || '').toUpperCase();
    if (piece === 'N') return (df === 1 && dr === 2) || (df === 2 && dr === 1);
    if (piece === 'K') return df <= 1 && dr <= 1 && (df + dr > 0);
    if (piece === 'P') {
      var dir = turn === 'w' ? 1 : -1;
      // peon ataca en diagonal hacia adelante
      return dr === 1 && df === 1 && (ekr - r) === dir;
    }
    // Piezas deslizantes: comprobar linea de vision sin bloqueos
    var sameFile = f === ekf, sameRank = r === ekr, sameDiag = df === dr;
    if (!sameFile && !sameRank && !sameDiag) return false;
    // verificar que no haya bloqueos entre (f,r) y (ekf,ekr)
    var sf = ekf > f ? 1 : (ekf < f ? -1 : 0);
    var sr = ekr > r ? 1 : (ekr < r ? -1 : 0);
    var cf = f + sf, cr = r + sr;
    while (cf !== ekf || cr !== ekr) {
      if (cell(grid, cf, cr) !== '') return false;
      cf += sf; cr += sr;
    }
    if (piece === 'Q') return true;
    if (piece === 'R') return sameFile || sameRank;
    if (piece === 'B') return sameDiag;
    return false;
  }

  function aggroBonus(uci, grid, turn) {
    if (!uci || uci.length < 4) return 0;
    var ff = uci.charCodeAt(0) - 96, fr = parseInt(uci[1], 10);
    var tf = uci.charCodeAt(2) - 96, tr = parseInt(uci[3], 10);
    var piece = (cell(grid, ff, fr) || '').toUpperCase();
    var target = cell(grid, tf, tr);
    var bonus = 0;

    if (target) bonus += 25;                                   // captura
    if (uci.length > 4) bonus += 45;                           // coronacion
    if (piece === 'K' && Math.abs(tf - ff) === 2) bonus += 15; // enroque
    if (piece === 'P') {
      var dir = turn === 'w' ? 1 : -1;
      if ((tr - fr) * dir > 0) {
        var ek0 = kingSquare(grid, turn === 'w' ? 'b' : 'w');
        if (ek0 && Math.abs(tf - ek0.file) <= 2) bonus += 10;   // peon que avanza hacia el rey rival
        if ((turn === 'w' && tr >= 6) || (turn === 'b' && tr <= 3)) bonus += 15; // peon cerca de coronar
      }
    }
    var ek = kingSquare(grid, turn === 'w' ? 'b' : 'w');
    if (ek) {
      var dist = Math.max(Math.abs(ek.file - tf), Math.abs(ek.rank - tr));
      if (dist <= 1) bonus += 25;                              // pieza junto al rey rival
      else if (dist === 2) bonus += 10;
    }
    // Bonus por jaque: si el movimiento ataca al rey enemigo
    if (ek && attacksKing(grid, tf, tr, turn, ek)) bonus += 35;
    // Control del centro
    var centerSquares = { '44':1, '54':1, '45':1, '55':1, '34':1, '64':1, '35':1, '65':1 };
    if (centerSquares[tf + '' + tr]) bonus += 8;
    return bonus;
  }

  // En modo agresivo, entre lineas casi iguales de buenas, elige la mas agresiva.
  // La diferencia maxima permitida con la mejor evaluacion es AGGRO_WINDOW centipeones.
  var AGGRO_WINDOW = 60;

  function cloneGrid(g) {
    var out = [];
    for (var r = 0; r < 8; r++) out.push(g[r].slice());
    return out;
  }

  function applyMoveToGrid(grid, uci) {
    var g = cloneGrid(grid);
    var ff = uci.charCodeAt(0) - 97, fr = parseInt(uci[1], 10);
    var tf = uci.charCodeAt(2) - 97, tr = parseInt(uci[3], 10);
    var fromR = 8 - fr, fromC = ff, toR = 8 - tr, toC = tf;
    var piece = g[fromR][fromC];
    g[fromR][fromC] = '';
    if (uci.length > 4) {
      var prom = uci.charAt(4);
      piece = (piece === piece.toUpperCase()) ? prom.toUpperCase() : prom.toLowerCase();
    }
    // captura al paso
    if ((piece === 'P' || piece === 'p') && ff !== tf && grid[8 - tr][tf] === '') {
      g[8 - fr][tf] = '';
    }
    g[toR][toC] = piece;
    // enroque: mover la torre
    if (piece.toUpperCase() === 'K' && Math.abs(tf - ff) === 2) {
      if (tf > ff) { g[8 - tr][7] = ''; g[8 - tr][5] = (piece === 'K' ? 'R' : 'r'); }
      else { g[8 - tr][0] = ''; g[8 - tr][3] = (piece === 'K' ? 'R' : 'r'); }
    }
    return g;
  }

  function givesCheck(uci, grid, turn) {
    if (!uci || uci.length < 4) return false;
    var g2 = applyMoveToGrid(grid, uci);
    var ekColor = turn === 'w' ? 'b' : 'w';
    var ek = kingSquare(g2, ekColor);
    if (!ek) return false;
    for (var r = 0; r < 8; r++) {
      for (var c = 0; c < 8; c++) {
        var p = g2[r][c];
        if (!p) continue;
        var mine = turn === 'w' ? (p === p.toUpperCase()) : (p === p.toLowerCase());
        if (!mine) continue;
        if (attacksKing(g2, c + 1, 8 - r, turn, ek)) return true;
      }
    }
    return false;
  }

  function humanBonus(uci, grid, turn) {
    if (!uci || uci.length < 4) return 0;
    var ff = uci.charCodeAt(0) - 96, fr = parseInt(uci[1], 10);
    var tf = uci.charCodeAt(2) - 96, tr = parseInt(uci[3], 10);
    var piece = (cell(grid, ff, fr) || '').toUpperCase();
    var target = cell(grid, tf, tr);
    var bonus = 0;
    if (target) bonus += 22;                                   // captura (concreta)
    if (uci.length > 4) bonus += 28;                           // coronacion
    if (piece === 'K' && Math.abs(tf - ff) === 2) bonus += 12; // enroque
    if (givesCheck(uci, grid, turn)) bonus += 32;              // jaque (forzante)
    if ((piece === 'N' || piece === 'B' || piece === 'Q') && (turn === 'w' ? fr === 1 : fr === 8)) bonus += 14; // desarrollo
    if (piece === 'P' && (tf === 4 || tf === 5) && (turn === 'w' ? tr <= 4 : tr >= 5)) bonus += 10; // peon central
    var centerSquares = { '44': 1, '54': 1, '45': 1, '55': 1 };
    if (centerSquares[tf + '' + tr]) bonus += 8;
    return bonus;
  }

  function rankLines(lines, grid, turn) {
    if (!lines || lines.length < 2) return lines;
    if (styleKey === 'preciso' || styleKey === 'humano-preciso') return lines;
    var isHumano = styleKey.indexOf('humano') === 0;
    var windowCp = isHumano ? 80 : AGGRO_WINDOW;
    var bonusFn = isHumano ? humanBonus : aggroBonus;
    var scored = lines.map(function (ln, i) {
      return { ln: ln, i: i, cp: toCp(ln.score), bonus: bonusFn(ln.pv && ln.pv[0], grid, turn) };
    });
    var bestCp = scored[0].cp;
    var chosen = scored[0];
    var chosenVal = -Infinity;
    for (var k = 0; k < scored.length; k++) {
      var s = scored[k];
      if (s.cp < bestCp - windowCp) continue;
      var v = s.cp + s.bonus;
      if (v > chosenVal) { chosenVal = v; chosen = s; }
    }
    if (chosen.i === 0) return lines;
    var out = [chosen.ln];
    for (var j = 0; j < scored.length; j++) {
      if (scored[j].i !== chosen.i) out.push(scored[j].ln);
    }
    return out;
  }

  /* ----------------------------- Panel UI --------------------------------- */

  var host = null, root = null;
  var ui = {};

  var PANEL_CSS = [
    ':host{all:initial}',
    '.panel{position:fixed;right:16px;top:110px;width:320px;background:linear-gradient(180deg,#151a21 0%,#10141a 100%);color:#e8edf3;',
    'border:1px solid #2a3340;border-radius:16px;box-shadow:0 18px 45px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.04);',
    'font-family:"Segoe UI",Roboto,Arial,sans-serif;font-size:13px;z-index:2147483600;user-select:none;overflow:hidden}',
    '.head{display:flex;align-items:center;gap:9px;padding:11px 12px;background:linear-gradient(135deg,#14261e 0%,#18202b 55%,#141a22 100%);border-bottom:1px solid #232c38;cursor:move}',
    '.logo{width:30px;height:30px;border-radius:8px;flex:none;display:block}',
    '.titles{flex:1;min-width:0}',
    '.title{font-weight:700;font-size:13.5px;letter-spacing:.2px;color:#fff;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.sub{font-size:10px;color:#7d8b9c;margin-top:3px;letter-spacing:.6px;text-transform:uppercase;font-weight:600}',
    '.iconbtn{background:rgba(255,255,255,.06);border:1px solid #2d3745;color:#cbd5e1;font-size:12px;line-height:1;cursor:pointer;padding:5px 7px;border-radius:8px;flex:none}',
    '.iconbtn:hover{background:rgba(255,255,255,.13);color:#fff}',
    '.body{padding:11px 12px 12px}',
    '.status{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:9px}',
    '.pill{font-size:11px;font-weight:700;padding:3px 10px;border-radius:99px;background:#1c2530;border:1px solid #2b3645;color:#cbd5e1}',
    '.pill.w{background:#edf1f5;color:#0f172a;border-color:#edf1f5}',
    '.pill.b{background:#1f2937;color:#f3f4f6;border-color:#4b5563}',
    '.eng{font-size:11px;color:#8b97a8;display:flex;align-items:center;gap:6px;font-variant-numeric:tabular-nums}',
    '.dot{width:7px;height:7px;border-radius:50%;background:#64748b;display:inline-block;flex:none}',
    '.dot.live{background:#22c55e;box-shadow:0 0 8px #22c55e;animation:fbpulse 1s infinite}',
    '.dot.err{background:#ef4444}',
    '@keyframes fbpulse{0%,100%{opacity:1}50%{opacity:.3}}',
    '.evalbar{position:relative;height:8px;border-radius:99px;background:#0d1117;border:1px solid #242d39;overflow:hidden}',
    '.evfill{position:absolute;left:0;top:0;bottom:0;width:50%;background:linear-gradient(90deg,#d7dde4,#f8fafc);border-radius:99px;transition:width .25s ease}',
    '.rows{display:flex;flex-direction:column;gap:6px;min-height:70px;margin-top:10px}',
    '.row{display:flex;align-items:center;gap:9px;background:#1a212b;border:1px solid #26303d;border-radius:10px;padding:8px 10px}',
    '.row.best{border-color:rgba(34,197,94,.55);background:linear-gradient(135deg,rgba(34,197,94,.17),rgba(34,197,94,.04));box-shadow:0 0 18px rgba(34,197,94,.08)}',
    '.row.second{border-color:rgba(239,68,68,.45);background:linear-gradient(135deg,rgba(239,68,68,.13),rgba(239,68,68,.03))}',
    '.row .rk{width:20px;height:20px;border-radius:6px;background:#2a3340;color:#cbd5e1;font-size:11px;font-weight:800;display:flex;align-items:center;justify-content:center;flex:none}',
    '.row.best .rk{background:#22c55e;color:#052012}',
    '.row.second .rk{background:#ef4444;color:#2b0707}',
    '.row .mv{font-weight:800;font-size:18px;letter-spacing:.3px;flex:1;color:#fff}',
    '.row.best .mv{font-size:22px}',
    '.row .ev{font-variant-numeric:tabular-nums;font-weight:700;font-size:12px;padding:2px 8px;border-radius:99px;background:rgba(255,255,255,.06);color:#cbd5e1}',
    '.row .ev.pos{color:#4ade80;background:rgba(34,197,94,.12)}',
    '.row .ev.neg{color:#f87171;background:rgba(239,68,68,.12)}',
    '.msg{color:#9aa5b4;font-size:12px;padding:8px 2px}',
    '.msg.err{color:#fca5a5}',
    '.foot{display:flex;gap:8px;margin-top:10px}',
    '.field{flex:1;display:flex;flex-direction:column;gap:4px;font-size:10px;color:#7d8b9c;text-transform:uppercase;letter-spacing:.5px;font-weight:600}',
    'select{background:#1a212b;color:#e8edf3;border:1px solid #2b3645;border-radius:8px;padding:4px 6px;font-size:12px;outline:none;cursor:pointer}',
    '.warn{margin-top:10px;font-size:10.5px;line-height:1.4;color:#7d8b9c;border-top:1px solid #222a35;padding-top:8px}'
  ].join('');

  function buildPanel() {
    host = document.createElement('div');
    host.id = 'cc-panel';
    root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

    var style = document.createElement('style');
    style.textContent = PANEL_CSS;
    root.appendChild(style);

    var panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML =
      '<div class="head">' +
        '<img class="logo" alt="">' +
        '<div class="titles"><div class="title">chess-coach</div><div class="sub">Chess.com · Stockfish</div></div>' +
        '<button class="iconbtn pause" title="Pausar">&#10074;&#10074;</button>' +
        '<button class="iconbtn min" title="Ocultar">&#8211;</button>' +
      '</div>' +
      '<div class="body">' +
        '<div class="status"><span class="pill turn">—</span><span class="eng"><span class="dot"></span><span class="engt">Cargando motor…</span></span></div>' +
        '<div class="evalbar"><div class="evfill"></div></div>' +
        '<div class="rows"><div class="msg">Esperando el tablero…</div></div>' +
        '<div class="foot">' +
          '<label class="field">Estilo<select class="styleSel"><option value="agresivo">Agresivo</option><option value="preciso">Preciso</option><option value="humano-preciso">Humano preciso</option><option value="humano-agresivo">Humano agresivo</option></select></label>' +
          '<label class="field">Fuerza<select class="depthSel"><option value="rapido">Rápido</option><option value="normal">Normal</option><option value="fuerte">Fuerte</option></select></label>' +
          '<label class="field">ELO humano<select class="eloSel"><option value="1400">1400</option><option value="1600">1600</option><option value="1800">1800</option><option value="2000">2000</option><option value="2100" selected>2100</option><option value="2300">2300</option><option value="2500">2500</option></select></label>' +
        '</div>' +
        '<div class="warn">Solo para análisis y estudio. Usar esta ayuda en partidas en vivo viola las normas de chess.com.</div>' +
      '</div>';
    root.appendChild(panel);

    try { panel.querySelector('.logo').src = chrome.runtime.getURL('icons/icon48.png'); } catch (e) {}

    ui.panel = panel;
    ui.body = panel.querySelector('.body');
    ui.turn = panel.querySelector('.turn');
    ui.dot = panel.querySelector('.dot');
    ui.engt = panel.querySelector('.engt');
    ui.evfill = panel.querySelector('.evfill');
    ui.rows = panel.querySelector('.rows');
    ui.styleSel = panel.querySelector('.styleSel');
    ui.depthSel = panel.querySelector('.depthSel');
    ui.eloSel = panel.querySelector('.eloSel');
    ui.pause = panel.querySelector('.pause');
    ui.styleSel.value = styleKey;
    ui.depthSel.value = depthKey;
    ui.eloSel.value = String(humanElo);

    function reanalyze() {
      if (!paused && lastState) {
        shown = null;
        renderPanel();
        drawArrows();
        requestAnalysis(lastState.fen);
      }
    }

    ui.styleSel.addEventListener('change', function () {
      var prevHuman = styleKey.indexOf('humano') === 0;
      styleKey = ui.styleSel.value;
      var nowHuman = styleKey.indexOf('humano') === 0;
      renderPanel();
      drawArrows();
      if (prevHuman !== nowHuman && lastState) {
        shown = null;
        renderPanel();
        drawArrows();
        requestAnalysis(lastState.fen);
      }
    });

    ui.depthSel.addEventListener('change', function () {
      depthKey = ui.depthSel.value;
      reanalyze();
    });

    ui.eloSel.addEventListener('change', function () {
      humanElo = parseInt(ui.eloSel.value, 10) || 2100;
      if (styleKey.indexOf('humano') === 0 && lastState) {
        shown = null;
        renderPanel();
        drawArrows();
        requestAnalysis(lastState.fen);
      }
    });

    ui.pause.addEventListener('click', function () {
      paused = !paused;
      ui.pause.innerHTML = paused ? '&#9654;' : '&#10074;&#10074;';
      ui.pause.title = paused ? 'Reanudar' : 'Pausar';
      if (paused) {
        pendingFen = null;
        postToEngine({ type: 'stop' });
      } else if (lastState) {
        requestAnalysis(lastState.fen);
      }
      renderPanel();
      drawArrows();
    });

    panel.querySelector('.min').addEventListener('click', function () {
      var hidden = ui.body.style.display === 'none';
      ui.body.style.display = hidden ? '' : 'none';
      panel.style.width = hidden ? '320px' : 'auto';
      panel.style.minWidth = hidden ? '' : '200px';
    });

    // Arrastrar el panel con la cabecera
    var head = panel.querySelector('.head');
    head.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      var rect = panel.getBoundingClientRect();
      var ox = e.clientX - rect.left, oy = e.clientY - rect.top;
      panel.style.right = 'auto';
      panel.style.left = rect.left + 'px';
      panel.style.top = rect.top + 'px';
      panel.style.width = rect.width + 'px';
      function onMove(ev) {
        var nx = Math.max(0, Math.min(window.innerWidth - 60, ev.clientX - ox));
        var ny = Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - oy));
        panel.style.left = nx + 'px';
        panel.style.top = ny + 'px';
      }
      function onUp() {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      }
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      e.preventDefault();
    });

    (document.body || document.documentElement).appendChild(host);
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function setBar(pct) {
    ui.evfill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  }

  function renderPanel() {
    if (!ui.panel) return;

    var lines = shown && lastState && shown.fen === lastState.fen ? shown.lines : null;
    var display = lines && lastState ? rankLines(lines, lastState.grid, lastState.turn) : null;

    // Turno
    if (!lastState) {
      ui.turn.textContent = '—';
      ui.turn.className = 'pill turn';
    } else {
      ui.turn.textContent = lastState.turn === 'w' ? 'Blancas' : 'Negras';
      ui.turn.className = 'pill turn ' + lastState.turn;
    }

    // Estado del motor
    var analyzing = !!latestRequest && !!lastState && !paused && !engineFailed && (!shown || !shown.done);
    ui.dot.className = 'dot' + (engineFailed ? ' err' : (analyzing ? ' live' : ''));
    if (engineFailed) {
      ui.engt.textContent = 'Sin motor';
    } else if (!engineReady) {
      ui.engt.textContent = 'Cargando motor…';
    } else if (paused) {
      ui.engt.textContent = 'En pausa';
    } else if (shown && shown.depth && lastState) {
      ui.engt.textContent = 'Stockfish · d' + shown.depth + (analyzing ? '' : ' ✓');
    } else {
      ui.engt.textContent = 'Stockfish · listo';
    }

    // Barra de evaluacion
    if (!display || !display.length || !lastState) {
      setBar(50);
    } else {
      var w = evalWhite(display[0].score, lastState.turn);
      if (w === null) setBar(50);
      else if (w >= 99) setBar(100);
      else if (w <= -99) setBar(0);
      else setBar(50 + (Math.max(-6, Math.min(6, w)) / 6) * 50);
    }

    if (engineFailed) {
      ui.rows.innerHTML = '<div class="msg err">' + esc(engineFailed) + '</div>';
      return;
    }
    if (paused) {
      ui.rows.innerHTML = '<div class="msg">Análisis en pausa.</div>';
      return;
    }
    if (!lastState) {
      ui.rows.innerHTML = '<div class="msg">Abre una partida o un análisis en Chess.com.</div>';
      return;
    }
    if (!display) {
      ui.rows.innerHTML = '<div class="msg">' + (engineReady ? 'Analizando…' : 'Cargando motor…') + '</div>';
      return;
    }
    if (!display.length) {
      ui.rows.innerHTML = '<div class="msg">Sin movimientos (¿fin de la partida?).</div>';
      return;
    }

    var html = '';
    for (var i = 0; i < display.length && i < 3; i++) {
      var ln = display[i];
      var san = fmtSan(ln.pv[0], lastState.grid, ln.score);
      var ev = evalText(ln.score, lastState.turn);
      var cls = 'ev';
      var wv = evalWhite(ln.score, lastState.turn);
      if (wv !== null) {
        if (wv > 0.2) cls += ' pos';
        else if (wv < -0.2) cls += ' neg';
      }
      html += '<div class="row' + (i === 0 ? ' best' : (i === 1 ? ' second' : '')) + '">' +
        '<span class="rk">' + (i + 1) + '</span>' +
        '<span class="mv">' + esc(san) + '</span>' +
        '<span class="' + cls + '">' + esc(ev) + '</span>' +
        '</div>';
    }
    ui.rows.innerHTML = html;
  }

  /* ----------------------------- Flechas ---------------------------------- */

  var SVG_NS = 'http://www.w3.org/2000/svg';
  var arrowSvg = null;

  function squareCenter(state, sq) {
    var file = sq.charCodeAt(0) - 97;   // 0..7
    var rank = parseInt(sq.charAt(1), 10); // 1..8
    var col = state.orientation === 'w' ? file : 7 - file;
    var row = state.orientation === 'w' ? 8 - rank : rank - 1;
    var size = state.box.width / 8;
    return {
      x: state.box.left + (col + 0.5) * size,
      y: state.box.top + (row + 0.5) * (state.box.height / 8),
      size: size
    };
  }

  function addArrow(fromSq, toSq, color, opacity, state, widthScale) {
    var a = squareCenter(state, fromSq);
    var b = squareCenter(state, toSq);
    var size = a.size;
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.sqrt(dx * dx + dy * dy) || 1;
    var ux = dx / len, uy = dy / len;
    var headLen = Math.min(len * 0.45, size * 0.36);
    var headW = size * 0.32 * widthScale;
    var shaftW = size * 0.15 * widthScale;
    var start = { x: a.x + ux * size * 0.22, y: a.y + uy * size * 0.22 };
    var tip = { x: b.x - ux * size * 0.10, y: b.y - uy * size * 0.10 };
    var base = { x: tip.x - ux * headLen, y: tip.y - uy * headLen };

    var line = document.createElementNS(SVG_NS, 'line');
    line.setAttribute('x1', start.x);
    line.setAttribute('y1', start.y);
    line.setAttribute('x2', base.x);
    line.setAttribute('y2', base.y);
    line.setAttribute('stroke', color);
    line.setAttribute('stroke-width', shaftW);
    line.setAttribute('stroke-linecap', 'round');
    line.setAttribute('opacity', opacity);
    arrowSvg.appendChild(line);

    var px = -uy, py = ux;
    var p1 = tip;
    var p2 = { x: base.x + px * headW / 2, y: base.y + py * headW / 2 };
    var p3 = { x: base.x - px * headW / 2, y: base.y - py * headW / 2 };
    var poly = document.createElementNS(SVG_NS, 'polygon');
    poly.setAttribute('points', p1.x + ',' + p1.y + ' ' + p2.x + ',' + p2.y + ' ' + p3.x + ',' + p3.y);
    poly.setAttribute('fill', color);
    poly.setAttribute('opacity', opacity);
    arrowSvg.appendChild(poly);
  }

  function drawArrows() {
    if (!arrowSvg) {
      arrowSvg = document.createElementNS(SVG_NS, 'svg');
      arrowSvg.id = 'cc-arrows';
      arrowSvg.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483500;';
      (document.body || document.documentElement).appendChild(arrowSvg);
    }
    while (arrowSvg.firstChild) arrowSvg.removeChild(arrowSvg.firstChild);

    if (paused || !lastState || !shown || shown.fen !== lastState.fen) return;
    if (!lastState.box || lastState.box.width < 100) return;
    if (lastState.box.top > window.innerHeight || lastState.box.top + lastState.box.height < 0) return;

    var lines = rankLines(shown.lines || [], lastState.grid, lastState.turn);
    var colors = ['#00ff66', '#ff3333']; // verde = mejor, rojo = segunda mejor
    var opac = ['0.98', '0.9'];
    var widthScale = [1.45, 1.25];
    for (var i = 0; i < lines.length && i < 2; i++) {
      var mv = lines[i].pv && lines[i].pv[0];
      if (!mv || mv.length < 4) continue;
      addArrow(mv.slice(0, 2), mv.slice(2, 4), colors[i], opac[i], lastState, widthScale[i]);
    }
  }

  /* ----------------------------- Bucle ------------------------------------ */

  function update() {
    var board = findBoard();
    if (!board) {
      if (lastState) {
        lastState = null;
        shown = null;
        prevGrid = null;
        renderPanel();
        drawArrows();
      }
      return;
    }

    var pcs = readPieces(board);
    var grid = gridFromPieces(pcs);
    if (!validGrid(grid)) {
      if (lastState) {
        lastState = null;
        shown = null;
        renderPanel();
        drawArrows();
      }
      return;
    }

    var box = getBoardBox(board);
    var orientation = getOrientation(board, pcs, box);
    var place = placement(grid);
    var turn = detectTurn(grid, place);
    var ep = detectEp(prevGrid, grid, turn);
    var fen = place + ' ' + turn + ' ' + castlingRights(grid) + ' ' + ep + ' 0 1';
    prevGrid = grid;

    var changed = !lastState || lastState.placement !== place || lastState.turn !== turn;
    var orientChanged = lastState && lastState.orientation !== orientation;

    lastState = {
      fen: fen,
      placement: place,
      turn: turn,
      grid: grid,
      box: box,
      orientation: orientation
    };

    if (changed) {
      shown = null;
      renderPanel();
      drawArrows();
      scheduleAnalysis(fen);
    } else {
      if (orientChanged) drawArrows();
      // El estado pudo cambiar de "sin tablero" a valido: refresca el panel.
      if (ui.panel && ui.rows.querySelector('.msg')) renderPanel();
    }
  }

  var updateTimer = null;
  function scheduleUpdate() {
    if (updateTimer) return;
    updateTimer = setTimeout(function () {
      updateTimer = null;
      update();
    }, 50);
  }

  function boot() {
    buildPanel();
    makeEngineFrame();

    // Reaccion inmediata a los cambios del tablero y de la lista de movimientos.
    try {
      var obs = new MutationObserver(scheduleUpdate);
      obs.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'orientation']
      });
    } catch (e) {}

    // Si el iframe del motor se pierde, se vuelve a crear.
    setInterval(function () {
      if ((!engineFrame || !engineFrame.isConnected) && Date.now() > retryEngineAt) {
        retryEngineAt = Date.now() + 2000;
        engineReady = false;
        makeEngineFrame();
      }
    }, 1500);

    // Respaldo por si el observador no ve algun cambio.
    setInterval(update, 700);

    update();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // Limpieza al recargar/cerrar sin SPA
  window.addEventListener('pagehide', function () {
    if (arrowSvg && arrowSvg.parentNode) arrowSvg.parentNode.removeChild(arrowSvg);
    if (host && host.parentNode) host.parentNode.removeChild(host);
    if (engineFrame && engineFrame.parentNode) engineFrame.parentNode.removeChild(engineFrame);
  });
})();
