// chart.replay.setFineBars: the host starts a replay at once and receives the detail later.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChart } from '../../src/index.ts';
import type { Bar, ReplayState } from '../../src/index.ts';
import { installFakeDom } from './fake-dom.ts';

const T0 = 1_800_000_000 - (1_800_000_000 % 86400);
const minute = (i: number): Bar => ({ time: T0 + i * 60, open: 100 + (i % 9), high: 103 + (i % 9), low: 98 + (i % 9), close: 101 + ((i * 7) % 9) });
const minutes = Array.from({ length: 600 }, (_, i) => minute(i));
const hourly: Bar[] = [];
for (const m of minutes) {
  const t = Math.floor(m.time / 3600) * 3600;
  const last = hourly.at(-1);
  if (last && last.time === t) { last.high = Math.max(last.high, m.high); last.low = Math.min(last.low, m.low); last.close = m.close; }
  else hourly.push({ ...m, time: t });
}

test('replay.setFineBars: outside a replay it does nothing; inside it switches the state to fine and candles form from it', () => {
  const env = installFakeDom();
  try {
    const chart = createChart(env.container as unknown as HTMLElement, { timeframe: '1h' });
    chart.setData(hourly, { timeframe: '1h' });
    env.flushFrames();
    const states: (ReplayState | null)[] = [];
    chart.on('replay', (s) => states.push(s));

    chart.replay.setFineBars(minutes);
    assert.equal(states.length, 0, 'no replay: no event, no effect');
    assert.equal(chart.replay.getState(), null);

    chart.replay.start(T0 + 4 * 3600); // starts immediately, no detail yet
    assert.equal(chart.replay.getState()!.fine, false);
    chart.replay.step();
    assert.equal(chart.model.data.size, 5, 'a whole bar per step while the detail is on its way');
    const shown = chart.model.data.bar(4);

    chart.replay.setFineBars(minutes, 60); // the background request came back
    assert.equal(chart.replay.getState()!.fine, true);
    assert.equal(states.at(-1)!.fine, true, 'the UI is told');
    assert.deepEqual(chart.model.data.bar(4), shown, 'what was revealed did not change');
    assert.equal(chart.model.data.size, 5, 'and nothing new appeared by itself');
    assert.equal(env.frames.size, 1, 'a frame is requested so the transport can update');

    chart.replay.step();
    assert.equal(chart.model.data.size, 6);
    assert.equal(chart.model.data.close(5), minutes[300].close, 'the next candle starts from its first minute');
    chart.replay.step(59);
    assert.deepEqual(chart.model.data.bar(5), chart.model.store.bar(5), 'and ends as the authoritative bar');

    chart.replay.setFineBars(minutes, 3600); // not finer than the chart: back to whole bars, and the state says so
    assert.equal(chart.replay.getState()!.fine, false);
    chart.replay.stop();
    chart.replay.setFineBars(minutes);
    assert.equal(chart.replay.getState(), null);

    chart.replay.start(T0 + 4 * 3600);
    chart.destroy();
    const n = states.length;
    chart.replay.setFineBars(minutes);
    assert.equal(states.length, n, 'inert after destroy');
    assert.equal(env.activeListeners(), 0);
  } finally {
    env.uninstall();
  }
});
