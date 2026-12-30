/* Motor Stockfish (Stockfish 19 lite, NNUE) en un iframe de la extension.
   Recibe ordenes por postMessage y devuelve resultados parciales (cada vez que
   sube la profundidad) y el resultado final al content script. */
(function () {
  'use strict';

  function emit(msg) {
    msg.source = 'cb-eng';
    parent.postMessage(msg, '*');
  }

  var worker;
  try {
    worker = new Worker('stockfish.js');
  } catch (err) {
    emit({ type: 'error', message: 'No se pudo cargar el motor: ' + (err && err.message ? err.message : err) });
    return;
  }

  var ready = false;
  var current = null; // busqueda en curso
  var pending = null; // ultima busqueda pedida mientras otra termina
  var EMIT_EVERY = 25; // ms minimos entre resultados parciales (rapido para mostrar algo pronto)

  worker.onerror = function (e) {
    emit({ type: 'error', message: 'Error del motor: ' + (e.message || 'desconocido') });
  };

  worker.onmessage = function (e) {
    handleLine(String(e.data));
  };

  function send(cmd) {
    worker.postMessage(cmd);
  }

  function snapshot(search) {
    var lines = [];
    Object.keys(search.lines).forEach(function (k) {
      lines.push(search.lines[k]);
    });
    lines.sort(function (a, b) { return a.multipv - b.multipv; });
    return lines;
  }

  function handleLine(line) {
    if (line === 'uciok') {
      send('isready');
      return;
    }
    if (line === 'readyok') {
      if (!ready) {
        ready = true;
        // Mas memoria de hash = busqueda mas fuerte y estable en la misma profundidad.
        send('setoption name Hash value 64');
        send('setoption name Clear Hash');
        send('setoption name Threads value 1');
        emit({ type: 'ready' });
      }
      if (!current && pending) {
        var req = pending;
        pending = null;
        start(req);
      }
      return;
    }
    if (line.indexOf('info') === 0) {
      if (current) parseInfo(line, current);
      return;
    }
    if (line.indexOf('bestmove') === 0) {
      if (current) {
        var done = current;
        current = null;
        emit({
          type: 'result',
          id: done.id,
          bestmove: line.split(/\s+/)[1] || '',
          depth: done.maxDepth,
          lines: snapshot(done)
        });
      }
      if (pending) {
        var next = pending;
        pending = null;
        start(next);
      }
    }
  }

  function parseInfo(line, search) {
    var tokens = line.split(/\s+/);
    var info = { depth: 0, multipv: 1, score: null, pv: [] };
    for (var i = 1; i < tokens.length; i++) {
      var t = tokens[i];
      if (t === 'depth') {
        info.depth = parseInt(tokens[++i], 10) || 0;
      } else if (t === 'multipv') {
        info.multipv = parseInt(tokens[++i], 10) || 1;
      } else if (t === 'score') {
        var kind = tokens[++i];
        var value = parseInt(tokens[++i], 10);
        if (kind === 'cp' || kind === 'mate') info.score = { type: kind, value: value };
      } else if (t === 'pv') {
        for (var j = i + 1; j < tokens.length; j++) {
          if (/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(tokens[j])) info.pv.push(tokens[j]);
        }
        break;
      }
    }
    if (!info.score || !info.pv.length) return;
    var old = search.lines[info.multipv];
    if (old && old.depth > info.depth) return;
    search.lines[info.multipv] = {
      multipv: info.multipv,
      depth: info.depth,
      score: info.score,
      pv: info.pv
    };
    if (info.depth > search.maxDepth) search.maxDepth = info.depth;

    // Resultado parcial: la interfaz muestra el movimiento sin esperar el final.
    var now = Date.now();
    if (now - search.lastEmit >= EMIT_EVERY) {
      search.lastEmit = now;
      emit({ type: 'partial', id: search.id, depth: search.maxDepth, lines: snapshot(search) });
    }
  }

  function start(req) {
    if (req.elo) {
      send('setoption name UCI_LimitStrength value true');
      send('setoption name UCI_Elo value ' + req.elo);
    } else {
      send('setoption name UCI_LimitStrength value false');
    }
    current = { id: req.id, fen: req.fen, depth: req.depth, multipv: req.multipv, lines: {}, maxDepth: 0, lastEmit: 0 };
    send('setoption name MultiPV value ' + req.multipv);
    send('position fen ' + req.fen);
    // Solo limite de tiempo: el motor no corta antes por profundidad ni tarda mas.
    send('go movetime ' + (req.movetime || 1000));
  }

  function analyze(req) {
    if (!ready) {
      pending = req;
      return;
    }
    if (current) {
      pending = req;
      send('stop');
    } else {
      start(req);
    }
  }

  window.addEventListener('message', function (e) {
    var d = e.data;
    if (!d || d.source !== 'cb-msg') return;
    if (d.type === 'analyze') {
      analyze({ id: d.id, fen: d.fen, multipv: d.multipv || 3, movetime: d.movetime || 1000, elo: d.elo || null });
    } else if (d.type === 'stop') {
      pending = null;
      if (current) send('stop');
    }
  });

  // Arranque del protocolo UCI
  send('uci');
})();
