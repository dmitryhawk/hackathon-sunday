// Builds the library into dist/: one ESM file and one IIFE file (window.PulseChart) for plain <script> use.
import { build } from 'esbuild';

const common = { entryPoints: ['src/index.ts'], bundle: true, target: 'es2020', sourcemap: true, logLevel: 'info' };
await build({ ...common, format: 'esm', outfile: 'dist/pulse-chart.esm.js' });
await build({ ...common, format: 'iife', globalName: 'PulseChart', outfile: 'dist/pulse-chart.iife.js' });
await build({ ...common, format: 'iife', globalName: 'PulseChart', minify: true, sourcemap: false, outfile: 'dist/pulse-chart.min.js' });
await build({ entryPoints: ['demo/main.ts'], bundle: true, target: 'es2020', format: 'esm', sourcemap: true, outfile: 'demo/dist/main.js', logLevel: 'info' });
await build({ entryPoints: ['demo/harness.ts'], bundle: true, target: 'es2020', format: 'esm', sourcemap: true, outfile: 'demo/dist/harness.js', logLevel: 'info' });
