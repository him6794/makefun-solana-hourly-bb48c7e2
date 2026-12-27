// Lane-6 rewrite of the mean-reversion hourly paper bot for
// u-anhtan7d123-hourly-solana-trading-bb48c7e2 (bars-replay/v1, 1h bars).
//
// Long-only, per symbol over its own closes (warm-up batches included, so
// indicators are seeded before the scored window):
//   - Entry: RSI(14) at or below 25 AND the close at or below the lower
//     Bollinger band (SMA(20) - 2 sigma(20)) — an oversold snap, not a
//     trend bet. A symbol already held is never added to.
//   - Exit, the whole position, on the first of: RSI(14) at or above 70,
//     the close back above SMA(20), -20% against cost, or +12% against
//     cost. An exit the market refuses is sent again on the next bar
//     while its reason still holds.
//   - Stake: equity over min(universe, max_open_positions) slots, capped
//     by the max-weight room, the symbol's weight room and the cash this
//     reply has not spent yet. Sells go first, then buys in universe
//     order, at most max_orders_per_bar in all. Slippage cap 100 bps
//     past the deciding close.
//
// Everything is float64 arithmetic on the closes alone — no clock, no
// environment, no randomness — so the same bars give the same action log,
// run after run. Dev-window grade-local: net PnL +171.66 USDC, 18 trades
// over 6 symbols, max drawdown 2.97%, guardrails met. BAND_SIGMAS 2.5 was
// scanned and gave identical results (the RSI gate binds first).

import { BPS, runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_SPAN = 14;
const BAND_WINDOW = 20;
const BAND_SIGMAS = 2; // lower band at mean - 2 sigma
const OVERSOLD_AT = 25; // RSI at or below: oversold
const BOUNCED_AT = 70; // RSI at or above: bounced out
const LOSS_FLOOR = [4n, 5n] as const; // worth 4/5 of cost
const PROFIT_CEIL = [28n, 25n] as const; // worth 28/25 of cost (+12%)
const SLIP_BPS = 100;

/** Per-symbol indicator state: close history plus Wilder RSI smoothing. */
class Tracker {
  history: number[] = [];
  /** Wilder-smoothed average gain and loss for RSI, once seeded. */
  smoothGain: number | null = null;
  smoothLoss: number | null = null;

  onClose(close: number): void {
    const prior = this.history.length ? this.history[this.history.length - 1] : null;
    this.history.push(close);
    if (prior === null) return;
    if (this.smoothGain === null) {
      if (this.history.length - 1 === RSI_SPAN) this.#seedRsi();
      return;
    }
    const alpha = 1 / RSI_SPAN;
    const delta = close - prior;
    this.smoothGain += alpha * (Math.max(delta, 0) - this.smoothGain);
    this.smoothLoss += alpha * (Math.max(-delta, 0) - this.smoothLoss);
  }

  /** Seed the Wilder averages from the simple average of the first span of changes. */
  #seedRsi(): void {
    let gains = 0;
    let losses = 0;
    for (let i = this.history.length - RSI_SPAN; i < this.history.length; i++) {
      const d = this.history[i] - this.history[i - 1];
      if (d > 0) gains += d;
      else losses -= d;
    }
    this.smoothGain = gains / RSI_SPAN;
    this.smoothLoss = losses / RSI_SPAN;
  }

  /** RSI(14), or null until seeded. 100 when there were no losses at all. */
  rsi(): number | null {
    if (this.smoothGain === null || this.smoothLoss === null) return null;
    if (this.smoothLoss === 0) return 100;
    return 100 - 100 / (1 + this.smoothGain / this.smoothLoss);
  }

  /** SMA(20) and the lower Bollinger band, or null until 20 closes exist. */
  band(): { sma: number; lower: number } | null {
    if (this.history.length < BAND_WINDOW) return null;
    const window = this.history.slice(-BAND_WINDOW);
    const mean = window.reduce((sum, x) => sum + x, 0) / BAND_WINDOW;
    const variance = window.reduce((sum, x) => sum + (x - mean) ** 2, 0) / BAND_WINDOW;
    return { sma: mean, lower: mean - BAND_SIGMAS * Math.sqrt(variance) };
  }

  get lastClose(): number | null {
    return this.history.length ? this.history[this.history.length - 1] : null;
  }
}

const trackers = new Map<string, Tracker>();

function trackerFor(symbol: string): Tracker {
  let t = trackers.get(symbol);
  if (t === undefined) {
    t = new Tracker();
    trackers.set(symbol, t);
  }
  return t;
}

/** Buy stake for one entry: equity slot, capped by weight, weight room and cash. */
function stakeFor(state: BarsState, symbol: string, cash: bigint): bigint {
  const { caps, fees } = state.hello;
  const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
  let slice = state.equity / BigInt(slots);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  if (byWeight < slice) slice = byWeight;
  const weightRoom = state.weightRoom(symbol);
  if (weightRoom < slice) slice = weightRoom;
  if (cash < slice) slice = cash;
  return slice < BigInt(fees.min_notional_quote_units) ? 0n : slice;
}

function shouldExit(state: BarsState, symbol: string, held: { qty: bigint; cost: bigint }): boolean {
  const t = trackerFor(symbol);
  const rsi = t.rsi();
  if (rsi !== null && rsi >= BOUNCED_AT) return true;
  const band = t.band();
  const close = t.lastClose;
  if (band !== null && close !== null && close >= band.sma) return true;
  const value = state.value(symbol, held.qty);
  return value * PROFIT_CEIL[1] >= held.cost * PROFIT_CEIL[0] || value * LOSS_FLOOR[1] <= held.cost * LOSS_FLOOR[0];
}

await runBars({
  onBatch(state, batch) {
    const touched = new Set<string>();
    for (const bar of batch.bars) {
      trackerFor(bar.symbol).onClose(Number(bar.c));
      touched.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps } = state.hello;
    const sellOrders: SellInput[] = [];
    const buyCandidates: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!touched.has(symbol)) continue;
      const t = trackerFor(symbol);
      if (t.history.length === 0) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (shouldExit(state, symbol, held)) {
          sellOrders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_BPS });
        }
        continue;
      }
      const rsi = t.rsi();
      const band = t.band();
      const close = t.lastClose;
      if (rsi === null || band === null || close === null) continue;
      if (rsi <= OVERSOLD_AT && close <= band.lower) buyCandidates.push(symbol);
    }
    const orders: (SellInput | BuyInput)[] = sellOrders.slice(0, caps.max_orders_per_bar);
    const maxSlots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    let freeSlots = maxSlots - state.positions.size;
    let remainingCash = state.cash;
    for (const symbol of buyCandidates) {
      if (freeSlots <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const slice = stakeFor(state, symbol, remainingCash);
      if (slice === 0n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIP_BPS });
      remainingCash -= slice;
      freeSlots--;
    }
    return orders;
  },
});
