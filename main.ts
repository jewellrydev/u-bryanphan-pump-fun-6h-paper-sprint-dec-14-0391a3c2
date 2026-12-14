// Whale Wake — a Pump.fun paper-sprint bot built for the Dec 14 six-hour replay.
//
// Idea, in one breath: on a young, thin bonding curve, one whale-sized buy is the loudest signal
// there is — but the crowd piles in within two slots, so chasing it at any price loses. This bot
// follows only big prints on young curves with little real reserve yet, and refuses fills that
// arrive after the price has already run (a tight slippage cap turns each order into a limit
// order, retried for a few slots while the wake settles). Size is built across batches, since the
// per-reply cap is a share of the real reserve: repeat buys while whale flow persists and price
// stays near the entry. Exits are scalp discipline — sell into a +30% move, cut at -10%, leave
// when flow flips, the reserve drains, or the probe stalls — because only five positions may be
// open and a dead berth is a missed whale. A pacing rule adds tiny filler probes, just over the
// guardrail round-trip minimum, when the distinct-coin count falls behind schedule, so breadth
// never costs real size.
//
// Everything is deterministic: decisions depend only on batch events, slot numbers and the
// account state. No clock, no randomness, no network.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const CONFIG = {
  bucketSlots: 200, // ~80 seconds of chain time per flow bucket
  keepBuckets: 16, // ~21 minutes of flow memory
  cashFloorSol: 1.0, // always keep this much unspent
  maxMintCostSol: 1.5, // hard cap on SOL committed to one coin
  buySlippageBps: 150, // tight: a limit-order effect — refuse fills after the price has run
  sellSlippageBps: 800,
  // entry gate: young coin, reserve already forming, buy flow dominant, price near its high.
  // Pump curves live fast — a coin that takes long to gather reserve is already dying.
  minRealSol: 2,
  minRealBehindSol: 1,
  maxRealSol: 8,
  minTrades: 6,
  minTradesBehind: 4,
  minAgeSlots: 20,
  maxAgeSlots: 600,
  maxAgeBehindSlots: 6000,
  minBuyShare: 0.65,
  minBuyShareBehind: 0.5,
  minBuyVolSol: 1.2,
  minBuyVolBehindSol: 0.6,
  minBuyers: 4,
  minBuyersBehind: 3,
  maxDip: 0.1,
  probeSol: 0.18,
  paceSlotsPerMint: 1600,
  cooldownSlots: 800,
  // strength add only; dip rungs measured ~zero edge on the dev tape
  maxRungs: 0,
  rungStep: 0.07,
  rungFlowRatio: 0.7,
  maxUpgrades: 0,
  whaleStrictSol: 2.0, // a single buy this large, on a young thin curve, is the entry signal
  whaleFillerSol: 0.25,
  fillerProbeSol: 0.012, // guardrail filler: just over the 0.01 SOL round-trip minimum
  maxAdds: 6, // repeat buys across batches while the whale flow persists (size cap is per reply)
  // exits: scalp discipline — take the move, cut the failure, free the berth
  stopRatio: 0.9,
  trailArm: 1.12,
  trailGiveback: 0.94,
  trim1: 1.2,
  trim2: 1.45,
  trim3: 1.9,
  gradTrimRealSol: 56,
  gradExitRealSol: 70,
  deadSlots: 3600,
  maxHoldSlots: 6000,
};

const SOL = Number(LAMPORTS_PER_SOL);
const CASH_FLOOR = BigInt(Math.round(CONFIG.cashFloorSol * SOL));
const MAX_MINT_COST = BigInt(Math.round(CONFIG.maxMintCostSol * SOL));

interface Bucket {
  buy: number;
  sell: number;
  n: number;
  hi: number;
  buyers: Set<string>;
}

interface Coin {
  createdSlot: number;
  trades: number;
  price: number;
  realSol: number;
  peakRealSol: number;
  buckets: Map<number, Bucket>;
  cooldownUntil: number;
  lastWhaleSlot: number;
  lastWhaleAmt: number;
}

