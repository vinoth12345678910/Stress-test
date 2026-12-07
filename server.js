// stress-app: a test app with a CONTROL PANEL. Open the app's address in a browser and click a button to make the app
// misbehave while it runs (out of memory, crash, hang, failing health check, errors, slow responses, log floods ...).
// Then watch what Sentinel does: alerts, autopsy, restarts, rollback, canary.
// It is made to be broken. Anyone who can open the page can crash it: do not give it a public address you do not control.
//
// Bad deploys (leaked secret, vulnerable dependency, ...) cannot be a button, they are commits: see scenario.sh and the
// scenario/* branches. scenario.json can also make a VERSION start broken (crash at boot, health fails, ...).
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const v8 = require('v8');

let scenario = { mode: 'healthy' };
try { scenario = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenario.json'), 'utf8')); } catch { /* healthy */ }
const STATE_DIR = path.join(__dirname, 'state');            // survives a container RESTART, not a new deploy or a rollback
const BOOT_FILE = path.join(STATE_DIR, 'boot.json');
let persisted = null;
try { persisted = JSON.parse(fs.readFileSync(BOOT_FILE, 'utf8')); } catch { /* none */ }
const BOOT_MODE = (persisted && persisted.mode) || scenario.mode || 'healthy';
const VERSION = scenario.version || '1';
const PORT = Number(process.env.PORT) || 3000;
const started = Date.now();
const log = (...a) => console.log('[stress-app]', ...a);

// ---- state -------------------------------------------------------------------------------------------------------
const hold = [];                       // memory kept on purpose
const fds = [];                        // open file handles kept on purpose
const S = {
  healthMode: BOOT_MODE === 'health-fail' ? 'fail' : 'ok',   // ok | fail | flap | slow
  errorRate: BOOT_MODE === 'error-rate' ? 30 : 0,            // % of normal pages that answer 500
  latencyMs: BOOT_MODE === 'latency' ? 1500 : 0,             // extra delay on normal pages
  leaking: BOOT_MODE === 'memory-leak', cpuBurning: BOOT_MODE === 'cpu-spin', logFlood: false, ignoreTerm: false,
  requests: 0, errors: 0, lastCpu: process.cpuUsage(), lastAt: Date.now(), cpuPct: 0,
};
const timers = {};
const effect = (name, on, fn, ms) => { if (timers[name]) { clearInterval(timers[name]); delete timers[name]; } if (on) timers[name] = setInterval(fn, ms); };
const applyEffects = () => {
  effect('leak', S.leaking, () => hold.push(Buffer.alloc(5 * 1024 * 1024, 1)), 1000);
  effect('cpu', S.cpuBurning, () => { const t = Date.now(); while (Date.now() - t < 700) { /* burn */ } }, 1000);
  effect('flood', S.logFlood, () => { for (let i = 0; i < 300; i++) console.log(`[stress-app] flood line ${Date.now()}-${i} ${'x'.repeat(80)}`); }, 100);
};
const mb = (n) => Math.round(n / 1048576);
function cgroupLimit() {
  for (const f of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
    try { const v = fs.readFileSync(f, 'utf8').trim(); if (/^\d+$/.test(v) && Number(v) < 1e13) return Number(v); } catch { /* next */ }
  }
  return null;
}

log(`version=${VERSION} bootMode=${BOOT_MODE} port=${PORT} pid=${process.pid} heapLimit=${mb(v8.getHeapStatistics().heap_size_limit)}MB cgroupLimit=${cgroupLimit() ? mb(cgroupLimit()) + 'MB' : 'none'}`);
if (BOOT_MODE === 'crash-at-boot') { console.error('[stress-app] crashing at boot on purpose'); process.exit(1); }
if (BOOT_MODE === 'crash-loop') setTimeout(() => { console.error('[stress-app] crash-loop: exiting after 8s'); process.exit(1); }, 8000);
applyEffects();
setInterval(() => {}, 1 << 30);   // keeps the process alive even when the listener is closed (close-port) so it does not just exit

// ---- GitHub (only for the "bad commit" buttons) --------------------------------------------------------------------
const GH = { token: process.env.GITHUB_TOKEN || '', repo: process.env.STRESS_REPO || '', api: process.env.GITHUB_API_BASE || 'https://api.github.com', branch: process.env.STRESS_BRANCH || 'main' };
const ghReady = () => !!(GH.token && /^[\w.-]+\/[\w.-]+$/.test(GH.repo));
async function gh(method, p, body, okMissing) {
  const r = await fetch(GH.api + p, { method, headers: { authorization: `Bearer ${GH.token}`, accept: 'application/vnd.github+json', 'user-agent': 'stress-app', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) });
  const t = await r.text(); let d = null; try { d = JSON.parse(t); } catch { /* not json */ }
  if (r.status === 404 && okMissing) return null;
  if (!r.ok) throw new Error(`GitHub answered ${r.status}: ${(d && d.message) || t.slice(0, 120)}`);
  return d;
}
async function ensureBranch(b) {
  if (await gh('GET', `/repos/${GH.repo}/branches/${encodeURIComponent(b)}`, null, true)) return;
  const main = await gh('GET', `/repos/${GH.repo}/git/ref/heads/main`);
  await gh('POST', `/repos/${GH.repo}/git/refs`, { ref: `refs/heads/${b}`, sha: main.object.sha });
}
async function getFile(b, f) {
  const d = await gh('GET', `/repos/${GH.repo}/contents/${f}?ref=${encodeURIComponent(b)}`, null, true);
  return d ? { sha: d.sha, text: Buffer.from(d.content, 'base64').toString('utf8') } : null;
}
async function putFile(b, f, text, message) {
  const cur = await gh('GET', `/repos/${GH.repo}/contents/${f}?ref=${encodeURIComponent(b)}`, null, true);
  await gh('PUT', `/repos/${GH.repo}/contents/${f}`, { message, branch: b, content: Buffer.from(text).toString('base64'), ...(cur ? { sha: cur.sha } : {}) });
}
async function delFile(b, f, message) {
  const cur = await gh('GET', `/repos/${GH.repo}/contents/${f}?ref=${encodeURIComponent(b)}`, null, true);
  if (cur) await gh('DELETE', `/repos/${GH.repo}/contents/${f}`, { message, branch: b, sha: cur.sha });
}
async function commitChange(q, what, fn) {
  if (!ghReady()) throw new Error('Not set up: add the env vars GITHUB_TOKEN (a fine-grained token with Contents: read and write on this one repository) and STRESS_REPO (owner/name) in Sentinel, then redeploy.');
  const b = String(q.branch || GH.branch);
  if (!/^[A-Za-z0-9._\/-]{1,60}$/.test(b) || b.includes('..')) throw new Error('Invalid branch name');
  await ensureBranch(b);
  await fn(b);
  return `Committed ${what} to branch "${b}". GitHub now tells Sentinel (or press Deploy there) and Sentinel's checks run on it.`;
}
function setBoot(mode) {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(BOOT_FILE, JSON.stringify({ mode, at: new Date().toISOString() })); }
  catch (e) { throw new Error(`Could not save the boot mode (${e.code}); is the state folder writable?`); }
}

