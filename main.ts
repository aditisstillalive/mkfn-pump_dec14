// Proof Pyramid: a pump.fun bonding-curve paper bot for make.fun's pumpfun-replay/v2 harness.
//
// Pipeline per batch (one batch per slot that carries universe events):
//   1. DemandTracker   folds each TradeEvent into a per-coin record: distinct buyers, buy/sell flow,
//                      real-SOL reserve path, peak, last-trade slot.
//   2. ExitDesk        decides sells first: wide trailing stop once a position is armed, a hard stop and
//                      a time stop for unproven probes, a stale-curve exit.
//   3. PyramidDesk     adds to positions whose curve has proven itself since the last rung (convex rungs,
//                      each bigger than the one before), inside a per-coin and a total exposure cap.
//   4. ProbeDesk       opens small probes (>= 0.01 SOL so each counts toward the 20-coin bar) on young
//                      coins with real demand, while position slots are free.
// Pass 3 adds a SurvivorDesk behind mode: 'survivor' (buy aged coins as their reserve first crosses
// ~30 SOL, add per further reserve step, ride to completion). It lost on the held-out windows, so the
// default stays 'probe' (README, pass 3).
// Guards: a buy that fails or is rejected never leaves a phantom position (positions are read from the
// account, never assumed); exposure counts pending buys too, so adds cannot bypass the cap; at most one
// order in flight per coin. Deterministic: no clock, no Math.random.

import { fileURLToPath } from 'node:url';
import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type Bot, type OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Probe size (SOL), kept above the 0.01 SOL round-trip bar after curve fees. */
  probeSol: number;
  /** Entry gate: coin age at most this many slots since its CreateEvent. */
  maxAgeSlots: number;
  /** Entry gate: real SOL reserve band. */
  minRealSol: number;
  maxRealSol: number;
  /** Entry gate: distinct buyers seen. */
  minBuyers: number;
  /** Entry gate: real SOL gained over the last `momWindow` slots. */
  momWindow: number;
  minMomSol: number;
  /** Pyramid: add when price is this much above the last rung's price. */
  rungStep: number;
  /** Pyramid: each rung is this multiple of the previous rung. */
  rungGrowth: number;
  /** Pyramid: at most this many rungs after the probe. */
  maxRungs: number;
  /** Per-coin cost cap as a share of equity. */
  coinCapFrac: number;
  /** Total cost cap (open positions + pending buys) as a share of equity. */
  exposureFrac: number;
  /** Trailing stop: arms when price reaches avg entry x armMult, sells at peak x (1 - trailFall). */
  armMult: number;
  trailFall: number;
  /** Before arming: hard stop below avg entry, and a time limit in slots. */
  hardStop: number;
  probeSlots: number;
  /** Exit any position whose curve saw no trade for this many slots. */
  staleSlots: number;
  buySlippageBps: number;
  /** Drawdown halt: once equity falls this share below its peak, open nothing new and add nothing (exits go on). */
  haltDrawdown: number;
  /** Entry gate: skip coins younger than this (bundled launches that jump in their first slots get dumped). */
  minAgeSlots: number;
  /** Entry gate: distinct buyers per SOL of real reserve (a crowd, not a few whales). */
  minBuyersPerSol: number;
  /** BankDesk: once price reaches avg entry x bankMult, sell bankFrac of the position (once). */
  bankMult: number;
  bankFrac: number;
  /** QuotaDesk: distinct coins to have probed by the end of a 6h window (the bar needs 20). */
  quotaCoins: number;
  /** QuotaDesk: relaxed gate (real SOL floor, distinct buyers) used only while behind pace. */
  quotaMinRealSol: number;
  quotaMinBuyers: number;
  /** Strategy: 'probe' = pass-2 probe pyramid; 'survivor' = pass-3 survivor pyramid (probes only for the bar). */
  mode: 'probe' | 'survivor';
  /** SurvivorDesk gate: coin at least this old when its real reserve first crosses svCrossSol on a buy. */
  svMinAge: number;
  svCrossSol: number;
  /** SurvivorDesk gate: skip when one wallet holds more than this share of the tokens sold off the curve. */
  svMaxTopShare: number;
  /** SurvivorDesk sizing: open svOpenSol, then add svAddSol per further svAddStepSol of real reserve. */
  svOpenSol: number;
  svAddSol: number;
  svAddStepSol: number;
  svMaxAdds: number;
  /** SurvivorDesk exits: stop at avg x svStop; trail arms at avg x svArm, sells svTrail below the best price. */
  svStop: number;
  svArm: number;
  svTrail: number;
  /** SurvivorDesk: exit a survivor whose curve saw no trade for this many slots (else ride to completion). */
  svStaleSlots: number;
  /** Position slots kept free of probes for survivors. */
  svReserveSlots: number;
  /** SurvivorDesk caps: per-coin cost and total cost (open + pending buys) as shares of equity. */
  svCoinCapFrac: number;
  svExposureFrac: number;
}

