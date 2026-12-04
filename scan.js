// scan.js — KG.TOKEN Scan: AI chart analysis pipeline with risk guardrails
import { marketContext, candlesSince, fmtP } from './market.js';

const ENV = process.env;
const PROVIDER = (ENV.AI_PROVIDER || (ENV.OPENAI_API_KEY && !ENV.ANTHROPIC_API_KEY ? 'openai' : 'anthropic')).toLowerCase();
const RAWKEY = String(ENV.AI_KEY || (PROVIDER === 'openai' ? ENV.OPENAI_API_KEY : ENV.ANTHROPIC_API_KEY) || '');
// tolerate spaces, line breaks or extra text copied around the key
const KEY = ((RAWKEY.replace(/\s+/g, '').match(/sk-[A-Za-z0-9_\-]{20,}/) || [RAWKEY.trim()])[0]);
const AVER = ENV.ANTHROPIC_VERSION || '2023-06-01';
export const keyInfo = () => ({ provider: PROVIDER, start: KEY.slice(0, 11), end: KEY.slice(-3), len: KEY.length, rawLen: RAWKEY.length });
const MODEL_FAST = ENV.AI_MODEL_FAST || (PROVIDER === 'openai' ? 'gpt-4o-mini' : 'claude-haiku-5-5');
const MODEL_PRO = ENV.AI_MODEL_PRO || (PROVIDER === 'openai' ? 'gpt-4o' : 'claude-sonnet-5-5');
const DAILY_UNITS = +(ENV.SCAN_DAILY || 10);
const MONTH_CAP_USD = +(ENV.SCAN_CAP_USD || 9.2);           // ≈ 800 som per subscription month
const UNITS = { quick: 0.5, pro: 1, deep: 2 };
// $ per 1M tokens [input, output]; override with AI_PRICES='{"model":[in,out]}'
const PRICES = Object.assign({ haiku: [1, 5], sonnet: [3, 15], opus: [5, 25], 'gpt-4o-mini': [0.15, 0.6], 'gpt-4o': [2.5, 10], 'gpt-4.1-mini': [0.4, 1.6], 'gpt-4.1': [2, 8] }, (() => { try { return JSON.parse(ENV.AI_PRICES || '{}'); } catch { return {}; } })());
const MOCK = ENV.AI_MOCK === '1';
export const scanConfigured = () => !!KEY || MOCK;

function priceOf(model) { const k = Object.keys(PRICES).sort((a, b) => b.length - a.length).find(k => model.includes(k)); return PRICES[k] || [3, 15]; }

