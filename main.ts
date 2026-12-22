// Breakout Till: Donchian breakouts with a clock on every position.
//
// A symbol is bought when its close clears the highest close of the
// previous 8 hourly bars — a fresh high on this timeframe usually has
// follow-through in thin Solana pools — but never when it has already
// run more than 6% in those 8 bars, which is chasing. Exits: +3.5%
// banks the win, -12% cuts the fake-out, and anything still open after
// 24 bars is sold whatever it shows, so capital never sleeps through
// the 72-bar window. Long only, a fourteenth of equity per buy.
//
// Deterministic: only delivered bars decide anything. No clock, no
// environment, no randomness; two runs produce identical action logs.

import { BPS, runBars, type Bar, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 8;
const MAX_RUN = 1.06;
const MAX_HOLD_BARS = 24;
const MAX_SLIPPAGE_BPS = 100;
const STAKE_DIVISOR = 14;
const HISTORY_LIMIT = 32;

// Exit thresholds as exact integer ratios of position cost, so the
// +3.5% / -12% rules never depend on floating-point rounding.
const TAKE_PROFIT_NUM = 1035n;
const TAKE_PROFIT_DEN = 1000n;
const STOP_NUM = 88n;
const STOP_DEN = 100n;

type ExitReason = 'take-profit' | 'stop' | 'stale' | 'hold';

const history = new Map<string, number[]>();
const heldSince = new Map<string, number>();
let barIndex = 0;

function record(symbol: string, bar: Bar): number[] {
  let closes = history.get(symbol);
  if (closes === undefined) {
    closes = [];
    history.set(symbol, closes);
  }
  closes.push(Number(bar.c));
  if (closes.length > HISTORY_LIMIT) closes.shift();
  return closes;
}

// Donchian breakout: the latest close must clear every close in the
// lookback window, yet stay within MAX_RUN of the window's first
// close so an already-extended move is not chased.
function isBreakout(closes: readonly number[]): boolean {
  if (closes.length <= LOOKBACK) return false;
  const now = closes[closes.length - 1];
  const prior = closes.slice(closes.length - 1 - LOOKBACK, closes.length - 1);
  const highest = Math.max(...prior);
  const oldest = prior[0];
  return now > highest && now <= oldest * MAX_RUN;
}

// Why an open position should close now, in priority order. Pure
// function of value, cost and age, so each exit rule is checkable
// in isolation from the order-building loop.
function exitReason(value: bigint, cost: bigint, ageBars: number | null): ExitReason {
  if (value * TAKE_PROFIT_DEN >= cost * TAKE_PROFIT_NUM) return 'take-profit';
  if (value * STOP_DEN <= cost * STOP_NUM) return 'stop';
  if (ageBars !== null && ageBars >= MAX_HOLD_BARS) return 'stale';
  return 'hold';
}

function positionAge(symbol: string): number | null {
  const since = heldSince.get(symbol);
  return since === undefined ? null : barIndex - since;
}

function sellOrder(symbol: string, qty: bigint): SellInput {
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

// Size one buy: the smaller of the fixed stake and the weight cap,
// further clipped to cash on hand. Zero means nothing tradable is
// left, which the caller treats as "stop opening positions".
function buySlice(stake: bigint, byWeight: bigint, cash: bigint): bigint {
  const capped = stake < byWeight ? stake : byWeight;
  return cash < capped ? cash : capped;
}

function buyOrder(symbol: string, slice: bigint): BuyInput {
  return { side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    barIndex++;
    for (const fill of batch.fills) {
      if (fill.side === 'buy' && fill.status === 'filled') heldSince.set(fill.symbol, barIndex);
      if (fill.side === 'sell' && fill.status === 'filled' && !state.positions.has(fill.symbol)) {
        heldSince.delete(fill.symbol);
      }
    }
    const closesBySymbol = new Map<string, number[]>();
    const barBySymbol = new Map<string, Bar>();
    for (const bar of batch.bars) {
      closesBySymbol.set(bar.symbol, record(bar.symbol, bar));
      barBySymbol.set(bar.symbol, bar);
    }

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol);
      if (closes === undefined) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const reason = exitReason(state.value(symbol, held.qty), held.cost, positionAge(symbol));
        if (reason !== 'hold') sells.push(sellOrder(symbol, held.qty));
      } else if (isBreakout(closes)) {
        const bar = barBySymbol.get(symbol);
        if (bar !== undefined && bar.v !== '0') entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / BigInt(STAKE_DIVISOR);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
    let cash = state.cash;
    for (const symbol of entries) {
      if (room <= 0 || orders.length >= caps.max_orders_per_bar) break;
      const slice = buySlice(stake, byWeight, cash);
      if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) break;
      orders.push(buyOrder(symbol, slice));
      cash -= slice;
      room--;
    }
    return orders;
  },
});
