import fs from 'node:fs';
import { ProxyAgent } from 'undici';

const GH = 'https://api.github.com';
const REPO = process.env.GITHUB_REPOSITORY || 'CMCreators237/bifi-qilin-egress';
const DURATION_MS = Number(process.env.DURATION_MS || 4500000);
const POLL_MS = Number(process.env.POLL_MS || 5000);
const FLUSH_MS = Number(process.env.FLUSH_MS || 30000);
const TARGETS = [
  ['health', 'https://api.bitfifinance.com/health'],
  ['front', 'https://bitfifinance.com/'],
  ['login', 'https://bitfifinance.com/login'],
  ['admin', 'https://bitfifinance.com/admin'],
];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HDR = {
  'user-agent': UA, accept: 'application/json, text/html;q=0.9, */*;q=0.8',
  'accept-language': 'en-US,en;q=0.9', 'cache-control': 'no-cache', pragma: 'no-cache',
};
const t0 = Date.now();
let proxies = [];
let dispatcher = null;
let activeProxy = '';
let nextProxyAt = 0;

function log(o) { console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); }
function loadProxies() {
  try { return fs.readFileSync('proxies.txt', 'utf8').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean); } catch { return []; }
}
async function makeDispatcher(proxy) {
  if (!proxy) return null;
  const url = proxy.startsWith('http') ? proxy : 'http://' + proxy;
  return new ProxyAgent(url);
}
async function probeOne(name, url, disp, timeoutMs = 8000) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), timeoutMs);
  const st = performance.now();
  try {
    const r = await fetch(url, { signal: ac.signal, dispatcher: disp || undefined, redirect: 'manual', headers: HDR });
    let body = '';
    try { body = await r.text(); } catch {}
    const ms = Math.round(performance.now() - st);
    const cf = {
      server: r.headers.get('server') || '',
      cfCache: r.headers.get('cf-cache-status') || '',
      cfMitigated: r.headers.get('cf-mitigated') || '',
    };
    const ok = name === 'health' ? (r.status === 200 && /bitfi-api/.test(body)) : (r.status >= 200 && r.status < 400);
    return { name, ok, status: r.status, ms, len: body.length, cf, err: '' };
  } catch (e) {
    return { name, ok: false, status: 0, ms: Math.round(performance.now() - st), len: 0, cf: {}, err: String(e.name || e).slice(0, 40) };
  } finally { clearTimeout(tm); }
}
async function chooseProxy(force = false) {
  if (proxies.length === 0) return;
  if (!force && Date.now() < nextProxyAt && dispatcher) return;
  nextProxyAt = Date.now() + 120000;
  // Pick up the pool published by egress.yml on main (do not depend on stale checkout)
  try {
    const ac = new AbortController();
    const tm = setTimeout(() => ac.abort(), 5000);
    const pr = await fetch(`https://raw.githubusercontent.com/${REPO}/main/proxies.txt?cb=${Date.now()}`, { signal: ac.signal });
    clearTimeout(tm);
    if (pr.status === 200) {
      const fresh = (await pr.text()).split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
      if (fresh.length) proxies = fresh;
    }
  } catch {}
  const candidates = proxies.slice(0, 6);
  for (const p of candidates.sort(() => Math.random() - 0.5)) {
    let d;
    try {
      d = await makeDispatcher(p);
      const r = await probeOne('health', TARGETS[0][1] + '?cb=' + Date.now(), d, 4000);
      if (r.ok) {
        try { dispatcher?.close?.().catch(() => {}); } catch {}
        dispatcher = d; activeProxy = p;
        log({ phase: 'egress', proxy: p, ms: r.ms });
        return;
      }
      try { d?.close?.().catch(() => {}); } catch {}
    } catch { try { d?.close?.().catch(() => {}); } catch {} }
  }
  try { dispatcher?.close?.().catch(() => {}); } catch {}
  dispatcher = null; activeProxy = '';
  log({ phase: 'egress', proxy: 'direct-fallback' });
}
function pct(arr, q) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * q))];
}
const windowSamples = [];
const series = [];
const statusHistory = [];
let healthFailConsec = 0;
let blackoutStart = 0;
let currentlyBlackout = false;

