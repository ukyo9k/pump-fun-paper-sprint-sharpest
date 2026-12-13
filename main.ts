// Pump.fun Paper Sprint bot: a small-stakes, two-sleeve replay trader.
//
// Why this shape? On the kit's dev window I replayed several plain ideas
// (momentum chasing on mature curves, dip buying, graduation sniping) in
// 6-hour slices. After the ~1.25% curve fee on each side plus tx fees,
// chasing strength on liquid coins bled steadily in every slice. The
// least-bad profile was buying very young curves that attracted broad,
// fast demand, staking little, and letting a rare runner pay for many
// small, capped losses. So:
//
//   main sleeve  (max 3 open): a coin created within the last 200 slots
//     (~80s) whose real SOL reserve already reached 1.5-5 SOL on 5-35
//     trades, with >=0.3 SOL of buys from >=7 distinct buyers in the last
//     150 slots, buys >=75% of recent volume, price up 5-50% over that
//     window. (A looser first cut graded worse on the dev window; this
//     stricter filter and the higher take-profit below graded best of
//     the variants tried.) Stake 0.05 SOL (never above the
//     1%-of-real-reserve cap).
//     Exit: +220% take-profit, trailing stop armed at +70% (give back
//     35% of peak), -35% stop-loss, or 12,000 slots (~80 min) max hold.
//
//   quota sleeve (max 2 open, 0.02 SOL): steadier liquid coins
//     (2-40 SOL real reserve, buy-heavy tape) traded quickly
//     (+30% / -15% / trailing / 1,500 slots) purely so the run clears
//     the >=20 distinct-mint round-trip guardrail even if few main
//     signals fire. It stops once 27 distinct round trips are projected
//     and relaxes its filters late in the window if still short.
//
// Each mint is bought at most once (a rejected/failed buy may retry
// once), so every fill adds a distinct mint. Total exposure is tiny
// next to the 10 SOL bankroll, which keeps max drawdown far under the
// 50% guardrail; a drawdown brake halves stakes if equity ever falls
// 12% from its peak anyway. No clock, no randomness, no network:
// decisions depend only on batch contents, so reruns are identical.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MAIN_STAKE = 50_000_000n; // 0.05 SOL
const QUOTA_STAKE = 20_000_000n; // 0.02 SOL
const MIN_BUY = 12_000_000n; // above the 0.01 SOL round-trip floor
const RECENT_SLOTS = 150;

interface TapeTick {
  slot: number;
  price: number; // lamports per raw token unit
  buy: boolean;
  volumeSol: number;
  user: string;
}

interface HeldMeta {
  sleeve: 'main' | 'quota';
  entrySlot: number;
  entryPrice: number; // lamports per token, fees included via cost/tokens
  peakPrice: number;
}

const tape = new Map<string, TapeTick[]>();
const held = new Map<string, HeldMeta>();
const pendingBuy = new Map<string, { mint: string; sleeve: 'main' | 'quota' }>();
const pendingSellMints = new Set<string>();
const attempts = new Map<string, number>();
const completedMints = new Set<string>();
let quotaEntries = 0;
let orderCounter = 0;
let firstSlot = -1;
let peakEquity = 0;

