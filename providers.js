// Data providers: live (GeckoTerminal + Solana RPC + Etherscan V2) and mock.
'use strict';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const NETS = {
  solana: { label: 'SOL', evmId: null, ds: 'solana', tx: 'https://solscan.io/tx/' },
  eth:    { label: 'ETH', evmId: 1,    ds: 'ethereum', tx: 'https://etherscan.io/tx/' },
  bsc:    { label: 'BNB', evmId: 56,   ds: 'bsc', tx: 'https://bscscan.com/tx/' },
  base:   { label: 'Base', evmId: 8453, ds: 'base', tx: 'https://basescan.org/tx/' },
};
// stable / wrapped-native tokens: ignored when reading wallet activity
const IGNORE_TOKENS = new Set([
  'So11111111111111111111111111111111111111112',
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
]);
const IGNORE_SYMBOLS = new Set(['USDT', 'USDC', 'DAI', 'BUSD', 'FDUSD', 'WETH', 'WBNB', 'USDC.E', 'USDBC', 'TUSD']);

// ======================= LIVE =======================
const GT = 'https://api.geckoterminal.com/api/v2';
const GT_GAP = 2300; // GeckoTerminal free tier ≈ 30 calls/min
let gate = Promise.resolve(), lastCall = 0;
function throttle() {
  const p = gate.then(async () => {
    const wait = Math.max(0, lastCall + GT_GAP - Date.now());
    if (wait) await sleep(wait);
    lastCall = Date.now();
  });
  gate = p.catch(() => {});
  return p;
}
async function gt(pathAndQuery, retry = true) {
  await throttle();
  const r = await fetch(GT + pathAndQuery, { headers: { accept: 'application/json;version=20230302' } });
  if (r.status === 429 && retry) { await sleep(15000); return gt(pathAndQuery, false); }
  if (!r.ok) throw new Error(`GeckoTerminal ${r.status}`);
  return r.json();
}
const num = v => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

function parsePools(j, chain) {
  const inc = new Map((j.included || []).filter(x => x.type === 'token').map(x => [x.id, x.attributes]));
  return (j.data || []).map(d => {
    const a = d.attributes || {};
    const tokId = d.relationships?.base_token?.data?.id || '';
    const t = inc.get(tokId) || {};
    const pc = a.price_change_percentage || {}, vol = a.volume_usd || {}, tx = a.transactions || {};
    const img = t.image_url && t.image_url !== 'missing.png' ? t.image_url : null;
    return {
      key: `${chain}:${a.address}`, chain, pairAddress: a.address,
      tokenAddress: t.address || tokId.split('_').slice(1).join('_'),
      symbol: t.symbol || (a.name || '?').split(' / ')[0], name: t.name || a.name, image: img,
      priceUsd: num(a.base_token_price_usd),
      priceChange: { m5: num(pc.m5), h1: num(pc.h1), h6: num(pc.h6), h24: num(pc.h24) },
      volume: { m5: num(vol.m5), h1: num(vol.h1), h6: num(vol.h6), h24: num(vol.h24) },
      liquidity: num(a.reserve_in_usd), marketCap: num(a.market_cap_usd) ?? num(a.fdv_usd), fdv: num(a.fdv_usd),
      createdAt: a.pool_created_at ? Date.parse(a.pool_created_at) : null,
      txns: { h1: { buys: tx.h1?.buys ?? null, sells: tx.h1?.sells ?? null } },
      url: `https://www.geckoterminal.com/${chain}/pools/${a.address}`,
    };
  });
}

const tokenCache = new Map(); // chain:addr -> {ts, v}
async function liveTokenInfo(chain, addr) {
  const k = `${chain}:${addr}`, c = tokenCache.get(k);
  if (c && Date.now() - c.ts < 10 * 60e3) return c.v;
  const j = await gt(`/networks/${chain}/tokens/${addr}`);
  const a = j.data?.attributes || {};
  const v = { symbol: a.symbol, name: a.name, image: a.image_url && a.image_url !== 'missing.png' ? a.image_url : null,
    priceUsd: num(a.price_usd), marketCap: num(a.market_cap_usd) ?? num(a.fdv_usd) };
  tokenCache.set(k, { ts: Date.now(), v });
  return v;
}