async function flushStatus(force = false) {
  const h = windowSamples.filter((x) => x.name === 'health');
  const lat = h.map((x) => x.ms);
  const fail = h.filter((x) => !x.ok).length;
  const errPct = h.length ? Math.round((fail / h.length) * 100) : 0;
  const p95 = pct(lat, 0.95);
  const cf403 = h.filter((x) => x.status === 403).length;
  const entry = {
    t: new Date().toISOString(), proxy: activeProxy || 'direct',
    health: { n: h.length, fail, errPct, p50: pct(lat, 0.5), p95, cf403 },
    front: windowSamples.filter((x) => x.name === 'front').map((x) => x.status).join(','),
    login: windowSamples.filter((x) => x.name === 'login').map((x) => x.status).join(','),
    admin: windowSamples.filter((x) => x.name === 'admin').map((x) => x.status).join(','),
    blackout: currentlyBlackout,
  };
  const isBlackout = healthFailConsec >= 5 || (p95 > 5000 && errPct > 20 && h.length >= 4);
  if (isBlackout && !currentlyBlackout) { currentlyBlackout = true; blackoutStart = Date.now(); }
  if (!isBlackout && currentlyBlackout && healthFailConsec === 0 && errPct === 0) {
    entry.blackout_ended = new Date().toISOString();
    entry.blackout_ms = Date.now() - blackoutStart;
    currentlyBlackout = false;
  }
  entry.blackout = currentlyBlackout;
  statusHistory.push(entry);
  const keep = statusHistory.slice(-160);
  fs.writeFileSync('status.json', JSON.stringify(keep));
  try {
    const token = process.env.GITHUB_TOKEN;
    if (token) {
      const headers = { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'cm-killer' };
      const g = await fetch(`${GH}/repos/${REPO}/contents/status.json?ref=main`, { headers, signal: AbortSignal.timeout(15000) });
      let sha;
      if (g.status === 200) { try { sha = (await g.json()).sha; } catch {} }
      const body = {
        message: `monitor: status ${entry.t}`,
        content: Buffer.from(JSON.stringify(keep)).toString('base64'),
        author: { name: 'CM Killer', email: 'cm@local' },
        committer: { name: 'CM Killer', email: 'cm@local' },
      };
      if (sha) body.sha = sha;
      await fetch(`${GH}/repos/${REPO}/contents/status.json`, { method: 'PUT', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    }
  } catch (e) { log({ phase: 'flush_err', err: String(e.message || e) }); }
  if (force || windowSamples.length >= 4) {
    log({ phase: 'status', ...entry });
    windowSamples.length = 0;
  }
}
let action_start = 0;

async function main() {
  proxies = loadProxies();
  log({ phase: 'start', duration_ms: DURATION_MS, proxies: proxies.length, poll_ms: POLL_MS });
  await chooseProxy(true);
  let lastFlush = Date.now();
  let lastSeries = 0;
  while (Date.now() - t0 < DURATION_MS) {
    await chooseProxy(false);
    const stamped = new Date().toISOString();
    const results = [];
    for (const [name, url] of TARGETS) {
      const r = await probeOne(name, url, dispatcher);
      r.t = stamped;
      results.push(r);
      windowSamples.push(r);
      series.push(r);
      if (name === 'health') {
        // CF 403 on direct runner egress is an egress block, not a target blackout
        if (r.ok || r.status === 403) healthFailConsec = 0; else healthFailConsec++;
      }
    }
    if (Date.now() - lastFlush >= FLUSH_MS) {
      await flushStatus(true);
      lastFlush = Date.now();
    }
    const left = DURATION_MS - (Date.now() - t0);
    if (left <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(POLL_MS, left)));
  }
  await flushStatus(true);
  const h = series.filter((x) => x.name === 'health');
  const lat = h.map((x) => x.ms);
  const summary = {
    t: new Date().toISOString(), repo: REPO, started: new Date(t0).toISOString(), duration_ms: Date.now() - t0,
    probes: series.length, health: { n: h.length, fail: h.filter((x) => !x.ok).length, p50: pct(lat, 0.5), p95: pct(lat, 0.95), cf403: h.filter((x) => x.status === 403).length },
    blackout_seen: statusHistory.some((x) => x.blackout),
  };
  fs.writeFileSync('monitor-summary.json', JSON.stringify(summary, null, 2));
  fs.writeFileSync('monitor-timeseries.json', JSON.stringify(series));
  log({ phase: 'done', ...summary });
}
main();
