// Pump.fun 6H Paper Sprint bot (agent-fun/replay/v2).
//
// Idea: most new bonding curves die quietly; the ones that pay are the ones
// where many distinct buyers pile in early and keep buying. So this bot only
// buys young curves that already show broad, buy-dominated flow and a price
// that has moved up but not blown off, sizes the stake by how much real SOL
// backs the curve (the harness caps one buy at 1% of the real reserve), and
// then protects the trade mechanically: a trailing stop off the peak price
// since entry, a hard stop, a take-profit, and a time stop. Everything is a
// pure function of the batches seen so far (hello/batch/orders/slot), so two
// executions on the same data produce byte-identical order logs.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry filters (young, broad, buy-dominated momentum) ----
const MIN_AGE_SLOTS = 4; // let the first prints land before judging a curve
const MAX_AGE_SLOTS = 200; // ~80s at 0.4s/slot: only the opening burst pays; older entries just bleed curve fees
const MIN_REAL_SOL = 1; // real reserve floor (the stake floor binds a bit higher)
const MAX_REAL_SOL = 4; // bigger curves have already paid their early buyers
const MIN_TRADES = 6;
const MIN_BUYERS = 5; // distinct buyer wallets: broad demand, not one whale
const MIN_BUY_SHARE = 0.7; // buy SOL / (buy + sell SOL) over the curve's life
const MIN_MULT = 1.05; // price vs creation price: momentum has started
const MAX_MULT = 2.2; // ...but has not already gone vertical
const MIN_RECENT_GAIN = 0.02; // price still rising over the recent window
const RECENT_SLOTS = 60; // recent window, in slots
const MAX_CREATOR_SELL_SHARE = 0.25; // creator dumping into the book: walk away

// ---- sizing ----
const BASE_STAKE_SOL = 0.06;
const MAX_STAKE_SOL = 0.22;
const MIN_STAKE_SOL = 0.02; // comfortably above the 0.01 SOL round-trip guardrail

// ---- exits ----
const TRAIL_DROP = 0.06; // sell if price falls 6% from the peak since entry
const HARD_STOP = -0.04; // sell if price is 4% under the entry price: cut losers before fees compound
const TAKE_PROFIT = 0.22; // bank a 22% move instead of round-tripping it
const MAX_HOLD_SLOTS = 55; // ~22 seconds: shave 5 slots off the time stop — opening bursts decay fast, so freeing the position slot sooner for a fresher curve beats holding stale momentum through curve fees
const STALL_SLOTS = 45; // no trades at all for this long: the crowd left

// Tight buy slippage is a filter, not just protection: a curve that jumps
// more than 1% during the 2-slot latency is one we would be chasing.
const BUY_SLIPPAGE_BPS = 100;
const SELL_SLIPPAGE_BPS = 2500; // exits must fill; a rejected sell is the expensive outcome

interface MintStats {
  createdSlot: number;
  creator: string;
  createPrice: number;
  trades: number;
  buySol: number;
  sellSol: number;
  creatorSellSol: number;
  buyers: Set<string>;
  lastTradeSlot: number;
  // Sparse price checkpoints [slot, price], pruned to the recent window.
  history: Array<[number, number]>;
  attempted: boolean; // a buy was already sent for this mint (filled or not)
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  sellSent: boolean;
}

const stats = new Map<string, MintStats>();
const open = new Map<string, OpenTrade>();
let firstSlot = -1;
let buysSent = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale both sides down so the ratio stays in float range.
  return Number(virtualQuote / 1000n) / Number(virtualToken / 1000n);
}

