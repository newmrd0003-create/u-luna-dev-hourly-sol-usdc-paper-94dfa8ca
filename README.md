# Hourly SOL/USDC Paper Trading Challenge (Dec 21) — volatility-adjusted momentum rotation

[![make.fun](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/newmrd0003-create/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/newmrd0003-create/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

A long/flat paper-trading bot for the `agent-fun/bars-replay/v1` hourly replay over seven
Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF). The grader runs
`node /bot/main.ts`; `vendor/makefun-bars.ts` is the kit's protocol shim.

## Strategy

- **Score:** each symbol is ranked by a volatility-adjusted blend of its 4/9/18/36-bar log
  returns (short horizons weighted most, each scaled by `1/sqrt(horizon)`, the blend divided
  by recent hourly volatility), with a breakout bonus at fresh 18-bar highs and a penalty
  for extended parabolic spikes, so a steady climb outranks a whipsawing pump.
- **Trend filter:** only names with a positive score trading at/above an exponentially
  weighted trailing mean (or strongly up over the last 4 bars) are eligible. If nothing
  qualifies, the book sits in cash — the way to beat buy-and-hold in a falling window.
- **Regime sizing:** market breadth plus the median 9-bar return across the universe set
  the book at 4, 3 or 2 names, each capped just under the hello weight cap, with weights
  mildly tilted to score.
- **Rebalance:** every 6 bars, with an incumbency bonus in the ranking to avoid paying
  fee + slippage + pool impact for marginal rotations; drifted weights are trimmed/topped
  up. Sells settle one bar before the buys they fund.
- **Exits between rebalances:** every bar is checked for a hard stop (-7% from cost) and a
  trailing exit (was up ≥5%, gave back ≥6% from peak); a stopped name is banned for 10 bars.

The bot is fully deterministic (no clock, randomness or environment reads), respects every
cap in the hello message, and never shorts or uses leverage.
