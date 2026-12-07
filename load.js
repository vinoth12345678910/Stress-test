#!/usr/bin/env node
// Stress the deployed app: node load.js <url> [--seconds 30] [--concurrency 50] [--path /]
// Prints requests/second, error rate and latency percentiles. Use it while a deploy, canary or rollback is running.
const a = process.argv.slice(2);
const url = a[0]; if (!url) { console.error('Usage: node load.js <url> [--seconds 30] [--concurrency 50] [--path /]'); process.exit(1); }
const opt = (n, d) => { const i = a.indexOf(`--${n}`); return i > -1 ? a[i + 1] : d; };
const seconds = Number(opt('seconds', 30)); const conc = Number(opt('concurrency', 50)); const p = opt('path', '/');
const lat = []; let ok = 0; let bad = 0; let neterr = 0; const stop = Date.now() + seconds * 1000;
async function worker() {
  while (Date.now() < stop) {
    const t = Date.now();
    try { const r = await fetch(url.replace(/\/$/, '') + p, { signal: AbortSignal.timeout(10000) }); await r.arrayBuffer(); (r.status < 500 ? ok++ : bad++); }
    catch { neterr++; }
    lat.push(Date.now() - t);
  }
}
(async () => {
  console.log(`Load: ${conc} workers for ${seconds}s on ${url}${p}`);
  const tick = setInterval(() => process.stdout.write(`\r ok=${ok} 5xx=${bad} neterr=${neterr}   `), 1000);
  await Promise.all(Array.from({ length: conc }, worker)); clearInterval(tick);
  lat.sort((x, y) => x - y); const q = (f) => lat[Math.min(lat.length - 1, Math.floor(lat.length * f))] || 0; const total = ok + bad + neterr;
  console.log(`\nrequests=${total} rps=${(total / seconds).toFixed(0)} 5xx=${bad} (${(100 * bad / (total || 1)).toFixed(1)}%) network_errors=${neterr}`);
  console.log(`latency ms: p50=${q(0.5)} p95=${q(0.95)} p99=${q(0.99)} max=${lat[lat.length - 1] || 0}`);
})();