// ---- wallets: Solana
async function rpc(url, method, params) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  if (!r.ok) throw new Error(`Solana RPC ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
async function solWallet(w, S) {
  const url = S.solRpcUrl || 'https://api.mainnet-beta.solana.com';
  const first = !w.cursor;
  const sigs = await rpc(url, 'getSignaturesForAddress', [w.address, { limit: first ? 8 : 20, ...(w.cursor ? { until: w.cursor } : {}) }]);
  if (!sigs.length) return { events: [], cursor: w.cursor, silent: first };
  const events = [];
  for (const s of sigs.slice().reverse()) {
    if (s.err) continue;
    await sleep(250);
    const tx = await rpc(url, 'getTransaction', [s.signature, { maxSupportedTransactionVersion: 0, encoding: 'jsonParsed' }]);
    if (!tx?.meta) continue;
    const delta = new Map();
    const add = (list, sign) => (list || []).forEach(b => {
      if (b.owner !== w.address || IGNORE_TOKENS.has(b.mint)) return;
      const amt = Number(b.uiTokenAmount?.uiAmountString ?? b.uiTokenAmount?.uiAmount ?? 0);
      delta.set(b.mint, (delta.get(b.mint) || 0) + sign * amt);
    });
    add(tx.meta.postTokenBalances, 1); add(tx.meta.preTokenBalances, -1);
    for (const [mint, d] of delta) if (Math.abs(d) > 0)
      events.push({ ts: (tx.blockTime || Date.now() / 1000) * 1000, side: d > 0 ? 'buy' : 'sell', tokenAddress: mint, amount: Math.abs(d), tx: s.signature });
  }
  return { events, cursor: sigs[0].signature, silent: first };
}

// ---- wallets: EVM (Etherscan V2 unified API)
async function evmWallet(w, S) {
  if (!S.etherscanKey) throw new Error('Add an Etherscan API key in Settings (works for ETH/BNB/Base)');
  const id = NETS[w.chain].evmId, me = w.address.toLowerCase();
  const u = `https://api.etherscan.io/v2/api?chainid=${id}&module=account&action=tokentx&address=${w.address}&page=1&offset=30&sort=desc&apikey=${S.etherscanKey}`;
  await sleep(350);
  const j = await (await fetch(u)).json();
  if (!Array.isArray(j.result)) {
    if (/no transactions/i.test(j.message || '')) return { events: [], cursor: w.cursor || Date.now(), silent: !w.cursor };
    throw new Error(typeof j.result === 'string' ? j.result : j.message || 'Etherscan error');
  }
  const first = !w.cursor, since = w.cursor || 0;
  const events = [];
  for (const t of j.result.slice().reverse()) {
    const ts = Number(t.timeStamp) * 1000;
    if (ts <= since) continue;
    if (IGNORE_SYMBOLS.has(String(t.tokenSymbol).toUpperCase())) continue;
    const to = t.to.toLowerCase(), from = t.from.toLowerCase();
    if (to !== me && from !== me) continue;
    events.push({ ts, side: to === me ? 'buy' : 'sell', tokenAddress: t.contractAddress, symbol: t.tokenSymbol,
      amount: Number(t.value) / 10 ** Number(t.tokenDecimal || 18), tx: t.hash });
  }
  const newest = j.result.length ? Math.max(...j.result.map(t => Number(t.timeStamp) * 1000)) : (w.cursor || Date.now());
  return { events, cursor: newest, silent: first };
}

