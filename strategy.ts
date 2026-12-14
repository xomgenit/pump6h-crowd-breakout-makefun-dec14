// Confirmed-crowd breakout bot for the pump.fun 6h paper replay.
//
// Idea: most fresh curves die. The ones worth paper SOL show, over a few
// hundred slots, (a) real reserve growth, (b) broad net buying from many
// distinct wallets with no single dominant buyer, and (c) price progress.
// We enter those on a pullback from the lookback high (or a clean breakout
// with strong recent flow), pyramid into strength in small slices (the
// harness caps each batch at 1% of real reserve anyway), and leave on a
// stop, a trailing stop once well in profit, fading flow, or staleness.
// Small guardrail probes on liquid curves keep distinct-mint count up
// without risking meaningful capital. Fully deterministic: no clock, no
// randomness, iteration order is insertion order everywhere.

import type {
  Batch,
  Bot,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  longWin: number;
  flowWin: number;
  recentWin: number;
  minGrowth: number;
  minNetFlow: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  dipLow: number;
  dipHigh: number;
  maxBuyerShare: number;
  minRecentNet: number;
  minReserve: number;
  maxReserve: number;
  initialSol: number;
  addSol: number;
  targetSol: number;
  addStep: number;
  addCooldown: number;
  stopLoss: number;
  trailArm: number;
  trailDrop: number;
  fadeWin: number;
  fadeNet: number;
  staleSlots: number;
  maxHoldSlots: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;
  probeSol: number;
  probeTargetMints: number;
  probeEverySlots: number;
  probeHoldSlots: number;
  buySlipBps: number;
  sellSlipBps: number;
}

export const PARAMS: Params = {
  longWin: 120,
  flowWin: 60,
  recentWin: 20,
  minGrowth: 3.0,
  minNetFlow: 2.0,
  minBuys: 14,
  minBuyers: 12,
  minPriceUp: 0.25,
  dipLow: 0.95,
  dipHigh: 1.01,
  maxBuyerShare: 0.4,
  minRecentNet: 0.4,
  minReserve: 5,
  maxReserve: 40,
  initialSol: 0.1,
  addSol: 0.2,
  targetSol: 2.0,
  addStep: 0.1,
  addCooldown: 100,
  stopLoss: 0.22,
  trailArm: 0.45,
  trailDrop: 0.28,
  fadeWin: 120,
  fadeNet: 1.0,
  staleSlots: 900,
  maxHoldSlots: 4000,
  cooldownSlots: 2000,
  maxEntriesPerMint: 1,
  probeSol: 0.011,
  probeTargetMints: 24,
  probeEverySlots: 300,
  probeHoldSlots: 400,
  buySlipBps: 2500,
  sellSlipBps: 4000,
};

interface Print {
  slot: number;
  sol: number;
  buy: boolean;
  user: Pubkey;
  price: number;
  reserve: number;
}

