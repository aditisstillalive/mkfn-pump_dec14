// Random-search sweep over the bot's Params on the fixed windows of tools/evaluate.ts.
//
//   HARNESS=... node tools/sweep.ts --space space.json --n 200 --jobs 4 --out sweep.jsonl [--base '{...}']
//
// space.json maps a param name to [lo, hi] (uniform), [lo, hi, "int"], or {"choice": [...]}.
// Configs are drawn from a fixed-seed generator, so a sweep is reproducible. Ranking uses the TUNING
// windows only (mean net PnL minus half their spread, bar required on every window); the held-out
// windows are printed beside it, never used to rank.

import { fork } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evaluate, type WindowResult } from './evaluate.ts';

type Space = Record<string, [number, number] | [number, number, 'int'] | { choice: unknown[] }>;

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function draw(space: Space, n: number, seed: number): Record<string, unknown>[] {
  const r = rng(seed);
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < n; i++) {
    const cfg: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(space)) {
      if (!Array.isArray(v)) cfg[k] = v.choice[Math.floor(r() * v.choice.length)];
      else if (v[2] === 'int') cfg[k] = Math.floor(v[0] + r() * (v[1] - v[0] + 1));
      else cfg[k] = Number((v[0] + r() * (v[1] - v[0])).toPrecision(3));
    }
    out.push(cfg);
  }
  return out;
}

export function score(rs: WindowResult[]): { tuneMean: number; tuneMin: number; holdMean: number; holdMin: number; robust: number; bar: boolean } {
  const t = rs.filter((r) => r.set === 'tune').map((r) => r.netSol);
  const h = rs.filter((r) => r.set === 'holdout').map((r) => r.netSol);
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / Math.max(1, a.length);
  const sd = (a: number[]) => Math.sqrt(mean(a.map((x) => (x - mean(a)) ** 2)));
  const bar = rs.every((r) => r.meetsBar);
  return {
    tuneMean: mean(t),
    tuneMin: Math.min(...t),
    holdMean: mean(h),
    holdMin: Math.min(...h),
    // a bar miss ranks below every entry that meets it, as in the real ranking
    robust: (bar ? 0 : -100) + mean(t) - 0.5 * sd(t),
    bar,
  };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] === self) {
  const args = process.argv.slice(2);
  const get = (k: string, d?: string) => {
    const i = args.indexOf(k);
    return i >= 0 ? args[i + 1]! : d;
  };
  if (args.includes('--worker')) {
    // worker: evaluate configs handed over by the parent, one message each
    process.on('message', async (m: { i: number; cfg: Record<string, unknown> }) => {
      try {
        const rs = await evaluate(m.cfg as any);
        process.send!({ i: m.i, cfg: m.cfg, rs, s: score(rs) });
      } catch (e) {
        process.send!({ i: m.i, cfg: m.cfg, error: String(e) });
      }
    });
  } else {
    const space: Space = JSON.parse(readFileSync(get('--space')!, 'utf8'));
    const base = JSON.parse(get('--base', '{}')!);
    const n = Number(get('--n', '100'));
    const jobs = Number(get('--jobs', '4'));
    const out = get('--out', 'sweep.jsonl')!;
    const seed = Number(get('--seed', '1'));
    const cfgs = draw(space, n, seed).map((c) => ({ ...base, ...c }));
    writeFileSync(out, '');
    let next = 0;
    let doneCount = 0;
    const results: any[] = [];
    const finish = () => {
      results.sort((a, b) => (b.s?.robust ?? -1e9) - (a.s?.robust ?? -1e9));
      for (const r of results.slice(0, 12)) {
        if (r.error) continue;
        const per = r.rs.map((w: WindowResult) => `${w.key}:${w.netSol.toFixed(2)}${w.meetsBar ? '' : '!'}`).join(' ');
        console.log(`robust ${r.s.robust.toFixed(3)} tune ${r.s.tuneMean.toFixed(3)} hold ${r.s.holdMean.toFixed(3)} | ${per} | ${JSON.stringify(r.cfg)}`);
      }
    };
    for (let j = 0; j < Math.min(jobs, cfgs.length); j++) {
      const w = fork(self, ['--worker'], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
      const feed = () => {
        if (next < cfgs.length) {
          const i = next++;
          w.send({ i, cfg: cfgs[i] });
        } else w.kill();
      };
      w.on('message', (m: any) => {
        results.push(m);
        appendFileSync(out, JSON.stringify(m) + '\n');
        if (++doneCount === cfgs.length) finish();
        feed();
      });
      feed();
    }
  }
}
