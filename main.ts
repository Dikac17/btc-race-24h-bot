// btc-race-24h-bot — mean-reversion scalper for the 24-hour BTC race.
//
// Trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars from the
// Orca Whirlpool on Solana, with $1,000 of paper money, for the highest net
// PnL over the 24-hour live race window (1,440 bars).
//
// How it works, per batch of bars the harness sends (protocol
// agent-fun/bars-replay/v1: one hello, then one batch per minute, then done):
//   - Indicators over closes: 10-bar mean and dispersion (sigma), EMA(8) and
//     EMA(21), each EMA seeded as the mean of its first span of closes.
//   - Ladder entry: the close dips 1.5 sigma below its 10-bar mean while
//     EMA(8) sits above EMA(21) -> buy $300. A dip only arms on its first
//     bar (edge trigger), so one long dip is one entry, not a buy every bar.
//   - Ladder legs: another $300 leg each further 20 bps down from the last
//     leg's fill price, at most 3 legs, cash permitting.
//   - Ladder exit: sell a fifth of the position at +8/+16/+28/+45 bps over
//     its average cost and the rest at +80 bps; every tier sell is at least
//     $100 of notional unless it empties the position. A 60 bps stop against
//     average cost sells everything. A tier stage only advances when its sell
//     actually fills.
//   - Churn entry: when the ladder does not fire, a 0.70 sigma dip buys $100.
//     The churn lot exits whole at +30 bps, at -60 bps, or when the close
//     climbs back above mean + 0.5 sigma.
//   - Drawdown guard: while equity sits more than 3% below its peak,
//     open no new position (exits still run). It never fired on the flat
//     dev window (max drawdown 0.91%), so the dev result is unchanged;
//     in the live race it stops the bot adding risk after a sharp adverse
//     move, well inside the 25% race drawdown limit.
//   - At most one open position and at most one order per reply; an order
//     sent on one batch is tracked by its client id until its fill (or
//     rejection) arrives on the next batch, and no new order is sent while
//     one is pending. Every order caps slippage at 100 bps past the close it
//     was decided on. No trading before 21 closes, so the indicators exist.
//   - Fully deterministic: the same bars give the same orders, run after
//     run. No network, no wall clock, standard library only.
//
// Verified on the frozen 24-hour dev window (1,440 bars) with grade-local:
// net PnL +$5.858152, 75 trades, max drawdown 0.91%, 0 rejected orders.
// The 24-hour race needs only >= 1 trade and drawdown <= 25% on its window.

import {
  runBars,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SMA_N = 10;
const EMA_FAST_SPAN = 8;
const EMA_SLOW_SPAN = 21;
/** No order before this many closes: EMA(21) must be seeded first. */
const MIN_BARS = 21;
const LADDER_NOTIONAL = 300_000_000n; // $300 in quote units (1 USDC = 1e6)
const CHURN_NOTIONAL = 100_000_000n; // $100 in quote units
const MIN_SELL_NOTIONAL = 100_000_000n; // every sell is >= $100 unless it empties
const MAX_LEGS = 3;
const LEG_STEP_BPS = 20;
const STOP_BPS = 60;
const DD_GUARD_BPS = 300; // pause new entries while equity is 3% off its peak
const CHURN_TP_BPS = 30;
const CHURN_SL_BPS = 60;
const TIERS_BPS = [8, 16, 28, 45, 80];
const MAX_SLIPPAGE_BPS = 100;
const BPS = 10_000;

/** One EMA: the closes it has seen until it starts, then its value. */
interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaStep(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) {
    e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
  }
}

/** Closes seen so far, as raw price units (price_scale 5). */
const closes: number[] = [];
const fast: Ema = { span: EMA_FAST_SPAN, warm: [], value: null };
const slow: Ema = { span: EMA_SLOW_SPAN, warm: [], value: null };
let prevLadderDip = false;
let prevChurnDip = false;

/** Which entry opened the current position, if any. */
let mode: 'ladder' | 'churn' | null = null;
/** Ladder legs filled so far (entry counts as leg 1). */
let legs = 0;
/** Ladder tier stage: how many tier sells have filled. */
let stage = 0;
/** Fill price (raw units) of the latest ladder leg. */
let lastLegPx = 0;
/** The order sent on the previous batch, not yet resolved by a fill. */
let pendingId: string | null = null;
let pendingRole: 'entry' | 'leg' | 'tier' | 'stop' | 'churn-exit' | null = null;
/** Highest equity seen so far (quote units); 0 until the first batch. */
let peakEquity = 0n;