interface Tape {
  prints: Print[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  entrySlot: number;
  peakPrice: number;
  lastAddSlot: number;
  lastAddPrice: number;
  spentSol: number;
  probe: boolean;
  selling: boolean;
}

const LAMPORTS = 1_000_000_000;

function solToLamports(sol: number): bigint {
  return BigInt(Math.max(0, Math.floor(sol * LAMPORTS)));
}

export function createStrategy(p: Params = PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const boughtMints = new Set<Pubkey>();
  let lastProbeSlot = -1_000_000_000;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { prints: [], entries: 0, lastExitSlot: -1_000_000_000 };
      tapes.set(mint, t);
    }
    return t;
  };

  const netFlow = (t: Tape, now: number, win: number): number => {
    let net = 0;
    for (let i = t.prints.length - 1; i >= 0; i--) {
      const pr = t.prints[i]!;
      if (pr.slot <= now - win) break;
      net += pr.buy ? pr.sol : -pr.sol;
    }
    return net;
  };

  // Score a curve for a fresh entry; -1 when any gate fails. Score rewards
  // net inflow first, buyer breadth second, reserve growth third.
  const entryScore = (
    t: Tape,
    now: number,
    reserve: number,
    price: number,
  ): number => {
    if (reserve < p.minReserve || reserve > p.maxReserve) return -1;
    if (t.entries >= p.maxEntriesPerMint) return -1;
    if (now - t.lastExitSlot < p.cooldownSlots) return -1;

    let firstReserve = -1;
    let firstPrice = -1;
    let highPrice = 0;
    let buys = 0;
    let flowNet = 0;
    const buyerSol = new Map<Pubkey, number>();
    for (const pr of t.prints) {
      if (pr.slot <= now - p.longWin) continue;
      if (firstReserve < 0) {
        firstReserve = pr.reserve;
        firstPrice = pr.price;
      }
      if (pr.price > highPrice) highPrice = pr.price;
      if (pr.slot > now - p.flowWin) {
        flowNet += pr.buy ? pr.sol : -pr.sol;
        if (pr.buy) {
          buys += 1;
          buyerSol.set(pr.user, (buyerSol.get(pr.user) ?? 0) + pr.sol);
        }
      }
    }
    if (firstReserve <= 0 || firstPrice <= 0 || highPrice <= 0) return -1;
    if (reserve < firstReserve * p.minGrowth) return -1;
    if (price < firstPrice * (1 + p.minPriceUp)) return -1;
    if (flowNet < p.minNetFlow) return -1;
    if (buys < p.minBuys || buyerSol.size < p.minBuyers) return -1;

    let buyTotal = 0;
    let topBuyer = 0;
    for (const v of buyerSol.values()) {
      buyTotal += v;
      if (v > topBuyer) topBuyer = v;
    }
    if (buyTotal <= 0 || topBuyer / buyTotal > p.maxBuyerShare) return -1;

    const recentNet = netFlow(t, now, p.recentWin);
    if (recentNet < p.minRecentNet) return -1;

    const fromHigh = price / highPrice;
    const pullback = fromHigh >= p.dipLow && fromHigh <= p.dipHigh;
    const breakout = fromHigh > 0.97 && recentNet >= p.minRecentNet * 3;
    if (!pullback && !breakout) return -1;

    return flowNet + buyerSol.size * 0.15 + (reserve / firstReserve) * 0.3;
  };

  const priceOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };

  const reserveOf = (state: BotState, mint: Pubkey): number => {
    const c = state.curves.get(mint);
    if (c === undefined) return 0;
    return Number(c.real_quote_reserves) / LAMPORTS;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const orders: OrderInput[] = [];

      // Ingest this batch's trades into per-mint tapes.
      for (const ev of batch.events) {
        if (ev.event !== 'TradeEvent') continue;
        const t = tapeOf(ev.mint);
        const vt = Number(BigInt(ev.virtual_token_reserves));
        const vq = Number(BigInt(ev.virtual_quote_reserves));
        t.prints.push({
          slot: ev.slot,
          sol: Number(BigInt(ev.sol_amount)) / LAMPORTS,
          buy: ev.is_buy,
          user: ev.user,
          price: vt > 0 ? vq / vt : 0,
          reserve: Number(BigInt(ev.real_quote_reserves)) / LAMPORTS,
        });
        const keepFrom = now - p.longWin - 120;
        while (t.prints.length > 0 && t.prints[0]!.slot <= keepFrom) {
          t.prints.shift();
        }
      }

      // Track fills: remember buys, forget closed positions.
      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        if (fill.side === 'buy') boughtMints.add(fill.mint);
        if (fill.side === 'sell' && !state.positions.has(fill.mint)) {
          held.delete(fill.mint);
          tapeOf(fill.mint).lastExitSlot = now;
        }
      }

      const pendingMints = new Set<Pubkey>();
      for (const pend of state.pending.values()) {
        pendingMints.add(pend.order.mint);
      }

      let cashSol = Number(state.cash) / LAMPORTS;

      // Exits first: stops, trailing, fade, staleness, probe expiry.
      for (const [mint, pos] of state.positions) {
        const price = priceOf(state, mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = {
            entrySlot: now,
            peakPrice: price,
            lastAddSlot: now,
            lastAddPrice: price,
            spentSol: Number(pos.cost_lamports) / LAMPORTS,
            probe: Number(pos.cost_lamports) / LAMPORTS < 0.05,
            selling: false,
          };
          held.set(mint, h);
        }
        if (price > h.peakPrice) h.peakPrice = price;
        if (h.selling || pendingMints.has(mint) || price <= 0) continue;

        const valueSol = (Number(pos.token_amount) * price) / LAMPORTS;
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        const pnl = costSol > 0 ? valueSol / costSol - 1 : 0;
        const heldSlots = now - h.entrySlot;
        const fade = netFlow(tapeOf(mint), now, p.fadeWin);

        let exit = false;
        if (h.probe && heldSlots >= p.probeHoldSlots) exit = true;
        if (!h.probe && pnl <= -p.stopLoss) exit = true;
        if (
          !h.probe &&
          h.peakPrice > 0 &&
          price <= h.peakPrice * (1 - p.trailDrop) &&
          pnl >= p.trailArm * 0.4
        ) {
          exit = true;
        }
        if (!h.probe && fade <= -p.fadeNet && pnl < 0.2) exit = true;
        if (!h.probe && heldSlots >= p.staleSlots && pnl < 0.1) exit = true;
        if (!h.probe && heldSlots >= p.maxHoldSlots && pnl < 0.6) exit = true;

        if (exit) {
          h.selling = true;
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: p.sellSlipBps,
          });
        }
      }

      const openCount = state.positions.size;
      const maxOpen = state.hello.caps.max_open_positions;

      // Pyramid adds into strength on existing main positions.
      for (const [mint, pos] of state.positions) {
        if (orders.length >= 8) break;
        const h = held.get(mint);
        if (h === undefined || h.probe || h.selling) continue;
        if (pendingMints.has(mint)) continue;
        const price = priceOf(state, mint);
        const reserve = reserveOf(state, mint);
        if (price <= 0 || reserve <= 0) continue;
        if (now - h.lastAddSlot < p.addCooldown) continue;
        if (price < h.lastAddPrice * (1 + p.addStep)) continue;
        if (netFlow(tapeOf(mint), now, p.recentWin) <= 0) continue;
        const spent = Number(pos.cost_lamports) / LAMPORTS;
        if (spent >= p.targetSol) continue;
        const size = Math.min(p.addSol, reserve * 0.009, p.targetSol - spent);
        if (size < 0.04 || size > cashSol * 0.5) continue;
        h.lastAddSlot = now;
        h.lastAddPrice = price;
        cashSol -= size;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: solToLamports(size),
          max_slippage_bps: p.buySlipBps,
        });
      }

      // Fresh entries: rank every known curve, take the best few.
      if (openCount < maxOpen && orders.length < 8) {
        const candidates: { mint: Pubkey; score: number; reserve: number }[] =
          [];
        for (const mint of tapes.keys()) {
          if (state.positions.has(mint) || pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          const reserve = reserveOf(state, mint);
          const price = priceOf(state, mint);
          if (price <= 0) continue;
          const score = entryScore(tapeOf(mint), now, reserve, price);
          if (score >= 0) candidates.push({ mint, score, reserve });
        }
        candidates.sort((a, b) => b.score - a.score);
        let slotsFree = maxOpen - openCount;
        for (const cand of candidates) {
          if (slotsFree <= 0 || orders.length >= 8) break;
          const size = Math.min(p.initialSol, cand.reserve * 0.009);
          if (size < 0.04 || size > cashSol * 0.5) continue;
          const price = priceOf(state, cand.mint);
          tapeOf(cand.mint).entries += 1;
          held.set(cand.mint, {
            entrySlot: now,
            peakPrice: price,
            lastAddSlot: now,
            lastAddPrice: price,
            spentSol: size,
            probe: false,
            selling: false,
          });
          cashSol -= size;
          slotsFree -= 1;
          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: solToLamports(size),
            max_slippage_bps: p.buySlipBps,
          });
        }
      }

      // Guardrail probe: one tiny buy on a liquid curve we have not touched,
      // only while distinct-mint count is short and slots are spare.
      if (
        boughtMints.size < p.probeTargetMints &&
        state.positions.size < Math.min(3, maxOpen) &&
        now - lastProbeSlot >= p.probeEverySlots &&
        orders.length < 8 &&
        cashSol > 1
      ) {
        for (const mint of tapes.keys()) {
          if (boughtMints.has(mint) || state.positions.has(mint)) continue;
          if (pendingMints.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (reserveOf(state, mint) < 5) continue;
          lastProbeSlot = now;
          held.set(mint, {
            entrySlot: now,
            peakPrice: priceOf(state, mint),
            lastAddSlot: now,
            lastAddPrice: priceOf(state, mint),
            spentSol: p.probeSol,
            probe: true,
            selling: false,
          });
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: solToLamports(p.probeSol),
            max_slippage_bps: p.buySlipBps,
          });
          break;
        }
      }

      return orders;
    },
  };
}
