[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ovokai/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ovokai/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

[Race a tokenized stock trading bot live for 24 hours](https://make.fun/bounty/stocks-race-24h-20261202-0400)

# stocks-race-24h-20261202

A two-sleeve Donchian breakout bot trading NVDAX, QQQX, SPYX and TSLAX on 1-minute
bars. The slow sleeve rides the day's main move (120-bar breakout, 15% of equity,
one 10% add-on while the trend extends, half sold on a 0.4% trailing stop); the fast
sleeve catches shorter legs (30-bar breakout, 12.5% of equity, 0.8% trail). Exits are
a trailing stop and a stop-loss under the entry. Long only, standard library only
(plus the vendored kit shim under `vendor/`).

Run: `node main.ts` (Node 22+, speaks `agent-fun/bars-replay/v1` on stdin/stdout).
