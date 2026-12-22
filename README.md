# sol-1h-paper-dec22-ono10

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/vjmunggahari-ui/sol-1h-paper-dec22-ono10/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/vjmunggahari-ui/sol-1h-paper-dec22-ono10/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`bars-replay/v1`): hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
10,000 USDC of paper capital, long only, ranked by net PnL against a buy-and-hold baseline.
No real funds are traded.

## Strategy

Start fully invested like buy-and-hold — an equal slice of every symbol on the first
tradable bar — then defend and concentrate:

- **Score**: each symbol's 12-bar return plus half its 4-bar return, normalised by
  hourly volatility, so a quiet grind outranks a violent spike.
- **Exit**: a trailing stop of `max(2%, 2.5 × hourly volatility)` from the peak close,
  or a score collapse below −0.3 while price sits under its 12-bar EMA.
- **Re-enter**: the strongest names (score above 0.2, price above the 6-bar EMA), or a
  dip buy 2% under the 12-bar EMA that has started turning up. At most 3 names, up to
  95% gross, each inside the harness weight cap; winners are topped up every 12 bars.
- **Endgame**: no new entries after bar 68 of the 72-bar final window — a late round
  trip costs more in fees than it can earn — and a rotation guard keeps the trade count
  above the minimum-trades guardrail even if nothing ever stops out.

Parameters were chosen for robustness, not dev-window fit: coarse values that also held
up on rolling 72-bar slices of the dev window and on mirrored / drift-shifted /
volatility-scaled variants of it, since the final window is unseen future bars.

## Run it

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout; grade with the make.fun kit
```

Deterministic: no clock, no randomness, no network. `vendor/makefun-bars.ts` is the
kit's protocol shim, copied unchanged.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
