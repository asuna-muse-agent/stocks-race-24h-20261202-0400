// QUAD DIP — causal multi-asset pullback ladder for the stocks race.
//
// The idea, in one line: buy shallow-to-deep dips against the rolling high in
// small slices, hold the averaged position, and sell it whole only when it has
// earned well past the ~42 bps a full-size round trip costs.
//
// Why this shape, on the dev window's own numbers:
//   - The window is flat (buy-and-hold +$1.96) and every momentum / EMA-cross /
//     RSI / Bollinger-chasing baseline loses $32-$65 with ~10-13% win rates:
//     1-minute chasing pays the round-trip cost and never recovers it. This bot
//     never chases. It only buys when the price has already fallen.
//   - NVDAX and TSLAX are the only assets with exploitable swings (1-min vol
//     9.4 / 5.0 bps; QQQX / SPYX move 1-2 bps a minute, under the round-trip
//     cost, so they only get deep-dip tiers at small size).
//   - Shallow dips mean-revert through the old high; deep dips keep falling.
//     So the ladder starts shallow (10 bps) and scales in as the dip deepens,
//     which also pulls the average entry down. One take-profit, +200 bps
//     against the AVERAGE entry, for the whole position — never per-leg exits,
//     which destroy the average-entry engine. Most positions ride the window's
//     drift to the end; the TP catches the big mid-window rallies.
//   - No stop-loss, no max-hold, no trailing exit: on this window each of
//     those measured worse (stops whipsaw on 1-minute noise; exits forfeit
//     drift). The worst 12-hour stretch still draws down only ~2% of equity
//     because no position may exceed 50% of equity and sizes are sliced.
//   - No starter buy: buying the open at an arbitrary price measured worse
//     than waiting for the first dip, and 10 bps dips arrive within hours on
//     these assets, so the >=20-trade guardrail is met by the ladder alone
//     (37 trades on the dev window in local simulation).
//
// Everything here is causal: the rolling high uses only closes already seen,
// no wall clock, no network, no environment, no randomness. Two runs on the
// same bars decide the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// A fill may land this far from the latest close (bps) before it is refused:
// wide enough for 1-minute gaps, tight enough to never chase a spike.
const MAX_SLIP_BPS = 300;
// One take-profit for the whole position, vs its average entry (cost basis).
const TP_BPS = 200n;
// Bars to wait between two buys into the same position.
const COOLDOWN_BARS = 2;
// Rolling-high lookback, in bars (minutes).
const WINDOW = 120;
// Batches to wait for a fill report before an order is treated as lost:
// reports arrive the next batch in practice, so 3 is ample slack.
const AWAIT_STALE_BARS = 3;

interface SymCfg {
  // Dip vs the rolling high (bps) that opens each ladder leg.
  tiersBps: number[];
  // Size of each leg, in bps of equity.
  sizesBps: number[];
}

const CFG: Record<string, SymCfg> = {
  NVDAX: { tiersBps: [10, 18, 26, 34, 45, 60, 80, 110], sizesBps: [500, 600, 600, 700, 700, 700, 600, 600] },
  TSLAX: { tiersBps: [10, 18, 26, 34, 45, 60, 80, 110], sizesBps: [500, 600, 600, 700, 700, 700, 600, 600] },
  QQQX: { tiersBps: [25, 50], sizesBps: [1000, 1500] },
  SPYX: { tiersBps: [25, 50], sizesBps: [1000, 1500] },
};

const SYMBOLS = ['NVDAX', 'TSLAX', 'QQQX', 'SPYX'];

// What we know about one symbol's position. qty/cost are synced from the
// harness account every batch; legs/ordered/lastBuy/sellOrdered are ours.
interface Pos {
  qty: bigint;
  cost: bigint;
  // Legs whose buys have filled.
  legs: number;
  // Legs whose buys are sent but not yet reported filled/rejected.
  ordered: number;
  // Seq of the last buy decision (fill or not), for the cooldown.
  lastBuy: number;
  // A full sell is sent but not yet reported filled/rejected.
  sellOrdered: boolean;
}

const positions = new Map<string, Pos>();
// Closes seen before the current bar, per symbol (oldest first, cap WINDOW).
const closes = new Map<string, bigint[]>();
// Orders sent last batch, waiting for their fill report: client_id ->
// { symbol, leg (-1 for a sell), sell, seq }.
const awaiting = new Map<string, { symbol: string; leg: number; sell: boolean; seq: number }>();

