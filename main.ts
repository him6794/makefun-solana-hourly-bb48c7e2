// Deterministic hourly Solana paper-trading bot for
// u-anhtan7d123-hourly-solana-trading-bb48c7e2 (bars-replay/v1, 1h bars).
//
// Strategy: dual-momentum trend following with a volatility filter.
// Per symbol, over its own closes only (warm-up batches included for
// indicator seeding, no orders while warming up; no clock, no randomness,
// no environment reads):
//   Entry: EMA(12) above EMA(36) AND 24-bar return above +0.5% AND the
//          standard deviation of the last 24 bar returns below 6%.
//          Candidates are ranked by 24-bar return, strongest first.
//   Exit (whole position): EMA(12) falls below EMA(36), or the position
//          value drops more than 10% from its peak since entry, or more
//          than 8% under its cost (hard stop).
//   Volume: a bar whose volume is 0 signals nothing; v null is not held back.
// Sizing mirrors the house baselines: equity over n slots,
// n = min(universe, caps.max_open_positions), each buy the smallest of
// equity / n, caps.max_weight_bps of equity and the cash this reply has
// not spent yet; below fees.min_notional_quote_units it buys nothing.
// A reply carries the sells first, then the buys, at most
// caps.max_orders_per_bar in all; every order caps slippage at 100 bps.
//
// EMAs seed as the mean of their first span of closes, then move
// 2 / (span + 1) of the way to each new close, in float64 on + - * / alone,
// so the same bars give the same orders, run after run.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const FAST_BARS = 12;
const SLOW_BARS = 36;
const LOOKBACK = 24;
const MIN_RETURN = 0.005;
const MAX_VOL = 0.06;
const TRAIL_DROP_NUM = 9n; // sell when value <= peak * 9/10
const TRAIL_DROP_DEN = 10n;
const HARD_STOP_NUM = 92n; // sell when value <= cost * 92/100
const HARD_STOP_DEN = 100n;
const MAX_SLIPPAGE_BPS = 100;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** Last LOOKBACK + 1 closes, oldest first. */
  closes: number[];
  /** Peak state.value of the current position since entry, null when flat. */
  peak: bigint | null;
  /** fast - slow before the previous bar, once both EMAs are set. */
  prevGap: number | null;
}

const series = new Map<string, Series>();

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = {
      fast: { span: FAST_BARS, warm: [], value: null },
      slow: { span: SLOW_BARS, warm: [], value: null },
      closes: [],
      peak: null,
      prevGap: null,
    };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  const gapBefore = s.fast.value !== null && s.slow.value !== null ? s.fast.value - s.slow.value : null;
  step(s.fast, c);
  step(s.slow, c);
  s.prevGap = gapBefore;
  s.closes.push(c);
  if (s.closes.length > LOOKBACK + 1) s.closes.shift();
  return s;
}

/** 24-bar return and return-volatility, or null when history is short. */
function momentum(s: Series): { ret: number; vol: number } | null {
  if (s.closes.length < LOOKBACK + 1) return null;
  const base = s.closes[0];
  if (base <= 0) return null;
  const ret = s.closes[s.closes.length - 1] / base - 1;
  let sum = 0;
  let sumSq = 0;
  for (let i = 1; i < s.closes.length; i++) {
    const r = s.closes[i] / s.closes[i - 1] - 1;
    sum += r;
    sumSq += r * r;
  }
  const mean = sum / LOOKBACK;
  const variance = Math.max(0, sumSq / LOOKBACK - mean * mean);
  return { ret, vol: Math.sqrt(variance) };
}

function wantsEntry(s: Series): number | null {
  if (s.fast.value === null || s.slow.value === null || s.prevGap === null) return null;
  if (!(s.fast.value > s.slow.value && s.prevGap <= 0)) return null;
  const m = momentum(s);
  if (m === null || m.ret <= MIN_RETURN || m.vol >= MAX_VOL) return null;
  return m.ret;
}

function exits(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): boolean {
  const s = series.get(symbol)!;
  const value = state.value(symbol, held.qty);
  if (s.peak === null || value > s.peak) s.peak = value;
  if (s.fast.value !== null && s.slow.value !== null && s.fast.value < s.slow.value) return true;
  if (value * TRAIL_DROP_DEN <= s.peak * TRAIL_DROP_NUM) return true;
  if (value * HARD_STOP_DEN <= held.cost * HARD_STOP_NUM) return true;
  return false;
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    const entryScore = new Map<string, number>();
    for (const bar of batch.bars) {
      const s = push(bar);
      fresh.add(bar.symbol);
      if (bar.v === '0') continue;
      if (!state.positions.has(bar.symbol)) {
        const score = wantsEntry(s);
        if (score !== null) entryScore.set(bar.symbol, score);
      }
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (exits(state, symbol, held)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else {
        series.get(symbol)!.peak = null;
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const entries = [...entryScore.entries()]
      .filter(([symbol]) => fresh.has(symbol) && !state.positions.has(symbol))
      .sort((a, b) => b[1] - a[1])
      .map(([symbol]) => symbol);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    const stake = state.equity / BigInt(slots);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      let slice = stake < byWeight ? stake : byWeight;
      if (cash < slice) slice = cash;
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