// ---------------- AI adapters ----------------
async function callAI({ model, system, image, mime, text, maxTokens = 1800 }) {
  if (MOCK) return mockAI(system, text);
  const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 70000);
  try {
    if (PROVIDER === 'openai') {
      const content = []; if (image) content.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${image}`, detail: 'high' } }); content.push({ type: 'text', text });
      const r = await fetch('https://api.openai.com/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
        body: JSON.stringify({ model, max_tokens: maxTokens, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content }] }) });
      const j = await r.json(); if (!r.ok) throw new Error('ai ' + r.status + ' ' + JSON.stringify(j).slice(0, 300));
      return { text: j.choices[0].message.content, inT: j.usage.prompt_tokens, outT: j.usage.completion_tokens, model };
    }
    const content = []; if (image) content.push({ type: 'image', source: { type: 'base64', media_type: mime, data: image } }); content.push({ type: 'text', text });
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: ac.signal, headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': AVER },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }],
        // ask for a tool call (structured JSON); plain-text JSON is still accepted below
        tools: [{ name: 'submit', description: 'Submit the final JSON object exactly as specified in the instructions.', input_schema: { type: 'object', additionalProperties: true } }],
        tool_choice: { type: 'auto' } }) });
    const j = await r.json(); if (!r.ok) throw new Error('ai ' + r.status + ' ' + JSON.stringify(j).slice(0, 300));
    const tu = (j.content || []).find(c => c.type === 'tool_use');
    const outText = tu ? JSON.stringify(tu.input) : (j.content || []).map(c => c.text || '').join('');
    return { text: outText, inT: j.usage.input_tokens, outT: j.usage.output_tokens, model };
  } finally { clearTimeout(tm); }
}
function parseJSON(t) {
  const s = String(t || ''); const a = s.indexOf('{'), b = s.lastIndexOf('}'); if (a < 0 || b < a) throw new Error('no json');
  let x = s.slice(a, b + 1);
  try { return JSON.parse(x); } catch {}
  // light repair: strip // comments outside strings, trailing commas, smart quotes
  x = x.replace(/[\u201C\u201D]/g, '\\"').replace(/,\s*([}\]])/g, '$1');
  let out = '', inS = false, esc = false;
  for (let i = 0; i < x.length; i++) { const c = x[i];
    if (inS) { out += c; if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inS = false; continue; }
    if (c === '"') { inS = true; out += c; continue; }
    if (c === '/' && x[i + 1] === '/') { while (i < x.length && x[i] !== '\n') i++; continue; }
    out += c; }
  return JSON.parse(out);
}
// call the model and parse JSON; one retry with a stricter instruction if the JSON is broken
async function askJSON(args) {
  let usd = 0, last;
  for (let i = 0; i < 2; i++) {
    const c = await callAI(i ? { ...args, text: args.text + '\n\nIMPORTANT: your previous answer was not valid JSON. Call the submit tool (or answer with ONE valid JSON object only): no comments, no trailing commas, escape quotes inside strings.' } : args);
    usd += cost(c);
    try { return { obj: parseJSON(c.text), usd }; } catch (e) { last = e; }
  }
  throw last;
}
const cost = c => (c.inT * priceOf(c.model)[0] + c.outT * priceOf(c.model)[1]) / 1e6;

// ---------------- prompts ----------------
const LANG = { ky: 'Kyrgyz (Cyrillic script, use the letters ң ө ү correctly; trading terms like EMA, RSI, ATR, BOS, R:R may stay in Latin)', ru: 'Russian' };

const READ_SYS = `You are a precise chart-reading engine. You look at a trading chart screenshot and extract facts. You never guess silently: if something is not visible, use null.
Return ONLY a JSON object:
{
 "is_chart": boolean,                 // false if the image is not a price chart
 "symbol": string|null,               // ticker exactly as shown, e.g. "BTCUSDT", "ACT/USDT", "XAUUSD"
 "exchange": string|null,             // Binance, Bybit, OKX, TradingView, MT4, MT5 ... if visible
 "market": "spot"|"futures"|"forex"|"stock"|"index"|"commodity"|"unknown",
 "timeframe": string|null,            // as shown: "1m","15m","1h","4h","1D" ...
 "last_price": number|null,           // the current/last price shown
 "axis": [{"price": number, "y": number}],  // 3-6 labelled ticks of the PRICE axis; y = vertical position of that label as a fraction of FULL image height (0 = top, 1 = bottom). Read them carefully; they are used to draw levels.
 "plot_x": [number, number],          // left and right edge of the candle plotting area as fractions of image width
 "log_scale": boolean,
 "visible_indicators": [string],      // e.g. "EMA 20", "MA(7)", "BOLL", "MACD", "RSI", "Volume"
 "user_drawings": [string],           // trend lines, horizontal levels, boxes drawn by the user, with approximate prices
 "price_action": string,              // 2-4 sentences in English: structure of the visible candles, recent impulse/correction, notable wicks, consolidation, breakouts
 "patterns": [string],                // visible chart/candle patterns
 "notes": string                      // anything else relevant (e.g. order book shown, funding shown, liquidation lines)
}`;

const PLAN_SYS = (lang) => `You are a senior crypto & FX technical analyst and risk manager with 15 years of prop-trading experience. Your #1 priority is protecting the trader's capital; your #2 priority is a clear, executable plan. You are writing for retail traders who will act on your levels, so precision and honesty matter more than giving a trade every time.

You receive: (1) the trader's chart screenshot, (2) facts already read from it, (3) REAL market data computed by our server from exchange candles on several timeframes (trend, EMA 20/50/200, RSI + divergences, MACD, ADX/DI, ATR, Bollinger squeeze, volume, swing structure HH/HL/LH/LL and BOS, clustered support/resistance with touch counts, equal highs/lows = liquidity pools, Fibonacci of the last major leg, daily pivots, candle patterns, derivatives: funding, open interest change, long/short ratios). If real data is missing, rely on the screenshot only and lower the quality.

Work through this checklist internally before answering (do not output the checklist):
A. Higher-timeframe context: 1D and 4H trend, where price sits inside the higher-timeframe range (premium/discount), distance to EMA 200 in ATR, major levels within 2 ATR that could block the move.
B. Execution timeframe (the screenshot's timeframe, else 1H): structure (HH/HL vs LH/LL), last BOS / change of character, impulse vs correction, compression or expansion.
C. Confluence for the entry zone: S/R with ≥2 touches, EMA, fib 0.5-0.786, pivot, liquidity sweep and reclaim, round number. Require at least 3 independent confluences for quality ≥7.
D. Momentum: RSI regime (40-60 neutral, >70/<30 stretched), RSI divergences, MACD histogram turning, ADX (>25 trending, <20 ranging — favour mean-reversion in ranges, breakouts only with volume).
E. Volume & participation: breakout/impulse confirmed by volume ≥1.3× average? Up-volume share.
F. Liquidity: equal highs/lows and obvious stop clusters just beyond levels — do not place the stop exactly there; expect sweeps. Prefer entries after a sweep and reclaim.
G. Derivatives (crypto): funding > +0.05% or top-trader long/short extreme → crowded longs, risk of long squeeze (and vice versa). OI rising with price = genuine trend; OI rising against price = fuel for squeeze.
H. Volatility: stop must sit beyond the invalidating structure AND at least 0.6× ATR of the execution timeframe away from entry, but not more than ~3× ATR of the 4H. Targets must be real levels (next S/R, liquidity pool, fib extension), not arbitrary percentages.
I. Reward/risk: target 1 ≥ 1R, final target ≥ 2R. If the nearest opposing higher-timeframe level is closer than 1R, there is no trade.
J. Timing: price far from the entry zone (>1.5 ATR) → use a limit entry at the zone, not market. Never chase extended candles.
K. Counter-trend trades against both 1D and 4H trend are allowed only with strong reversal evidence (sweep + divergence + volume) and max quality 5.
L. If the setup is unclear, mixed or late, the correct answer is "wait" with the exact condition to wait for. A good "wait" is better than a bad trade.

Quality score 1-10: 9-10 rare, everything aligned on all timeframes with strong confluence and ≥3R; 7-8 strong; 5-6 tradable but with caveats; ≤4 do not trade → decision "wait".
All prices must be consistent with the CURRENT price and the price precision of the asset. For long: stop < entry < t1 < t2 < t3. For short: stop > entry > t1 > t2 > t3.

Write every human-readable text field in ${LANG[lang] || LANG.ky}. Be concrete: name the actual levels and indicators; no generic filler, no promises of profit.

Return ONLY a JSON object:
{
 "decision": "long"|"short"|"wait",
 "quality": integer 1-10,
 "entry": number|null, "entry_type": "market"|"limit"|"stop", "entry_zone": [number, number]|null,
 "stop": number|null,
 "targets": [number, number, number] | [],
 "exec_tf": string,
 "trend": {"1d": {"dir": "up"|"down"|"range", "note": string}, "4h": {...}, "1h": {...}, "15m": {...}},
 "summary": string,               // 2-3 sentences: the main idea of the trade or why to wait
 "reasons": [string],             // 3-6 concrete confluences with levels/values
 "risks": [string],               // 2-4 concrete risks (opposing levels, crowded positioning, news-sensitivity, low volume...)
 "invalidation": string,          // exact condition that cancels the idea (e.g. "1H close below 0.00700")
 "management": string,            // what to do at T1/T2 (partial take-profit, move stop to entry...), max risk 1-2% of deposit
 "wait_for": string|null,         // if decision is wait: the exact trigger to look for; else null
 "key_levels": [{"price": number, "type": "support"|"resistance"|"trigger", "label": string}],  // 2-5 most important levels to watch (always fill, especially when waiting); label is 1-3 words
 "alt_scenario": string           // the opposite scenario and what would confirm it
}`;

const REVIEW_SYS = (lang) => `You are the head of risk at a trading desk. A senior analyst produced the plan below from the same chart and real market data. Your job is to try to BREAK it: find every reason it could fail (higher-timeframe levels in the way, stop inside a liquidity pool or too tight vs ATR, targets not at real levels, crowded positioning, divergence against the trade, low volume breakout, late entry, counter-trend without evidence, wrong price precision, inconsistent numbers).
Then output the corrected FINAL plan. Fix levels if needed, lower the quality if justified, or change the decision to "wait" if the trade does not survive the review. Do not raise quality unless clearly underestimated.
Write all text in ${LANG[lang] || LANG.ky}. Return ONLY the same JSON schema as the plan, plus "review": string (2-4 sentences: what you checked and what you changed).`;

// ---------------- helpers ----------------
function compactCtx(ctx) {
  if (!ctx || !ctx.ok) return { available: false, reason: ctx && ctx.reason };
  const c = { ...ctx }; const raw = c._raw1h; delete c._raw1h;
  if (raw) c.last30_1h_ohlc = raw.slice(-30).map(x => [fmtP(x.o), fmtP(x.h), fmtP(x.l), fmtP(x.c)]);
  return c;
}
function yMapper(read) {
  const ax = (read && Array.isArray(read.axis) ? read.axis : []).filter(a => isFinite(a.price) && isFinite(a.y) && a.y >= 0 && a.y <= 1);
  if (ax.length < 2) return null;
  const log = !!read.log_scale && ax.every(a => a.price > 0); const f = p => log ? Math.log(p) : p;
  const n = ax.length, mx = ax.reduce((s, a) => s + f(a.price), 0) / n, my = ax.reduce((s, a) => s + a.y, 0) / n;
  let sxx = 0, sxy = 0; ax.forEach(a => { sxx += (f(a.price) - mx) ** 2; sxy += (f(a.price) - mx) * (a.y - my); });
  if (!sxx) return null; const k = sxy / sxx; if (k >= 0) return null; // higher price must be higher on screen
  return p => { const y = my + k * (f(p) - mx); return y > -0.2 && y < 1.2 ? +y.toFixed(4) : null; };
}

export function validate(plan, ctx, read) {
  const flags = []; let cap = 10; const P = { ...plan };
  const tf = (ctx && ctx.ok && ctx.tf) || {}; const exec = tf['1h'] || tf['4h'] || tf['15m'] || null; const h4 = tf['4h'];
  const price = (ctx && ctx.ok && ctx.price) || (read && read.last_price) || P.entry;
  P.quality = Math.max(1, Math.min(10, Math.round(+P.quality || 1)));
  if (!['long', 'short', 'wait'].includes(P.decision)) P.decision = 'wait';
  if (P.decision !== 'wait') {
    const L = P.decision === 'long'; let t = (P.targets || []).map(Number).filter(isFinite);
    t = [...new Set(t)].sort((a, b) => L ? a - b : b - a);
    const e = +P.entry, s = +P.stop;
    if (!isFinite(e) || !isFinite(s) || !t.length) { flags.push('incomplete_plan'); P.decision = 'wait'; }
    else if (L ? !(s < e && t[0] > e) : !(s > e && t[0] < e)) { flags.push('levels_wrong_side'); P.decision = 'wait'; }
    else {
      t = t.filter(x => L ? x > e : x < e).slice(0, 3); P.targets = t;
      const risk = Math.abs(e - s); P.rr = t.map(x => +(Math.abs(x - e) / risk).toFixed(2));
      P.riskPct = +(risk / e * 100).toFixed(2);
      if (exec && exec.atr) { const a = +exec.atr; P.stopAtr = +(risk / a).toFixed(2); if (risk < 0.45 * a) { flags.push('stop_too_tight_vs_atr'); cap = Math.min(cap, 5); } }
      if (h4 && h4.atr && risk > 3.5 * h4.atr) { flags.push('stop_very_wide'); cap = Math.min(cap, 6); }
      const last = P.rr[P.rr.length - 1] || 0; if (last < 1.5) { flags.push('low_reward_risk'); cap = Math.min(cap, 4); } else if (P.rr[0] < 0.8) { flags.push('t1_below_1r'); cap = Math.min(cap, 6); }
      if (price && Math.abs(e - price) / price > 0.25) { flags.push('entry_far_from_price'); P.decision = 'wait'; }
      if (exec && exec.atr && price && Math.abs(e - price) > 1.5 * exec.atr && P.entry_type === 'market') P.entry_type = 'limit';
      const d1 = tf['1d'] && tf['1d'].trend, d4 = h4 && h4.trend;
      if ((L && d1 === 'down' && d4 === 'down') || (!L && d1 === 'up' && d4 === 'up')) { flags.push('against_htf_trend'); cap = Math.min(cap, 5); }
      const der = ctx && ctx.derivatives; if (der && isFinite(der.funding)) { if (L && der.funding > 0.0005) { flags.push('crowded_longs'); cap = Math.min(cap, 6); } if (!L && der.funding < -0.0005) { flags.push('crowded_shorts'); cap = Math.min(cap, 6); } }
      // position sizing for 1% account risk
      P.sizing = { accountRiskPct: 1, positionPctOfDeposit: +(1 / P.riskPct * 100).toFixed(0), maxLeverage: Math.max(1, Math.min(10, Math.floor(100 / (P.riskPct * 2.2)))) };
    }
  }
  if (!ctx || !ctx.ok) { flags.push('no_market_data'); cap = Math.min(cap, 6); }
  if (read && read.is_chart === false) { P.decision = 'wait'; flags.push('not_a_chart'); cap = 1; }
  P.quality = Math.min(P.quality, cap);
  if (P.decision !== 'wait' && P.quality <= 3) { flags.push('quality_too_low'); P.decision = 'wait'; }
  if (P.decision === 'wait') { P.targets = []; P.rr = []; delete P.sizing; }
  P.flags = flags; P.price = price;
  const ym = yMapper(read);
  P.key_levels = (Array.isArray(P.key_levels) ? P.key_levels : []).filter(k => k && isFinite(+k.price)).slice(0, 5).map(k => ({ price: +k.price, type: ['support', 'resistance', 'trigger'].includes(k.type) ? k.type : 'trigger', label: String(k.label || '').slice(0, 40) }));
  if (ym) { P.y = { entry: P.entry ? ym(+P.entry) : null, stop: P.stop ? ym(+P.stop) : null, targets: (P.targets || []).map(ym), price: price ? ym(+price) : null, keys: P.key_levels.map(k => ym(k.price)) }; P.plotX = Array.isArray(read.plot_x) ? read.plot_x : [0, 0.86]; }
  return P;
}

// ---------------- pipeline ----------------
export async function runScan({ image, mime, mode, lang }) {
  const steps = []; let usd = 0; const t0 = Date.now();
  const fast = MODEL_FAST, pro = mode === 'quick' ? MODEL_FAST : MODEL_PRO;
  // Stage A: read chart
  let read; try { const a = await askJSON({ model: fast, system: READ_SYS, image, mime, text: 'Read this chart. Call the submit tool with the JSON object.', maxTokens: 900 }); usd += a.usd; read = a.obj; } catch (e) { if (/^Error: ai /.test(String(e))) throw e; read = { is_chart: true }; }
  steps.push('read');
  if (read.is_chart === false) return { ok: true, plan: validate({ decision: 'wait', quality: 1, summary: lang === 'ru' ? 'На изображении не найден ценовой график. Загрузите скриншот свечного графика.' : 'Сүрөттө баа графиги табылган жок. Шамдуу графиктин скриншотун жүктөңүз.' }, null, read), read, usd, ms: Date.now() - t0 };
  // Stage B: real market data (parallel-safe, short)
  let ctx = null; try { ctx = await marketContext(read.symbol, read.exchange); } catch (e) { ctx = { ok: false, reason: 'error' }; }
  steps.push('market');
  const data = JSON.stringify({ chart: read, market: compactCtx(ctx) });
  const b = await askJSON({ model: pro, system: PLAN_SYS(lang), image, mime, text: 'FACTS AND REAL MARKET DATA (JSON):\n' + data + '\n\nProduce the trading plan now. Call the submit tool with the JSON object.', maxTokens: 2400 });
  usd += b.usd; let plan = b.obj; steps.push('plan');
  // Stage C: Deep review
  if (mode === 'deep') {
    try { const c = await askJSON({ model: MODEL_PRO, system: REVIEW_SYS(lang), image, mime, text: 'MARKET DATA:\n' + data + '\n\nANALYST PLAN:\n' + JSON.stringify(plan) + '\n\nReview and submit the final plan. Call the submit tool with the JSON object.', maxTokens: 2600 }); usd += c.usd; plan = c.obj; } catch (e) { if (/^Error: ai /.test(String(e))) throw e; } steps.push('review');
  }
  const final = validate(plan, ctx, read);
  final.symbol = (ctx && ctx.symbol) || read.symbol; final.exchange = read.exchange; final.tf = read.timeframe || final.exec_tf; final.source = ctx && ctx.ok ? ctx.source : null;
  final.marketOk = !!(ctx && ctx.ok); final.mtf = ctx && ctx.ok ? Object.fromEntries(Object.entries(ctx.tf).map(([k, v]) => [k, { trend: v.trend, rsi: v.rsi, adx: v.adx }])) : null;
  final.derivatives = ctx && ctx.derivatives || null;
  final.debug = { readSym: read.symbol || null, readTf: read.timeframe || null, axis: (read.axis || []).length, market: ctx ? (ctx.ok ? 'ok:' + ctx.source : ctx.reason) : 'none' };
  return { ok: true, plan: final, usd, ms: Date.now() - t0, steps };
}

// ---------------- quota / cost ----------------
export function quota(rec, mode) {
  const day = new Date().toISOString().slice(0, 10), mon = new Date().toISOString().slice(0, 7);
  rec.day = rec.day === day ? rec.day : (rec.units = 0, day);
  if (rec.mon !== mon) { rec.mon = mon; rec.usd = 0; }
  const u = UNITS[mode] || 1;
  if ((rec.units || 0) + u > DAILY_UNITS + 1e-9) return { ok: false, code: 'limit_day' };
  if ((rec.usd || 0) >= MONTH_CAP_USD) return { ok: false, code: 'limit_month' };
  return { ok: true, u };
}

// ---------------- outcome tracking ----------------
export async function checkSignals(list, log) {
  const now = Date.now();
  for (const s of list) {
    if (s.status && !['open', 'pending'].includes(s.status)) continue;
    if (now - s.t > 7 * 864e5) { s.status = s.status === 'pending' ? 'not_triggered' : 'expired'; continue; }
    let C; try { C = await candlesSince(s.symbol, s.t); } catch { continue; }
    if (!C || !C.length) continue;
    const L = s.side === 'long'; let st = s.status || (s.entryType === 'market' ? 'open' : 'pending'); let hit = s.hit || 0;
    for (const c of C) {
      if (st === 'pending') { if (c.l <= s.entry && c.h >= s.entry) st = 'open'; else continue; }
      const stopHit = L ? c.l <= s.stop : c.h >= s.stop;
      if (stopHit) { st = hit ? 'tp' + hit + '_then_sl' : 'sl'; break; }
      for (let i = s.targets.length - 1; i >= 0; i--) if (L ? c.h >= s.targets[i] : c.l <= s.targets[i]) { hit = Math.max(hit, i + 1); break; }
      if (hit === s.targets.length) { st = 'tp' + hit; break; }
    }
    s.hit = hit; s.status = st; s.checked = now;
  }
}
export function signalStats(list) {
  const done = list.filter(s => s.status && !['open', 'pending'].includes(s.status));
  const tr = done.filter(s => s.status !== 'not_triggered' && s.status !== 'expired' || s.hit);
  const win = tr.filter(s => (s.hit || 0) >= 1).length;
  return { total: list.length, closed: tr.length, open: list.filter(s => s.status === 'open' || s.status === 'pending').length, tp1plus: win, winRate: tr.length ? +(win / tr.length * 100).toFixed(1) : null, byStatus: done.reduce((m, s) => (m[s.status] = (m[s.status] || 0) + 1, m), {}) };
}

// ---------------- mock (tests only) ----------------
function mockAI(system, text) {
  if (system === READ_SYS) return { text: JSON.stringify({ is_chart: true, symbol: 'BTCUSDT', exchange: 'Binance', market: 'spot', timeframe: '1h', last_price: 96040, axis: [{ price: 99000, y: 0.2545 }, { price: 96200, y: 0.509 }, { price: 93400, y: 0.7636 }], plot_x: [0, 0.88], log_scale: false, visible_indicators: [], user_drawings: [], price_action: 'mock', patterns: [], notes: '' }), inT: 2500, outT: 300, model: MODEL_FAST };
  const lng = /Russian/.test(system) ? 'ru' : 'ky';
  const p = { decision: 'long', quality: 7, entry: 96040, entry_type: 'limit', entry_zone: [95900, 96100], stop: 94940, targets: [97240, 98440, 99840], exec_tf: '1h', trend: { '1d': { dir: 'up', note: 'EMA 200 үстүндө' }, '4h': { dir: 'up', note: 'HH/HL' }, '1h': { dir: 'range', note: 'коррекция' }, '15m': { dir: 'up', note: 'BOS' } },
    summary: lng === 'ru' ? 'Тестовый план.' : 'Тест план.', reasons: ['R1', 'R2', 'R3'], risks: ['K1', 'K2'], invalidation: '1H < 94 940', management: 'T1 → BE', wait_for: null, alt_scenario: 'alt', review: /head of risk/.test(system) ? 'checked' : undefined };
  return { text: JSON.stringify(p), inT: 7000, outT: 1100, model: MODEL_PRO };
}
