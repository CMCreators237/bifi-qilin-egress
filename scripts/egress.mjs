import fs from 'node:fs';
import { ProxyAgent } from 'undici';

const HEALTH = 'https://api.bitfifinance.com/health';
const REPO = process.env.GITHUB_REPOSITORY || 'CMCreators237/bifi-qilin-egress';
const GH = 'https://api.github.com';
const TARGET_REPOS = [
  'bifi-leigong-api', 'bifi-dianmu-auth', 'bifi-fengbo-origin', 'bifi-yushi-socket',
  'bifi-gonggong-amp', 'bifi-baihu-brute', 'bifi-xuanwu-pentest', 'bifi-wukong-admin',
];
const SOURCES = [
  'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
  'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
  'https://raw.githubusercontent.com/clarketm/proxy-list/master/proxy-list-raw.txt',
  'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
];
const args = process.argv.slice(2);
const PROBE = args.includes('--probe');
const DURATION_MS = Number(process.env.DURATION_MS || 3600000);
const LIMIT = Number(process.env.POOL_LIMIT || 60);
const t0 = Date.now();

function log(o) { console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); }
async function fetchText(url, opt = {}) {
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), opt.timeout || 8000);
  try {
    const r = await fetch(url, { ...opt, signal: ac.signal, redirect: 'manual' });
    const t = await r.text();
    return { status: r.status, body: t };
  } catch (e) {
    return { status: 0, body: '', err: String(e.name || e) };
  } finally { clearTimeout(tm); }
}
async function egressInfo() {
  const r = await fetchText('https://ipinfo.io/json', { timeout: 10000 });
  try { return JSON.parse(r.body); } catch { return { raw: r.body.slice(0, 120) }; }
}
async function probe() {
  const info = await egressInfo();
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 12000);
  let h = { status: 0, body: '' };
  try {
    const r = await fetch(HEALTH, { signal: ac.signal });
    h = { status: r.status, body: (await r.text()).slice(0, 200) };
  } catch (e) { h.err = String(e.name || e); } finally { clearTimeout(tm); }
  const seeds = readSeed().slice(0, 8);
  const proxyResults = [];
  for (const p of seeds) {
    const r = await testProxy(p);
    proxyResults.push({ proxy: p, ...r });
  }
  const out = {
    t: new Date().toISOString(), ip: info.ip, country: info.country, org: info.org,
    direct: { status: h.status, bodyOk: /bitfi-api/.test(h.body || ''), body: h.body },
    proxies: proxyResults,
  };
  fs.writeFileSync('egress-check.json', JSON.stringify(out, null, 2));
  log({ phase: 'probe', ip: out.ip, country: out.country, direct: out.direct.status, proxy_ok: proxyResults.filter((x) => x.ok).length });
}
function readSeed() {
  try {
    return fs.readFileSync('proxies.txt', 'utf8').split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  } catch { return []; }
}
async function testProxy(p) {
  const url = p.startsWith('http') ? p : 'http://' + p;
  let dispatcher;
  try { dispatcher = new ProxyAgent(url); } catch { return { ok: false, err: 'agent' }; }
  const ac = new AbortController();
  const tm = setTimeout(() => ac.abort(), 4000);
  const st = performance.now();
  try {
    const r = await fetch(HEALTH + '?cb=' + Math.random().toString(36).slice(2, 8), {
      signal: ac.signal, dispatcher, redirect: 'manual',
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36', accept: 'application/json' },
    });
    const body = await r.text();
    const ms = Math.round(performance.now() - st);
    const ok = r.status === 200 && /bitfi-api/.test(body);
    return { ok, status: r.status, ms, cf: r.headers.get('cf-mitigated') || r.headers.get('server') || '' };
  } catch (e) {
    return { ok: false, status: 0, ms: Math.round(performance.now() - st), err: String(e.name || e) };
  } finally { clearTimeout(tm); try { dispatcher.close().catch(() => {}); dispatcher.destroy?.(); } catch {} }
}
async function harvest() {
  const all = new Set(readSeed());
  const fetched = await Promise.all(SOURCES.map(async (u) => {
    const r = await fetchText(u, { timeout: 12000 });
    return r.status === 200 ? r.body.split(/\r?\n/) : [];
  }));
  for (const arr of fetched) for (let line of arr) {
    line = line.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(line)) continue;
    all.add(line);
  }
  return [...all].slice(0, 600);
}
async function validateAll(list) {
  const out = [];
  let i = 0;
  async function worker() {
    while (i < list.length) {
      const p = list[i++];
      const r = await testProxy(p);
      if (r.ok) out.push({ proxy: 'http://' + p.replace(/^https?:\/\//, ''), ms: r.ms, status: r.status });
    }
  }
  await Promise.all(Array.from({ length: 80 }, () => worker()));
  out.sort((a, b) => a.ms - b.ms);
  return out;
}
function ghHeaders(token) {
  return { authorization: 'Bearer ' + token, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'cm-killer' };
}
async function putFile(repo, path, content, token, message) {
  const h = ghHeaders(token);
  let sha;
  const g = await fetch(`${GH}/repos/${repo}/contents/${path}?ref=main`, { headers: h });
  if (g.status === 200) { try { sha = (await g.json()).sha; } catch {} }
  const body = {
    message, content: Buffer.from(content).toString('base64'),
    author: { name: 'CM Killer', email: 'cm@local' },
    committer: { name: 'CM Killer', email: 'cm@local' },
  };
  if (sha) body.sha = sha;
  const p = await fetch(`${GH}/repos/${repo}/contents/${path}`, { method: 'PUT', headers: h, body: JSON.stringify(body) });
  return p.status;
}
async function publish(pool) {
  const content = pool.map((x) => x.proxy).join('\n') + '\n';
  fs.writeFileSync('proxies.txt', content);
  const own = await putFile(REPO, 'proxies.txt', content, process.env.GITHUB_TOKEN || process.env.CM_PAT, `egress: publish ${pool.length} validated proxies`);
  let others = {};
  const pat = process.env.CM_PAT;
  if (pat) {
    for (const r of TARGET_REPOS) {
      const repo = REPO.split('/')[0] + '/' + r;
      try { others[r] = await putFile(repo, 'proxies.txt', content, pat, `egress: refresh proxy pool (${pool.length})`); }
      catch (e) { others[r] = 0; }
    }
  }
  return { own, others };
}
async function round(n) {
  const list = await harvest();
  const st = Date.now();
  const good = await validateAll(list);
  const pool = good.slice(0, LIMIT);
  const pub = await publish(pool);
  const summary = {
    t: new Date().toISOString(), round: n, harvested: list.length, valid: good.length, kept: pool.length,
    top: pool.slice(0, 5), publish: pub, ms: Date.now() - st, alert: pool.length < 10 ? 'pool_low' : '',
  };
  fs.writeFileSync('egress.json', JSON.stringify(summary, null, 2));
  log(summary);
}
async function loop() {
  log({ phase: 'start', duration_ms: DURATION_MS, repo: REPO });
  let n = 0;
  while (Date.now() - t0 < DURATION_MS) {
    n++;
    try { await round(n); } catch (e) { log({ phase: 'round_err', n, err: String(e.message || e) }); }
    const left = DURATION_MS - (Date.now() - t0);
    if (left <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(600000, left)));
  }
  log({ phase: 'done', rounds: n });
}
if (PROBE) { await probe(); } else { await loop(); }
