/** Colours and metrics. Plain data, so a host can theme the chart without touching the renderer. */
export interface Theme {
  background: string;
  grid: string;
  axisLine: string;
  text: string;
  textMuted: string;
  up: string;
  down: string;
  crosshair: string;
  labelBackground: string;
  labelText: string;
  /** Missing-interval markers and "stale/degraded" hints. */
  warning: string;
  /** Tint for bars built locally from ticks (not yet confirmed by history). */
  provisional: string;
  /** Time-at-price profile: bars outside / inside the value area, and the point-of-control line. */
  profile: string;
  profileValue: string;
  poc: string;
  /** Heat layer cells; the renderer gets four alpha steps derived from these RGB triplets. */
  heatUp: string;
  heatDown: string;
  heatNeutral: string;
  /** Line / area series. */
  line: string;
  areaFill: string;
  fontSize: number;
}

export const DARK_THEME: Theme = {
  background: '#0e1116',
  grid: '#1b212b',
  axisLine: '#2a313c',
  text: '#c9d1d9',
  textMuted: '#7d8590',
  up: '#26a69a',
  down: '#ef5350',
  crosshair: '#6e7681',
  labelBackground: '#30363d',
  labelText: '#f0f6fc',
  warning: '#d29922',
  provisional: '#58a6ff',
  profile: 'rgba(88,166,255,0.13)',
  profileValue: 'rgba(88,166,255,0.27)',
  poc: '#d29922',
  heatUp: '38,166,154',
  heatDown: '239,83,80',
  heatNeutral: '210,153,34',
  line: '#58a6ff',
  areaFill: 'rgba(88,166,255,0.14)',
  fontSize: 11,
};

export const LIGHT_THEME: Theme = {
  background: '#ffffff',
  grid: '#eef0f3',
  axisLine: '#d0d7de',
  text: '#1f2328',
  textMuted: '#656d76',
  up: '#1a9d8f',
  down: '#e0433f',
  crosshair: '#8c959f',
  labelBackground: '#24292f',
  labelText: '#ffffff',
  warning: '#9a6700',
  provisional: '#0969da',
  profile: 'rgba(9,105,218,0.10)',
  profileValue: 'rgba(9,105,218,0.22)',
  poc: '#9a6700',
  heatUp: '26,157,143',
  heatDown: '224,67,63',
  heatNeutral: '154,103,0',
  line: '#0969da',
  areaFill: 'rgba(9,105,218,0.12)',
  fontSize: 11,
};
