// Offline evaluator: runs the bot in main.ts through the house replay engine (the kit's harness
// source, unpacked at $HARNESS) on fixed 6-hour windows, in-process, and prints per-window net PnL,
// max drawdown and the guardrail count (distinct coins round-tripped with >= 0.01 SOL bought).
//
//   HARNESS=/path/to/unpacked/harness node tools/evaluate.ts [--params '{"k":v}'] [--windows D1,F1] [--json]
//
// Windows (the held-out split is fixed before any tuning: older windows tune, the newest two judge):
//   D1..D4  the kit's 24h dev window cut into four 6h quarters (Nov 2-3)   -> TUNING set
//   F1      published final window of the e67b209e sprint (Dec 10 00:50)   -> TUNING set
//   H1      published final window of the e919cc81 sprint (Dec 11 18:25)   -> HELD-OUT set
//   H2      published final window of the azazex sprint (Dec 13 18:10)     -> HELD-OUT set
// Coins created before a window opens are never in its universe, exactly as in a real final.

import { createReadStream, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { BotState, type Batch, type Hello } from '../vendor/makefun-bot.ts';
import { createBot, type Params } from '../main.ts';

const HARNESS = process.env.HARNESS;
if (!HARNESS) throw new Error('set HARNESS to the unpacked harness-src directory');
const engineMod = await import(join(HARNESS, 'sim/engine.ts'));
const paramsMod = await import(join(HARNESS, 'sim/params.ts'));
const metricsMod = await import(join(HARNESS, 'sim/metrics.ts'));

const KITS = join(homedir(), '.makefun/kits');
/** Published final kits of finished sprints (make.fun /c/<slug>/kit?phase=final), unpacked here. */
const FINALS = process.env.FINALS ?? join(homedir(), 'pumpdata-dec14');
const DEV = join(KITS, 'u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-kit/dataset');
const FINAL_1210 = join(KITS, 'u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e-final-kit/dataset');
const FINAL_1211 = join(FINALS, 'u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e919cc81-final-kit/dataset');
const FINAL_1213 = join(FINALS, 'u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c-final-kit/dataset');

interface Loaded {
  events: any[];
  sample: { hash: 'sha256'; modulus: number; residue: number };
  startSlot: number;
  endSlot: number;
}

const cache = new Map<string, Loaded>();
async function load(dir: string): Promise<Loaded> {
  const hit = cache.get(dir);
  if (hit) return hit;
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const events: any[] = [];
  const parts = readdirSync(join(dir, 'events')).filter((f) => f.endsWith('.ndjson.gz')).sort();
  for (const p of parts) {
    const rl = createInterface({ input: createReadStream(join(dir, 'events', p)).pipe(createGunzip()), crlfDelay: Infinity });
    for await (const line of rl) if (line.trim() !== '') events.push(JSON.parse(line));
  }
  const loaded = { events, sample: manifest.universe.sample, startSlot: manifest.window.start_slot, endSlot: manifest.window.end_slot };
  cache.set(dir, loaded);
  return loaded;
}

export interface WindowSpec {
  key: string;
  set: 'tune' | 'holdout';
  dir: string;
  /** Fraction range [from, to) of the dataset's slot span. */
  from: number;
  to: number;
}

export const WINDOWS: WindowSpec[] = [
  { key: 'D1', set: 'tune', dir: DEV, from: 0, to: 0.25 },
  { key: 'D2', set: 'tune', dir: DEV, from: 0.25, to: 0.5 },
  { key: 'D3', set: 'tune', dir: DEV, from: 0.5, to: 0.75 },
  { key: 'D4', set: 'tune', dir: DEV, from: 0.75, to: 1 },
  { key: 'F1', set: 'tune', dir: FINAL_1210, from: 0, to: 1 },
  { key: 'H1', set: 'holdout', dir: FINAL_1211, from: 0, to: 1 },
  { key: 'H2', set: 'holdout', dir: FINAL_1213, from: 0, to: 1 },
];

export interface WindowResult {
  key: string;
  set: string;
  netSol: number;
  maxDD: number;
  coins: number;
  trips: number;
  fills: number;
  meetsBar: boolean;
  best3Sol: number;
}

const SEED = '7140213';

export async function runWindow(w: WindowSpec, params: Partial<Params>): Promise<WindowResult> {
  const d = await load(w.dir);
  const span = d.endSlot - d.startSlot;
  const lo = d.startSlot + Math.floor(span * w.from);
  const hi = w.to >= 1 ? d.endSlot : d.startSlot + Math.floor(span * w.to);
  const slice = d.events.filter((e) => e.slot >= lo && e.slot < hi);
  const dataset = { sha256: '0'.repeat(63) + '1', events: engineMod.filterUniverse(slice, d.sample, []), end_slot: hi - 1 };
  const hello: Hello = paramsMod.makeHello({
    seed: SEED,
    sample: d.sample,
    capital_lamports: '10000000000',
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  });
  const bot = createBot(params);
  let state: BotState | null = null;
  const driver = {
    hello(h: Hello) {
      state = new BotState(h);
      bot.onHello?.(state);
    },
    batch(b: Batch) {
      state!.applyBatch(b);
      const orders = state!.toOrders(bot.onBatch(state!, b));
      state!.recordOrders(orders);
      return { type: 'reply', seq: b.seq, orders };
    },
  };
  const run = await engineMod.runBot(dataset, hello, driver, { schemaCheck: false });
  if (run.aborted) throw new Error(`${w.key}: aborted: ${run.aborted}`);
  const net = BigInt(run.final_account.cash_lamports) - BigInt(run.start_lamports);
  const dd = Number(metricsMod.maxDrawdown9(run.equity.map((p: any) => BigInt(p.equity_lamports)))) / 1e9;
  const counted = metricsMod.countedRoundTrips(run.round_trips, 10_000_000n);
  const per = run.per_token.map((t: any) => Number(BigInt(t.realized_pnl_lamports)) / 1e9).sort((a: number, b: number) => b - a);
  const fills = run.per_token.reduce((s: number, t: any) => s + t.fills, 0);
  return {
    key: w.key,
    set: w.set,
    netSol: Number(net) / 1e9,
    maxDD: dd,
    coins: counted.counted_mints,
    trips: counted.counted,
    fills,
    meetsBar: counted.counted_mints >= 20 && dd <= 0.5,
    best3Sol: per.slice(0, 3).reduce((a: number, b: number) => a + b, 0),
  };
}

export async function evaluate(params: Partial<Params>, keys?: string[]): Promise<WindowResult[]> {
  const out: WindowResult[] = [];
  for (const w of WINDOWS) if (!keys || keys.includes(w.key)) out.push(await runWindow(w, params));
  return out;
}

export function summarize(rs: WindowResult[]): string {
  const lines = rs.map(
    (r) =>
      `${r.key} ${r.set.padEnd(7)} net ${r.netSol.toFixed(3).padStart(8)} SOL  dd ${(r.maxDD * 100).toFixed(1).padStart(5)}%  coins ${String(r.coins).padStart(3)}  fills ${String(r.fills).padStart(4)}  best3 ${r.best3Sol.toFixed(2).padStart(6)}  ${r.meetsBar ? 'bar ok' : 'BAR MISS'}`,
  );
  const tune = rs.filter((r) => r.set === 'tune');
  const hold = rs.filter((r) => r.set === 'holdout');
  const sum = (a: WindowResult[]) => a.reduce((s, r) => s + r.netSol, 0);
  lines.push(`tune mean ${(sum(tune) / Math.max(1, tune.length)).toFixed(3)} SOL (min ${Math.min(...tune.map((r) => r.netSol)).toFixed(3)})   holdout mean ${(sum(hold) / Math.max(1, hold.length)).toFixed(3)} SOL`);
  return lines.join('\n');
}

const isMain = process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split('/').pop()!);
if (isMain) {
  const args = process.argv.slice(2);
  const get = (k: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const params = get('--params') ? JSON.parse(get('--params')!) : {};
  const keys = get('--windows')?.split(',');
  if (!existsSync(DEV)) throw new Error(`no dev dataset at ${DEV}`);
  const rs = await evaluate(params, keys);
  console.log(args.includes('--json') ? JSON.stringify(rs) : summarize(rs));
}
