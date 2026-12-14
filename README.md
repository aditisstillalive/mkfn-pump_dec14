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

### Pass 4: review hardening

Four changes from the review of pass 2:
- **Drawdown halt** (`haltDrawdown` 0.25): once equity falls 25% below its peak, the bot stops adding
  and stops opening strict probes and survivors. Exits continue, and QuotaDesk probes continue while
  behind pace, so the coin bar is still met. Forcing the halt from the first batch (0.2%) still meets
  the bar in all 7 windows (40-43 coins).
- **Quota pacing:** the pace now counts coins with a real round trip (at least 0.01 SOL bought and a
  sell filled) plus coins held or being bought. It is recomputed from the account each batch, so a
  front-loaded start cannot freeze it. Ending the pace at 85% of the window instead added probes and
  cost 0.044 SOL on H1, so the pace still spans the full window.
- **Pyramid rungs count on fill:** a failed or rejected add no longer uses up a rung or moves the
  rung price.
- `probeReserveSlots` is removed; it was never read.

| | D1 | D2 | D3 | D4 | F1 | **H1** | **H2** | tune mean | **held-out mean** |
|---|---|---|---|---|---|---|---|---|---|
| pass 2 | +0.046 | -0.060 | -0.063 | -0.025 | -0.006 | **-0.083** | **-0.077** | -0.021 | **-0.080** |
| pass 4 | +0.046 | -0.060 | -0.071 | -0.025 | -0.026 | **-0.083** | **-0.077** | -0.027 | **-0.080** |

Held-out is unchanged. On tune, D3 and F1 lose slightly more: an add that failed is now retried
instead of being counted as a rung.

### Pass 3: survivor pyramid (tested, not adopted)

`mode: 'survivor'` switches to a SurvivorDesk. It buys a coin at least `svMinAge` slots old when its
real reserve first crosses `svCrossSol` on a buy, and skips coins where one wallet holds more than
`svMaxTopShare` of the tokens sold. It opens `svOpenSol` and adds `svAddSol` per further `svAddStepSol`
of reserve, chunked under the 1%-of-reserve order cap. It stops at `svStop` x cost; the trail arms at
`svArm` and exits `svTrail` below the best price; otherwise the position rides to completion. In this
mode the QuotaDesk probes only to meet the coin bar, and it keeps `svReserveSlots` free for survivors.

| Survivor config | D1 | D2 | D3 | D4 | F1 | **H1** | **H2** | tune mean | **held-out mean** |
|---|---|---|---|---|---|---|---|---|---|
| suggested (200 slots, 30 SOL, 45%, 0.5 + 1.5/8 SOL x3, stop 0.65, arm 1.3, trail 40%) | -1.81 | -3.39 | -2.27 | +4.03 | -1.01 | **-0.46** | **-2.56** | -0.890 | **-1.513** |
| best of 160-config neighbourhood sweep, ranked on tune only | +0.01 | -0.08 | +0.25 | +1.06 | +0.15 | **-0.80** | **-1.02** | +0.277 | **-0.912** |
| pass 2 (kept) | +0.05 | -0.06 | -0.06 | -0.03 | -0.01 | **-0.08** | **-0.08** | -0.021 | **-0.080** |

Across the sweep (`s5`), tune mean and held-out mean are anti-correlated (r = -0.40). The winner on
tune comes from big wins on D4/F1 and gives them back on H1/H2. Max drawdown at the suggested
settings reaches 43% (D2), close to the 50% bar. About half the sweep configs land above -0.080 on
held-out, but picking one of them would be selecting on the held-out set. Pass 2 therefore stays the
default.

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