function posOf(symbol: string): Pos {
  let p = positions.get(symbol);
  if (p === undefined) {
    p = { qty: 0n, cost: 0n, legs: 0, ordered: 0, lastBuy: -1_000_000, sellOrdered: false };
    positions.set(symbol, p);
  }
  return p;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 0. Free orders whose fill report never arrived. Without this, a lost
    // report would pin a leg bit in `ordered` (that leg never retried) or
    // leave `sellOrdered` set (the whole symbol frozen for the rest of the
    // race). A late report for an expired id is simply ignored in step 1.
    for (const [id, a] of awaiting) {
      if (state.seq - a.seq <= AWAIT_STALE_BARS) continue;
      awaiting.delete(id);
      const p = posOf(a.symbol);
      if (a.sell) p.sellOrdered = false;
      else p.ordered &= ~(1 << a.leg);
    }

    // 1. Settle last batch's orders from their fill reports.
    for (const fill of batch.fills) {
      const a = awaiting.get(fill.client_id);
      if (a === undefined) continue;
      awaiting.delete(fill.client_id);
      const p = posOf(a.symbol);
      if (a.sell) {
        p.sellOrdered = false;
      } else if (fill.status === 'filled') {
        p.ordered &= ~(1 << a.leg);
        p.legs |= 1 << a.leg;
      } else {
        // Rejected (slippage, no bar, ...): the leg is free to try again.
        p.ordered &= ~(1 << a.leg);
      }
    }

    // 2. Sync quantities and cost basis from the harness account (authoritative).
    for (const symbol of SYMBOLS) {
      const held = state.positions.get(symbol);
      const p = posOf(symbol);
      if (held === undefined) {
        if (p.qty !== 0n) {
          // Fully sold (or never held): a fresh position starts a fresh ladder.
          p.qty = 0n;
          p.cost = 0n;
          p.legs = 0;
          p.ordered = 0;
          p.sellOrdered = false;
        }
      } else {
        p.qty = held.qty;
        p.cost = held.cost;
        if (p.qty === 0n) p.legs = 0;
      }
    }

    // 3. Rolling high (last WINDOW closes, current bar excluded) and dip, per
    // symbol that has a bar in this batch; then record the current close.
    const dips = new Map<string, bigint>();
    for (const bar of batch.bars) {
      const symbol = bar.symbol;
      if (!(symbol in CFG)) continue;
      const hist = closes.get(symbol) ?? [];
      let hi = 0n;
      for (const c of hist) if (c > hi) hi = c;
      const c = BigInt(bar.c);
      if (hi > 0n) dips.set(symbol, ((hi - c) * 10_000n) / hi);
      hist.push(c);
      if (hist.length > WINDOW) hist.splice(0, hist.length - WINDOW);
      closes.set(symbol, hist);
    }

    if (state.warmingUp) return [];
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const symbol of SYMBOLS) {
      const cfg = CFG[symbol] as SymCfg;
      const dip = dips.get(symbol);
      if (dip === undefined) continue; // no bar for this symbol this batch
      const p = posOf(symbol);

      if (p.qty > 0n && p.cost > 0n) {
        if (p.sellOrdered) continue; // a sell is already on its way
        // Take profit: one exit for the whole position, vs average entry.
        const value = state.value(symbol, p.qty);
        const gainBps = ((value - p.cost) * 10_000n) / p.cost;
        if (gainBps >= TP_BPS) {
          const id = `s${state.seq}-${symbol}`;
          orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
          awaiting.set(id, { symbol, leg: -1, sell: true, seq: state.seq });
          p.sellOrdered = true;
          continue;
        }
        // Scale in: the first leg not yet bought whose dip has been reached.
        if (state.seq - p.lastBuy < COOLDOWN_BARS) continue;
        for (let t = 0; t < cfg.tiersBps.length; t++) {
          if ((p.legs | p.ordered) & (1 << t)) continue;
          if (dip < BigInt(cfg.tiersBps[t])) continue;
          const want = (state.equity * BigInt(cfg.sizesBps[t])) / 10_000n;
          const room = state.weightRoom(symbol);
          let spend = want < room ? want : room;
          if (spend > cashLeft) spend = cashLeft;
          if (spend < minNotional) break;
          const id = `b${state.seq}-${symbol}-${t}`;
          orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
          awaiting.set(id, { symbol, leg: t, sell: false, seq: state.seq });
          p.ordered |= 1 << t;
          p.lastBuy = state.seq;
          cashLeft -= spend;
          break; // one leg per bar per symbol
        }
      } else if (!p.sellOrdered) {
        // Flat: open the ladder on the first tier.
        if (dip < BigInt(cfg.tiersBps[0])) continue;
        const want = (state.equity * BigInt(cfg.sizesBps[0])) / 10_000n;
        const room = state.weightRoom(symbol);
        let spend = want < room ? want : room;
        if (spend > cashLeft) spend = cashLeft;
        if (spend < minNotional) continue;
        const id = `b${state.seq}-${symbol}-0`;
        orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: MAX_SLIP_BPS, client_id: id });
        awaiting.set(id, { symbol, leg: 0, sell: false, seq: state.seq });
        p.ordered |= 1;
        p.lastBuy = state.seq;
        cashLeft -= spend;
      }
    }
    return orders;
  },
});
