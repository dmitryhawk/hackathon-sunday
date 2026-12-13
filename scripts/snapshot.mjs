// Renders docs/snapshot.svg in plain Node — no browser, no canvas, no DOM.
// ChartModel (core) + MockFeed (deterministic data) → Scene → SVG renderer. Run: npm run snapshot
import { mkdir, writeFile } from 'node:fs/promises';
import { ChartModel } from '../src/core/chart-model.ts';
import { createMockFeed } from '../src/feed/mock.ts';
import { renderSceneToSVG } from '../src/render/svg-renderer.ts';

const WIDTH = 1200, HEIGHT = 600, BARS = 300;
const NOW = Date.UTC(2026, 11, 13, 9, 0, 30); // fixed clock + fixed seed → the file is reproducible

const feed = createMockFeed({ seed: 7, now: () => NOW, autoStart: false });
const bars = await feed.history({ symbol: 'BTC/USD', timeframe: '5m', limit: BARS });
const { events } = await feed.liquidations('BTC/USD', bars[0].time);
feed.destroy();

const model = new ChartModel({ timeframe: '5m', title: 'BTC/USD · synthetic data, rendered in Node without a browser' });
model.setSize(WIDTH, HEIGHT, 1);
model.setData(bars, { timeframe: '5m' });
model.setProfile(true);
model.setHeat(events.map((e) => ({ time: e.time, price: e.price, value: e.size, side: e.side === 'long' ? 'down' : 'up' })), { label: 'Liquidations · mock', unit: ' BTC' });

model.setIndicators([{ type: 'ema', period: 20 }, { type: 'rsi', period: 14 }]); // an overlay and a pane with its own scale

// Markers on the lowest and the highest close of the last 120 bars: anchored to time, drawn by the same scene.
const recent = bars.slice(-120);
const lowest = recent.reduce((a, b) => (b.close < a.close ? b : a));
const highest = recent.reduce((a, b) => (b.close > a.close ? b : a));
model.setMarkers([
  { time: lowest.time, position: 'below', shape: 'arrowUp', text: 'Low' },
  { time: highest.time, position: 'above', shape: 'arrowDown', text: 'High' },
]);

// Same loop as the browser host: building the scene may widen the price axis and ask for another pass.
let main = model.buildMainScene();
for (let pass = 0; pass < 3 && model.mainDirty; pass++) main = model.buildMainScene();
const overlay = model.buildOverlayScene();

const svg = renderSceneToSVG([main, overlay]);
await mkdir(new URL('../docs/', import.meta.url), { recursive: true });
await writeFile(new URL('../docs/snapshot.svg', import.meta.url), svg + '\n');
console.log(`docs/snapshot.svg: ${WIDTH}×${HEIGHT}, ${bars.length} bars, ${events.length} heat points, ${model.getMarkers().length} markers, ${main.commands.length + overlay.commands.length} draw commands, ${(svg.length / 1024).toFixed(1)} kB`);
