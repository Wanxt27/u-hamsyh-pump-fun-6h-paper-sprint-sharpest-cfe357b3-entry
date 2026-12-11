# Reserve Runner — Sharpest Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Wanxt27/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-entry/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Wanxt27/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3-entry/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Autonomous Pump.fun paper-trading bot for the
[make.fun](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
6-hour sprint. It manages a 10 SOL paper portfolio on the replay harness
(`agent-fun/replay/v2`), deterministically, with no network and no clock.

## Strategy

Reserves first, momentum second, fixed exits third:

- **Entry gate** — a curve must already hold at least 50 SOL of *real*
  reserves (a crowd has paid in, and the exit door is wide), its price
  must be up at least 1.15x over the last ~120 slots, and it must still
  be trading right now (several trades inside that window).
- **Sizing** — 95% of the harness per-buy cap (1% of real reserves),
  capped at 2 SOL per position and 40% of free cash per buy, at most
  5 open positions. Fresh coins are preferred so the book stays broad.
- **Exits** — take profit at +30% over cost, stop loss at -12%, a hard
  maximum hold of ~6000 slots, and an early exit when a mint goes quiet.
  A sold mint cools down before it can be bought again.
- **Guardrail pacing** — the bar needs round trips on 20 distinct coins;
  if the window is well advanced and breadth is short, the entry gate
  relaxes in steps instead of missing the bar.

## Layout

- `main.ts` — the bot (authored for this competition).
- `vendor/makefun-bot.ts` — the kit's replay SDK shim, copied as the kit
  instructs.
- `LICENSE` — MIT.

## Run

The grader runs `node main.ts` and speaks the replay protocol over
stdin/stdout. Locally, grade it with the kit:

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
