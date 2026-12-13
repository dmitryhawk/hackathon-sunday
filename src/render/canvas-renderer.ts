/**
 * Canvas2D renderer: executes a Scene. It holds no chart knowledge — no prices, no bars, no scales.
 * Porting the chart to another platform means re-implementing only this file.
 */
import type { Scene } from '../core/scene.ts';

export interface CanvasRendererOptions {
  fontFamily?: string;
}

const DEFAULT_FONT = 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

export class CanvasRenderer {
  readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly fontFamily: string;
  private dpr = 1;
  private clipDepth = 0;

  constructor(canvas: HTMLCanvasElement, options: CanvasRendererOptions = {}) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('pulse-chart: 2D canvas context is not available');
    this.ctx = ctx;
    this.fontFamily = options.fontFamily ?? DEFAULT_FONT;
  }

  /** Set the backing-store size for the given CSS size and device pixel ratio. */
  resize(width: number, height: number, pixelRatio: number): void {
    this.dpr = pixelRatio;
    const w = Math.max(1, Math.round(width * pixelRatio));
    const h = Math.max(1, Math.round(height * pixelRatio));
    if (this.canvas.width !== w) this.canvas.width = w;
    if (this.canvas.height !== h) this.canvas.height = h;
    this.canvas.style.width = width + 'px';
    this.canvas.style.height = height + 'px';
  }

  draw(scene: Scene, clearFirst: boolean): void {
    const ctx = this.ctx;
    const dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (clearFirst) ctx.clearRect(0, 0, scene.width, scene.height);
    this.clipDepth = 0;

    for (const cmd of scene.commands) {
      switch (cmd.type) {
        case 'rects': {
          if (!cmd.count) break;
          ctx.fillStyle = cmd.color;
          const d = cmd.data;
          for (let i = 0, n = cmd.count * 4; i < n; i += 4) ctx.fillRect(d[i], d[i + 1], d[i + 2], d[i + 3]);
          break;
        }
        case 'lines': {
          if (!cmd.count) break;
          ctx.strokeStyle = cmd.color;
          ctx.lineWidth = cmd.width;
          ctx.setLineDash(cmd.dash > 0 ? [cmd.dash, cmd.dash] : []);
          // A line of odd device width must sit on a half device pixel to stay sharp.
          const odd = Math.round(cmd.width * dpr) % 2 === 1;
          const off = odd ? 0.5 / dpr : 0;
          const d = cmd.data;
          ctx.beginPath();
          for (let i = 0, n = cmd.count * 4; i < n; i += 4) {
            const vertical = d[i] === d[i + 2];
            const horizontal = d[i + 1] === d[i + 3];
            const ox = vertical ? off : 0;
            const oy = horizontal ? off : 0;
            ctx.moveTo(d[i] + ox, d[i + 1] + oy);
            ctx.lineTo(d[i + 2] + ox, d[i + 3] + oy);
          }
          ctx.stroke();
          ctx.setLineDash([]);
          break;
        }
        case 'text': {
          if (!cmd.text) break;
          ctx.font = (cmd.bold ? '600 ' : '400 ') + cmd.size + 'px ' + this.fontFamily;
          ctx.textAlign = cmd.align;
          ctx.textBaseline = cmd.baseline;
          if (cmd.background) {
            const w = ctx.measureText(cmd.text).width;
            const h = cmd.size;
            const left = cmd.align === 'left' ? cmd.x : cmd.align === 'center' ? cmd.x - w / 2 : cmd.x - w;
            const top = cmd.baseline === 'top' ? cmd.y : cmd.baseline === 'middle' ? cmd.y - h / 2 : cmd.y - h;
            ctx.fillStyle = cmd.background;
            ctx.fillRect(
              Math.round(left - cmd.padX),
              Math.round(top - cmd.padY),
              Math.round(w + cmd.padX * 2),
              Math.round(h + cmd.padY * 2),
            );
          }
          ctx.fillStyle = cmd.color;
          ctx.fillText(cmd.text, cmd.x, cmd.y);
          break;
        }
        case 'polygon': {
          const p = cmd.points;
          ctx.fillStyle = cmd.color;
          ctx.beginPath();
          ctx.moveTo(p[0], p[1]);
          for (let i = 2, n = cmd.count * 2; i < n; i += 2) ctx.lineTo(p[i], p[i + 1]);
          ctx.closePath();
          ctx.fill();
          break;
        }
        case 'clip': {
          ctx.save();
          this.clipDepth++;
          ctx.beginPath();
          ctx.rect(cmd.x, cmd.y, cmd.w, cmd.h);
          ctx.clip();
          break;
        }
        case 'unclip': {
          if (this.clipDepth > 0) {
            ctx.restore();
            this.clipDepth--;
          }
          break;
        }
      }
    }
    while (this.clipDepth > 0) {
      ctx.restore();
      this.clipDepth--;
    }
  }
}