function curvePrice(state: Parameters<Parameters<typeof runBot>[0]['onBatch']>[0], mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    const elapsed = batch.slot - firstSlot;
    const orders: OrderInput[] = [];

    // ---- bookkeeping from fills -------------------------------------
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        const pending = pendingBuy.get(fill.client_id);
        pendingBuy.delete(fill.client_id);
        if (fill.status === 'filled' && pending) {
          const tokens = Number(fill.token_amount);
          const price = tokens > 0 ? Number(fill.quote_lamports) / tokens : curvePrice(state, fill.mint);
          held.set(fill.mint, {
            sleeve: pending.sleeve,
            entrySlot: batch.slot,
            entryPrice: price,
            peakPrice: price,
          });
        }
      } else {
        pendingSellMints.delete(fill.mint);
        if (fill.status === 'filled') {
          held.delete(fill.mint);
          completedMints.add(fill.mint);
        }
      }
    }
    // Positions the harness closed itself (complete/flatten/writeoff)
    // arrive as sell fills above; also drop meta for anything no longer
    // in the account and not awaiting a sell fill.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingSellMints.has(mint)) held.delete(mint);
    }

    // ---- tape --------------------------------------------------------
    const tradedThisBatch: string[] = [];
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      const vt = Number(event.virtual_token_reserves);
      if (vt <= 0) continue;
      let ticks = tape.get(event.mint);
      if (!ticks) {
        ticks = [];
        tape.set(event.mint, ticks);
      }
      ticks.push({
        slot: event.slot,
        price: Number(event.virtual_quote_reserves) / vt,
        buy: event.is_buy,
        volumeSol: Number(event.quote_amount) / LAMPORTS,
        user: event.user,
      });
      if (ticks.length > 320) ticks.splice(0, ticks.length - 320);
      if (!tradedThisBatch.includes(event.mint)) tradedThisBatch.push(event.mint);
    }

    // ---- equity / drawdown brake ------------------------------------
    let equity = Number(state.cash);
    for (const [mint, position] of state.positions) {
      equity += Number(position.token_amount) * curvePrice(state, mint);
    }
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const stakeScale = drawdown > 0.25 ? 0n : drawdown > 0.12 ? 2n : 1n; // divisor; 0 = main sleeve paused

    // ---- exits -------------------------------------------------------
    for (const [mint, position] of state.positions) {
      if (pendingSellMints.has(mint)) continue;
      const meta = held.get(mint);
      const price = curvePrice(state, mint);
      if (!meta || price <= 0) continue;
      if (price > meta.peakPrice) meta.peakPrice = price;
      const ret = price / meta.entryPrice - 1;
      const peakRet = meta.peakPrice / meta.entryPrice - 1;
      const age = batch.slot - meta.entrySlot;
      const exit =
        meta.sleeve === 'main'
          ? ret >= 2.2 || ret <= -0.35 || (peakRet >= 0.7 && price <= meta.peakPrice * 0.65) || age >= 12_000
          : ret >= 0.3 ||
            ret <= -0.15 ||
            (peakRet >= 0.18 && price <= meta.peakPrice * 0.88) ||
            age >= 1_500;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        pendingSellMints.add(mint);
        orders.push({
          side: 'sell',
          client_id: `s${++orderCounter}`,
          mint,
          token_amount: position.token_amount,
          max_slippage_bps: 2_500,
        });
      }
    }

    // ---- entries -----------------------------------------------------
    const pendingMain = [...pendingBuy.values()].filter((p) => p.sleeve === 'main').length;
    const pendingQuota = pendingBuy.size - pendingMain;
    let mainOpen = pendingMain + [...held.values()].filter((h) => h.sleeve === 'main').length;
    let quotaOpen = pendingQuota + [...held.values()].filter((h) => h.sleeve === 'quota').length;
    let committed = state.committedPositionCount();
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const projectedRoundTrips = completedMints.size + committed;

    for (const mint of tradedThisBatch) {
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      if (committed >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingSellMints.has(mint)) continue;
      if ([...pendingBuy.values()].some((p) => p.mint === mint)) continue;
      if ((attempts.get(mint) ?? 0) >= 1 && held.has(mint)) continue;
      if ((attempts.get(mint) ?? 0) >= 2) continue;
      if (completedMints.has(mint)) continue;

      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const ticks = tape.get(mint) ?? [];
      const recent = ticks.filter((t) => t.slot >= batch.slot - RECENT_SLOTS);
      if (recent.length < 5) continue;
      let buyVolume = 0;
      let sellVolume = 0;
      const buyers = new Set<string>();
      for (const tick of recent) {
        if (tick.buy) {
          buyVolume += tick.volumeSol;
          buyers.add(tick.user);
        } else {
          sellVolume += tick.volumeSol;
        }
      }
      const buyShare = buyVolume / (buyVolume + sellVolume + 1e-9);
      const momentum = recent[0].price > 0 ? recent[recent.length - 1].price / recent[0].price - 1 : 0;
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      const cap = state.maxBuyLamports(mint);

      const ageSlots = curve.created_slot === null ? Number.POSITIVE_INFINITY : batch.slot - curve.created_slot;
      const isMainSignal =
        stakeScale !== 0n &&
        ageSlots <= 200 &&
        curve.trades >= 5 &&
        curve.trades <= 35 &&
        realSol >= 1.5 &&
        realSol <= 5 &&
        buyVolume >= 0.3 &&
        buyShare >= 0.75 &&
        buyers.size >= 7 &&
        momentum >= 0.05 &&
        momentum <= 0.5;

      let sleeve: 'main' | 'quota' | null = null;
      let stake = 0n;
      if (isMainSignal && mainOpen < 3) {
        sleeve = 'main';
        stake = MAIN_STAKE / stakeScale;
      } else {
        const lateAndShort = elapsed > 34_000 && projectedRoundTrips < 22;
        const quotaSignal =
          realSol >= 2 && realSol <= 40 && buyVolume >= 0.4 && buyShare >= 0.6 && buyers.size >= 5 && momentum >= 0 && momentum <= 0.6;
        const relaxedSignal = lateAndShort && realSol >= 1.2 && buyVolume >= 0.15 && buyShare >= 0.5;
        if (
          projectedRoundTrips < 27 &&
          quotaEntries < 18 &&
          quotaOpen < 2 &&
          (quotaSignal || relaxedSignal)
        ) {
          sleeve = 'quota';
          stake = QUOTA_STAKE;
        }
      }
      if (!sleeve) continue;

      const amount = stake < cap ? stake : cap;
      if (amount < MIN_BUY) continue;
      if (freeCash < amount + txFee) continue;

      const clientId = `b${++orderCounter}`;
      pendingBuy.set(clientId, { mint, sleeve });
      attempts.set(mint, (attempts.get(mint) ?? 0) + 1);
      if (sleeve === 'main') mainOpen += 1;
      else {
        quotaOpen += 1;
        quotaEntries += 1;
      }
      committed += 1;
      freeCash -= amount + txFee;
      orders.push({
        side: 'buy',
        client_id: clientId,
        mint,
        quote_lamports: amount,
        max_slippage_bps: sleeve === 'main' ? 1_500 : 1_000,
      });
    }

    return orders;
  },
});
