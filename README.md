# Pulse Chart

A lean real-time charting library written from scratch for the Twelve Data hackathon.
No charting dependencies, no framework: a DOM-free core, a Canvas renderer and a thin browser host.

## Layout

| Path | What | DOM? |
|---|---|---|
| `src/core/` | bar store, update rules, time/price scales, viewport state, scene building | no (compiled without the DOM lib) |
| `src/render/` | executes scene primitives on Canvas2D | yes |
| `src/host/` | pointer/touch/wheel input, resize, frame loop, `destroy()` | yes |
| `src/feed/` | data adapters (Twelve Data via proxy, mock, chaos) — the chart does not depend on them | — |
| `server/` | tiny proxy that keeps the API key off the client | — |
| `demo/` | demo page and test harness | — |

## Develop

```bash
npm install
npm run dev        # http://localhost:5173
npm run typecheck
npm test
npm run build      # dist/pulse-chart.{esm,iife,min}.js
```
