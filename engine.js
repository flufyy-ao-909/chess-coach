/* Motor Stockfish en un iframe de la extension.
   Recibe ordenes por postMessage y devuelve el resultado al content script. */
(function () {
  'use strict';

  function emit(msg) {
    msg.source = 'fbchess-engine';
    parent.postMessage(msg, '*');
  }

  var worker;
  try {
    worker = new Worker('stockfish.wasm.js');
  } catch (err) {
    emit({ type: 'error', message: 'No se pudo cargar el motor: ' + (err && err.message ? err.message : err) });
    return;
  }

  var ready = false;
  var current = null; // busqueda en curso: {id, fen, depth, multipv, lines}
  var pending = null; // ultima busqueda pedida mientras otra termina

  worker.onerror = function (e) {
    emit({ type: 'error', message: 'Error del motor: ' + (e.message || 'desconocido') });
  };

  worker.onmessage = function (e) {
    handleLine(String(e.data));
  };

  function send(cmd) {
    worker.postMessage(cmd);
  }

  function handleLine(line) {
    if (line === 'uciok') {
      send('isready');
      return;
    }
    if (line === 'readyok') {
      if (!ready) {
        ready = true;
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
        var lines = [];
        Object.keys(done.lines).forEach(function (k) {
          lines.push(done.lines[k]);
        });
        lines.sort(function (a, b) { return a.multipv - b.multipv; });
        emit({
          type: 'result',
          id: done.id,
          bestmove: line.split(/\s+/)[1] || '',
          lines: lines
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
  }

  function start(req) {
    current = { id: req.id, fen: req.fen, depth: req.depth, multipv: req.multipv, lines: {} };
    send('setoption name MultiPV value ' + req.multipv);
    send('position fen ' + req.fen);
    send('go depth ' + req.depth);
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
    if (!d || d.source !== 'fbchess-ui') return;
    if (d.type === 'analyze') {
      analyze({ id: d.id, fen: d.fen, depth: d.depth || 12, multipv: d.multipv || 3 });
    } else if (d.type === 'stop') {
      pending = null;
      if (current) send('stop');
    }
  });

  // Arranque del protocolo UCI
  send('uci');
})();
