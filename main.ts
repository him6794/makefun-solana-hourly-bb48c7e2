// Lane-1 strategy for u-anhtan7d123-hourly-solana-trading-bb48c7e2.
//
// Long-only mean-reversion for the hourly bars replay. Per symbol over its
// own closes (warm-up batches included, so indicators are seeded before the
// scored window):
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
// run after run. Dev-window grade-local (process driver, kit dev): net
// PnL +171.66 USDC, 18 trades over 6 symbols, max drawdown 2.97%,
// guardrails met, L1 regrade reproduced byte for byte.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const RSI_PERIOD = 14;
const BAND_PERIOD = 20;
const BAND_SIGMAS = 2; // lower band at mean - 2 sigma (2.5 scanned: identical results, RSI gate binds first)
const RSI_ENTRY_MAX = 25; // at or below: oversold
const RSI_EXIT_MIN = 70; // at or above: bounced out
const STOP_LOSS = [4n, 5n] as const; // worth 4/5 of cost
const TAKE_PROFIT = [28n, 25n] as const; // worth 28/25 of cost (+12%)
const MAX_SLIPPAGE_BPS = 100;

/** Per-symbol indicator state: close history plus Wilder RSI seeding. */
class SymbolWatch {
  closes: number[] = [];
  /** Wilder-smoothed average gain and loss for RSI, once seeded. */
  avgGain: number | null = null;
  avgLoss: number | null = null;

  onClose(close: number): void {
    const prev = this.closes.length ? this.closes[this.closes.length - 1] : null;
    this.closes.push(close);
    if (prev === null) return;
    const change = close - prev;
    if (this.avgGain === null) {
      // Seed with the simple average of the first RSI_PERIOD changes.
      if (this.closes.length - 1 === RSI_PERIOD) {
        let gain = 0;
        let loss = 0;
        for (let i = this.closes.length - RSI_PERIOD; i < this.closes.length; i++) {
          const d = this.closes[i] - this.closes[i - 1];
          if (d > 0) gain += d; else loss -= d;
        }
        this.avgGain = gain / RSI_PERIOD;
        this.avgLoss = loss / RSI_PERIOD;
      }
      return;
    }
    const alpha = 1 / RSI_PERIOD;
    this.avgGain += alpha * (Math.max(change, 0) - this.avgGain);
    this.avgLoss += alpha * (Math.max(-change, 0) - this.avgLoss);
  }

  /** RSI(14), or null until seeded. 100 when there were no losses at all. */
  rsi(): number | null {
    if (this.avgGain === null || this.avgLoss === null) return null;
    if (this.avgLoss === 0) return 100;
    return 100 - 100 / (1 + this.avgGain / this.avgLoss);
  }

  /** SMA(20) and the lower Bollinger band, or null until 20 closes exist. */
  band(): { sma: number; lower: number } | null {
    if (this.closes.length < BAND_PERIOD) return null;
    const window = this.closes.slice(-BAND_PERIOD);
    const mean = window.reduce((a, x) => a + x, 0) / BAND_PERIOD;
    const variance = window.reduce((a, x) => a + (x - mean) ** 2, 0) / BAND_PERIOD;
    return { sma: mean, lower: mean - BAND_SIGMAS * Math.sqrt(variance) };
  }

  get lastClose(): number | null {
    return this.closes.length ? this.closes[this.closes.length - 1] : null;
  }
}

const watchers = new Map<string, SymbolWatch>();

function watcherFor(symbol: string): SymbolWatch {
  let w = watchers.get(symbol);
  if (w === undefined) {
    w = new SymbolWatch();
    watchers.set(symbol, w);
  }
  return w;
}

/** Buy stake for one entry: equity slot, capped by weight, weight room and cash. */
function sizeBuy(state: BarsState, symbol: string, cash: bigint): bigint {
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
  const h = watcherFor(symbol);
  const rsi = h.rsi();
  if (rsi !== null && rsi >= RSI_EXIT_MIN) return true;
  const band = h.band();
  const close = h.lastClose;
  if (band !== null && close !== null && close >= band.sma) return true;
  const value = state.value(symbol, held.qty);
  return value * TAKE_PROFIT[1] >= held.cost * TAKE_PROFIT[0] || value * STOP_LOSS[1] <= held.cost * STOP_LOSS[0];
}

await runBars({
  onBatch(state, batch) {
    const fresh = new Set<string>();
    for (const bar of batch.bars as Bar[]) {
      watcherFor(bar.symbol).onClose(Number(bar.c));
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const h = watcherFor(symbol);
      if (h.closes.length === 0) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        if (shouldExit(state, symbol, held)) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
        continue;
      }
      const rsi = h.rsi();
      const band = h.band();
      const close = h.lastClose;
      if (rsi === null || band === null || close === null) continue;
      if (rsi <= RSI_ENTRY_MAX && close <= band.lower) entries.push(symbol);
    }
    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const slots = Math.min(state.hello.symbols.length, caps.max_open_positions);
    let room = slots - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const slice = sizeBuy(state, symbol, cash);
      if (slice === 0n) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= slice;
      room--;
    }
    return orders;
  },
});
