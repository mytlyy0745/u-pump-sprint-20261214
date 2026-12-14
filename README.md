[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/mytlyy0745/u-pump-sprint-20261214/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/mytlyy0745/u-pump-sprint-20261214/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Pump.fun 6H Paper Sprint bot

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (`agent-fun/replay/v2`): 10 SOL of paper money, a 6-hour window of
pump.fun bonding-curve events, ranked by net PnL after fees, with guardrails
of at least 20 coins round-tripped at 0.01 SOL or more and max drawdown at
most 50%.

## Strategy

Most new bonding curves die quietly; the ones that pay are the ones where
many distinct buyers pile in early and keep buying. The bot therefore only
buys young curves (minutes old) that already show broad, buy-dominated flow:
enough trades, enough distinct buyer wallets, a high buy share of volume,
no heavy creator selling, a price that has moved up from creation but not
gone vertical, and a price still rising over the last minute or so.

Stake size grows with the real SOL reserve backing the curve (the harness
caps one buy at 1% of that reserve), from 0.06 SOL up to 0.22 SOL, with at
most 5 positions open at once — so no single coin can sink the book and
drawdown stays far inside the guardrail.

Exits are mechanical: a trailing stop 16% under the peak price since entry,
a hard stop 22% under entry, a take-profit at +85%, a time stop after about
6 minutes, and a stall exit when trading on the coin stops. If the window
is well along and the bot is short of the 20-coin guardrail, the entry
filters loosen step by step instead of failing the bar.

Everything is a pure function of the `hello`/`batch` messages and their
slots — no clock, no environment, no randomness — so two executions on the
same data produce identical order logs, as the harness requires.

## Layout

- `main.ts` — the strategy (Node 22, TypeScript as-is, no dependencies).
- `vendor/makefun-bot.ts` — the official make.fun replay shim from the
  competition kit, unmodified; it owns the wire protocol.

## Run

The grader runs it as `node main.ts`, speaking newline-delimited JSON on
stdin/stdout. Locally, grade it with the kit:

```bash
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```
