# makefun-solana-hourly-20261217b

[![make.fun · u-tidy-panda-57-1115-free-solana-e325f39e](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/efrendi111094-crypto/makefun-solana-hourly-20261217b/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/efrendi111094-crypto/makefun-solana-hourly-20261217b/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e?utm_source=github&utm_medium=readme&utm_campaign=u-tidy-panda-57-1115-free-solana-e325f39e)

## Regime Rotation

Solana hourly bars bot (72h window, 7 symbols): holds the strongest four symbols by 12h/24h momentum per unit of volatility at 23% weight each while the market regime is risk-on (most symbols above EMA21, median 24h momentum not deeply negative); steps aside to cash or one 12% defensive leader when risk-off. No entries stretched more than 12% above EMA8, rebalance at most every 4 bars, -7% hard stop, 10% trailing exit, thin-pool impact guard, and a cooldown with halved weights after two consecutive stops.

Deterministic, standard-library only, no network, no API keys. The vendored
SDK shim under `vendor/` is the make.fun kit's own file, copied unchanged;
the strategy in `main.ts` is original.

## Run it

```sh
node main.ts
```

It speaks the competition's line protocol on stdin/stdout.

Built for a make.fun bounty. Join make.fun with referral `tzrh51cg`:
https://make.fun/r/tzrh51cg
