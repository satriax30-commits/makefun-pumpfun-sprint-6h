// Ember Trail Scalper — strategy.ts
//
// A disciplined early-flow momentum scalper for pump.fun bonding curves.
// Idea: only chase a coin once real buyers have already shown up — young,
// several distinct buyers, net SOL flowing in, price still near its create
// price, and the creator still holding. Then ride it with a fixed stake and
// get out on a plan (take-profit, stop-loss, trailing exit, stale/dev-sell
// exit, max hold) instead of hoping. No clock, no randomness, no network:
// every decision is a pure function of the hello message and the batches
// seen so far, so the two grading runs produce identical orders per slot.
//
// All money is bigint lamports; prices are SOL-per-token ratios kept as
// plain numbers (ratios of u64 reserves, far inside float precision).

import type { Batch, BotState, BuyInput, OrderInput, SellInput } from './vendor/makefun-bot.ts';

export interface ScalperParams {
  /** Target SOL per entry (lamports); the per-mint size cap may shrink it. */
  stakeLamports: bigint;
  /** Smallest buy we will place (must stay above the 0.01 SOL round-trip bar). */
  minBuyLamports: bigint;
  /** Distinct buyers that must have traded before we enter. */
  minBuyers: number;
  /** Trades that must have happened before we enter. */
  minTrades: number;
  /** Gross buy-side SOL (lamports) that must have flowed in. */
  minBuySolLamports: bigint;
  /** Net buy-minus-sell SOL (lamports) that must have flowed in. */
  minNetSolLamports: bigint;
  /** Oldest a coin may be (slots since its CreateEvent) when we enter. */
  maxAgeSlots: number;
  /** Price vs create price: must not have dumped below this. */
  minCreateRatio: number;
  /** Price vs create price: must not already have pumped past this. */
  maxCreateRatio: number;
  /** First take-profit: sell half the position here. */
  tpHalfRatio: number;
  /** Full take-profit: sell everything here. */
  tpFullRatio: number;
  /** After the peak reached tpHalfRatio, sell the rest if price falls this far below the peak. */
  trailDrop: number;
  /** Stop-loss: sell everything if price falls to this multiple of entry cost. */
  stopLossRatio: number;
  /** Longest we hold a position (slots since the buy filled). */
  maxHoldSlots: number;
  /** No trade for this many slots + price below staleRatio -> exit as faded flow. */
  staleSlots: number;
  staleRatio: number;
  /** Wide slippage so a fast curve never strands an order on rejection. */
  maxSlippageBps: number;
}

export const DEFAULT_PARAMS: ScalperParams = {
  stakeLamports: 100_000_000n, // 0.10 SOL
  minBuyLamports: 15_000_000n, // 0.015 SOL
  minBuyers: 6, // six distinct early buyers: the filter that separated signal from noise
  minTrades: 4,
  minBuySolLamports: 300_000_000n, // 0.30 SOL of buys
  minNetSolLamports: 200_000_000n, // 0.20 SOL net inflow
  maxAgeSlots: 120, // first ~48s of a coin's life only; older coins are already topped
  minCreateRatio: 1.0,
  maxCreateRatio: 1.25, // never chase a coin already pumped past this
  tpHalfRatio: 1.2, // bank half at +20%
  tpFullRatio: 1.6,
  trailDrop: 0.08,
  stopLossRatio: 0.85,
  maxHoldSlots: 200, // short holds: spikes retrace to create within minutes
  staleSlots: 100, // flow gone quiet fast -> get out
  staleRatio: 1.05,
  maxSlippageBps: 10_000,
};

interface CoinTrack {
  mint: string;
  creator: string;
  createdSlot: number;
  /** SOL per token at creation (virtual_quote / virtual_token). */
  createPrice: number;
  buyers: Set<string>;
  buySol: bigint;
  sellSol: bigint;
  trades: number;
  creatorSold: boolean;
  /** True once we bought it or permanently ruled it out. */
  decided: boolean;
  lastTradeSlot: number;
}

interface HeldTrack {
  /** Cost-basis price: cost_lamports / token_amount, SOL per token. */
  entryPrice: number;
  /** Best price/entryPrice multiple seen since entry. */
  peakRatio: number;
  halfSold: boolean;
  enteredSlot: number;
}

