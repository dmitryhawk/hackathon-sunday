// Collects the raw data for docs/research.md exactly as the protocol (§2.3, §2.4) prescribes.
// No hand-picking: fixed repositories, fixed sort, fixed sample size. Output: docs/research-data/*.json
import { writeFile, readFile } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';

const OUT = new URL('../docs/research-data/', import.meta.url);
const UA = { 'User-Agent': 'research-script', Accept: 'application/vnd.github+json' };
const REPOS = ['tradingview/lightweight-charts', 'leeoniya/uPlot', 'apache/echarts', 'highcharts/highcharts', 'amcharts/amcharts5', 'd3/d3'];
// package → the minified browser bundle its own package.json points to (unpkg / jsdelivr / browser field), resolved below
const PACKAGES = ['lightweight-charts', 'uplot', 'echarts', 'highcharts', '@amcharts/amcharts5', 'd3'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function issues(repo) {
  const q = encodeURIComponent(`repo:${repo} is:issue`);
  const url = `https://api.github.com/search/issues?q=${q}&sort=reactions-%2B1&order=desc&per_page=15`;
  const res = await fetch(url, { headers: UA });
  const body = await res.json();
  if (!res.ok) return { repo, url, error: `${res.status} ${body.message ?? ''}` };
  return {
    repo, url, fetchedAt: new Date().toISOString(), totalIssues: body.total_count,
    items: body.items.map((i) => ({ number: i.number, title: i.title, state: i.state, thumbsUp: i.reactions?.['+1'] ?? 0, comments: i.comments, created: i.created_at.slice(0, 10), url: i.html_url, labels: i.labels.map((l) => l.name) })),
  };
}

async function size(pkg) {
  const meta = await (await fetch(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}/latest`, { headers: { 'User-Agent': 'research-script' } })).json();
  const out = { package: pkg, version: meta.version, license: meta.license, unpackedSize: meta.dist?.unpackedSize, dependencies: Object.keys(meta.dependencies ?? {}), declaredBrowserFile: meta.unpkg ?? meta.jsdelivr ?? (typeof meta.browser === 'string' ? meta.browser : null) ?? meta.main ?? null };
  if (out.declaredBrowserFile) {
    const fileUrl = `https://unpkg.com/${pkg}@${meta.version}/${out.declaredBrowserFile.replace(/^\.\//, '')}`;
    const res = await fetch(fileUrl, { headers: { 'User-Agent': 'research-script' } });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      Object.assign(out, { measuredFile: fileUrl, bytes: buf.length, gzipBytes: gzipSync(buf).length });
    } else out.measureError = `${res.status} for ${fileUrl}`;
  }
  return out;
}

const issueData = [];
for (const repo of REPOS) { issueData.push(await issues(repo)); await sleep(7000); } // unauthenticated search API: 10 requests/minute
await writeFile(new URL('issues-top15-by-thumbs-up.json', OUT), JSON.stringify(issueData, null, 2));

const sizes = [];
for (const pkg of PACKAGES) sizes.push(await size(pkg));
try {
  const ours = await readFile(new URL('../dist/pulse-chart.min.js', import.meta.url));
  sizes.push({ package: 'pulse-chart (this repo, local build)', dependencies: [], measuredFile: 'dist/pulse-chart.min.js', bytes: ours.length, gzipBytes: gzipSync(ours).length });
} catch { /* run `npm run build` first */ }
await writeFile(new URL('package-sizes.json', OUT), JSON.stringify(sizes, null, 2));

for (const d of issueData) console.log(d.repo, d.error ?? `${d.items.length} issues, top 👍 ${d.items[0]?.thumbsUp}`);
for (const s of sizes) console.log(s.package, s.version ?? '', s.bytes ? `${(s.bytes / 1024).toFixed(0)} kB min, ${(s.gzipBytes / 1024).toFixed(0)} kB gzip` : s.measureError ?? 'not measured', `deps: ${s.dependencies.length}`);
