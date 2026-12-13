/**
 * A counting fake of the few browser APIs the chart host touches. No jsdom: the point is not to emulate
 * a browser but to COUNT every resource the chart acquires, so a test can assert that destroy() returns all of them.
 */
type Listener = { type: string; fn: (e: unknown) => void };

export class FakeTarget {
  listeners: Listener[] = [];
  added = 0;
  addEventListener(type: string, fn: (e: unknown) => void, options?: { signal?: AbortSignal } | boolean): void {
    const entry = { type, fn };
    this.listeners.push(entry);
    this.added++;
    const signal = typeof options === 'object' ? options?.signal : undefined;
    // Same semantics as the DOM: aborting the signal removes the listener.
    signal?.addEventListener('abort', () => this.removeEntry(entry), { once: true });
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const entry = this.listeners.find((l) => l.type === type && l.fn === fn);
    if (entry) this.removeEntry(entry);
  }
  private removeEntry(entry: Listener): void {
    const i = this.listeners.indexOf(entry);
    if (i >= 0) this.listeners.splice(i, 1);
  }
  dispatch(type: string, event: Record<string, unknown> = {}): void {
    const e = { type, timeStamp: 0, preventDefault() {}, ...event };
    for (const l of [...this.listeners]) if (l.type === type) l.fn(e);
  }
}

export class FakeElement extends FakeTarget {
  style: Record<string, string> = {};
  children: FakeElement[] = [];
  parent: FakeElement | null = null;
  attributes: Record<string, string> = {};
  tabIndex = -1;
  width = 300;
  height = 150;
  rect = { left: 0, top: 0, width: 800, height: 400 };
  contexts = 0;
  readonly tag: string;
  constructor(tag: string) { super(); this.tag = tag; }
  appendChild(child: FakeElement): FakeElement { child.parent = this; this.children.push(child); return child; }
  remove(): void {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  setAttribute(name: string, value: string): void { this.attributes[name] = value; }
  getBoundingClientRect() { return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }; }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
  getContext(kind: string): unknown {
    if (kind !== '2d') return null;
    this.contexts++;
    // Any method is a no-op, any property can be set; measureText returns a plausible width.
    return new Proxy({} as Record<string, unknown>, {
      get: (target, prop) => {
        if (prop === 'measureText') return (text: string) => ({ width: String(text).length * 6 });
        if (prop in target) return target[prop as string];
        return () => undefined;
      },
      set: (target, prop, value) => { target[prop as string] = value; return true; },
    });
  }
  /** Every element in this subtree, including itself. */
  all(): FakeElement[] { return [this, ...this.children.flatMap((c) => c.all())]; }
}

export interface FakeEnv {
  container: FakeElement;
  window: FakeTarget & { devicePixelRatio: number };
  /** Elements created through document.createElement, in order. */
  created: FakeElement[];
  frames: Map<number, () => void>;
  framesRequested: number;
  framesCancelled: number;
  observers: Set<{ targets: Set<FakeElement>; callback: () => void }>;
  observersCreated: number;
  /** Run pending animation frames (like the browser would before the next paint). */
  flushFrames(): number;
  /** Listeners still registered anywhere: on created elements, the container, window and document. */
  activeListeners(): number;
  activeObservers(): number;
  uninstall(): void;
}

const GLOBALS = ['document', 'window', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame'] as const;

export function installFakeDom(options: { resizeObserver?: boolean } = {}): FakeEnv {
  const g = globalThis as Record<string, unknown>;
  const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(g, name)] as const);
  const windowTarget = Object.assign(new FakeTarget(), { devicePixelRatio: 2 });
  const documentTarget = Object.assign(new FakeTarget(), {
    createElement: (tag: string) => { const el = new FakeElement(tag); env.created.push(el); return el; },
  });
  let nextFrame = 1;

  const env: FakeEnv = {
    container: new FakeElement('div'),
    window: windowTarget,
    created: [],
    frames: new Map(),
    framesRequested: 0,
    framesCancelled: 0,
    observers: new Set(),
    observersCreated: 0,
    flushFrames() {
      const due = [...env.frames.values()];
      env.frames.clear();
      for (const cb of due) cb();
      return due.length;
    },
    activeListeners: () =>
      [...env.created, env.container].reduce((n, el) => n + el.listeners.length, 0) + windowTarget.listeners.length + documentTarget.listeners.length,
    activeObservers: () => [...env.observers].filter((o) => o.targets.size > 0).length,
    uninstall() {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(g, name, descriptor);
        else delete g[name];
      }
    },
  };

  class FakeResizeObserver {
    private readonly entry: { targets: Set<FakeElement>; callback: () => void };
    constructor(callback: () => void) {
      this.entry = { targets: new Set(), callback };
      env.observers.add(this.entry);
      env.observersCreated++;
    }
    observe(el: FakeElement): void { this.entry.targets.add(el); }
    unobserve(el: FakeElement): void { this.entry.targets.delete(el); }
    disconnect(): void { this.entry.targets.clear(); }
  }

  const define = (name: string, value: unknown) => Object.defineProperty(g, name, { value, configurable: true, writable: true });
  define('document', documentTarget);
  define('window', windowTarget);
  define('ResizeObserver', options.resizeObserver === false ? undefined : FakeResizeObserver);
  define('requestAnimationFrame', (cb: () => void) => { const id = nextFrame++; env.frames.set(id, cb); env.framesRequested++; return id; });
  define('cancelAnimationFrame', (id: number) => { if (env.frames.delete(id)) env.framesCancelled++; });
  return env;
}
