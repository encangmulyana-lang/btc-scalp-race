// Dip Ladder — a trend dip-ladder bot for the BTC scalp race (CBBTC/USDC, 1-minute bars).
//
// Idea, in one paragraph: one-minute BTC returns are noise, but multi-hour trends are real —
// the dev window's whole +103 bps came from one late 4-hour recovery, while every
// mean-reversion / crossover scalper tested on it lost money (Bollinger 0 wins in 21 round
// trips, RSI 2 in 30, EMA-cross -$91). So this bot only buys dips *inside an uptrend* and
// holds for the move, slicing both sides so the 20-trade guardrail is reachable: it buys
// $100 slices as the price dips further below the trailing high, and sells each slice
// first-in-first-out at +40 bps (or after 180 bars), with a whole-position stop and a
// trend-break exit. Small slices also cut price impact: five $100 fills cost ~$0.31 of
// impact in total versus ~$1.56 for one $1,000 buy at dev depth.
//
// Parameters (chosen on the frozen 24h dev window, robust across neighbours — every
// one-parameter move nearby stays profitable):
//   LOOK = 120 bars for the trend SMA / trailing high (growing window: uses every bar seen
//     so far, capped at 120, so the bot can trade from bar 30 instead of waiting 120 bars
//     — this matters on the 240-bar race window, which starts with no history).
//   MIN_BARS = 30 (bars of history before the first trade).
//   DIP1 = 10 bps, DIP_STEP = 8 bps (slice k+1 needs a dip of 10 + 8k bps below the high).
//   SLICE = $100 (the minimum buy), MAX_SLICES = 8 ($800 max position).
//   TP = 40 bps per slice, MAX_HOLD = 180 bars, STOP = -100 bps on the average entry.
//   Trend break: close below the SMA while the SMA itself is falling -> sell everything.
//
// Sells are sized so the order's value never falls below the minimum notional: a slice
// that has lost value is sold together with the next slice(s) until the value clears it.
// A sell the market rejects leaves its slices in the book (they are only removed when a
// fill confirms), so no quantity is ever lost track of.
//
// Deterministic: no clock, no randomness, no network, no files. The only inputs are the
// bars and the fills the harness reports. Two runs on the same data produce the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// Strategy parameters (see header).
const LOOK = 120;
const MIN_BARS = 30;
const DIP1_BPS = 10n;
const DIP_STEP_BPS = 8n;
const SLICE_USDC = 100_000_000n; // $100 in USDC raw units (6 decimals)
const MAX_SLICES = 8;
const TP_BPS = 40n;
const STOP_BPS = 100n;
const MAX_HOLD_BARS = 180;
const MAX_SLIPPAGE_BPS = 300;

interface Slice {
  entryPrice: bigint; // fill price, at the symbol's price_scale
  qty: bigint; // filled quantity, at the symbol's qty_scale
  bar: number; // batch seq at which the fill happened
}

// All closes seen so far, in order (one per batch that carried a CBBTC bar).
const closes: bigint[] = [];
// Open slices, oldest first. Only ever changed when a fill confirms.
let slices: Slice[] = [];
// The client_id of a sell order whose fill has not been reported yet (at most one
// order is ever in flight, and its fill arrives in the very next batch).
let pendingSellId: string | null = null;

/** Mean of `values`, truncated (bigint division). */
function mean(values: readonly bigint[]): bigint {
  let sum = 0n;
  for (const v of values) sum += v;
  return sum / BigInt(values.length);
}

/** Max of `values`. */
function maxOf(values: readonly bigint[]): bigint {
  let m = values[0] as bigint;
  for (const v of values) if (v > m) m = v;
  return m;
}

/** (a - b) in basis points of b, truncated toward zero. b must be > 0. */
function bpsDiff(a: bigint, b: bigint): bigint {
  return ((a - b) * BPS) / b;
}

/** Fold this batch's fills into the slice list, and resolve any pending sell. */
function reconcileFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.client_id === pendingSellId) pendingSellId = null;
    if (fill.status !== 'filled') continue;
    const qty = BigInt(fill.qty);
    if (fill.side === 'buy') {
      slices.push({ entryPrice: BigInt(fill.price), qty, bar: fill.fill_bar });
    } else {
      // Remove the sold quantity first-in-first-out.
      let remaining = qty;
      while (remaining > 0n && slices.length > 0) {
        const first = slices[0] as Slice;
        if (first.qty <= remaining) {
          remaining -= first.qty;
          slices.shift();
        } else {
          first.qty -= remaining;
          remaining = 0n;
        }
      }
    }
  }
}

/**
 * The quantity to sell for the first `count` slices, grown slice by slice until its
 * value at `price` reaches the minimum notional (a single underwater slice is worth
 * less than $100 and the market rejects it). Returns null when even the whole position
 * is worth less than the minimum — then the sale is skipped.
 */
