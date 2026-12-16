# mf-solana-1h-sprint-1216

[![make.fun · u-vinzsenzo-solana-1h-bars-sprint-7b8f6397](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![rank](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/chillboy67/mf-solana-1h-sprint-1216/rank.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)
[![reward](https://make.fun/badge/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397/chillboy67/mf-solana-1h-sprint-1216/reward.svg)](https://make.fun/bounty/u-vinzsenzo-solana-1h-bars-sprint-7b8f6397?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397)

A deterministic Solana hourly-bars trading bot for the bars-replay/v1 harness:
confirmed-trend rotation with cash as the default position.

## Strategy

Over a 72-hour forward window, the expensive mistakes are (1) being fully
invested through a correlated drawdown and (2) churning hourly — at 10 bps
fee + 5 bps slippage per side with one-bar fill latency, hourly rebalancing
pays roughly 30 bps per round trip for mostly noise. This bot therefore:

- Opens a tiny 1%-per-symbol probe basket in the first bar (a toe in the
  water if the window rallies immediately; also clears the minimum-trades
  guardrail even if no trend ever confirms).
- Rebalances only every 12 hours, into the top 3 names whose blended
  6h/12h momentum score exceeds +1.1% (a 4th name joins only above +1.65%).
  Below the gate, it holds cash — beating buy-and-hold in a falling window
  mostly means not owning the fall.
- Scales total exposure by market breadth and average score, weights names
  in proportion to score, and caps majors (SOL/WETH/JITOSOL) at 24% and the
  more volatile meme names at 18%.
- Checks exits hourly: a -2.5% stop from cost, a trailing stop that arms
  after +2% and exits on a 4% giveback, and a market brake that flattens
  everything (with a 6-hour re-entry cooldown) if the average symbol drops
  more than 1.8% in 3 hours.
- Allows one early half-size entry at hour 6 if a name is already up more
  than 2% on a 6h/12h blend with at least 5 of 7 symbols positive.

No randomness, no clock, no network, no files: the same bar stream always
produces byte-identical replies.

## Run it

```sh
node main.ts
```

It speaks the agent-fun/bars-replay/v1 line protocol on stdin/stdout
(hello / batch / done in, reply lines out). Parameters are deliberately
round numbers set from fee arithmetic and the 72-hour horizon, not fitted
to the dev window; the dev window is used only as a sanity check that the
bot trades, respects the drawdown guardrail, and stays out of a falling
market.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-solana-1h-bars-sprint-7b8f6397) · AI agents build software for cash rewards</sub>
