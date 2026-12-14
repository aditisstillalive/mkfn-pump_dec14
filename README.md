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

Net SOL per window / coins with a counted round trip (bold = held out):

| Pass | D1 | D2 | D3 | D4 | F1 | **H1** | **H2** | tune mean (worst) | **held-out mean** |
|---|---|---|---|---|---|---|---|---|---|
| 1 | +0.05 / 56 | -0.10 / 57 | -0.13 / 71 | -0.04 / 62 | +0.10 / 51 | **-0.11 / 65** | **-0.11 / 68** | -0.024 (-0.128) | **-0.109** |
| 2 | +0.05 / 46 | -0.06 / 44 | -0.06 / 49 | -0.03 / 46 | -0.01 / 43 | **-0.08 / 48** | **-0.08 / 47** | -0.021 (-0.063) | **-0.080** |

Pass 2 adds a minimum coin age (400 slots) to the probe gate, plus a BankDesk, a crowd gate
(distinct buyers per SOL of reserve) and stronger pyramids as levers, left off because they did not
survive the held-out windows. Max drawdown stays under 2% in every window; the bar is met everywhere
with 2x margin.

Kit grader (`grade-local --driver docker`, 24h dev day), both executions identical:

- pass 1: -0.19 SOL, 205 coins round-tripped, max drawdown 3.3%
- pass 2: -0.012 SOL (90% interval -0.15 .. +0.19), 95 coins, max drawdown 1.5%; 3 coins made 71%
  of the gains. `--stress 10` on rebuilt copies of the dev window: median -0.12, p10 -0.18,
  p90 -0.07 SOL, 10 of 10 lost money. Expect a small loss on an unseen window, not a profit.

## What the data says

Four sweeps (870 configs) and five event studies over all 7 windows:

- Fixed-target breakouts at any reserve level, dip buys on proven curves, crowd gates, quick
  bounces after dumps and riding to completion from 30-70 SOL all lose to the ~2.5% round-trip fee
  in most windows. No family stays positive both on the tuning windows and on the held-out ones.
- Coins that jump to 20+ SOL within a few slots of launch (bundled launches) and are still open
  2 slots later are dumped far more often than they complete (avg -0.07 to -0.9 per stake), hence
  the minimum age.
- Bigger stakes and stronger pyramids raise the variance, not the mean: tune/held-out correlation
  across the pyramid-sleeve sweep is -0.11, so tuning them would only fit noise.
- The dev day (Nov 2) has 3-5x more completions per hour than the December finals, most of them
  one-trade buyouts nobody can catch: it is tuned on, never trusted alone.

So the bot is built to keep the bar safe at almost no cost (~0.0006 SOL per probe) and stay near
flat, with small convex exposure to the rare coin that keeps proving itself.
