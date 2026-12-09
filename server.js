// Memecoin Alerts — zero-dependency Node server (Node >= 18)
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { live, makeMock, NETS } = require('./providers');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const MOCK = process.env.MOCK === '1';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const P = MOCK ? makeMock() : live;

// ---------- persistence ----------
const defaults = {
  settings: {
    chains: ['solana', 'eth', 'bsc', 'base'],
    topPages: 2,             // pages (20 pools each) of top-volume pools scanned per chain
    pauseSeconds: 30,        // pause between scan cycles
    walletPollSeconds: 60,
    // Movers: old coin + volume
    minAgeDays: 90, moversVolume: 5000, moversWindow: 'h1', minLiquidity: 3000,
    // Gainers: old coin + several different wallets buying
    gainersMinWallets: 4, gainersMinBuyUsd: 100, gainersWindowMin: 60, tradeFetchPerCycle: 8,
    alertCooldownHours: 6,
    notify: { movers: true, gainers: true, wallets: true, rules: true },
    telegramToken: '', telegramChatId: '', etherscanKey: '', solRpcUrl: '',
  },
  rules: [],
  wallets: [],      // {id, chain, address, label, cursor, lastChecked, error}
  walletEvents: [], // newest first
  history: [],
};
let db = load();
function load() {
  try {
    const s = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return { ...structuredClone(defaults), ...s, settings: { ...defaults.settings, ...s.settings, notify: { ...defaults.settings.notify, ...(s.settings?.notify || {}) } } };
  } catch { return structuredClone(defaults); }
}
let saveT;
function save() { clearTimeout(saveT); saveT = setTimeout(() => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2)), 200); }

// ---------- helpers ----------
const MAJOR = new Set(['ETH', 'WETH', 'BTC', 'WBTC', 'CBBTC', 'SOL', 'WSOL', 'BNB', 'WBNB', 'USDT', 'USDC', 'DAI', 'BUSD', 'FDUSD', 'USDE', 'STETH', 'WSTETH', 'CBETH', 'USDBC', 'TUSD']);
const fmt = n => n == null ? '?' : n >= 1e9 ? (n / 1e9).toFixed(2) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'K' : Number(n).toFixed(n < 1 ? 5 : 2);
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const ageDays = p => (p.createdAt ? (Date.now() - p.createdAt) / 864e5 : null);
const fmtAge = d => d == null ? '?' : d < 1 / 24 ? Math.max(1, Math.round(d * 1440)) + 'm' : d < 1 ? Math.round(d * 24) + 'h' : d < 60 ? Math.round(d) + 'd' : (d / 30).toFixed(1) + 'mo';

// ---------- universe + lists ----------
const universe = new Map();       // key -> pool
const cat = { trending: {}, new: {} };   // chain -> pools
const tradeCache = new Map();     // key -> {ts, buys:[{w,usd,t}]}
let lists = { trending: [], movers: [], gainers: [], new: [] };
const status = { lastScan: null, universe: 0, errors: {}, mock: MOCK, scanning: false };

function ingest(pools) { const now = Date.now(); for (const p of pools) { p.seen = now; universe.set(p.key, p); } }

function buildLists() {
  const S = db.settings, now = Date.now(), ch = new Set(S.chains);
  const all = [...universe.values()].filter(p => ch.has(p.chain));
  const isOld = p => { const d = ageDays(p); return d != null && d >= S.minAgeDays; };
  const notMajor = p => !MAJOR.has(String(p.symbol).toUpperCase());

  const movers = all.filter(p => isOld(p) && notMajor(p) && (p.volume[S.moversWindow] || 0) > S.moversVolume && (p.liquidity || 0) >= S.minLiquidity)
    .sort((a, b) => b.volume[S.moversWindow] - a.volume[S.moversWindow]);

  const gainers = [];
  for (const p of all) {
    if (!isOld(p)) continue;
    const tc = tradeCache.get(p.key); if (!tc) continue;
    const cutoff = now - S.gainersWindowMin * 60e3;
    const wallets = new Map();
    for (const b of tc.buys) if (b.t >= cutoff && b.usd >= S.gainersMinBuyUsd) wallets.set(b.w, (wallets.get(b.w) || 0) + b.usd);
    if (wallets.size >= S.gainersMinWallets)
      gainers.push({ ...p, buyers: wallets.size, buyUsd: [...wallets.values()].reduce((a, b) => a + b, 0) });
  }
  gainers.sort((a, b) => b.buyers - a.buyers || b.buyUsd - a.buyUsd);

  // trending: interleave each chain's trending ranking (like a combined "hot" board)
  const tr = []; const cols = S.chains.map(c => cat.trending[c] || []);
  for (let i = 0; i < 20; i++) for (const col of cols) if (col[i]) tr.push(universe.get(col[i].key) || col[i]);
  const nw = S.chains.flatMap(c => cat.new[c] || []).map(p => universe.get(p.key) || p).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const cap = a => a.slice(0, 80).map(p => ({ ...p, seen: undefined }));
  lists = { trending: cap(tr), movers: cap(movers), gainers: cap(gainers), new: cap(nw) };
  status.universe = universe.size;
}

