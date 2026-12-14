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
  /** Keep this many position slots free for probes while pyramiding. */
  probeReserveSlots: number;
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
}

/** Slots in the 6-hour window (~0.4 s a slot): the QuotaDesk paces itself over this. */
const WINDOW_SLOTS = 54_000;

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
  probeReserveSlots: 1,
  // pass 2: skip coins under ~160 s old; bundled launches still open 2 slots after a jump are mostly
  // dumped (event study), and this cut the tuning set's worst window from -0.128 to -0.063 SOL
  minAgeSlots: 400,
  minBuyersPerSol: 0,
  bankMult: 99,
  bankFrac: 0,
  quotaCoins: 40,
  quotaMinRealSol: 1.5,
  quotaMinBuyers: 8,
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
}

const price = (vq: bigint, vt: bigint): number => (vt === 0n ? 0 : Number(vq) / Number(vt));

/** Buys in flight on coins not yet filled: they will count toward the bar once they fill. */
function inFlightBuys(state: BotState): number {
  let n = 0;
  for (const p of state.pending.values()) if (p.order.side === 'buy' && !state.positions.has(p.order.mint)) n++;
  return n;
}

export function createBot(overrides: Partial<Params> = {}): Bot {
  const P: Params = { ...DEFAULTS, ...overrides };
  const coins = new Map<string, CoinRecord>();
  const books = new Map<string, Book>();
  /** Coins with at least one filled buy: what the round-trip bar counts (closes complete the trip). */
  const filledCoins = new Set<string>();
  let firstSlot = -1;

  function track(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, { createdSlot: e.slot, buyers: new Set(), buys: 0, sells: 0, lastTradeSlot: e.slot, path: [] });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        if (e.is_buy) {
          c.buys++;
          c.buyers.add(e.user);
        } else c.sells++;
        c.lastTradeSlot = e.slot;
        const r = Number(BigInt(e.real_sol_reserves)) / SOL;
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
      if (book.armed) exit = px <= book.peakPrice * (1 - P.trailFall);
      else exit = px <= avg * (1 - P.hardStop) || now - book.openedSlot > P.probeSlots;
      if (rec !== undefined && now - rec.lastTradeSlot > P.staleSlots) exit = true;
      // BankDesk: take part of a winner off the table once, let the rest ride the trail.
      if (!exit && !book.banked && P.bankFrac > 0 && px >= avg * P.bankMult) {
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

    // ---- PyramidDesk
    const maxOpen = state.hello.caps.max_open_positions;
    let committed = state.committedPositionCount();
    let exposure = openCost + pendingBuyCost;
    const exposureCap = lamports(equity * P.exposureFrac);
    const coinCap = lamports(equity * P.coinCapFrac);
    let free = state.freeCashLamports();
    for (const [mint, h] of state.positions) {
      if (orders.length >= cap) break;
      if (inFlight.has(mint)) continue;
      const b = books.get(mint);
      const c = state.curves.get(mint);
      if (b === undefined || c === undefined || c.complete || b.closed) continue;
      if (b.rungs >= P.maxRungs) continue;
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
      b.rungs++;
      b.lastRungPrice = px;
      b.lastRungSol = Number(size) / SOL;
    }

    // ---- ProbeDesk (and QuotaDesk: relaxed gate while the distinct-coin count is behind pace)
    for (const f of batch.fills) if (f.side === 'buy' && f.status === 'filled') filledCoins.add(f.mint);
    if (firstSlot < 0) firstSlot = now;
    const pace = (P.quotaCoins * Math.min(1, (now - firstSlot) / WINDOW_SLOTS));
    const behind = filledCoins.size + inFlightBuys(state) < pace;
    const probe = lamports(P.probeSol);
    for (const e of batch.events) {
      if (orders.length >= cap || committed >= maxOpen) break;
      if (e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      if (books.has(mint) || inFlight.has(mint) || state.positions.has(mint)) continue;
      const rec = coins.get(mint);
      const c = state.curves.get(mint);
      if (rec === undefined || c === undefined || c.complete) continue;
      const real = Number(c.real_quote_reserves) / SOL;
      const age = now - rec.createdSlot;
      const strict =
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
      if (exposure + probe > exposureCap) continue;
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
