/* Mejores movimientos para Chess.com
   Lee el tablero del DOM, pide el analisis a Stockfish (iframe de la extension)
   y muestra los mejores movimientos en un panel y con flechas. */
(function () {
  'use strict';

  if (window.top !== window) return;
  if (window.__fbChessLoaded) return;
  window.__fbChessLoaded = true;

  var DEPTHS = { rapido: 10, normal: 14, fuerte: 18 };
  var depthKey = 'normal';
  var paused = false;
  var engineReady = false;
  var engineFailed = '';
  var engineFrame = null;
  var retryEngineAt = 0;

  var lastState = null;      // ultimo estado valido del tablero
  var prevGrid = null;       // posicion anterior, para detectar en passant
  var requestId = 0;
  var latestRequest = null;  // {id, fen}
  var shown = null;          // {fen, lines} resultado que se muestra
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
    engineFrame.setAttribute('aria-hidden', 'true');
    engineFrame.style.cssText = 'position:fixed;width:0;height:0;border:0;left:-9999px;top:-9999px;';
    (document.body || document.documentElement).appendChild(engineFrame);
    retryEngineAt = 0;
  }

  function postToEngine(msg) {
    var win = engineFrame && engineFrame.contentWindow;
    if (!win) return;
    msg.source = 'fbchess-ui';
    win.postMessage(msg, '*');
  }

  window.addEventListener('message', function (e) {
    if (!engineFrame || e.source !== engineFrame.contentWindow) return;
    var d = e.data;
    if (!d || d.source !== 'fbchess-engine') return;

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
    if (d.type === 'result') {
      if (!latestRequest || d.id !== latestRequest.id) return; // resultado viejo
      shown = { fen: latestRequest.fen, lines: d.lines || [] };
      renderPanel();
      drawArrows();
    }
  });

  function scheduleAnalysis(fen) {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(function () {
      requestAnalysis(fen);
    }, 220);
  }

  function requestAnalysis(fen) {
    if (paused || !fen) return;
    if (!engineReady) {
      pendingFen = fen;
      return;
    }
    latestRequest = { id: ++requestId, fen: fen };
    postToEngine({
      type: 'analyze',
      id: latestRequest.id,
      fen: fen,
      depth: DEPTHS[depthKey] || 14,
      multipv: 3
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

  /* ----------------------------- Panel UI --------------------------------- */

  var host = null, root = null;
  var ui = {};

  var PANEL_CSS = [
    ':host{all:initial}',
    '.panel{position:fixed;right:16px;top:110px;width:260px;background:#1f232b;color:#e9edf2;',
    'border:1px solid #39404c;border-radius:12px;box-shadow:0 10px 30px rgba(0,0,0,.45);',
    'font-family:"Segoe UI",Roboto,Arial,sans-serif;font-size:13px;z-index:2147483600;user-select:none;overflow:hidden}',
    '.head{display:flex;align-items:center;justify-content:space-between;padding:9px 12px;background:#2a303a;cursor:move}',
    '.title{font-weight:700;font-size:13px;letter-spacing:.2px}',
    '.head button{background:transparent;border:0;color:#aab3c0;font-size:16px;line-height:1;cursor:pointer;padding:2px 6px;border-radius:6px}',
    '.head button:hover{background:#3a4250;color:#fff}',
    '.body{padding:10px 12px 12px}',
    '.status{display:flex;justify-content:space-between;align-items:center;font-size:12px;color:#9aa5b4;margin-bottom:8px}',
    '.turn b{color:#fff}',
    '.rows{display:flex;flex-direction:column;gap:6px;min-height:64px}',
    '.row{display:flex;align-items:center;gap:8px;background:#272c35;border-radius:8px;padding:7px 9px;border-left:3px solid #4b5563}',
    '.row.best{border-left-color:#22c55e;background:#233029}',
    '.row .rk{width:18px;height:18px;border-radius:50%;background:#3a4250;color:#cbd5e1;font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center;flex:none}',
    '.row.best .rk{background:#22c55e;color:#0b1a10}',
    '.row .mv{font-weight:700;font-size:15px;letter-spacing:.3px;flex:1}',
    '.row .ev{font-variant-numeric:tabular-nums;font-weight:600;font-size:12px;color:#cbd5e1}',
    '.row .ev.pos{color:#4ade80}.row .ev.neg{color:#f87171}',
    '.row .ln{font-size:11px;color:#8b95a5;margin-left:4px;font-weight:400}',
    '.msg{color:#9aa5b4;font-size:12px;padding:8px 2px}',
    '.msg.err{color:#fca5a5}',
    '.foot{display:flex;align-items:center;justify-content:space-between;margin-top:10px;gap:8px}',
    '.foot label{display:flex;align-items:center;gap:6px;color:#9aa5b4;font-size:12px}',
    'select{background:#2a303a;color:#e9edf2;border:1px solid #444d5c;border-radius:6px;padding:3px 6px;font-size:12px}',
    '.btn{background:#3a4250;color:#e9edf2;border:0;border-radius:6px;padding:5px 10px;font-size:12px;cursor:pointer}',
    '.btn:hover{background:#4a5466}',
    '.warn{margin-top:9px;font-size:11px;line-height:1.35;color:#8b95a5;border-top:1px solid #333a45;padding-top:8px}'
  ].join('');

  function buildPanel() {
    host = document.createElement('div');
    host.id = 'fbchess-panel-host';
    root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

    var style = document.createElement('style');
    style.textContent = PANEL_CSS;
    root.appendChild(style);

    var panel = document.createElement('div');
    panel.className = 'panel';
    panel.innerHTML =
      '<div class="head"><span class="title">&#9822; Mejores movimientos</span><button class="min" title="Ocultar">&#8211;</button></div>' +
      '<div class="body">' +
        '<div class="status"><span class="turn">Turno: <b>—</b></span><span class="eng">Cargando motor…</span></div>' +
        '<div class="rows"><div class="msg">Esperando el tablero…</div></div>' +
        '<div class="foot">' +
          '<label>Fuerza <select><option value="rapido">Rápido</option><option value="normal">Normal</option><option value="fuerte">Fuerte</option></select></label>' +
          '<button class="btn pause">Pausar</button>' +
        '</div>' +
        '<div class="warn">Solo para análisis y estudio. Usar esta ayuda en partidas en vivo viola las normas de chess.com.</div>' +
      '</div>';
    root.appendChild(panel);

    ui.panel = panel;
    ui.body = panel.querySelector('.body');
    ui.turn = panel.querySelector('.turn b');
    ui.eng = panel.querySelector('.eng');
    ui.rows = panel.querySelector('.rows');
    ui.select = panel.querySelector('select');
    ui.pause = panel.querySelector('.pause');
    ui.select.value = depthKey;

    ui.select.addEventListener('change', function () {
      depthKey = ui.select.value;
      if (!paused && lastState) {
        shown = null;
        renderPanel();
        requestAnalysis(lastState.fen);
      }
    });

    ui.pause.addEventListener('click', function () {
      paused = !paused;
      ui.pause.textContent = paused ? 'Reanudar' : 'Pausar';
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
      panel.style.width = hidden ? '260px' : 'auto';
      panel.style.minWidth = hidden ? '' : '210px';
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

  function renderPanel() {
    if (!ui.panel) return;

    if (!lastState) {
      ui.turn.textContent = '—';
      ui.eng.textContent = engineFailed ? 'Sin motor' : (engineReady ? 'Listo' : 'Cargando motor…');
    } else {
      ui.turn.textContent = lastState.turn === 'w' ? 'Blancas' : 'Negras';
      ui.eng.textContent = engineFailed ? 'Sin motor' : (engineReady ? 'Stockfish' : 'Cargando motor…');
    }

    var lines = shown && lastState && shown.fen === lastState.fen ? shown.lines : null;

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
    if (!lines) {
      ui.rows.innerHTML = '<div class="msg">' + (engineReady ? 'Analizando…' : 'Cargando motor…') + '</div>';
      return;
    }
    if (!lines.length) {
      ui.rows.innerHTML = '<div class="msg">Sin movimientos (¿fin de la partida?).</div>';
      return;
    }

    var html = '';
    for (var i = 0; i < lines.length && i < 3; i++) {
      var ln = lines[i];
      var san = fmtSan(ln.pv[0], lastState.grid, ln.score);
      var ev = evalText(ln.score, lastState.turn);
      var cls = 'ev';
      if (ln.score.type === 'cp') {
        var w = ln.score.value * (lastState.turn === 'w' ? 1 : -1);
        if (w > 20) cls += ' pos';
        else if (w < -20) cls += ' neg';
      } else {
        var m = ln.score.value * (lastState.turn === 'w' ? 1 : -1);
        cls += m > 0 ? ' pos' : ' neg';
      }
      html += '<div class="row' + (i === 0 ? ' best' : '') + '">' +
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

  function addArrow(fromSq, toSq, color, opacity, state) {
    var a = squareCenter(state, fromSq);
    var b = squareCenter(state, toSq);
    var size = a.size;
    var dx = b.x - a.x, dy = b.y - a.y;
    var len = Math.sqrt(dx * dx + dy * dy) || 1;
    var ux = dx / len, uy = dy / len;
    var headLen = Math.min(len * 0.45, size * 0.36);
    var headW = size * 0.32;
    var shaftW = size * 0.15;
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
      arrowSvg.id = 'fbchess-arrows';
      arrowSvg.setAttribute('aria-hidden', 'true');
      arrowSvg.style.cssText = 'position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;z-index:2147483500;';
      (document.body || document.documentElement).appendChild(arrowSvg);
    }
    while (arrowSvg.firstChild) arrowSvg.removeChild(arrowSvg.firstChild);

    if (paused || !lastState || !shown || shown.fen !== lastState.fen) return;
    if (!lastState.box || lastState.box.width < 100) return;
    if (lastState.box.top > window.innerHeight || lastState.box.top + lastState.box.height < 0) return;

    var lines = shown.lines || [];
    var colors = ['#22c55e', '#f59e0b'];
    var opac = ['0.8', '0.55'];
    for (var i = 0; i < lines.length && i < 2; i++) {
      var mv = lines[i].pv && lines[i].pv[0];
      if (!mv || mv.length < 4) continue;
      addArrow(mv.slice(0, 2), mv.slice(2, 4), colors[i], opac[i], lastState);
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

  function boot() {
    buildPanel();
    makeEngineFrame();

    // Si el iframe del motor se pierde, se vuelve a crear.
    setInterval(function () {
      if ((!engineFrame || !engineFrame.isConnected) && Date.now() > retryEngineAt) {
        retryEngineAt = Date.now() + 2000;
        engineReady = false;
        makeEngineFrame();
      }
    }, 1500);

    update();
    setInterval(update, 300);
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