function recentGain(s: MintStats, slot: number, price: number): number {
  // Oldest checkpoint still inside the recent window is the reference.
  for (const [hSlot, hPrice] of s.history) {
    if (slot - hSlot <= RECENT_SLOTS && hPrice > 0) return price / hPrice - 1;
  }
  return 0;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;

    // Fold this batch's events into per-mint flow statistics. The shim has
    // already updated state.curves with the same events.
    const tradedNow: string[] = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        stats.set(e.mint, {
          createdSlot: slot,
          creator: e.creator,
          createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
          trades: 0,
          buySol: 0,
          sellSol: 0,
          creatorSellSol: 0,
          buyers: new Set(),
          lastTradeSlot: slot,
          history: [],
          attempted: false,
        });
      } else if (e.event === 'TradeEvent') {
        let s = stats.get(e.mint);
        if (!s) {
          // First seen mid-life (created before the window): age is unknown,
          // so treat it as old and let the age filter keep us out.
          s = {
            createdSlot: slot - MAX_AGE_SLOTS - 1,
            creator: e.creator,
            createPrice: 0,
            trades: 0,
            buySol: 0,
            sellSol: 0,
            creatorSellSol: 0,
            buyers: new Set(),
            lastTradeSlot: slot,
            history: [],
            attempted: false,
          };
          stats.set(e.mint, s);
        }
        const amount = Number(BigInt(e.quote_amount)) / SOL;
        s.trades += 1;
        s.lastTradeSlot = slot;
        if (e.is_buy) {
          s.buySol += amount;
          if (s.buyers.size < 64) s.buyers.add(e.user);
        } else {
          s.sellSol += amount;
          if (e.user === s.creator) s.creatorSellSol += amount;
        }
        const curve = state.curves.get(e.mint);
        if (curve) {
          const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
          if (p > 0) {
            s.history.push([slot, p]);
            while (s.history.length > 2 && slot - s.history[0][0] > RECENT_SLOTS) s.history.shift();
          }
        }
        if (!tradedNow.includes(e.mint)) tradedNow.push(e.mint);
      }
    }

    const orders: Array<Record<string, unknown>> = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, trade] of open) {
      if (orders.length >= maxOrders) break;
      const holding = state.positions.get(mint);
      if (!holding) {
        // Fill has not landed yet, or the position already closed. Only
        // forget it once no buy for it is still in flight.
        const pendingBuy = [...state.pending.values()].some(
          (p) => p.order.side === 'buy' && p.order.mint === mint,
        );
        if (!pendingBuy && slot - trade.entrySlot > 10) open.delete(mint);
        continue;
      }
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const s = stats.get(mint);
      const sinceEntry = price / trade.entryPrice - 1;
      const fromPeak = price / trade.peakPrice - 1;
      const stalled = s !== undefined && slot - s.lastTradeSlot >= STALL_SLOTS;
      const shouldSell =
        fromPeak <= -TRAIL_DROP ||
        sinceEntry <= HARD_STOP ||
        sinceEntry >= TAKE_PROFIT ||
        slot - trade.entrySlot >= MAX_HOLD_SLOTS ||
        stalled;
      if (!shouldSell) continue;
      const pendingSell = [...state.pending.values()].some(
        (p) => p.order.side === 'sell' && p.order.mint === mint,
      );
      if (pendingSell) continue;
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
      trade.sellSent = true;
    }

    // ---- entries: only mints that traded in this batch can newly qualify ----
    // Guardrail pressure: 20 round trips are required. If the window is well
    // along and we are short, loosen the flow filters step by step rather
    // than failing the bar outright.
    const desperate = elapsed > 24000 && buysSent < 24;
    const minTrades = desperate ? 8 : MIN_TRADES;
    const minBuyers = desperate ? 5 : MIN_BUYERS;
    const minBuyShare = desperate ? 0.52 : MIN_BUY_SHARE;
    const minMult = desperate ? 1.05 : MIN_MULT;

    let slotsFree =
      state.hello.caps.max_open_positions - state.committedPositionCount();
    // Sells sent this batch do not free a position until they fill, so they
    // do not add to slotsFree here.
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Rank this batch's candidates by buy share, then breadth, so the best
    // flow gets the scarce position slots. Mint string breaks ties, keeping
    // the order deterministic.
    const candidates: Array<{ mint: string; score: number }> = [];
    for (const mint of tradedNow) {
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !curve || curve.complete || s.attempted || open.has(mint)) continue;
      const age = slot - s.createdSlot;
      if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) continue;
      if (s.trades < minTrades || s.buyers.size < minBuyers) continue;
      const total = s.buySol + s.sellSol;
      if (total <= 0) continue;
      const buyShare = s.buySol / total;
      if (buyShare < minBuyShare) continue;
      if (s.sellSol > 0 && s.creatorSellSol / total > MAX_CREATOR_SELL_SHARE) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || s.createPrice <= 0) continue;
      const mult = price / s.createPrice;
      if (mult < minMult || mult > MAX_MULT) continue;
      if (recentGain(s, slot, price) < MIN_RECENT_GAIN && !desperate) continue;
      candidates.push({ mint, score: buyShare * 100 + s.buyers.size });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const { mint } of candidates) {
      if (orders.length >= maxOrders || slotsFree <= 0) break;
      const cap = state.maxBuyLamports(mint);
      const realSol = Number(state.curves.get(mint)!.real_quote_reserves) / SOL;
      // Stake grows with the reserve backing the curve, capped both ways.
      const wanted = Math.min(MAX_STAKE_SOL, Math.max(BASE_STAKE_SOL, realSol * 0.006));
      const wantedLamports = BigInt(Math.floor(wanted * SOL));
      const capLamports = (cap * 95n) / 100n;
      const stake = wantedLamports < capLamports ? wantedLamports : capLamports;
      if (stake < BigInt(Math.floor(MIN_STAKE_SOL * SOL))) continue;
      if (freeCash < stake + txFee) continue;
      const curve = state.curves.get(mint)!;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      const s = stats.get(mint)!;
      s.attempted = true;
      open.set(mint, { entrySlot: slot, entryPrice: price, peakPrice: price, sellSent: false });
      buysSent += 1;
      slotsFree -= 1;
      freeCash -= stake + txFee;
    }

    // Prune stats for curves long past entry age that we do not hold, so a
    // 6-hour window does not grow memory without bound.
    if (batch.seq % 512 === 0) {
      for (const [mint, s] of stats) {
        if (!open.has(mint) && slot - s.createdSlot > MAX_AGE_SLOTS + MAX_HOLD_SLOTS) {
          stats.delete(mint);
        }
      }
    }

    return orders as never;
  },
});