/** Smallest qty whose value at `price` reaches `notional` quote units. */
function qtyForNotional(notional: bigint, price: number): bigint {
  const p = BigInt(Math.floor(price));
  if (p <= 0n) return 0n;
  // value = qty * price / 1e7 (qty_scale 8, price_scale 5, quote_scale 6).
  const num = notional * 10_000_000n;
  return (num + p - 1n) / p;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Resolve the order sent on the previous batch from this batch's fills.
    for (const fill of batch.fills) {
      if (fill.client_id !== pendingId) continue;
      const role = pendingRole;
      pendingId = null;
      pendingRole = null;
      if (fill.status !== 'filled') {
        // A rejected entry never opened a position.
        if (role === 'entry') {
          mode = null;
          legs = 0;
          stage = 0;
        }
        continue;
      }
      if (role === 'entry' || role === 'leg') {
        legs += 1;
        lastLegPx = Number(fill.price);
      } else if (role === 'tier') {
        stage += 1;
      }
      // A filled stop / churn-exit leaves the position flat; the account
      // below confirms it and clears the mode.
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    emaStep(fast, close);
    emaStep(slow, close);

    // Drawdown guard: track the equity peak; while equity sits more than
    // DD_GUARD_BPS below it, open no new position (exits still run).
    // Pure bigint math on state.equity, so it stays deterministic.
    if (state.equity > peakEquity) peakEquity = state.equity;
    const ddGuarded =
      peakEquity > 0n &&
      state.equity * 10_000n < peakEquity * (10_000n - BigInt(DD_GUARD_BPS));

    // Indicators on this bar; dip flags of the previous bar for the edge.
    const wasLadderDip = prevLadderDip;
    const wasChurnDip = prevChurnDip;
    let mean = 0;
    let sigma = 0;
    let ladderDip = false;
    let churnDip = false;
    if (closes.length >= SMA_N) {
      const win = closes.slice(-SMA_N);
      mean = win.reduce((a, x) => a + x, 0) / SMA_N;
      let variance = 0;
      for (const x of win) variance += (x - mean) * (x - mean);
      sigma = Math.sqrt(variance / SMA_N);
      ladderDip = close < mean - 1.5 * sigma;
      churnDip = close < mean - 0.7 * sigma;
    }
    prevLadderDip = ladderDip;
    prevChurnDip = churnDip;
    const emaUp =
      fast.value !== null && slow.value !== null && fast.value > slow.value;

    // One order at a time: wait out the pending order, and never trade
    // before the indicators exist (or while the harness warms up).
    if (pendingId !== null) return [];
    if (state.warmingUp || closes.length < MIN_BARS) return [];

    const held = state.positions.get(SYMBOL);
    if (held === undefined) {
      if (mode !== null) {
        mode = null;
        legs = 0;
        stage = 0;
      }
    } else {
      // Average cost per unit, in raw price units.
      const avgPx = (Number(held.cost) * 10_000_000) / Number(held.qty);
      if (mode === 'ladder') {
        // Stop first: 60 bps under average cost sells everything.
        if (close <= avgPx * (1 - STOP_BPS / BPS)) {
          return [sellAll(state, held.qty, 'stop')];
        }
        // Next tier: +8/+16/+28/+45 bps sell a fifth (floored at $100),
        // +80 bps sells the rest.
        if (stage < TIERS_BPS.length && close >= avgPx * (1 + TIERS_BPS[stage]! / BPS)) {
          if (stage === TIERS_BPS.length - 1) {
            return [sellAll(state, held.qty, 'tier')];
          }
          let sellQty = held.qty / 5n;
          if (state.value(SYMBOL, sellQty) < MIN_SELL_NOTIONAL) {
            sellQty = qtyForNotional(MIN_SELL_NOTIONAL, close);
            if (sellQty > held.qty) sellQty = held.qty;
          }
          return [sellSome(state, sellQty, 'tier')];
        }
        // Another leg: 20 bps below the last leg's fill price.
        if (
          legs < MAX_LEGS &&
          lastLegPx > 0 &&
          close <= lastLegPx * (1 - LEG_STEP_BPS / BPS)
        ) {
          const size =
            LADDER_NOTIONAL < state.cash ? LADDER_NOTIONAL : state.cash;
          if (size >= CHURN_NOTIONAL) {
            return [buySome(state, size, 'leg')];
          }
        }
        return [];
      }
      // Churn (or a position whose mode was lost): whole-lot exits.
      if (
        close >= avgPx * (1 + CHURN_TP_BPS / BPS) ||
        close <= avgPx * (1 - CHURN_SL_BPS / BPS) ||
        close > mean + 0.5 * sigma
      ) {
        return [sellAll(state, held.qty, 'churn-exit')];
      }
      return [];
    }

    // Flat: no new entry while the drawdown guard is active.
    if (ddGuarded) return [];

    // Flat: ladder entry on a fresh 1.5 sigma dip with EMA(8) above EMA(21).
    if (ladderDip && !wasLadderDip && emaUp) {
      const size = LADDER_NOTIONAL < state.cash ? LADDER_NOTIONAL : state.cash;
      if (size >= CHURN_NOTIONAL) {
        mode = 'ladder';
        legs = 0;
        stage = 0;
        lastLegPx = 0;
        return [buySome(state, size, 'entry')];
      }
    }
    // Otherwise a fresh 0.70 sigma dip buys the $100 churn lot.
    if (churnDip && !wasChurnDip && state.cash >= CHURN_NOTIONAL) {
      mode = 'churn';
      legs = 0;
      stage = 0;
      return [buySome(state, CHURN_NOTIONAL, 'entry')];
    }
    return [];
  },
});

function buySome(
  state: BarsState,
  notional: bigint,
  role: 'entry' | 'leg',
): BuyInput {
  const id = state.clientId();
  pendingId = id;
  pendingRole = role;
  return {
    side: 'buy',
    symbol: SYMBOL,
    notional_quote_units: notional,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: id,
  };
}

function sellSome(
  state: BarsState,
  qty: bigint,
  role: 'tier',
): SellInput {
  const id = state.clientId();
  pendingId = id;
  pendingRole = role;
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: id,
  };
}

function sellAll(
  state: BarsState,
  qty: bigint,
  role: 'tier' | 'stop' | 'churn-exit',
): SellInput {
  const id = state.clientId();
  pendingId = id;
  pendingRole = role;
  return {
    side: 'sell',
    symbol: SYMBOL,
    qty,
    max_slippage_bps: MAX_SLIPPAGE_BPS,
    client_id: id,
  };
}
