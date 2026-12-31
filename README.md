# chess-coach

Extensión para Chrome y Edge que muestra el mejor movimiento y el segundo mejor en Chess.com, con Stockfish dentro del navegador (sin servidores externos). También hay una versión para Safari en iOS con la app Userscripts (ver [iOS](#ios-safari-con-la-app-userscripts)).

![Icono](icons/icon128.png)

## Qué hace

- **Dos flechas sobre el tablero:** verde para el mejor movimiento y roja para el segundo mejor.
- **Panel flotante** con el mejor movimiento, el segundo y el tercero, su evaluación y la profundidad alcanzada. Se puede arrastrar, ocultar y pausar.
- **Modo Agresivo:** cuando hay varias jugadas casi iguales de buenas, elige la más agresiva (capturas, coronaciones, enroques, peones que avanzan hacia el rey rival y piezas cerca del rey rival). Con **Preciso** se usa siempre la mejor jugada del motor.
- **Resultados al instante:** el panel muestra el movimiento en cuanto hay una primera lectura y lo mejora mientras el motor profundiza, sin esperar al final del análisis.
- **Barra de evaluación** y detección automática del turno y de la orientación del tablero (blancas o negras abajo).
- **Tres niveles de fuerza por tiempo:** Rápido (0,5 s), Normal (1 s) y Fuerte (2 s). El motor usa solo el límite de tiempo, sin corte por profundidad.

## Instalación

1. Descarga el zip de la última versión en [Releases](../../releases) y descomprímelo.
2. Abre `chrome://extensions` (o `edge://extensions`) y activa el **modo desarrollador**.
3. Pulsa **Cargar descomprimida** y elige la carpeta descomprimida.
4. Entra en Chess.com. El panel aparece arriba a la derecha.

## Uso

| Control | Qué hace |
| --- | --- |
| `❚❚` / `▶` | Pausar o reanudar el análisis |
| `–` | Ocultar o mostrar el panel |
| Arrastrar la cabecera | Mover el panel |
| Estilo | Agresivo (por defecto) o Preciso |
| Fuerza | Rápido, Normal o Fuerte |

## Cómo funciona

- Un script de contenido lee la posición del DOM de Chess.com (piezas, casillas, lista de movimientos) y construye el FEN: colocación, turno, derechos de enroque y captura al paso.
- El motor corre en un `Worker` dentro de un iframe de la extensión (`engine.html` + `engine.js`), porque los scripts de contenido no pueden crear workers de `chrome-extension://`.
- El protocolo es UCI. Se piden 3 líneas (`MultiPV 3`) y el motor envía resultados parciales cada 25 ms, además del resultado final.
- En modo Agresivo, las líneas a menos de 45 centipeones de la mejor reciben un bonus táctica y se ordenan de nuevo.
- Las flechas se dibujan en un SVG fijo sobre el tablero, calculando el centro de cada casilla a partir de la posición real de las 64 casillas.

## Estructura

```
manifest.json    Configuración de la extensión (MV3)
content.js       Lectura del tablero, panel, flechas y lógica del análisis
engine.html      Página mínima que carga el motor en el iframe oculto
engine.js        Puente UCI con Stockfish (resultados parciales y finales)
stockfish.wasm.js, stockfish.wasm   Stockfish 10 compilado a WebAssembly
ios/             Versión para iOS: userscript de Userscripts y su puente
icons/           Iconos de la extensión (16, 32, 48 y 128 px)
```

## iOS (Safari con la app Userscripts)

La extensión de Chrome/Edge no se puede instalar en iOS. Para Safari hay un userscript que reutiliza `content.js` tal cual.

1. Instala la app **Userscripts** en el iPhone o iPad y activa su extensión en Ajustes de Safari (con permiso para `chess.com`).
2. Copia el contenido de [`ios/chess-coach.user.js`](ios/chess-coach.user.js) y pégalo en un script nuevo de la app.
3. Abre `https://www.chess.com` en Safari. El panel aparece arriba a la derecha.

Cómo funciona: el userscript carga `ios/chrome-shim.js` y `content.js` desde jsDelivr con `@require`. El puente define `chrome.runtime.getURL()` y lo apunta a jsDelivr, que también sirve `engine.html`, `engine.js`, `stockfish.js` y `stockfish.wasm` desde este repositorio. Hace falta conexión a internet para cargar el motor.

Limitaciones en iOS:

- Está pensado para la web móvil de Chess.com; si cambia el diseño, habrá que ajustar los selectores.
- Safari tiene límites de memoria más estrictos. Si el motor tarda o falla, usa la fuerza Rápido.

## Limitaciones

- Depende de la estructura del DOM de Chess.com. Si Chess.com cambia sus clases o selectores, habrá que ajustar `content.js`.
- Los derechos de enroque se deducen de la posición (rey y torre en su casilla inicial), no del historial de la partida.
- La evaluación y el orden de las jugadas son orientativos; el motor es Stockfish 10 en WebAssembly.

## Créditos y licencia

- Motor: [Stockfish](https://stockfishchess.org/) 10 en WebAssembly, vía [`stockfish.js`](https://www.npmjs.com/package/stockfish.js) 10.0.2 (GPLv3).
- Este proyecto se publica bajo la licencia [GPL-3.0](LICENSE) por incluir Stockfish.
