// ==UserScript==
// @name         Chess Coach iOS
// @namespace    https://github.com/flufyy-ao-909/chess-coach
// @version      1.6.3
// @description  Mejor y segundo mejor movimiento en Chess.com con Stockfish (Safari en iOS, app Userscripts).
// @match        https://www.chess.com/*
// @run-at       document-idle
// @grant        none
// @require      https://cdn.jsdelivr.net/gh/flufyy-ao-909/chess-coach@main/ios/chrome-shim.js
// @require      https://cdn.jsdelivr.net/gh/flufyy-ao-909/chess-coach@main/content.js
// @downloadURL  https://raw.githubusercontent.com/flufyy-ao-909/chess-coach/main/ios/chess-coach.user.js
// @updateURL    https://raw.githubusercontent.com/flufyy-ao-909/chess-coach/main/ios/chess-coach.user.js
// ==/UserScript==

/* Este archivo solo aporta la cabecera de Userscripts. La logica es la misma
   que la extension y se carga con @require:
     - ios/chrome-shim.js define chrome.runtime.getURL() y apunta a jsDelivr.
     - content.js lee el tablero, muestra el panel y dibuja las flechas.
   El motor (engine.html, engine.js, stockfish.js y stockfish.wasm) se sirve
   desde jsDelivr, porque un userscript no puede leer archivos de la extension. */
