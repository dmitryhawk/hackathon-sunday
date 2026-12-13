// Dev server: rebuilds demo/dist on change and serves demo/ on http://localhost:5173
import { context } from 'esbuild';

const ctx = await context({
  entryPoints: ['demo/main.ts'], bundle: true, target: 'es2020', format: 'esm', sourcemap: true,
  outdir: 'demo/dist', logLevel: 'info',
});
await ctx.watch();
const { port } = await ctx.serve({ servedir: 'demo', port: Number(process.env.PORT) || 5173 });
console.log(`demo: http://localhost:${port}`);
