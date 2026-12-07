// stress-app: a small web app that can misbehave on purpose, so you can watch Sentinel protect production.
// What it does is decided by scenario.json (baked into the image at build time). See SCENARIOS.md.
const http = require('http');
const fs = require('fs');
const path = require('path');

let scenario = { mode: 'healthy' };
try { scenario = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8')); } catch { /* healthy */ }
const mode = scenario.mode || 'healthy';
const VERSION = scenario.version || '1';
const PORT = Number(process.env.PORT) || 3000;
const started = Date.now();
const leak = [];
let requests = 0; let errors = 0;

console.log(`[stress-app] version=${VERSION} mode=${mode} port=${PORT} pid=${process.pid}`);

if (mode === 'crash-at-boot') { console.error('[stress-app] crashing at boot on purpose'); process.exit(1); }
if (mode === 'crash-loop') setTimeout(() => { console.error('[stress-app] crashing after 8s on purpose'); process.exit(1); }, 8000);
if (mode === 'memory-leak') setInterval(() => leak.push(Buffer.alloc(5 * 1024 * 1024, 1)), 1000); // ~5 MB per second, kept
if (mode === 'cpu-spin') setInterval(() => { const t = Date.now(); while (Date.now() - t < 800) { /* burn */ } }, 1000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  requests += 1;
  if (url.pathname === '/health') {
    if (mode === 'health-fail') { errors += 1; return send(res, 500, { status: 'unhealthy', reason: 'scenario health-fail' }); }
    return send(res, 200, { status: 'ok', version: VERSION, mode });
  }
  if (url.pathname === '/version') return send(res, 200, { version: VERSION, mode });
  if (url.pathname === '/metrics') {
    const m = process.memoryUsage();
    return send(res, 200, { version: VERSION, mode, uptime_s: Math.round((Date.now() - started) / 1000), requests, errors, rss_mb: Math.round(m.rss / 1048576), heap_mb: Math.round(m.heapUsed / 1048576), leaked_mb: leak.length * 5 });
  }
  if (url.pathname === '/burn') { // CPU on demand: /burn?ms=500
    const ms = Math.min(Number(url.searchParams.get('ms')) || 200, 5000);
    const t = Date.now(); while (Date.now() - t < ms) { /* burn */ }
    return send(res, 200, { burned_ms: ms });
  }
  if (url.pathname === '/leak' && req.method === 'POST') { leak.push(Buffer.alloc(50 * 1024 * 1024, 1)); return send(res, 200, { leaked_mb: leak.length * 5 }); }
  if (url.pathname === '/crash' && req.method === 'POST') { send(res, 200, { crashing: true }); return setTimeout(() => process.exit(1), 50); }
  if (url.pathname === '/env-names') return send(res, 200, { names: Object.keys(process.env).filter((k) => !/^(PATH|HOME|HOSTNAME|PWD|SHLVL|TERM|_|NODE_VERSION|YARN_VERSION)$/.test(k)).sort() }); // names only, never values
  // normal traffic
  if (mode === 'latency') await sleep(Math.random() * 3000);
  if (mode === 'error-rate' && Math.random() < 0.3) { errors += 1; return send(res, 500, { error: 'scenario error-rate: 30% of requests fail' }); }
  return send(res, 200, { app: 'stress-app', version: VERSION, mode, message: 'hello from the stress app' });
});

const listen = () => server.listen(PORT, '0.0.0.0', () => console.log(`[stress-app] listening on ${PORT}`));
if (mode === 'slow-start') { console.log('[stress-app] slow start: listening in 100s'); setTimeout(listen, 100000); } else listen();
process.on('SIGTERM', () => server.close(() => process.exit(0)));