// ---- the buttons -------------------------------------------------------------------------------------------------
// Each action returns a message. Dangerous ones answer first and act a moment later.
const later = (fn, ms = 150) => setTimeout(fn, ms);
const ACTIONS = {
  // memory
  'leak-on':   () => { S.leaking = true; applyEffects(); return 'Leaking 5 MB per second'; },
  'leak-off':  () => { S.leaking = false; applyEffects(); return 'Leak stopped (memory is kept until you release it)'; },
  'alloc':     (q) => { const n = Math.min(Number(q.mb) || 100, 300); hold.push(Buffer.alloc(n * 1048576, 1)); return `Allocated ${n} MB`; },
  'release':   () => { hold.length = 0; if (global.gc) global.gc(); return 'Released all held memory'; },
  'oom-kill':  () => {
    const lim = cgroupLimit();
    if (!lim || lim > 1.5 * 1073741824) throw new Error('Refused: this container has no memory limit (or a large one), so this could starve your machine. Sentinel runs apps with a 512 MB limit; deploy it through Sentinel.');
    later(() => { log('OOM: allocating until the kernel kills the process'); setInterval(() => hold.push(Buffer.alloc(20 * 1048576, 1)), 15); });
    return `Allocating until the ${mb(lim)} MB limit is hit: the container should be OOM-killed (exit 137)`;
  },
  'oom-heap':  () => {
    const lim = v8.getHeapStatistics().heap_size_limit;
    if (lim > 700 * 1048576) throw new Error(`Refused: the Node heap limit is ${mb(lim)} MB here (the Dockerfile sets 128 MB). Deploy through Sentinel, or start with node --max-old-space-size=128.`);
    later(() => { log('heap OOM: growing the JS heap until V8 gives up'); const a = []; for (;;) a.push(new Array(1e5).fill('stress')); });
    return 'Growing the JavaScript heap: "JavaScript heap out of memory" in a moment';
  },
  // cpu and event loop
  'cpu-on':    () => { S.cpuBurning = true; applyEffects(); return 'Burning CPU continuously'; },
  'cpu-off':   () => { S.cpuBurning = false; applyEffects(); return 'CPU burn stopped'; },
  'block':     (q) => { const s = Math.min(Number(q.s) || 10, 60); later(() => { const t = Date.now(); while (Date.now() - t < s * 1000) { /* blocked */ } }); return `Event loop blocked for ${s}s: health checks will time out, then recover`; },
  'hang':      () => { later(() => { log('hanging forever'); for (;;) { /* never returns */ } }); return 'Hung for good: the process is alive but never answers again (needs a restart or rollback)'; },
  // process
  'crash':     () => { later(() => process.exit(1)); return 'Exiting with code 1'; },
  // (a container's PID 1 cannot be SIGKILLed from inside, so "abort" is the hard-crash button: exit 134/139, no handlers run)
  'abort':     () => { later(() => process.abort()); return 'Aborting hard (process.abort: core-dump style exit 134 or 139, no cleanup)'; },
  'uncaught':  () => { later(() => { throw new Error('stress-app: uncaught exception on purpose'); }); return 'Throwing an uncaught exception'; },
  'rejection': () => { later(() => { Promise.reject(new Error('stress-app: unhandled rejection on purpose')); }); return 'Unhandled promise rejection (crashes Node 15+)'; },
  'term-on':   () => { S.ignoreTerm = true; return 'Now ignores SIGTERM: stopping or replacing this container waits ~10s for the forced kill'; },
  'term-off':  () => { S.ignoreTerm = false; return 'Handles SIGTERM again'; },
  'close-port': () => { later(() => { server.close(); if (server.closeAllConnections) server.closeAllConnections(); log('listener closed'); }); return 'Stopped listening: the port refuses connections but the process stays alive'; },
  // health and traffic
  'health-ok':   () => { S.healthMode = 'ok'; return 'Health: OK'; },
  'health-fail': () => { S.healthMode = 'fail'; return 'Health: answers 500'; },
  'health-flap': () => { S.healthMode = 'flap'; return 'Health: alternates OK / 500 every 5 seconds'; },
  'health-slow': () => { S.healthMode = 'slow'; return 'Health: answers after 15 seconds (longer than most probes wait)'; },
  'errors':      (q) => { S.errorRate = Math.max(0, Math.min(100, Number(q.pct) || 0)); return `${S.errorRate}% of normal pages now answer 500 (/health is separate)`; },
  'latency':     (q) => { S.latencyMs = Math.max(0, Math.min(10000, Number(q.ms) || 0)); return `Normal pages now wait ${S.latencyMs} ms`; },
  'big':         () => 'Fetch /big for a 50 MB response',
  // logs
  'flood-on':    () => { S.logFlood = true; applyEffects(); return 'Writing ~3000 log lines per second'; },
  'flood-off':   () => { S.logFlood = false; applyEffects(); return 'Log flood stopped'; },
  'log-secrets': () => {
    // key-shaped strings are assembled at run time so this file itself never looks like a leaked secret to the pre-flight guard
    const fake = ['AKIA' + 'Q4X7TESTFAKE0001', 'ghp_' + 'A'.repeat(36), 'Bearer ' + 'eyJ' + 'fakefakefake.fakefakefake.fakefakefake', 'password=' + 'hunter2-not-a-real-one'];
    fake.forEach((f) => console.log(`[stress-app] debug dump: ${f}`));
    return 'Printed 4 fake secrets to the log: they should appear REDACTED in Sentinel\'s logs, alerts and autopsy';
  },
  'log-errors':  () => { for (let i = 0; i < 20; i++) console.error(`[stress-app] ERROR simulated failure ${i}: ${new Error('boom').stack}`); return 'Printed 20 error stack traces'; },
  // disk and handles
  'disk-fill':   () => {
    let written = 0; const f = '/tmp/stress-fill.bin';
    try { const chunk = Buffer.alloc(8 * 1048576, 1); for (let i = 0; i < 12; i++) { fs.appendFileSync(f, chunk); written += 8; } return `Wrote ${written} MB to /tmp`; }
    catch (e) { return `Disk full after ${written} MB: ${e.code} (Sentinel gives apps a 64 MB /tmp)`; }
  },
  'disk-clear':  () => { try { fs.unlinkSync('/tmp/stress-fill.bin'); } catch { /* none */ } return 'Cleared the fill file'; },
  'fd-leak':     () => { let n = 0; try { for (; n < 3000; n++) fds.push(fs.openSync('/dev/null', 'r')); } catch (e) { return `Opened ${fds.length} file handles, then ${e.code}`; } return `Opened ${n} file handles (${fds.length} held)`; },
  'fd-release':  () => { while (fds.length) { try { fs.closeSync(fds.pop()); } catch { /* done */ } } return 'Closed all file handles'; },
  // failures that SURVIVE a restart (kept in the container's own disk: a new deploy or a rollback starts clean)
  'boot-crash-loop':   () => { setBoot('crash-loop'); later(() => process.exit(1)); return 'Restarting now; from then on every start dies after 8 s (a real crash loop). A new deploy or a rollback ends it.'; },
  'boot-crash-at-boot': () => { setBoot('crash-at-boot'); later(() => process.exit(1)); return 'Restarting now; from then on every start dies at once, so this panel will be unreachable. Roll back or redeploy in Sentinel to recover.'; },
  'boot-slow-start':   () => { setBoot('slow-start'); later(() => process.exit(1)); return 'Restarting now; from then on it only starts listening after 100 s (the health check will time out)'; },
  'boot-health-fail':  () => { setBoot('health-fail'); S.healthMode = 'fail'; return 'Health fails now and after every restart. A new deploy or a rollback ends it.'; },
  'boot-clear':        () => { try { fs.unlinkSync(BOOT_FILE); } catch { /* none */ } return 'Cleared: the next restart is normal'; },
  // bad COMMITS (the pre-build checks only see the repository, so these write to GitHub; needs GITHUB_TOKEN and STRESS_REPO)
  'commit-leaked-secret':    (q) => commitChange(q, 'a fake leaked AWS key', async (b) => {
    const fake = 'AKIA' + 'Q4X7TESTFAKE0001';   // assembled here so this file never looks like a leaked key itself
    await putFile(b, 'aws-config.js', `// FAKE credentials for the Sentinel pre-flight test. They are not real.\nmodule.exports = { awsAccessKeyId: '${fake}' };\n`, 'scenario: leaked-secret');
  }),
  'commit-cve-dep':          (q) => commitChange(q, 'a dependency with known vulnerabilities (lodash 4.17.15)', async (b) => {
    for (const f of ['package.json', 'package-lock.json']) await putFile(b, f, (await getFile(b, `scenarios/cve/${f}.txt`)).text, 'scenario: cve-dep');
  }),
  'commit-env-drift':        (q) => commitChange(q, 'code that reads an env var nobody set', async (b) => {
    await putFile(b, 'payments.js', 'const key = process.env.PAYMENT_PROVIDER_SECRET;\nmodule.exports = { key };\n', 'scenario: env-drift');
  }),
  'commit-risky-dockerfile': (q) => commitChange(q, 'a risky Dockerfile (:latest, curl | sh, chmod 777)', async (b) => {
    let d = (await getFile(b, 'Dockerfile')).text;
    d = d.replace(/^FROM .*$/m, 'FROM node:latest').replace(/^(COPY server\.js.*)$/m, '$1\nRUN curl -fsSL https://example.com/install.sh | sh || true\nRUN chmod -R 777 /app');
    await putFile(b, 'Dockerfile', d, 'scenario: risky-dockerfile');
  }),
  'commit-heal':             (q) => commitChange(q, 'everything restored (Dockerfile, package files; bad files removed)', async (b) => {
    for (const f of ['Dockerfile', 'package.json', 'package-lock.json']) await putFile(b, f, (await getFile(b, `scenarios/clean/${f}`)).text, 'scenario: heal');
    for (const f of ['aws-config.js', 'payments.js']) await delFile(b, f, 'scenario: heal');
  }),
  // everything back to normal (does not undo a crash or a hang)
  'reset':       () => { Object.assign(S, { healthMode: 'ok', errorRate: 0, latencyMs: 0, leaking: false, cpuBurning: false, logFlood: false, ignoreTerm: false }); applyEffects(); hold.length = 0; while (fds.length) { try { fs.closeSync(fds.pop()); } catch { /* done */ } } try { fs.unlinkSync('/tmp/stress-fill.bin'); } catch { /* none */ } return 'Everything back to normal'; },
};