/** Slots in the 6-hour window (~0.4 s a slot): the QuotaDesk paces itself over this. */
const WINDOW_SLOTS = 54_000;
/** A coin counts toward the bar once at least this much SOL was bought in it and a sell filled. */
const BAR_LAMPORTS = 10_000_000n;

/**
 * Pass-1 settings: the most robust point of a 120-config random sweep (tools/sweep.ts, space s1),
 * ranked on the tuning windows only (D1-D4, F1). Coins of 11-21 SOL with 24+ buyers and rising
 * reserves get a probe; a probe that has not proven itself within ~250 slots is cut.
 */
export const DEFAULTS: Params = {
  probeSol: 0.012,
  maxAgeSlots: 8186,
  minRealSol: 10.9,
  maxRealSol: 21.2,
  minBuyers: 24,
  momWindow: 333,
  minMomSol: 0.367,
  rungStep: 0.773,
  rungGrowth: 2.3,
  maxRungs: 4,
  coinCapFrac: 0.131,
  exposureFrac: 0.12,
  armMult: 1.66,
  trailFall: 0.178,
  hardStop: 0.375,
  probeSlots: 246,
  staleSlots: 1717,
  buySlippageBps: 1220,
  haltDrawdown: 0.25,
  // pass 2: skip coins under ~160 s old; bundled launches still open 2 slots after a jump are mostly
  // dumped (event study), and this cut the tuning set's worst window from -0.128 to -0.063 SOL
  minAgeSlots: 400,
  minBuyersPerSol: 0,
  bankMult: 99,
  bankFrac: 0,
  quotaCoins: 40,
  quotaMinRealSol: 1.5,
  quotaMinBuyers: 8,
  mode: 'probe',
  svMinAge: 200,
  svCrossSol: 30,
  svMaxTopShare: 0.45,
  svOpenSol: 0.5,
  svAddSol: 1.5,
  svAddStepSol: 8,
  svMaxAdds: 3,
  svStop: 0.65,
  svArm: 1.3,
  svTrail: 0.4,
  svStaleSlots: 3000,
  svReserveSlots: 2,
  svCoinCapFrac: 0.5,
  svExposureFrac: 0.9,
};

const SOL = Number(LAMPORTS_PER_SOL);
const lamports = (sol: number): bigint => BigInt(Math.floor(sol * SOL));

/** Per-coin demand record, folded from the coin's TradeEvents. */
interface CoinRecord {
  createdSlot: number;
  buyers: Set<string>;
  buys: number;
  sells: number;
  lastTradeSlot: number;
  /** (slot, real SOL) samples, one per slot with trades, for momentum. */
  path: Array<[number, number]>;
  /** Real token reserve at creation: tokens sold off the curve = this minus the current one. */
  initRealTokens: bigint;
  /** Net tokens bought per wallet (sells subtract), for the top-holder share. */
  holders: Map<string, bigint>;
  /** The real SOL reserve has reached svCrossSol at least once. */
  crossed: boolean;
}

/** What the bot remembers about a coin it has traded. */
interface Book {
  /** Price (lamports per token unit, float) of the latest rung. */
  lastRungPrice: number;
  rungs: number;
  lastRungSol: number;
  peakPrice: number;
  openedSlot: number;
  armed: boolean;
  banked: boolean;
  closed: boolean;
  /** 'survivor' books follow the SurvivorDesk's sizing and exits; others are probes. */
  kind?: 'survivor';
  /** Real SOL reserve when the survivor was opened: adds are stepped from here. */
  entryReal?: number;
  /** A pyramid add in flight: applied to rungs/lastRungPrice/lastRungSol only if it fills. */
  pendingRung?: { price: number; sol: number };
}

const price = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

/** Buys in flight on coins not yet filled: they will count toward the bar once they fill. */
function inFlightBuys(state: BotState, counted: Set<string>): number {
  const mints = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === 'buy' && !counted.has(p.order.mint)) mints.add(p.order.mint);
  return mints.size;
}

