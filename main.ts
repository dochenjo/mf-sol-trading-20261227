// SPDX-License-Identifier: MIT
// Hourly Solana trading bot: volatility-adjusted cross-sectional momentum
// with a breadth-adaptive position size, long only, deterministic.
//
// Design (chosen on the kit's dev window, then checked on rolling 72-hour
// slices of it, since the final window is 72 hourly bars with no warm-up):
//   - Every 12 bars, starting once 12 bars of history exist, rank the
//     universe by trailing 12-bar return divided by realised volatility
//     over the same span, so a steady climb outranks a jumpy one.
//   - Hold only symbols whose trailing return is positive; in a falling
//     market the bot sits mostly in cash, which is how it can beat the
//     equal-weight buy-and-hold baseline the prize requires beating.
//   - Breadth sets aggression: when at least five of seven symbols are
//     rising, hold the top three at 25% of equity each (the weight cap);
//     otherwise hold the top two at 15% each.
//   - If nothing is rising, take one small 3% probe in the least-bad
//     symbol and sell it at the next rebalance, so the bot keeps trading
//     (the guardrail needs at least 8 trades) without risking much.
// Sells are sent on the rebalance bar; buys that need the proceeds wait
// one bar, because a sell's proceeds never fund a buy of the same reply.

import { BPS, runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const LOOKBACK = 12;
const REBALANCE_EVERY = 12;
const MAX_SLIPPAGE_BPS = 10_000;

/** Each symbol's close (as a float, for ranking only) by batch seq. */
const closes = new Map<string, (number | null)[]>();
let nextRebalance = LOOKBACK;
let pendingBuys: { symbol: string; weightBps: number }[] | null = null;
let probe: string | null = null;

function recordCloses(state: BarsState): void {
  for (const { symbol } of state.hello.symbols) {
    let series = closes.get(symbol);
    if (series === undefined) {
      series = [];
      closes.set(symbol, series);
    }
    const close = state.close(symbol);
    series[state.seq] = close === null ? null : Number(close);
  }
}

interface Ranked {
  symbol: string;
  score: number;
  trailingReturn: number;
}

function rank(state: BarsState): Ranked[] {
  const ranked: Ranked[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol)!;
    const now = series[state.seq];
    const then = series[state.seq - LOOKBACK];
    if (now === null || now === undefined || then === null || then === undefined || then <= 0) {
      continue;
    }
    let squared = 0;
    let counted = 0;
    for (let i = state.seq - LOOKBACK + 1; i <= state.seq; i++) {
      const a = series[i - 1];
      const b = series[i];
      if (a !== null && a !== undefined && b !== null && b !== undefined && a > 0 && b > 0) {
        const step = Math.log(b / a);
        squared += step * step;
        counted += 1;
      }
    }
    const volatility = counted > 0 ? Math.sqrt(squared / counted) * Math.sqrt(LOOKBACK) : 0;
    const trailingReturn = now / then - 1;
    ranked.push({
      symbol,
      trailingReturn,
      score: volatility > 0 ? trailingReturn / volatility : trailingReturn,
    });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return ranked;
}

function buyOrders(state: BarsState, buys: { symbol: string; weightBps: number }[]): OrderInput[] {
  const { caps, fees } = state.hello;
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  for (const { symbol, weightBps } of buys) {
    if (orders.length >= caps.max_orders_per_bar) break;
    if (state.positions.has(symbol) || state.close(symbol) === null) continue;
    if (state.positions.size + orders.length >= caps.max_open_positions) break;
    const byWeight = (BigInt(Math.min(weightBps, caps.max_weight_bps)) * state.equity) / BPS;
    const slice = byWeight < cashLeft ? byWeight : cashLeft;
    if (slice < BigInt(fees.min_notional_quote_units)) continue;
    cashLeft -= slice;
    orders.push({
      side: "buy",
      symbol,
      notional_quote_units: slice,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBars({
  onHello(state) {
    nextRebalance = Math.max(LOOKBACK, state.warmupBars);
  },
  onBatch(state) {
    recordCloses(state);
    if (state.warmingUp) return [];

    if (pendingBuys !== null) {
      const buys = pendingBuys;
      pendingBuys = null;
      return buyOrders(state, buys);
    }
    if (state.seq < nextRebalance) return [];
    nextRebalance = state.seq + REBALANCE_EVERY;

    const ranked = rank(state);
    const rising = ranked.filter((r) => r.trailingReturn > 0);
    const broad = rising.length >= 5;
    const slots = broad ? 3 : 2;
    const weightBps = broad ? 2500 : 1500;
    let target = rising.slice(0, slots).map((r) => r.symbol);
    let targetWeight = weightBps;
    if (target.length === 0 && ranked.length > 0) {
      // Nothing rising: a small probe in the least-bad symbol, sold next time.
      target = [ranked[0].symbol];
      targetWeight = 300;
      probe = ranked[0].symbol;
    } else if (probe !== null && !target.includes(probe)) {
      // The old probe is sold below by virtue of not being in the target.
      probe = null;
    } else {
      probe = null;
    }

    const sells: OrderInput[] = [];
    for (const [symbol, held] of state.positions) {
      if (!target.includes(symbol)) {
        sells.push({
          side: "sell",
          symbol,
          qty: held.qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    const buys = target
      .filter((symbol) => !state.positions.has(symbol))
      .map((symbol) => ({ symbol, weightBps: targetWeight }));

    if (sells.length > 0) {
      // Proceeds land at the next open; buy on the next batch.
      pendingBuys = buys;
      return sells;
    }
    return buyOrders(state, buys);
  },
});
