import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderSceneToSVG } from '../../src/render/svg-renderer.ts';
import { SceneBuilder } from '../../src/core/scene.ts';
import { ChartModel } from '../../src/core/chart-model.ts';
import type { Bar } from '../../src/core/types.ts';

const count = (s: string, needle: string) => s.split(needle).length - 1;

test('rects and lines become one path per batch', () => {
  const b = new SceneBuilder();
  b.begin(200, 100);
  const rects = b.rects('#ff0000');
  rects.push(10, 20, 30, 40);
  rects.push(50.126, 0, 1, 1);
  rects.push(5, 5, 0, 10); // zero-width rect draws nothing
  const lines = b.lines('#00ff00', 1, 4);
  lines.push(0, 10, 200, 10); // horizontal, odd width → half-pixel offset on y
  lines.push(7, 0, 7, 100); // vertical → offset on x
  b.lines('#0000ff', 2).push(0, 0, 10, 10);
  b.rects('#000'); // empty batch → nothing
  const svg = renderSceneToSVG(b.end());
  assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" width="200" height="100" viewBox="0 0 200 100"/);
  assert.ok(svg.endsWith('</svg>'));
  assert.ok(svg.includes('<path fill="#ff0000" d="M10 20h30v40h-30zM50.13 0h1v1h-1z"/>'));
  assert.ok(svg.includes('<path fill="none" stroke="#00ff00" stroke-width="1" stroke-dasharray="4 4" d="M0 10.5L200 10.5M7.5 0L7.5 100"/>'));
  assert.ok(svg.includes('<path fill="none" stroke="#0000ff" stroke-width="2" d="M0 0L10 10"/>'));
  assert.equal(count(svg, '<path'), 3);
});

test('text: alignment, baseline, weight, background box, escaping', () => {
  const b = new SceneBuilder();
  b.begin(300, 100);
  b.text('plain', 10, 50, '#fff');
  b.text('right', 290, 50, '#fff', { align: 'right', baseline: 'top', bold: true, size: 20 });
  b.text('mid', 150, 50, '#fff', { align: 'center', baseline: 'bottom' });
  b.text('1234', 100, 40, '#000', { background: '#ff0', padX: 4, padY: 2, size: 10, align: 'left', baseline: 'top' });
  b.text('<b>&"\'\u0001x', 0, 0, 'red"onload="x');
  b.text('', 0, 0, '#fff');
  const svg = renderSceneToSVG(b.end(), { charWidth: 0.5, fontFamily: '"My Font", serif' });
  assert.ok(svg.includes('<text x="10" y="53.85" font-size="11" fill="#fff">plain</text>'));
  assert.ok(svg.includes('<text x="290" y="66" font-size="20" font-weight="600" text-anchor="end" fill="#fff">right</text>'));
  assert.ok(svg.includes('text-anchor="middle" fill="#fff">mid</text>'));
  // 4 chars × 10px × 0.5 = 20px wide, plus padding
  assert.ok(svg.includes('<rect x="96" y="38" width="28" height="14" fill="#ff0"/>'));
  assert.ok(svg.includes('&lt;b&gt;&amp;&quot;&#39;x</text>'), 'markup and control characters in text are neutralised');
  assert.ok(svg.includes('fill="red&quot;onload=&quot;x"'), 'attribute values cannot break out');
  assert.ok(svg.includes('font-family="&quot;My Font&quot;, serif"'));
  assert.equal(count(svg, '<text'), 5);
});

test('clip / unclip nest as groups; a missing unclip is closed; stray unclip is ignored', () => {
  const b = new SceneBuilder();
  b.begin(100, 100);
  b.unclip();
  b.clip(0, 0, 50, 50);
  b.rects('#111').push(0, 0, 10, 10);
  b.clip(10, 10, 20, -5);
  b.unclip();
  const svg = renderSceneToSVG(b.end(), { idPrefix: 'a', background: '#abc' });
  assert.ok(svg.includes('<rect width="100" height="100" fill="#abc"/>'));
  assert.ok(svg.includes('<clipPath id="a-clip-1"><rect x="0" y="0" width="50" height="50"/></clipPath>'));
  assert.ok(svg.includes('<g clip-path="url(#a-clip-1)">'));
  assert.ok(svg.includes('id="a-clip-2"><rect x="10" y="10" width="20" height="0"/>'));
  assert.equal(count(svg, '<g '), 2);
  assert.equal(count(svg, '</g>'), 2);
});

test('non-finite numbers never reach the markup; several scenes are stacked in order', () => {
  const b1 = new SceneBuilder(), b2 = new SceneBuilder();
  b1.begin(100, 50);
  b1.rects('#111').push(NaN, Infinity, 10, 10);
  b2.begin(80, 120);
  b2.text('top', 1, 1, '#222');
  const svg = renderSceneToSVG([b1.end(), b2.end()]);
  assert.ok(!/NaN|Infinity/.test(svg));
  assert.match(svg, /width="100" height="120"/);
  assert.ok(svg.indexOf('#111') < svg.indexOf('#222'));
});

test('a real chart scene renders headlessly: one candle path set, well-formed tags', () => {
  const bars: Bar[] = Array.from({ length: 300 }, (_, i) => {
    const open = 100 + Math.sin(i / 9) * 10, close = 100 + Math.sin((i + 1) / 9) * 10;
    return { time: 1_800_000_000 + i * 60, open, close, high: Math.max(open, close) + 1, low: Math.min(open, close) - 1 };
  });
  const model = new ChartModel({ timeframe: '1m', title: 'T<est>' });
  model.setSize(900, 400, 1);
  model.setData(bars);
  let scene = model.buildMainScene();
  for (let i = 0; i < 3 && model.mainDirty; i++) scene = model.buildMainScene();
  const svg = renderSceneToSVG([scene, model.buildOverlayScene()]);
  assert.ok(svg.length > 2000);
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
  assert.equal(count(svg, '<g '), count(svg, '</g>'));
  assert.equal(count(svg, '<text'), count(svg, '</text>'));
  assert.ok(svg.includes(model.theme.up) && svg.includes(model.theme.down));
  assert.ok(svg.includes('T&lt;est&gt;'));
  // Deterministic: the same model renders to the same string.
  assert.equal(renderSceneToSVG([model.buildMainScene(), model.buildOverlayScene()]), svg);
});