export function createBot(overrides: Partial<Params> = {}): Bot {
  const P: Params = { ...DEFAULTS, ...overrides };
  const coins = new Map<string, CoinRecord>();
  const books = new Map<string, Book>();
  /** Bar ledger: SOL bought per coin, and coins with >= BAR_LAMPORTS bought and a filled sell. */
  const boughtLamports = new Map<string, bigint>();
  const roundTripped = new Set<string>();
  let firstSlot = -1;
  /** Highest equity estimate seen, for the drawdown halt. */
  let peakEquity = 0;

  /** Coins whose real reserve first reached svCrossSol in this batch (always on a buy: sells only lower it). */
  let crossings: string[] = [];

  function track(batch: Batch): void {
    crossings = [];
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot, buyers: new Set(), buys: 0, sells: 0, lastTradeSlot: e.slot, path: [],
          initRealTokens: BigInt(e.real_token_reserves), holders: new Map(), crossed: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const amt = BigInt(e.token_amount);
        const had = c.holders.get(e.user) ?? 0n;
        if (e.is_buy) {
          c.buys++;
          c.buyers.add(e.user);
          c.holders.set(e.user, had + amt);
        } else {
          c.sells++;
          c.holders.set(e.user, had > amt ? had - amt : 0n);
        }
        c.lastTradeSlot = e.slot;
        const r = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (!c.crossed && r >= P.svCrossSol) {
          c.crossed = true;
          crossings.push(e.mint);
        }
        const last = c.path[c.path.length - 1];
        if (last !== undefined && last[0] === e.slot) last[1] = r;
        else c.path.push([e.slot, r]);
        if (c.path.length > 400) c.path.splice(0, c.path.length - 400);
      }
    }
  }

  /** Real SOL gained over the last `window` slots (from 0 when the coin is younger than that). */
  function momentum(c: CoinRecord, now: number, window: number): number {
    if (c.path.length === 0) return 0;
    const cur = c.path[c.path.length - 1]![1];
    for (let i = c.path.length - 1; i >= 0; i--) if (c.path[i]![0] < now - window) return cur - c.path[i]![1];
    return cur;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    track(batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const now = state.slot;

    // Fill pass: pyramid rungs count only when their buy fills; the bar ledger records buys and sells.
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        if (f.side === 'buy') {
          const b = books.get(f.mint);
          if (b !== undefined) b.pendingRung = undefined;
        }
        continue;
      }
      if (f.side === 'buy') {
        boughtLamports.set(f.mint, (boughtLamports.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        const b = books.get(f.mint);
        if (b?.pendingRung !== undefined) {
          b.rungs++;
          b.lastRungPrice = b.pendingRung.price;
          b.lastRungSol = b.pendingRung.sol;
          b.pendingRung = undefined;
        }
      } else if ((boughtLamports.get(f.mint) ?? 0n) >= BAR_LAMPORTS) roundTripped.add(f.mint);
    }

    const inFlight = new Set<string>();
    let pendingBuyCost = 0n;
    for (const p of state.pending.values()) {
      inFlight.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuyCost += BigInt(p.order.quote_lamports);
    }

    // Equity estimate: cash + positions at curve value (ignores fees: only used for sizing caps).
    let held = 0n;
    let openCost = 0n;
    for (const [mint, h] of state.positions) {
      openCost += h.cost_lamports;
      const c = state.curves.get(mint);
      if (c) held += BigInt(Math.floor(Number(h.token_amount) * price(c.virtual_quote_reserves, c.virtual_token_reserves)));
    }
    const equity = Number(state.cash + held) / SOL;

    // ---- ExitDesk
    for (const [mint, h] of state.positions) {
      if (orders.length >= cap) break;
      if (inFlight.has(mint)) continue;
      const c = state.curves.get(mint);
      const b = books.get(mint);
      if (c === undefined || c.complete) continue;
      const px = price(c.virtual_quote_reserves, c.virtual_token_reserves);
      const avg = Number(h.cost_lamports) / Number(h.token_amount);
      const book = b ?? { lastRungPrice: avg, rungs: 0, lastRungSol: 0, peakPrice: px, openedSlot: now, armed: false, banked: false, closed: false };
      if (b === undefined) books.set(mint, book);
      if (px > book.peakPrice) book.peakPrice = px;
      if (!book.armed && px >= avg * P.armMult) book.armed = true;
      const rec = coins.get(mint);
      let exit = false;
      if (book.kind === 'survivor') {
        // Survivor: stop on the blended cost, wide trail once armed, otherwise ride to completion.
        if (!book.armed && px >= avg * P.svArm) book.armed = true;
        exit = book.armed ? px <= book.peakPrice * (1 - P.svTrail) : px <= avg * P.svStop;
        if (rec !== undefined && now - rec.lastTradeSlot > P.svStaleSlots) exit = true;
      } else {
        if (book.armed) exit = px <= book.peakPrice * (1 - P.trailFall);
        else exit = px <= avg * (1 - P.hardStop) || now - book.openedSlot > P.probeSlots;
        if (rec !== undefined && now - rec.lastTradeSlot > P.staleSlots) exit = true;
      }
      // BankDesk: take part of a winner off the table once, let the rest ride the trail.
      if (!exit && book.kind !== 'survivor' && !book.banked && P.bankFrac > 0 && px >= avg * P.bankMult) {
        const part = BigInt(Math.floor(Number(h.token_amount) * P.bankFrac));
        if (part > 0n && part < h.token_amount) {
          orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
          inFlight.add(mint);
          book.banked = true;
          book.armed = true;
          continue;
        }
      }
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: 10_000 });
        inFlight.add(mint);
        book.closed = true;
      }
    }

    // Drawdown halt: below (1 - haltDrawdown) of the peak, no adds, no survivors, no strict probes.
    // Exits go on, and QuotaDesk probes too while behind pace, so the coin bar is still met.
    if (equity > peakEquity) peakEquity = equity;
    const halted = equity < peakEquity * (1 - P.haltDrawdown);

    // ---- PyramidDesk
    const maxOpen = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    let exposure = openCost + pendingBuyCost;
    const exposureCap = lamports(equity * P.exposureFrac);
    const coinCap = lamports(equity * P.coinCapFrac);
    let free = state.freeCashLamports();
    for (const [mint, h] of state.positions) {
      if (orders.length >= cap || halted) break;
      if (inFlight.has(mint)) continue;
      const b = books.get(mint);
      const c = state.curves.get(mint);
      if (b === undefined || c === undefined || c.complete || b.closed) continue;
      if (P.mode === 'survivor' || b.kind === 'survivor' || b.rungs >= P.maxRungs) continue;
      const px = price(c.virtual_quote_reserves, c.virtual_token_reserves);
      if (px < b.lastRungPrice * (1 + P.rungStep)) continue;
      let size = lamports(Math.max(P.probeSol, b.lastRungSol || P.probeSol) * P.rungGrowth);
      const room = coinCap - h.cost_lamports;
      if (room < size) size = room;
      if (exposure + size > exposureCap) size = exposureCap - exposure;
      const sizeCap = state.maxBuyLamports(mint);
      if (size > sizeCap) size = sizeCap;
      if (size < lamports(P.probeSol) || free < size + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
      inFlight.add(mint);
      exposure += size;
      free -= size + tx;
      // The rung counts only once its buy fills (see the fill pass at the top of onBatch).
      b.pendingRung = { price: px, sol: Number(size) / SOL };
    }

    // ---- SurvivorDesk (mode 'survivor'): coins that survived to svCrossSol of real reserve.
    // A held survivor's target cost is svOpenSol plus svAddSol per further svAddStepSol of reserve since
    // entry (at most svMaxAdds adds); each batch buys toward the target in chunks the per-reply size cap
    // allows, inside the per-coin and total exposure caps (which count pending buys).
    if (P.mode === 'survivor' && !halted) {
      const svCoinCap = lamports(equity * P.svCoinCapFrac);
      const svExposureCap = lamports(equity * P.svExposureFrac);
      const minChunk = lamports(0.01);
      const topUp = (mint: string, b: Book, heldCost: bigint): void => {
        const c = state.curves.get(mint);
        if (c === undefined || c.complete || b.closed || orders.length >= cap) return;
        const real = Number(c.real_quote_reserves) / SOL;
        const adds = Math.min(P.svMaxAdds, Math.max(0, Math.floor((real - (b.entryReal ?? real)) / P.svAddStepSol)));
        let size = lamports(P.svOpenSol + P.svAddSol * adds) - heldCost;
        if (heldCost + size > svCoinCap) size = svCoinCap - heldCost;
        if (exposure + size > svExposureCap) size = svExposureCap - exposure;
        const sizeCap = state.maxBuyLamports(mint);
        if (size > sizeCap) size = sizeCap;
        if (size > free - tx) size = free - tx;
        if (size < minChunk) return;
        orders.push({ side: 'buy', mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
        inFlight.add(mint);
        exposure += size;
        free -= size + tx;
      };
      for (const [mint, h] of state.positions) {
        const b = books.get(mint);
        if (b?.kind === 'survivor' && !inFlight.has(mint)) topUp(mint, b, h.cost_lamports);
      }
      for (const mint of crossings) {
        if (orders.length >= cap || committed >= maxOpen) break;
        // A closed bar probe on the same coin does not block it from becoming a survivor.
        const old = books.get(mint);
        if ((old !== undefined && !old.closed) || inFlight.has(mint) || state.positions.has(mint)) continue;
        const rec = coins.get(mint);
        const c = state.curves.get(mint);
        if (rec === undefined || c === undefined || c.complete) continue;
        if (now - rec.createdSlot < P.svMinAge) continue;
        const float = rec.initRealTokens - c.real_token_reserves;
        let top = 0n;
        for (const v of rec.holders.values()) if (v > top) top = v;
        if (float <= 0n || Number(top) / Number(float) > P.svMaxTopShare) continue;
        const px = price(c.virtual_quote_reserves, c.virtual_token_reserves);
        const b: Book = {
          lastRungPrice: px, rungs: 0, lastRungSol: 0, peakPrice: px, openedSlot: now, armed: false, banked: false,
          closed: false, kind: 'survivor', entryReal: Number(c.real_quote_reserves) / SOL,
        };
        const before = orders.length;
        topUp(mint, b, 0n);
        if (orders.length > before) {
          books.set(mint, b);
          committed++;
        }
      }
    }

    // ---- ProbeDesk (and QuotaDesk: relaxed gate while the distinct-coin count is behind pace).
    // In 'survivor' mode only the QuotaDesk probes, and it leaves svReserveSlots free for survivors.
    // Pace counts coins already round-tripped plus coins held or being bought (each will round-trip by
    // the end, the harness flattens what is left). Both sides are recomputed each batch from the account
    // and the fills, so a front-loaded start only puts the count ahead for a while; it cannot freeze it.
    // (Ending the pace at 85% of the window instead cost 0.03 SOL on H1 for no bar benefit: pass 4.)
    if (firstSlot < 0) firstSlot = now;
    const pace = P.quotaCoins * Math.min(1, (now - firstSlot) / WINDOW_SLOTS);
    const counted = new Set(roundTripped);
    for (const mint of state.positions.keys()) counted.add(mint);
    const behind = counted.size + inFlightBuys(state, counted) < pace;
    const probe = lamports(P.probeSol);
    const survivorMode = P.mode === 'survivor';
    const probeSlotLimit = survivorMode ? maxOpen - P.svReserveSlots : maxOpen;
    const probeExposureCap = survivorMode ? lamports(equity * P.svExposureFrac) : exposureCap;
    for (const e of batch.events) {
      if (orders.length >= cap || committed >= probeSlotLimit) break;
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (books.has(mint) || inFlight.has(mint) || state.positions.has(mint)) continue;
      const rec = coins.get(mint);
      const c = state.curves.get(mint);
      if (rec === undefined || c === undefined || c.complete) continue;
      const real = Number(c.real_quote_reserves) / SOL;
      const age = now - rec.createdSlot;
      const strict =
        !survivorMode &&
        !halted &&
        age <= P.maxAgeSlots &&
        age >= P.minAgeSlots &&
        rec.buyers.size >= P.minBuyersPerSol * real &&
        real >= P.minRealSol &&
        real <= P.maxRealSol &&
        rec.buyers.size >= P.minBuyers &&
        momentum(rec, now, P.momWindow) >= P.minMomSol;
      const quota = behind && real >= P.quotaMinRealSol && real <= P.maxRealSol && rec.buyers.size >= P.quotaMinBuyers;
      if (!strict && !quota) continue;
      if (state.maxBuyLamports(mint) < probe || free < probe + tx) continue;
      if (exposure + probe > probeExposureCap) continue;
      const px = price(c.virtual_quote_reserves, c.virtual_token_reserves);
      orders.push({ side: 'buy', mint, quote_lamports: probe, max_slippage_bps: P.buySlippageBps });
      books.set(mint, { lastRungPrice: px, rungs: 0, lastRungSol: P.probeSol, peakPrice: px, openedSlot: now, armed: false, banked: false, closed: false });
      inFlight.add(mint);
      committed++;
      exposure += probe;
      free -= probe + tx;
    }

    // A probe whose buy failed or was rejected leaves no position: forget its book so the coin can be
    // judged again rather than becoming a zombie that blocks re-entry.
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status !== 'filled' && !state.positions.has(f.mint)) {
        const b = books.get(f.mint);
        if (b !== undefined && b.rungs === 0) books.delete(f.mint);
      }
    }
    return orders;
  }

  return { onBatch };
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await runBot(createBot());
}
