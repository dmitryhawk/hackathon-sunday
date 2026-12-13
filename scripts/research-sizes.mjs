// Second pass for §2.4. The first pass took whichever file package.json declares, which turned out NOT to be
// comparable: for uplot it is an un-minified CommonJS build, for highcharts it is the core without the Stock
// module, for amcharts5 it is an ES module index that imports the rest. Here every package is measured by the
// minified browser build its documentation tells users to load. Deviation from the protocol, recorded in research.md.
import { writeFile, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
const FILES = [
  ['lightweight-charts', 'dist/lightweight-charts.standalone.production.js', 'standalone production build'],
  ['uplot', 'dist/uPlot.iife.min.js', 'minified IIFE build'],
  ['echarts', 'dist/echarts.min.js', 'full minified build (all chart types)'],
  ['highcharts', 'highstock.js', 'Highcharts Stock bundle (core + stock)'],
  ['highcharts', 'highcharts.js', 'Highcharts core only, for reference'],
  ['@amcharts/amcharts5', 'dist/index.js', 'ES module entry (imports further chunks; NOT the whole library)'],
  ['d3', 'dist/d3.min.js', 'full minified bundle (toolkit, not a chart)'],
];
const out = [];
for (const [pkg, file, note] of FILES) {
  const meta = await (await fetch(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}/latest`)).json();
  const url = `https://unpkg.com/${pkg}@${meta.version}/${file}`;
  const res = await fetch(url);
  if (!res.ok) { out.push({ package: pkg, version: meta.version, file, note, error: res.status }); continue; }
  const buf = Buffer.from(await res.arrayBuffer());
  out.push({ package: pkg, version: meta.version, file, note, url, bytes: buf.length, gzipBytes: gzipSync(buf).length });
}
const ours = await readFile(new URL('../dist/pulse-chart.min.js', import.meta.url));
out.push({ package: 'pulse-chart (this repo)', file: 'dist/pulse-chart.min.js', note: 'candles + all features described in DECISIONS.md', bytes: ours.length, gzipBytes: gzipSync(ours).length });
await writeFile(new URL('../docs/research-data/package-sizes-minified.json', import.meta.url), JSON.stringify(out, null, 2));
for (const o of out) console.log(o.package.padEnd(26), o.file.padEnd(50), o.error ? 'ERROR ' + o.error : `${(o.bytes / 1024).toFixed(0)} kB min  ${(o.gzipBytes / 1024).toFixed(0)} kB gzip`);