function saleQty(state: BarsState, count: number, price: bigint): { qty: bigint; count: number } | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let qty = 0n;
  let n = 0;
  for (const s of slices) {
    if (n >= count && state.value(SYMBOL, qty, price) >= minNotional) break;
    qty += s.qty;
    n += 1;
  }
  if (state.value(SYMBOL, qty, price) < minNotional) return null;
  return { qty, count: n };
}

/** Reconcile the slice book against the real position (recovers any drift). */
function sanityCheckSlices(state: BarsState, close: bigint): void {
  const held = state.positions.get(SYMBOL)?.qty ?? 0n;
  if (held === 0n) {
    slices = [];
    return;
  }
  let total = 0n;
  for (const s of slices) total += s.qty;
  // Trim oldest slices if our bookkeeping ever runs ahead of the real position.
  while (total > held && slices.length > 0) {
    const first = slices[0] as Slice;
    if (first.qty <= total - held) {
      total -= first.qty;
      slices.shift();
    } else {
      first.qty = held - (total - first.qty);
      total = held;
    }
  }
  // Recover quantity the book lost track of (e.g. a sell the market rejected after
  // the slice was already marked): re-add it at the current close so a later exit
  // can sell it.
  if (total < held) {
    slices.push({ entryPrice: close, qty: held - total, bar: state.seq });
  }
}

await runBars({
  onBatch(state, batch) {
    reconcileFills(batch);

    // Record this batch's close (only when the batch actually carries a CBBTC bar;
    // a missing bar leaves the previous close as the latest, and must not be double-counted).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));

    const close = closes.length > 0 ? (closes[closes.length - 1] as bigint) : null;
    if (close !== null) sanityCheckSlices(state, close);

    // No trading while warming up, before enough history exists, or while a sell
    // order's fill is still unreported.
    // closes.length counts the current bar, so closes.length - 1 is the prior bars.
    const prior = closes.length - 1;
    if (state.warmingUp || prior < MIN_BARS || close === null || pendingSellId !== null) return [];

    const w = Math.min(prior, LOOK);
    const window = closes.slice(closes.length - 1 - w, closes.length - 1);
    const sma = mean(window);
    const high = maxOf(window);
    const uptrend = close > sma;

    // ---- Exits (at most one order per reply) ----
    if (slices.length > 0) {
      let totalQty = 0n;
      let totalCost = 0n;
      for (const s of slices) {
        totalQty += s.qty;
        totalCost += s.entryPrice * s.qty;
      }
      const avgEntry = totalCost / totalQty;
      const avgRetBps = bpsDiff(close, avgEntry);

      // 1. Whole-position stop-loss on the average entry.
      if (avgRetBps <= -STOP_BPS) {
        const sale = saleQty(state, slices.length, close);
        if (sale !== null) {
          pendingSellId = state.clientId();
          return [{ side: 'sell', symbol: SYMBOL, qty: sale.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingSellId }];
        }
        return [];
      }

      // 2. Trend break: price below the SMA while the SMA itself is falling.
      // SMA 30 bars ago, over the same growing window.
      if (close < sma && prior >= w + 30) {
        const prevWindow = closes.slice(closes.length - 1 - w - 30, closes.length - 1 - 30);
        const prevSma = mean(prevWindow);
        if (sma < prevSma) {
          const sale = saleQty(state, slices.length, close);
          if (sale !== null) {
            pendingSellId = state.clientId();
            return [{ side: 'sell', symbol: SYMBOL, qty: sale.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingSellId }];
          }
          return [];
        }
      }

      // 3. Oldest slice: take profit, or time out.
      const oldest = slices[0] as Slice;
      const retBps = bpsDiff(close, oldest.entryPrice);
      if (retBps >= TP_BPS || state.seq - oldest.bar >= MAX_HOLD_BARS) {
        const sale = saleQty(state, 1, close);
        if (sale !== null) {
          pendingSellId = state.clientId();
          return [{ side: 'sell', symbol: SYMBOL, qty: sale.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: pendingSellId }];
        }
        return [];
      }
    }

    // ---- Entries: sliced dip buys inside an uptrend ----
    if (slices.length < MAX_SLICES && uptrend) {
      const dipBps = bpsDiff(high, close);
      const needBps = DIP1_BPS + DIP_STEP_BPS * BigInt(slices.length);
      if (dipBps >= needBps) {
        const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
        let amount = SLICE_USDC;
        if (amount < minNotional) amount = minNotional;
        if (amount > state.cash) amount = state.cash;
        const room = state.weightRoom(SYMBOL);
        if (amount > room) amount = room;
        if (amount >= minNotional && amount > 0n) {
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
    }

    return [];
  },
});