/** Price of a curve right now: virtual quote reserves over virtual token reserves. */
export function curvePrice(state: BotState, mint: string): number | null {
  const c = state.curves.get(mint);
  if (c === undefined) return null;
  if (c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return null;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

export class EmberTrailScalper {
  readonly params: ScalperParams;
  private readonly coins = new Map<string, CoinTrack>();
  private readonly held = new Map<string, HeldTrack>();

  constructor(params: ScalperParams = DEFAULT_PARAMS) {
    this.params = params;
  }

  /** Decide this batch's orders. Pure function of state + the batch's events. */
  decide(state: BotState, batch: Batch): OrderInput[] {
    const p = this.params;
    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Fold this batch's events into per-coin flow tracks first.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.coins.has(e.mint)) {
          const vq = BigInt(e.virtual_quote_reserves);
          const vt = BigInt(e.virtual_token_reserves);
          this.coins.set(e.mint, {
            mint: e.mint,
            creator: e.creator,
            createdSlot: e.slot,
            createPrice: vt > 0n ? Number(vq) / Number(vt) : 0,
            buyers: new Set<string>(),
            buySol: 0n,
            sellSol: 0n,
            trades: 0,
            creatorSold: false,
            decided: false,
            lastTradeSlot: e.slot,
          });
        }
      } else if (e.event === 'TradeEvent') {
        const t = this.coins.get(e.mint);
        if (t === undefined) continue;
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        const sol = BigInt(e.sol_amount);
        if (e.is_buy) {
          t.buySol += sol;
          t.buyers.add(e.user);
        } else {
          t.sellSol += sol;
          if (e.user === t.creator) t.creatorSold = true;
        }
      } else {
        // CompleteEvent: the curve is done; never enter it.
        const t = this.coins.get(e.mint);
        if (t !== undefined) t.decided = true;
      }
    }

    // --- Exits first: free slots and lock in what we already hold. ---
    const pendingSell = new Set<string>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'sell') pendingSell.add(po.order.mint);
    }
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingSell.has(mint)) continue;
      const price = curvePrice(state, mint);
      if (price === null) continue;
      let h = this.held.get(mint);
      if (h === undefined) {
        // Position we hold but never tracked (e.g. filled while we were busy):
        // rebuild its cost basis from the account's own numbers.
        const entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
        h = { entryPrice, peakRatio: 1, halfSold: false, enteredSlot: state.slot };
        this.held.set(mint, h);
      } else {
        // Re-anchor to the true cost basis once the fill lands: the decision
        // price was only an estimate, the account's cost is what we must beat.
        // cost/token is constant across partial sells, so this never drifts.
        h.entryPrice = Number(pos.cost_lamports) / Number(pos.token_amount);
      }
      const ratio = price / h.entryPrice;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const track = this.coins.get(mint);
      const heldSlots = state.slot - h.enteredSlot;
      const quietSlots = track === undefined ? 0 : state.slot - track.lastTradeSlot;
      let sellAll = false;
      let sellHalf = false;
      if (ratio <= p.stopLossRatio) sellAll = true;
      else if (ratio >= p.tpFullRatio) sellAll = true;
      else if (track !== undefined && track.creatorSold) sellAll = true;
      else if (heldSlots >= p.maxHoldSlots) sellAll = true;
      else if (h.peakRatio >= p.tpHalfRatio && ratio <= h.peakRatio * (1 - p.trailDrop)) sellAll = true;
      else if (quietSlots >= p.staleSlots && ratio < p.staleRatio) sellAll = true;
      else if (ratio >= p.tpHalfRatio && !h.halfSold) sellHalf = true;

      if (sellAll) {
        if (orders.length >= maxOrders) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: p.maxSlippageBps,
        } satisfies SellInput);
        this.held.delete(mint);
      } else if (sellHalf) {
        if (orders.length >= maxOrders) continue;
        const half = pos.token_amount / 2n;
        if (half <= 0n) continue;
        orders.push({
          side: 'sell',
          mint,
          token_amount: half,
          max_slippage_bps: p.maxSlippageBps,
        } satisfies SellInput);
        h.halfSold = true;
      }
    }

    // Drop held tracks for positions that are gone (sold out / flattened).
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint)) this.held.delete(mint);
    }

    // --- Entries: one fresh buy per qualifying coin, in event order. ---
    for (const e of batch.events) {
      if (orders.length >= maxOrders || slots <= 0) break;
      const t = this.coins.get(e.mint);
      if (t === undefined || t.decided) continue;
      if (state.positions.has(e.mint)) {
        t.decided = true;
        continue;
      }
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        t.decided = true;
        continue;
      }
      const age = state.slot - t.createdSlot;
      if (age > p.maxAgeSlots || t.creatorSold) {
        t.decided = true;
        continue;
      }
      const price = curvePrice(state, e.mint);
      if (price === null || t.createPrice <= 0) continue;
      const createRatio = price / t.createPrice;
      if (createRatio > p.maxCreateRatio) {
        t.decided = true; // already pumped past our band; never chase it
        continue;
      }
      if (createRatio < p.minCreateRatio) continue; // dumped below create; wait or age out
      if (t.trades < p.minTrades) continue;
      if (t.buyers.size < p.minBuyers) continue;
      if (t.buySol < p.minBuySolLamports) continue;
      if (t.buySol - t.sellSol < p.minNetSolLamports) continue;
      const cap = state.maxBuyLamports(e.mint);
      if (cap < p.minBuyLamports) continue;
      const amount = cap < p.stakeLamports ? cap : p.stakeLamports;
      if (free < amount + tx) continue;
      orders.push({
        side: 'buy',
        mint: e.mint,
        quote_lamports: amount,
        max_slippage_bps: p.maxSlippageBps,
      } satisfies BuyInput);
      t.decided = true;
      this.held.set(e.mint, {
        entryPrice: price,
        peakRatio: 1,
        halfSold: false,
        enteredSlot: state.slot,
      });
      free -= amount + tx;
      slots -= 1;
    }

    return orders;
  }
}
