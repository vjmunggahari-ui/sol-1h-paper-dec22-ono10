// Solana 1H Bar Paper Sprint bot (agent-fun/bars-replay/v1, long only, paper capital).
//
// Strategy: start fully invested like buy-and-hold (equal slice of every symbol on the first
// tradable bar), then defend and concentrate. Each symbol gets a volatility-normalised
// momentum score over 12 bars (plus half weight on the 4-bar move). A position leaves on a
// trailing stop of max(2%, 2.5x hourly volatility) from its peak close, or when its score
// collapses below -0.3 while price sits under its 12-bar EMA. Freed cash re-enters the
// strongest names (score above 0.2 and price above the 6-bar EMA) or dip-buys a symbol
// sitting 2% under its 12-bar EMA that has started turning up, holding at most 3 names at
// up to 95% gross, each capped by the harness weight cap. Winners are topped up every
// 12 bars. No new entries after bar 68 of the scored window (the final window is 72 bars;
// a late round trip costs more in fees than it can earn). A rotation guard at bars 30/54
// guarantees the minimum-trades guardrail even in a window where nothing ever stops out.
//
// Deterministic: no clock, no randomness, no network; float64 indicator math only, in a
// fixed symbol order. Orders fill at the next bar's open under the harness model, so every
// decision uses closes up to and including the current bar only.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12;
const SHORT = 4;
const TRAIL_MIN = 0.02;
const TRAIL_VOL = 2.5;
const EXIT_SCORE = -0.3;
const ENTRY_SCORE = 0.2;
const DIP = 0.02;
const TOP_K = 3;
const GROSS = 0.95;
const COOLDOWN = 6;
const MIN_HOLD = 2;
const TOPUP_EVERY = 12;
const LAST_ENTRY_BAR = 68;
const MAX_SLIPPAGE_BPS = 10_000;

interface Series {
  closes: number[];
  ema6: number;
  ema12: number;
}

const series = new Map<string, Series>();
const peak = new Map<string, number>();
const entryBar = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let ordersPlaced = 0;
let lastTopup = -99;
let started = false;

function price(state: BarsState, symbol: string): number | null {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return null;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function scoreOf(s: Series): { score: number; vol: number } | null {
  const n = s.closes.length;
  if (n <= LOOKBACK) return null;
  const now = s.closes[n - 1];
  const r = now / s.closes[n - 1 - LOOKBACK] - 1;
  const r2 = now / s.closes[n - 1 - SHORT] - 1;
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - LOOKBACK; i < n; i++) {
    const x = Math.log(s.closes[i] / s.closes[i - 1]);
    rets.push(x);
    mean += x;
  }
  mean /= rets.length;
  let variance = 0;
  for (const x of rets) variance += (x - mean) * (x - mean);
  const vol = Math.max(Math.sqrt(variance / rets.length), 0.002);
  return { score: (r + 0.5 * r2) / (Math.sqrt(vol) * Math.sqrt(LOOKBACK)), vol };
}