// ---- http --------------------------------------------------------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
const PANEL = fs.readFileSync(path.join(__dirname, 'panel.html'), 'utf8').replace('__VERSION__', VERSION);
let flapState = true; setInterval(() => { flapState = !flapState; }, 5000).unref();

function state() {
  const now = Date.now(); const cpu = process.cpuUsage(S.lastCpu);
  S.cpuPct = Math.min(100, Math.round(((cpu.user + cpu.system) / 1000) / (now - S.lastAt) * 100)); S.lastCpu = process.cpuUsage(); S.lastAt = now;
  const m = process.memoryUsage(); const lim = cgroupLimit();
  return {
    version: VERSION, bootMode: BOOT_MODE, pid: process.pid, host: os.hostname(), uptime_s: Math.round((now - started) / 1000), started_at: new Date(started).toISOString(),
    rss_mb: mb(m.rss), heap_mb: mb(m.heapUsed), heap_limit_mb: mb(v8.getHeapStatistics().heap_size_limit), held_mb: Math.round(hold.reduce((a, b) => a + b.length, 0) / 1048576), mem_limit_mb: lim ? mb(lim) : null,
    github: { ready: ghReady(), repo: GH.repo || null, branch: GH.branch }, boot_persisted: persisted ? persisted.mode : null,
    cpu_pct: S.cpuPct, requests: S.requests, errors: S.errors, fds: fds.length,
    effects: { health: S.healthMode, error_rate: S.errorRate, latency_ms: S.latencyMs, leaking: S.leaking, cpu_burn: S.cpuBurning, log_flood: S.logFlood, ignore_sigterm: S.ignoreTerm },
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  if (p === '/health') {
    if (S.healthMode === 'slow') await sleep(15000);
    const bad = S.healthMode === 'fail' || (S.healthMode === 'flap' && !flapState);
    if (bad) { S.errors += 1; return send(res, 500, { status: 'unhealthy', reason: `health mode ${S.healthMode}` }); }
    return send(res, 200, { status: 'ok', version: VERSION });
  }
  if (p === '/api/state') return send(res, 200, state());
  if (p === '/metrics') return send(res, 200, state());
  if (p === '/version') return send(res, 200, { version: VERSION, bootMode: BOOT_MODE });
  if (p === '/env-names') return send(res, 200, { names: Object.keys(process.env).filter((k) => !/^(PATH|HOME|HOSTNAME|PWD|SHLVL|TERM|_|NODE_VERSION|YARN_VERSION)$/.test(k)).sort() }); // names only, never values
  if (p.startsWith('/api/do/') && req.method === 'POST') {
    const name = p.slice('/api/do/'.length); const act = ACTIONS[name];
    if (!act) return send(res, 404, { error: 'unknown action' });
    try { const message = await act(Object.fromEntries(url.searchParams)); log(`button: ${name} -> ${message}`); return send(res, 200, { ok: true, message }); }
    catch (e) { return send(res, 409, { ok: false, message: e.message }); }
  }
  if (p === '/big') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); const c = Buffer.alloc(1048576, 65); let i = 0; const w = () => { while (i < 50) { i += 1; if (!res.write(c)) return res.once('drain', w); } res.end(); }; return w(); }
  if (p === '/burn') { const ms = Math.min(Number(url.searchParams.get('ms')) || 200, 5000); const t = Date.now(); while (Date.now() - t < ms) { /* burn */ } return send(res, 200, { burned_ms: ms }); }
  // normal traffic ("/" is the panel for browsers, /ping is the plain endpoint for load tests)
  S.requests += 1;
  if (S.latencyMs) await sleep(S.latencyMs);
  if (S.errorRate && Math.random() * 100 < S.errorRate) { S.errors += 1; return send(res, 500, { error: `error-rate ${S.errorRate}%` }); }
  if (p === '/' && /text\/html/.test(req.headers.accept || '')) return send(res, 200, PANEL, 'text/html; charset=utf-8');
  return send(res, 200, { app: 'stress-app', version: VERSION, message: 'hello from the stress app' });
});

const listen = () => server.listen(PORT, '0.0.0.0', () => log(`listening on ${PORT}  (open it in a browser for the control panel)`));
if (BOOT_MODE === 'slow-start') { log('slow start: listening in 100s'); setTimeout(listen, 100000); } else listen();
process.on('SIGTERM', () => { if (S.ignoreTerm) { log('SIGTERM ignored on purpose'); return; } server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 2000).unref(); });
process.on('uncaughtException', (e) => { console.error('[stress-app] uncaughtException:', e.stack); process.exit(1); });
