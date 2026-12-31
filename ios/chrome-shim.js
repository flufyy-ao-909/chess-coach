/* Compatibilidad para el userscript de iOS (app Userscripts).
   content.js llama a chrome.runtime.getURL() para cargar engine.html en un
   iframe. En Safari no existe chrome.runtime, asi que aqui se define y se
   apunta a jsDelivr, que sirve engine.html, engine.js, stockfish.js y
   stockfish.wasm desde este mismo repositorio. */
(function () {
  'use strict';
  var BASE = 'https://cdn.jsdelivr.net/gh/flufyy-ao-909/chess-coach@main/';
  var g = typeof window !== 'undefined' ? window : globalThis;
  var shim = {
    runtime: {
      getURL: function (path) {
        return BASE + String(path).replace(/^\/+/, '');
      }
    }
  };
  try {
    if (!g.chrome) g.chrome = {};
    g.chrome.runtime = shim.runtime;
  } catch (e) {
    try {
      Object.defineProperty(g, 'chrome', { value: shim, configurable: true });
    } catch (e2) {}
  }
})();
