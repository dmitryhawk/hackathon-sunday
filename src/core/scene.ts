/**
 * Scene — the boundary between "what to draw" (core) and "how to draw it" (a renderer).
 *
 * The core never touches a canvas. It emits a flat list of batched primitives in CSS pixels;
 * a renderer executes them. The Canvas2D renderer is ~130 lines, and a Flutter CustomPainter
 * (or an SVG/string renderer for headless snapshots) needs only the same handful of cases.
 *
 * Batches are flat Float32Arrays reused between frames: a frame with 2000 candles allocates nothing.
 */

export type TextAlign = 'left' | 'center' | 'right';
export type TextBaseline = 'top' | 'middle' | 'bottom';

export interface RectsCommand {
  type: 'rects';
  color: string;
  /** x, y, w, h per rect */
  data: Float32Array;
  count: number;
}

export interface LinesCommand {
  type: 'lines';
  color: string;
  width: number;
  /** Dash length in px; 0 = solid. */
  dash: number;
  /** x1, y1, x2, y2 per segment */
  data: Float32Array;
  count: number;
}

export interface TextCommand {
  type: 'text';
  text: string;
  x: number;
  y: number;
  color: string;
  size: number;
  bold: boolean;
  align: TextAlign;
  baseline: TextBaseline;
  /** Optional filled box behind the text ('' = none). The renderer measures the text, the core cannot. */
  background: string;
  padX: number;
  padY: number;
}

export interface ClipCommand {
  type: 'clip';
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface UnclipCommand {
  type: 'unclip';
}

/** A filled closed shape: area under a line series, marker arrows and circles. */
export interface PolygonCommand {
  type: 'polygon';
  color: string;
  /** x, y per vertex */
  points: Float32Array;
  /** number of vertices */
  count: number;
}

export type Command = RectsCommand | LinesCommand | TextCommand | PolygonCommand | ClipCommand | UnclipCommand;

export interface Scene {
  width: number;
  height: number;
  commands: Command[];
}

/** A growable batch of 4-float records (rects or line segments). */
export class Batch {
  data: Float32Array;
  count = 0;

  constructor(capacity = 256) {
    this.data = new Float32Array(capacity * 4);
  }

  push(a: number, b: number, c: number, d: number): void {
    const at = this.count * 4;
    if (at + 4 > this.data.length) {
      const next = new Float32Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    this.data[at] = a;
    this.data[at + 1] = b;
    this.data[at + 2] = c;
    this.data[at + 3] = d;
    this.count++;
  }
}

/** Builds a Scene while recycling batch buffers from the previous frame. */
export class SceneBuilder {
  private pool: Batch[] = [];
  private used = 0;
  private open: { command: RectsCommand | LinesCommand; batch: Batch }[] = [];
  private scene: Scene = { width: 0, height: 0, commands: [] };

  begin(width: number, height: number): void {
    this.used = 0;
    this.open.length = 0;
    this.scene = { width, height, commands: [] };
  }

  /** Start a batch of filled rectangles. Draw order = order of `rects()`/`lines()`/`text()` calls. */
  rects(color: string): Batch {
    const batch = this.take();
    const command: RectsCommand = { type: 'rects', color, data: batch.data, count: 0 };
    this.scene.commands.push(command);
    this.open.push({ command, batch });
    return batch;
  }

  lines(color: string, width = 1, dash = 0): Batch {
    const batch = this.take();
    const command: LinesCommand = { type: 'lines', color, width, dash, data: batch.data, count: 0 };
    this.scene.commands.push(command);
    this.open.push({ command, batch });
    return batch;
  }

  text(
    text: string,
    x: number,
    y: number,
    color: string,
    options: Partial<Pick<TextCommand, 'size' | 'bold' | 'align' | 'baseline' | 'background' | 'padX' | 'padY'>> = {},
  ): void {
    this.scene.commands.push({
      type: 'text',
      text,
      x,
      y,
      color,
      size: options.size ?? 11,
      bold: options.bold ?? false,
      align: options.align ?? 'left',
      baseline: options.baseline ?? 'middle',
      background: options.background ?? '',
      padX: options.padX ?? 0,
      padY: options.padY ?? 0,
    });
  }

  /** A filled polygon. The caller owns `points` (x, y pairs); `count` is the number of vertices. */
  polygon(color: string, points: Float32Array, count: number): void {
    if (count >= 3) this.scene.commands.push({ type: 'polygon', color, points, count });
  }

  clip(x: number, y: number, w: number, h: number): void {
    this.scene.commands.push({ type: 'clip', x, y, w, h });
  }

  unclip(): void {
    this.scene.commands.push({ type: 'unclip' });
  }

  /** Finalise: batches may have been reallocated while growing, so sync data/count into the commands. */
  end(): Scene {
    for (const { command, batch } of this.open) {
      command.data = batch.data;
      command.count = batch.count;
    }
    this.open.length = 0;
    return this.scene;
  }

  private take(): Batch {
    let batch = this.pool[this.used];
    if (!batch) {
      batch = new Batch();
      this.pool[this.used] = batch;
    }
    batch.count = 0;
    this.used++;
    return batch;
  }
}