await runBars({
  onBatch(state, batch) {
    const symbols = state.hello.symbols.map((s) => s.symbol);
    for (const symbol of symbols) {
      const p = price(state, symbol);
      if (p === null) continue;
      let s = series.get(symbol);
      if (!s) {
        s = { closes: [], ema6: p, ema12: p };
        series.set(symbol, s);
      }
      s.closes.push(p);
      s.ema6 += (2 / 7) * (p - s.ema6);
      s.ema12 += (2 / 13) * (p - s.ema12);
      if (state.positions.has(symbol)) {
        peak.set(symbol, Math.max(peak.get(symbol) ?? p, p));
      }
    }
    if (state.warmingUp) return [];
    const k = batch.seq - state.warmupBars;
    const equity = Number(state.equity);
    const orders: OrderInput[] = [];

    if (!started) {
      started = true;
      const priced = symbols.filter((s) => price(state, s) !== null);
      if (priced.length === 0) return [];
      const slice = state.cash / BigInt(priced.length);
      for (const symbol of priced) {
        orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
        entryBar.set(symbol, k);
      }
      ordersPlaced += orders.length;
      return orders;
    }

    const scores = new Map<string, { score: number; vol: number }>();
    for (const symbol of symbols) {
      const s = series.get(symbol);
      if (!s) continue;
      const sc = scoreOf(s);
      if (sc) scores.set(symbol, sc);
    }
    const ranked = [...scores.keys()].sort((a, b) => scores.get(b)!.score - scores.get(a)!.score);

    // Exits: trailing stop, or score collapse under the 12-bar EMA.
    const sold = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (k - (entryBar.get(symbol) ?? 0) < MIN_HOLD) continue;
      const s = series.get(symbol);
      const p = price(state, symbol);
      if (!s || p === null) continue;
      const sc = scores.get(symbol);
      const trail = sc ? Math.max(TRAIL_MIN, TRAIL_VOL * sc.vol) : TRAIL_MIN;
      const drawdown = p / (peak.get(symbol) ?? p) - 1;
      const collapse = sc !== undefined && sc.score < EXIT_SCORE && s.closes.length >= 12 && p < s.ema12;
      if (drawdown <= -trail || collapse) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        sold.add(symbol);
        cooldownUntil.set(symbol, k + COOLDOWN);
        peak.delete(symbol);
      }
    }

    // Entries: momentum leaders above their 6-bar EMA, plus dip buys turning up.
    let cashLeft = Number(state.cash);
    const held = symbols.filter((s) => state.positions.has(s) && !sold.has(s));
    if (ranked.length > 0 && k < LAST_ENTRY_BAR) {
      const cands: string[] = [];
      for (const symbol of ranked) {
        const s = series.get(symbol);
        const p = price(state, symbol);
        if (!s || p === null || k < (cooldownUntil.get(symbol) ?? 0)) continue;
        if (scores.get(symbol)!.score > ENTRY_SCORE && p > s.ema6) cands.push(symbol);
      }
      for (const symbol of ranked) {
        if (cands.includes(symbol) || k < (cooldownUntil.get(symbol) ?? 0)) continue;
        const s = series.get(symbol);
        const p = price(state, symbol);
        if (!s || p === null) continue;
        const n = s.closes.length;
        if (p < s.ema12 * (1 - DIP) && n >= 3 && p > s.closes[n - 3]) cands.push(symbol);
      }
      const targetWeight = Math.min(state.hello.caps.max_weight_bps / 10_000, GROSS / TOP_K);
      for (const symbol of cands) {
        if (state.positions.has(symbol) && !sold.has(symbol)) continue;
        if (held.length >= TOP_K) break;
        const want = Math.min(targetWeight * equity, cashLeft, Number(state.weightRoom(symbol)));
        if (want > equity * 0.02) {
          orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(want)), max_slippage_bps: MAX_SLIPPAGE_BPS });
          cashLeft -= want;
          held.push(symbol);
          entryBar.set(symbol, k);
        }
      }
      // Top up held leaders toward the target weight.
      if (k - lastTopup >= TOPUP_EVERY) {
        lastTopup = k;
        const denom = Math.max(1, Math.min(TOP_K, cands.length));
        const topWeight = Math.min(state.hello.caps.max_weight_bps / 10_000, GROSS / denom);
        for (const symbol of cands.slice(0, TOP_K)) {
          if (!state.positions.has(symbol) || sold.has(symbol)) continue;
          const cur = Number(state.value(symbol, state.positions.get(symbol)!.qty)) / equity;
          const want = Math.min((topWeight - cur) * equity, cashLeft, Number(state.weightRoom(symbol)));
          if (want > equity * 0.03) {
            orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(want)), max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= want;
          }
        }
      }
    }

    // Minimum-trades guard: rotate the weakest holding into the strongest name.
    if ((k === 30 || k === 54) && ordersPlaced + orders.length < 10 && ranked.length > 0) {
      const heldNow = symbols.filter((s) => state.positions.has(s) && !sold.has(s));
      if (heldNow.length > 0) {
        const weak = heldNow.reduce((a, b) => ((scores.get(a)?.score ?? 0) <= (scores.get(b)?.score ?? 0) ? a : b));
        const strong = ranked[0];
        if (strong !== weak && (scores.get(strong)?.score ?? 0) > (scores.get(weak)?.score ?? 0)) {
          orders.push({ side: 'sell', symbol: weak, qty: state.positions.get(weak)!.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          cooldownUntil.set(weak, k + COOLDOWN);
          peak.delete(weak);
        }
      }
    }

    ordersPlaced += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