const live = {
  mock: false,
  trending: async c => parsePools(await gt(`/networks/${c}/trending_pools?include=base_token&duration=1h`), c),
  top: async (c, page) => parsePools(await gt(`/networks/${c}/pools?include=base_token&page=${page}&sort=h24_volume_usd_desc`), c),
  newPools: async c => parsePools(await gt(`/networks/${c}/new_pools?include=base_token`), c),
  trades: async (c, pool, minUsd) => {
    const j = await gt(`/networks/${c}/pools/${pool}/trades?trade_volume_in_usd_greater_than=${minUsd}`);
    return (j.data || []).map(d => d.attributes).filter(a => a.kind === 'buy')
      .map(a => ({ w: a.tx_from_address, usd: Number(a.volume_in_usd), t: Date.parse(a.block_timestamp) }));
  },
  tokenInfo: liveTokenInfo,
  wallet: (w, S) => (w.chain === 'solana' ? solWallet(w, S) : evmWallet(w, S)),
};

// ======================= MOCK =======================
function makeMock() {
  const rnd = (a, b) => a + Math.random() * (b - a);
  const NAMES = ['PEPE2', 'DOGEKING', 'WIFHAT', 'MOONCAT', 'BONKER', 'FROGGY', 'SHIBX', 'CATWIF', 'TURBO9', 'HODLER', 'ZOOMER', 'APEX'];
  const store = {};
  Object.keys(NETS).forEach(c => store[c] = NAMES.map((n, i) => ({
    chain: c, i, sym: n, mc: rnd(5e4, 5e6),
    createdAt: Date.now() - (i < 5 ? rnd(100, 600) * 864e5 : rnd(2, 500) * 60e3),
  })));
  const pool = m => ({
    key: `${m.chain}:${m.chain}-pool-${m.i}`, chain: m.chain, pairAddress: `${m.chain}-pool-${m.i}`,
    tokenAddress: `${m.chain}-token-${m.i}`, symbol: m.sym, name: m.sym + ' Coin', image: null,
    priceUsd: rnd(0.00001, 0.05),
    priceChange: { m5: rnd(-10, 40), h1: rnd(-20, 120), h6: rnd(-30, 200), h24: rnd(-40, 300) },
    volume: { m5: rnd(0, 20000), h1: rnd(1000, 90000), h6: rnd(5000, 300000), h24: rnd(20000, 1e6) },
    liquidity: rnd(8000, 250000), marketCap: m.mc * rnd(0.9, 1.1), fdv: m.mc, createdAt: m.createdAt,
    txns: { h1: { buys: Math.floor(rnd(2, 300)), sells: Math.floor(rnd(2, 250)) } },
    url: 'https://www.geckoterminal.com',
  });
  return {
    mock: true,
    trending: async c => store[c].filter(m => m.i >= 3 && m.i <= 8).map(pool),
    top: async (c, p) => (p === 1 ? store[c].filter(m => m.i < 5).map(pool) : []),
    newPools: async c => store[c].filter(m => m.i >= 7).map(pool),
    trades: async () => {
      const n = Math.floor(rnd(0, 9));
      return Array.from({ length: n }, () => ({ w: 'wallet' + Math.floor(rnd(0, 12)), usd: rnd(100, 900), t: Date.now() - rnd(0, 50) * 60e3 }));
    },
    tokenInfo: async (c, a) => ({ symbol: 'MOCK' + (a.slice(-2)), name: 'Mock token', image: null, priceUsd: 0.002, marketCap: 400000 }),
    wallet: async w => {
      const mk = () => ({ ts: Date.now(), side: Math.random() < 0.75 ? 'buy' : 'sell', tokenAddress: `${w.chain}-token-${Math.floor(rnd(0, 12))}`,
        amount: Math.floor(rnd(1e4, 5e6)), tx: 'tx' + Math.random().toString(36).slice(2, 10) });
      if (!w.cursor) return { events: [mk(), mk()], cursor: Date.now(), silent: true };
      return { events: Math.random() < 0.6 ? [mk()] : [], cursor: Date.now(), silent: false };
    },
  };
}

module.exports = { live, makeMock, NETS };
