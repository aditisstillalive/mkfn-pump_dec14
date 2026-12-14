# mkfn-pump_dec14

[![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/aditisstillalive/mkfn-pump_dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/aditisstillalive/mkfn-pump_dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A paper-trading bot for the make.fun bounty
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2):
10 SOL of paper money, replayed over 6 hours of pump.fun bonding-curve events, ranked by net PnL.

## The bot: Proof Pyramid (`main.ts`)

Per batch, four desks in order:

| Desk | Job |
|---|---|
| DemandTracker | folds TradeEvents into per-coin records: distinct buyers, buy/sell flow, real-SOL path |
| ExitDesk | trailing stop once armed, hard stop and time stop for unproven probes, stale-curve exit |
| PyramidDesk | convex adds (each rung bigger) only after price proves itself since the last rung, inside per-coin and total exposure caps that count pending buys |
| ProbeDesk / QuotaDesk | 0.012 SOL probes on demand-gated coins; a relaxed gate only while the distinct-coin count is behind a 40-coins-per-6h pace, so the 20-coin bar is never at risk |

Guards: positions come from the account, never assumed (a failed buy leaves no zombie); one order in
flight per coin; adds cannot bypass the exposure cap. Deterministic: no clock, no randomness.

## Validation

`tools/evaluate.ts` drives the kit's own replay engine (harness source) in-process on fixed 6h
windows; `tools/sweep.ts` random-searches the parameters. The split was fixed before tuning:

- **Tune:** D1-D4 (the kit's Nov 2 dev day in four 6h slices) and F1 (Dec 10 final window)
- **Held out:** H1 (Dec 11 final window) and H2 (Dec 13 final window), the two newest

Pass 1 (net SOL per window, coins with a counted round trip):

| D1 | D2 | D3 | D4 | F1 | **H1** | **H2** |
|---|---|---|---|---|---|---|
| +0.05 / 56 | -0.10 / 57 | -0.13 / 71 | -0.04 / 62 | +0.10 / 51 | **-0.11 / 65** | **-0.11 / 68** |

Kit grader (`grade-local --driver docker`, 24h dev day): -0.19 SOL, 205 coins round-tripped, max
drawdown 3.3%, both executions identical.

What the data says: fixed-target breakouts and dips lose to the ~2.5% round-trip fee in nearly every
window; coins that reach 40+ SOL within a few slots of launch (bundled launches) are dumped far more
often than they complete; the dev day (Nov 2) has 3-5x more completions per hour than the December
finals, so it is tuned on but never trusted alone.
