/**
 * SVG renderer: executes a Scene into an SVG string. A pure function — no DOM, no canvas, no browser.
 *
 * It exists to prove the layering: the same scene the Canvas renderer draws in a browser is rendered here
 * in plain Node (snapshots for docs and tests, server-side images, e-mails). It is also the template for a
 * port: a Flutter CustomPainter needs exactly these five cases.
 *
 * The one thing a string renderer cannot do is measure text, so the box behind a label is sized from the
 * character count. That is an approximation by design; the Canvas renderer measures for real.
 */
import type { Scene } from '../core/scene.ts';

export interface SvgRenderOptions {
  /** CSS font-family for all text. */
  fontFamily?: string;
  /** Fill painted under the scene ('' = transparent). Scenes usually paint their own background. */
  background?: string;
  /** Average glyph width as a fraction of the font size, used to size label backgrounds. Default 0.58. */
  charWidth?: number;
  /** Prefix for clip-path ids, so several SVGs can live in one HTML document. Default 'pc'. */
  idPrefix?: string;
}

const DEFAULT_FONT = 'ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif';

/** Render one scene, or several stacked in order (e.g. main scene + overlay), into a standalone SVG document. */
export function renderSceneToSVG(scene: Scene | readonly Scene[], options: SvgRenderOptions = {}): string {
  const scenes = Array.isArray(scene) ? (scene as readonly Scene[]) : [scene as Scene];
  const width = Math.max(0, ...scenes.map((s) => s.width));
  const height = Math.max(0, ...scenes.map((s) => s.height));
  const font = options.fontFamily ?? DEFAULT_FONT;
  const charWidth = options.charWidth ?? 0.58;
  const idPrefix = options.idPrefix ?? 'pc';
  const out: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n(width)}" height="${n(height)}" viewBox="0 0 ${n(width)} ${n(height)}" font-family="${esc(font)}">`,
  ];
  if (options.background) out.push(`<rect width="${n(width)}" height="${n(height)}" fill="${esc(options.background)}"/>`);
  let clipId = 0;

  for (const s of scenes) {
    let depth = 0;
    for (const cmd of s.commands) {
      switch (cmd.type) {
        case 'rects': {
          if (!cmd.count) break;
          // One path per batch: a frame with thousands of candles stays a handful of elements.
          const d = cmd.data;
          let path = '';
          for (let i = 0, end = cmd.count * 4; i < end; i += 4) {
            if (!(d[i + 2] > 0) || !(d[i + 3] > 0)) continue;
            path += `M${n(d[i])} ${n(d[i + 1])}h${n(d[i + 2])}v${n(d[i + 3])}h${n(-d[i + 2])}z`;
          }
          if (path) out.push(`<path fill="${esc(cmd.color)}" d="${path}"/>`);
          break;
        }
        case 'lines': {
          if (!cmd.count) break;
          // Same crispness rule as the Canvas renderer: an odd-width axis-aligned line sits on a half pixel.
          const off = Math.round(cmd.width) % 2 === 1 ? 0.5 : 0;
          const d = cmd.data;
          let path = '';
          for (let i = 0, end = cmd.count * 4; i < end; i += 4) {
            const ox = d[i] === d[i + 2] ? off : 0;
            const oy = d[i + 1] === d[i + 3] ? off : 0;
            path += `M${n(d[i] + ox)} ${n(d[i + 1] + oy)}L${n(d[i + 2] + ox)} ${n(d[i + 3] + oy)}`;
          }
          const dash = cmd.dash > 0 ? ` stroke-dasharray="${n(cmd.dash)} ${n(cmd.dash)}"` : '';
          out.push(`<path fill="none" stroke="${esc(cmd.color)}" stroke-width="${n(cmd.width)}"${dash} d="${path}"/>`);
          break;
        }
        case 'text': {
          if (!cmd.text) break;
          if (cmd.background) {
            const w = cmd.text.length * cmd.size * (cmd.bold ? charWidth * 1.06 : charWidth);
            const h = cmd.size;
            const left = cmd.align === 'left' ? cmd.x : cmd.align === 'center' ? cmd.x - w / 2 : cmd.x - w;
            const top = cmd.baseline === 'top' ? cmd.y : cmd.baseline === 'middle' ? cmd.y - h / 2 : cmd.y - h;
            out.push(
              `<rect x="${n(Math.round(left - cmd.padX))}" y="${n(Math.round(top - cmd.padY))}" width="${n(Math.round(w + cmd.padX * 2))}" height="${n(Math.round(h + cmd.padY * 2))}" fill="${esc(cmd.background)}"/>`,
            );
          }
          // Baselines as explicit offsets instead of `dominant-baseline`, which SVG rasterisers support unevenly.
          const dy = cmd.baseline === 'top' ? cmd.size * 0.8 : cmd.baseline === 'middle' ? cmd.size * 0.35 : -cmd.size * 0.15;
          const anchor = cmd.align === 'left' ? '' : ` text-anchor="${cmd.align === 'center' ? 'middle' : 'end'}"`;
          const weight = cmd.bold ? ' font-weight="600"' : '';
          out.push(`<text x="${n(cmd.x)}" y="${n(cmd.y + dy)}" font-size="${n(cmd.size)}"${weight}${anchor} fill="${esc(cmd.color)}">${esc(cmd.text)}</text>`);
          break;
        }
        case 'clip': {
          const id = `${idPrefix}-clip-${++clipId}`;
          out.push(`<clipPath id="${esc(id)}"><rect x="${n(cmd.x)}" y="${n(cmd.y)}" width="${n(Math.max(0, cmd.w))}" height="${n(Math.max(0, cmd.h))}"/></clipPath>`);
          out.push(`<g clip-path="url(#${esc(id)})">`);
          depth++;
          break;
        }
        case 'polygon': {
          if (cmd.count < 3) break;
          const p = cmd.points;
          let path = `M${n(p[0])} ${n(p[1])}`;
          for (let i = 2, end = cmd.count * 2; i < end; i += 2) path += `L${n(p[i])} ${n(p[i + 1])}`;
          out.push(`<path fill="${esc(cmd.color)}" d="${path}z"/>`);
          break;
        }
        case 'unclip': {
          if (depth > 0) { out.push('</g>'); depth--; }
          break;
        }
      }
    }
    while (depth-- > 0) out.push('</g>'); // a scene that forgot to unclip must still produce valid markup
  }
  out.push('</svg>');
  return out.join('\n');
}

/** Compact number: at most 2 decimals, no trailing zeros, never NaN/Infinity in the markup. */
function n(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const r = Math.round(value * 100) / 100;
  return Object.is(r, -0) ? '0' : String(r);
}

/** Escape text and attribute values; drop characters that are illegal in XML 1.0. */
function esc(text: string): string {
  return String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
