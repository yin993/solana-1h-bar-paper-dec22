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

const history = new Map<string, number[]>();
const heldSince = new Map<string, number>();
let barIndex = 0;

function record(symbol: string, bar: Bar): number[] {
  let closes = history.get(symbol);
  if (closes === undefined) history.set(symbol, (closes = []));
  closes.push(Number(bar.c));
  if (closes.length > 32) closes.shift();
  return closes;
}

function isBreakout(closes: readonly number[]): boolean {
  if (closes.length <= LOOKBACK) return false;
  const now = closes[closes.length - 1];
  const prior = closes.slice(closes.length - 1 - LOOKBACK, closes.length - 1);
  const highest = Math.max(...prior);
  const oldest = prior[0];
  return now > highest && now <= oldest * MAX_RUN;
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
    for (const bar of batch.bars) closesBySymbol.set(bar.symbol, record(bar.symbol, bar));

    const { caps, fees } = state.hello;
    const sells: SellInput[] = [];
    const entries: string[] = [];
    for (const { symbol } of state.hello.symbols) {
      const closes = closesBySymbol.get(symbol);
      if (closes === undefined) continue;
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const value = state.value(symbol, held.qty);
        const cost = held.cost;
        const since = heldSince.get(symbol);
        const stale = since !== undefined && barIndex - since >= MAX_HOLD_BARS;
        if (value * 1000n >= cost * 1035n || value * 100n <= cost * 88n || stale) {
          sells.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      } else if (isBreakout(closes)) {
        const bar = batch.bars.find((b) => b.symbol === symbol)!;
        if (bar.v !== '0') entries.push(symbol);
      }
    }

    const orders: (SellInput | BuyInput)[] = sells.slice(0, caps.max_orders_per_bar);
    const stake = state.equity / BigInt(STAKE_DIVISOR);
    const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
    let room = Math.min(state.hello.symbols.length, caps.max_open_positions) - state.positions.size;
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