async function fetchTrades() {
  const S = db.settings, now = Date.now();
  const cands = [...universe.values()].filter(p => S.chains.includes(p.chain) && ageDays(p) >= S.minAgeDays && !MAJOR.has(String(p.symbol).toUpperCase())
    && (p.liquidity || 0) >= S.minLiquidity && (p.volume.h1 || 0) >= 300 && (p.txns.h1.buys ?? 99) >= S.gainersMinWallets
    && now - (tradeCache.get(p.key)?.ts || 0) > 3 * 60e3)
    .sort((a, b) => (b.txns.h1.buys || 0) - (a.txns.h1.buys || 0)).slice(0, S.tradeFetchPerCycle);
  for (const p of cands) {
    try { tradeCache.set(p.key, { ts: Date.now(), buys: await P.trades(p.chain, p.pairAddress, S.gainersMinBuyUsd) }); }
    catch (e) { status.errors['trades'] = e.message; }
  }
  for (const [k, v] of tradeCache) if (now - v.ts > 30 * 60e3) tradeCache.delete(k);
}

// ---------- notifications ----------
const clients = new Set();
function broadcast(event, data) { for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
const EMOJI = { movers: '📈', gainers: '🟢', rule: '🎯', wallet: '👛' };

async function telegram(text) {
  const { telegramToken: t, telegramChatId: c } = db.settings;
  if (!t || !c) return { ok: false, error: 'Telegram not configured' };
  try {
    const r = await fetch(`https://api.telegram.org/bot${t}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: c, text, parse_mode: 'HTML', disable_web_page_preview: true }) });
    const j = await r.json();
    return j.ok ? { ok: true } : { ok: false, error: j.description };
  } catch (e) { return { ok: false, error: e.message }; }
}
async function notify(a) {
  a.id = Date.now() + Math.random().toString(36).slice(2, 6); a.ts = Date.now();
  db.history.unshift(a); db.history = db.history.slice(0, 200); save();
  broadcast('alert', a);
  await telegram(`${EMOJI[a.kind] || '🚨'} <b>${esc(a.title)}</b>\n${a.lines.map(esc).join('\n')}\n${a.url || ''}`);
}
const tag = p => `${p.symbol} · ${NETS[p.chain].label} · age ${fmtAge(ageDays(p))}`;
function coinAlert(kind, p) {
  const S = db.settings;
  const lines = [tag(p), `Vol ${S.moversWindow} $${fmt(p.volume[S.moversWindow])} · Liq $${fmt(p.liquidity)} · MC $${fmt(p.marketCap)}`];
  if (kind === 'gainers') lines.push(`${p.buyers} different wallets bought $${S.gainersMinBuyUsd}+ in last ${S.gainersWindowMin}m ($${fmt(p.buyUsd)} total)`);
  else lines.push(`1h ${(p.priceChange.h1 ?? 0).toFixed(1)}% · 24h ${(p.priceChange.h24 ?? 0).toFixed(1)}%`);
  return { kind, title: kind === 'movers' ? `Mover: ${p.symbol}` : `Gainer: ${p.symbol}`, chain: p.chain, symbol: p.symbol, url: p.url, lines };
}

const notified = new Map();
async function notifyAll() {
  const S = db.settings, cd = S.alertCooldownHours * 3600e3;
  for (const kind of ['movers', 'gainers']) {
    if (!S.notify[kind]) continue;
    let n = 0;
    for (const p of lists[kind]) {
      const k = kind + ':' + p.key;
      if (Date.now() - (notified.get(k) || 0) < cd) continue;
      if (n++ >= 5) break; // flood guard
      notified.set(k, Date.now()); await notify(coinAlert(kind, p));
    }
  }
  if (S.notify.rules) for (const rule of db.rules.filter(r => r.enabled))
    for (const p of universe.values()) {
      if (rule.chains?.length && !rule.chains.includes(p.chain)) continue;
      if (!matches(rule, p)) continue;
      const k = `rule:${rule.id}:${p.key}`;
      if (Date.now() - (notified.get(k) || 0) < (rule.cooldownMin || 30) * 60e3) continue;
      notified.set(k, Date.now());
      await notify({ ...coinAlert('rule', p), kind: 'rule', title: `Rule "${rule.name}": ${p.symbol}`,
        lines: [tag(p), `5m ${(p.priceChange.m5 ?? 0).toFixed(1)}% · 1h ${(p.priceChange.h1 ?? 0).toFixed(1)}% · Vol1h $${fmt(p.volume.h1)} · Liq $${fmt(p.liquidity)} · MC $${fmt(p.marketCap)}`] });
    }
}

// ---------- custom rules ----------
const OPS = { '>=': (a, b) => a >= b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '<': (a, b) => a < b };
function metric(p, f) {
  switch (f) {
    case 'liquidity': return p.liquidity;
    case 'marketCap': return p.marketCap;
    case 'ageMinutes': return p.createdAt ? (Date.now() - p.createdAt) / 60000 : undefined;
    case 'ageDays': return ageDays(p) ?? undefined;
    case 'priceUsd': return p.priceUsd;
    case 'buySellRatio1h': { const b = p.txns.h1.buys, s = p.txns.h1.sells; return b == null || s == null ? undefined : b / Math.max(s, 1); }
    default: { const v = f.split('.').reduce((x, k) => (x == null ? x : x[k]), p); return v == null ? undefined : Number(v); }
  }
}
function matches(rule, p) { return rule.conditions.length > 0 && rule.conditions.every(c => { const v = metric(p, c.field); return v != null && !Number.isNaN(v) && OPS[c.op]?.(v, Number(c.value)); }); }

// ---------- scan loop ----------
async function scanCycle() {
  const S = db.settings; status.scanning = true; status.errors = {};
  for (const chain of S.chains) {
    try {
      const tr = await P.trending(chain); cat.trending[chain] = tr; ingest(tr);
      for (let pg = 1; pg <= S.topPages; pg++) ingest(await P.top(chain, pg));
      const nw = await P.newPools(chain); cat.new[chain] = nw; ingest(nw);
    } catch (e) { status.errors[chain] = e.message; }
    buildLists();
  }
  await fetchTrades();
  for (const [k, p] of universe) if (Date.now() - p.seen > 3 * 3600e3) universe.delete(k);
  buildLists(); status.lastScan = Date.now(); status.scanning = false;
  broadcast('update', {});
  await notifyAll();
}
let scanTimer;
function scheduleScan() {
  clearTimeout(scanTimer);
  const tick = async () => {
    try { await scanCycle(); } catch (e) { status.errors.scan = e.message; status.scanning = false; console.warn('scan error', e.message); }
    scanTimer = setTimeout(tick, Math.max(5, db.settings.pauseSeconds) * 1000);
  };
  tick();
}

// ---------- wallet tracker ----------
async function pollWallet(w) {
  const r = await P.wallet(w, db.settings);
  w.error = null; w.lastChecked = Date.now(); w.cursor = r.cursor ?? w.cursor;
  for (const e of r.events) {
    const id = `${w.id}:${e.tx}:${e.tokenAddress}`;
    if (db.walletEvents.some(x => x.id === id)) continue;
    let info = null; try { info = await P.tokenInfo(w.chain, e.tokenAddress); } catch {}
    const ev = { id, walletId: w.id, label: w.label || w.address.slice(0, 6), chain: w.chain, ts: e.ts, side: e.side, tokenAddress: e.tokenAddress,
      symbol: info?.symbol || e.symbol || e.tokenAddress.slice(0, 6), image: info?.image || null, amount: e.amount,
      usd: info?.priceUsd != null ? e.amount * info.priceUsd : null, mc: info?.marketCap ?? null, silent: !!r.silent,
      link: `https://dexscreener.com/${NETS[w.chain].ds}/${e.tokenAddress}`, txUrl: NETS[w.chain].tx + e.tx };
    db.walletEvents.unshift(ev);
    if (!r.silent && db.settings.notify.wallets)
      await notify({ kind: 'wallet', title: `${ev.label} ${ev.side === 'buy' ? 'bought' : 'sold'} ${ev.symbol}`, chain: w.chain, symbol: ev.symbol, url: ev.link,
        lines: [`${NETS[w.chain].label} · ${fmt(ev.amount)} ${ev.symbol}${ev.usd != null ? ' (~$' + fmt(ev.usd) + ')' : ''}`, ev.mc != null ? `MC $${fmt(ev.mc)}` : '', ev.txUrl].filter(Boolean) });
  }
  db.walletEvents.sort((a, b) => b.ts - a.ts); db.walletEvents = db.walletEvents.slice(0, 500);
}
async function walletCycle() {
  for (const w of db.wallets) {
    try { await pollWallet(w); } catch (e) { w.error = e.message; w.lastChecked = Date.now(); }
  }
  save(); broadcast('update', {});
}
let walletTimer;
function scheduleWallets() {
  clearTimeout(walletTimer);
  const tick = async () => { try { await walletCycle(); } catch (e) { console.warn('wallet error', e.message); } walletTimer = setTimeout(tick, Math.max(20, db.settings.walletPollSeconds) * 1000); };
  walletTimer = setTimeout(tick, 1500);
}
function overlap() {
  const since = Date.now() - 24 * 3600e3, m = new Map();
  for (const e of db.walletEvents) if (e.side === 'buy' && e.ts >= since) {
    const k = e.chain + ':' + e.tokenAddress; const o = m.get(k) || { chain: e.chain, symbol: e.symbol, image: e.image, link: e.link, wallets: new Set(), usd: 0 };
    o.wallets.add(e.label); o.usd += e.usd || 0; m.set(k, o);
  }
  return [...m.values()].map(o => ({ ...o, wallets: [...o.wallets] })).sort((a, b) => b.wallets.length - a.wallets.length || b.usd - a.usd).slice(0, 15);
}

// ---------- HTTP ----------
const SECRET_KEYS = ['telegramToken', 'etherscanKey', 'solRpcUrl'];
const publicSettings = () => {
  const s = { ...db.settings };
  for (const k of SECRET_KEYS) { s[k + 'Set'] = !!s[k]; delete s[k]; }
  return s;
};
const body = req => new Promise((res, rej) => { let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) req.destroy(); }); req.on('end', () => { try { res(d ? JSON.parse(d) : {}); } catch (e) { rej(e); } }); });
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const sanitizeRule = r => ({
  id: r.id || Math.random().toString(36).slice(2, 10), name: String(r.name || 'Untitled').slice(0, 80), enabled: r.enabled !== false,
  chains: Array.isArray(r.chains) ? r.chains.map(String).filter(c => NETS[c]) : [], cooldownMin: Math.max(1, Number(r.cooldownMin) || 30),
  conditions: (r.conditions || []).filter(c => OPS[c.op] && c.field && c.value !== '' && !Number.isNaN(Number(c.value))).map(c => ({ field: String(c.field), op: c.op, value: Number(c.value) })),
});
const NUM_SETTINGS = ['topPages', 'pauseSeconds', 'walletPollSeconds', 'minAgeDays', 'moversVolume', 'minLiquidity', 'gainersMinWallets', 'gainersMinBuyUsd', 'gainersWindowMin', 'tradeFetchPerCycle', 'alertCooldownHours'];
const ADDR_OK = { solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/, eth: /^0x[0-9a-fA-F]{40}$/, bsc: /^0x[0-9a-fA-F]{40}$/, base: /^0x[0-9a-fA-F]{40}$/ };
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'), m = req.method;
  try {
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write('retry: 3000\n\n'); clients.add(res); req.on('close', () => clients.delete(res)); return;
    }
    if (url.pathname === '/api/state' && m === 'GET')
      return json(res, 200, { lists, rules: db.rules, wallets: db.wallets.map(w => ({ ...w, cursor: undefined })), walletEvents: db.walletEvents.slice(0, 150),
        overlap: overlap(), history: db.history, settings: publicSettings(), status, nets: NETS });
    if (url.pathname === '/api/rules' && m === 'POST') {
      const r = sanitizeRule(await body(req)); const i = db.rules.findIndex(x => x.id === r.id);
      if (i >= 0) db.rules[i] = r; else db.rules.push(r); save(); return json(res, 200, r);
    }
    if (url.pathname.startsWith('/api/rules/') && m === 'DELETE') { db.rules = db.rules.filter(r => r.id !== url.pathname.split('/').pop()); save(); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/wallets' && m === 'POST') {
      const { chain, address, label } = await body(req);
      if (!NETS[chain]) return json(res, 400, { error: 'Unknown chain' });
      const a = String(address || '').trim();
      if (!ADDR_OK[chain].test(a)) return json(res, 400, { error: 'That does not look like a valid ' + NETS[chain].label + ' address' });
      if (db.wallets.some(w => w.chain === chain && w.address.toLowerCase() === a.toLowerCase())) return json(res, 400, { error: 'Already tracking this wallet' });
      const w = { id: Math.random().toString(36).slice(2, 10), chain, address: a, label: String(label || '').slice(0, 40), cursor: null, lastChecked: null, error: null };
      db.wallets.push(w); save();
      pollWallet(w).catch(e => { w.error = e.message; w.lastChecked = Date.now(); }).finally(() => { save(); broadcast('update', {}); });
      return json(res, 200, { ok: true });
    }
    if (url.pathname.startsWith('/api/wallets/') && m === 'DELETE') {
      const id = url.pathname.split('/').pop(); db.wallets = db.wallets.filter(w => w.id !== id); db.walletEvents = db.walletEvents.filter(e => e.walletId !== id); save(); return json(res, 200, { ok: true });
    }
    if (url.pathname === '/api/settings' && m === 'POST') {
      const s = await body(req), S = db.settings;
      for (const k of NUM_SETTINGS) if (s[k] !== undefined && s[k] !== '' && !Number.isNaN(Number(s[k]))) S[k] = Number(s[k]);
      S.topPages = Math.min(5, Math.max(1, S.topPages)); S.pauseSeconds = Math.max(5, S.pauseSeconds);
      if (['m5', 'h1', 'h6', 'h24'].includes(s.moversWindow)) S.moversWindow = s.moversWindow;
      if (Array.isArray(s.chains)) { const c = s.chains.filter(x => NETS[x]); if (c.length) S.chains = c; }
      if (s.notify) for (const k of Object.keys(S.notify)) if (typeof s.notify[k] === 'boolean') S.notify[k] = s.notify[k];
      if (typeof s.telegramChatId === 'string') S.telegramChatId = s.telegramChatId.trim();
      for (const k of SECRET_KEYS) if (typeof s[k] === 'string' && s[k].trim()) S[k] = s[k].trim();
      for (const k of SECRET_KEYS) if (s['clear_' + k]) S[k] = '';
      save(); buildLists(); broadcast('update', {}); return json(res, 200, publicSettings());
    }
    if (url.pathname === '/api/test-telegram' && m === 'POST') return json(res, 200, await telegram('✅ Memecoin Alerts: Telegram is connected.'));
    if (url.pathname === '/api/test-alert' && m === 'POST') { await notify({ kind: 'movers', title: 'Test alert', chain: 'solana', symbol: 'TEST', url: '', lines: ['This is a test alert.'] }); return json(res, 200, { ok: true }); }
    if (url.pathname === '/api/history' && m === 'DELETE') { db.history = []; save(); return json(res, 200, { ok: true }); }

    const f = url.pathname === '/' ? '/index.html' : url.pathname;
    const root = path.join(__dirname, 'public'), full = path.join(root, path.normalize(f).replace(/^(\.\.[/\\])+/, ''));
    if (!full.startsWith(root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
  } catch (e) { json(res, 400, { error: e.message }); }
}).listen(PORT, HOST, () => {
  console.log(`Memecoin Alerts at http://localhost:${PORT}${MOCK ? '  (MOCK data)' : ''}`);
  scheduleScan(); scheduleWallets();
});
