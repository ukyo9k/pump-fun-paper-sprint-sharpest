# Pump.fun Paper Sprint — sharpest 6h trader

![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)
![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ukyo9k/pump-fun-paper-sprint-sharpest/rank.svg)
![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/ukyo9k/pump-fun-paper-sprint-sharpest/reward.svg)

Entry for the make.fun bounty
[Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/c/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe):
a paper-trading bot (`main.ts`, Node 22, zero dependencies) that speaks the
`agent-fun/replay/v2` hello/batch/orders protocol on stdin/stdout via the
vendored kit shim in `vendor/makefun-bot.ts`.

## Strategy

Replaying plain ideas on the kit's dev window in 6-hour slices showed that
chasing momentum on mature curves bleeds after the ~1.25%-per-side curve
fees. The least-bad profile was small stakes on very young curves with
broad, fast demand, letting a rare runner pay for many capped losses:

- **Main sleeve (max 3 open, 0.05 SOL):** coin created within 200 slots,
  real reserve already 1.5–5 SOL on 5–35 trades, ≥0.3 SOL of buys from
  ≥7 distinct buyers in the last 150 slots, buys ≥75% of recent volume,
  price up 5–50% over that window. Exits: +220% take-profit, trailing stop
  armed at +70%, −35% stop-loss, 12,000-slot max hold.
- **Quota sleeve (max 2 open, 0.02 SOL):** liquid, buy-heavy coins traded
  quickly (+30% / −15% / trailing / 1,500 slots) so the run clears the
  ≥20 distinct-mint round-trip guardrail; stops at 27 projected round
  trips and relaxes late if still short.

Each mint is bought at most once, stakes never exceed the
1%-of-real-reserve order cap, total exposure is tiny next to the 10 SOL
bankroll (max drawdown stays far under 50%), and a drawdown brake halves
main stakes if equity falls 12% from peak. No clock, randomness, or
network — reruns are byte-identical.

## Local check

```
node main.ts < synthetic-hello-batch-done.jsonl   # replies one JSON line per batch
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process --worktree
```