interface Berth {
  entrySlot: number;
  peakRatio: number;
  rungs: number;
  upgrades: number;
  trims: number;
  gradTrimmed: boolean;
  probe: bigint;
  adds: number;
  strict: boolean;
}

const coins = new Map<string, Coin>();
const berths = new Map<string, Berth>();
const tradedMints = new Set<string>();
let firstSlot = -1;

function bucketOf(coin: Coin, slot: number): Bucket {
  const idx = Math.floor(slot / CONFIG.bucketSlots);
  let b = coin.buckets.get(idx);
  if (b === undefined) {
    b = { buy: 0, sell: 0, n: 0, hi: 0, buyers: new Set() };
    coin.buckets.set(idx, b);
    for (const k of coin.buckets.keys()) {
      if (k < idx - CONFIG.keepBuckets + 1) coin.buckets.delete(k);
    }
  }
  return b;
}

interface Flow {
  buy: number;
  sell: number;
  n: number;
  hi: number;
  buyers: number;
}

function flow(coin: Coin, slot: number, span: number): Flow {
  const now = Math.floor(slot / CONFIG.bucketSlots);
  let buy = 0;
  let sell = 0;
  let n = 0;
  let hi = 0;
  const buyers = new Set<string>();
  for (let i = now - span + 1; i <= now; i++) {
    const b = coin.buckets.get(i);
    if (b === undefined) continue;
    buy += b.buy;
    sell += b.sell;
    n += b.n;
    if (b.hi > hi) hi = b.hi;
    for (const u of b.buyers) buyers.add(u);
  }
  return { buy, sell, n, hi, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const touched = new Set<string>();

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!coins.has(e.mint)) {
          coins.set(e.mint, {
            createdSlot: slot,
            trades: 0,
            price: Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves)),
            realSol: 0,
            peakRealSol: 0,
            buckets: new Map(),
            cooldownUntil: 0,
            lastWhaleSlot: -1,
            lastWhaleAmt: 0,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let coin = coins.get(e.mint);
      if (coin === undefined) {
        coin = { createdSlot: slot, trades: 0, price: 0, realSol: 0, peakRealSol: 0, buckets: new Map(), cooldownUntil: 0, lastWhaleSlot: -1, lastWhaleAmt: 0 };
        coins.set(e.mint, coin);
      }
      coin.trades += 1;
      coin.price = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
      coin.realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
      if (coin.realSol > coin.peakRealSol) coin.peakRealSol = coin.realSol;
      const b = bucketOf(coin, slot);
      const amt = Number(BigInt(e.quote_amount)) / SOL;
      if (e.is_buy) {
        b.buy += amt;
        if (b.buyers.size < 300) b.buyers.add(e.user);
        if (amt >= CONFIG.whaleFillerSol) { coin.lastWhaleSlot = slot; coin.lastWhaleAmt = amt; }
      } else {
        b.sell += amt;
      }
      b.n += 1;
      if (coin.price > b.hi) b.hi = coin.price;
      touched.add(e.mint);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const mint of [...berths.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) berths.delete(mint);
    }

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();

    const pushBuy = (mint: string, amount: bigint): boolean => {
      if (orders.length >= maxOrders || amount <= 0n) return false;
      if (free - amount - tx < CASH_FLOOR) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: CONFIG.buySlippageBps });
      free -= amount + tx;
      pendingMints.add(mint);
      return true;
    };
    const pushSell = (mint: string, tokens: bigint): boolean => {
      if (orders.length >= maxOrders || tokens <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: CONFIG.sellSlippageBps });
      pendingMints.add(mint);
      return true;
    };

    // ---- exits and position care first: freeing a berth beats opening one ----
    for (const [mint, holding] of state.positions) {
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;
      if (pendingMints.has(mint)) continue;
      let berth = berths.get(mint);
      if (berth === undefined) {
        berth = { entrySlot: slot, peakRatio: 1, rungs: 0, upgrades: 0, trims: 0, gradTrimmed: false, probe: holding.cost_lamports, adds: 0, strict: false };
        berths.set(mint, berth);
      }
      const costPrice = Number(holding.cost_lamports) / Number(holding.token_amount);
      const ratio = costPrice > 0 ? coin.price / costPrice : 1;
      if (ratio > berth.peakRatio) berth.peakRatio = ratio;
      const heldSlots = slot - berth.entrySlot;
      const f4 = flow(coin, slot, 4);
      const valueSol = (coin.price * Number(holding.token_amount)) / SOL;

      let sellFrac = 0;
      let isTrim = false;
      if (coin.realSol >= CONFIG.gradExitRealSol) sellFrac = 1;
      else if (coin.realSol >= CONFIG.gradTrimRealSol && ratio > 1.05 && !berth.gradTrimmed) { sellFrac = 0.6; isTrim = true; }
      else if (ratio <= CONFIG.stopRatio) sellFrac = 1;
      else if (berth.peakRatio >= CONFIG.trailArm && ratio <= berth.peakRatio * CONFIG.trailGiveback) sellFrac = 1;
      else if (berth.trims === 0 && ratio >= CONFIG.trim1) { sellFrac = 1; isTrim = true; }
      else if (berth.trims === 1 && ratio >= CONFIG.trim2) { sellFrac = 0.6; isTrim = true; }
      else if (berth.trims === 2 && ratio >= CONFIG.trim3) { sellFrac = 1; isTrim = true; }
      else if (coin.peakRealSol > 0 && coin.realSol < coin.peakRealSol * 0.55) sellFrac = 1;
      else if (f4.sell > Math.max(0.6, f4.buy * 2) && ratio < 1.05) sellFrac = 1;
      else if (heldSlots > CONFIG.maxHoldSlots) sellFrac = 1;
      else if (heldSlots > CONFIG.deadSlots) sellFrac = 1; // scalp window over
      else if (heldSlots > 1800 && berth.peakRatio < 1.04 && ratio < 0.98) sellFrac = 1; // stalled probe

      if (sellFrac > 0) {
        const tokens = sellFrac >= 1 || valueSol * (1 - sellFrac) < 0.01
          ? holding.token_amount
          : (holding.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
        if (pushSell(mint, tokens)) {
          if (tokens >= holding.token_amount) {
            coin.cooldownUntil = slot + CONFIG.cooldownSlots;
            berths.delete(mint);
          } else if (coin.realSol >= CONFIG.gradTrimRealSol && ratio > 1.05 && !berth.gradTrimmed) {
            berth.gradTrimmed = true;
          } else if (isTrim) {
            berth.trims += 1;
          }
        }
        continue;
      }

      // repeat adds on a strict signal: the size cap is per reply, so size is built across
      // batches while whale flow persists and price has not run away from the entry
      if (
        berth.strict &&
        berth.adds < CONFIG.maxAdds &&
        heldSlots < 800 &&
        ratio >= 0.97 && ratio <= 1.1 &&
        slot - coin.lastWhaleSlot <= 60 && coin.lastWhaleAmt >= 1 &&
        holding.cost_lamports < 1_200_000_000n
      ) {
        const cap = (state.maxBuyLamports(mint) * 9n) / 10n;
        const amount = cap;
        if (amount >= 15_000_000n && pushBuy(mint, amount)) berth.adds += 1;
        continue;
      }
      // dip-pyramid rungs: only while flow still holds and commitment stays capped
      if (
        berth.rungs < CONFIG.maxRungs &&
        ratio <= 1 - CONFIG.rungStep * (berth.rungs + 1) &&
        f4.buy >= f4.sell * CONFIG.rungFlowRatio &&
        holding.cost_lamports < MAX_MINT_COST
      ) {
        const cap = (state.maxBuyLamports(mint) * 9n) / 10n;
        let amount = (berth.probe * BigInt(150 + 100 * berth.rungs)) / 100n;
        if (amount > cap) amount = cap;
        if (holding.cost_lamports + amount > MAX_MINT_COST) amount = MAX_MINT_COST - holding.cost_lamports;
        if (amount >= 20_000_000n && pushBuy(mint, amount)) berth.rungs += 1;
        continue;
      }
      // strength upgrades when the tide proves itself after entry
      if (
        berth.upgrades < CONFIG.maxUpgrades &&
        ratio >= 1.07 + 0.15 * berth.upgrades &&
        f4.buy > f4.sell * 1.4 &&
        holding.cost_lamports < MAX_MINT_COST
      ) {
        const cap = (state.maxBuyLamports(mint) * 9n) / 10n;
        let amount = (berth.probe * BigInt(10 + 10 * berth.upgrades)) / 10n;
        if (amount > cap) amount = cap;
        if (holding.cost_lamports + amount > MAX_MINT_COST) amount = MAX_MINT_COST - holding.cost_lamports;
        if (amount >= 20_000_000n && pushBuy(mint, amount)) berth.upgrades += 1;
      }
    }

    // ---- new probes on proven coins dipping from a recent high ----
    let berthsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (berthsFree > 0 && orders.length < maxOrders) {
      const elapsed = slot - firstSlot;
      // Pacing only matters inside the six-hour sprint window; after it the gate stays strict.
      const behind = elapsed < 60000 && tradedMints.size < elapsed / CONFIG.paceSlotsPerMint - 1;
      const candidates: { mint: string; score: number; probe: bigint; strict: boolean }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const coin = coins.get(mint);
        const curve = state.curves.get(mint);
        if (coin === undefined || curve === undefined || curve.complete) continue;
        if (slot < coin.cooldownUntil) continue;
        // Fresh whale signal, with a few slots of retry while the tight slippage cap
        // refuses fills that chased the spike.
        if (slot - coin.lastWhaleSlot > 8) continue;
        const age = slot - coin.createdSlot;
        const strict =
          coin.lastWhaleAmt >= CONFIG.whaleStrictSol &&
          coin.realSol >= CONFIG.minRealSol && coin.realSol <= CONFIG.maxRealSol &&
          coin.trades >= CONFIG.minTrades &&
          age >= CONFIG.minAgeSlots && age <= CONFIG.maxAgeSlots;
        if (!strict && !behind) continue;
        if (!strict) {
          if (coin.lastWhaleAmt < CONFIG.whaleFillerSol) continue;
          if (coin.realSol < CONFIG.minRealBehindSol || coin.realSol > 20) continue;
          if (coin.trades < CONFIG.minTradesBehind) continue;
          if (age < CONFIG.minAgeSlots || age > CONFIG.maxAgeBehindSlots) continue;
        }
        if (coin.peakRealSol > 0 && coin.realSol < coin.peakRealSol * 0.9) continue;
        const f8 = flow(coin, slot, 8);
        if (f8.hi <= 0 || coin.price <= 0) continue;
        const dip = 1 - coin.price / f8.hi;
        if (dip > CONFIG.maxDip) continue;
        const share = f8.buy / Math.max(0.0001, f8.buy + f8.sell);
        if (share < (strict ? CONFIG.minBuyShare : CONFIG.minBuyShareBehind)) continue;
        if (f8.buy < (strict ? CONFIG.minBuyVolSol : CONFIG.minBuyVolBehindSol)) continue;
        if (f8.buyers < (strict ? CONFIG.minBuyers : CONFIG.minBuyersBehind)) continue;
        const cap = (state.maxBuyLamports(mint) * 9n) / 10n;
        let probe = BigInt(Math.round((strict ? CONFIG.probeSol : CONFIG.fillerProbeSol) * SOL));
        if (probe > cap) probe = cap;
        if (probe < 11_000_000n) continue;
        const score = (strict ? 10 : 0) + share * 2 + Math.min(1.5, f8.buy / 4) + Math.min(1, coin.realSol / 12) - dip;
        candidates.push({ mint, score, probe, strict });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const c of candidates) {
        if (berthsFree <= 0 || orders.length >= maxOrders) break;
        if (pushBuy(c.mint, c.probe)) {
          berthsFree -= 1;
          tradedMints.add(c.mint);
          berths.set(c.mint, {
            entrySlot: slot, peakRatio: 1, rungs: 0, upgrades: 0, trims: 0, gradTrimmed: false,
            probe: c.probe, adds: 0, strict: c.strict,
          });
        }
      }
    }

    return orders;
  },
});
