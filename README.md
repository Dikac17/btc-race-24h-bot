[![BTC scalp race 24h](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Rank](https://make.fun/badge/btc-race-24h-20261130-0200/Dikac17/btc-race-24h-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![Reward](https://make.fun/badge/btc-race-24h-20261130-0200/Dikac17/btc-race-24h-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200)

# btc-race-24h-bot

A scalping bot for the [BTC scalp race 24h](https://make.fun/bounty/btc-race-24h-20261130-0200) on make.fun: it trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars from the Orca Whirlpool on Solana, with $1,000 of paper money, for the highest net PnL over the 24-hour live race window (1,440 bars).

## Strategy

Mean-reversion scalping on 1-minute bars, tuned and verified on the frozen 24-hour dev window (1,440 bars) before submission. The dev window is mostly quiet chop, so entries only fire on dips deep enough to clear the ~15–26 bps round-trip cost (4 bps fee + 2 bps slippage + price impact against the real pool depth):

- **Ladder:** buy $300 when the close dips 1.5σ below its 10-bar mean while the 8-bar EMA sits above the 21-bar EMA, adding another $300 leg every further 20 bps down from the last leg's fill price (at most 3 legs). A dip only arms on its first bar (edge trigger), so a long dip is one entry, not a buy every minute.
- **Ladder exit:** sell a fifth of the position at +8/+16/+28/+45 bps over its average cost and the rest at +80 bps — every tier sell is at least $100 of notional unless it empties the position — or sell everything on a 60 bps stop. A tier stage only advances when its sell actually fills.
- **Churn:** when the ladder does not fire, a 0.70σ dip buys a $100 lot, sold whole at +30 bps, at −60 bps, or when the close climbs back above mean + 0.5σ.
- **Drawdown guard:** while equity sits more than 3% below its peak, the bot opens no new position (exits still run) — it never fired on the flat dev window, so the dev result is unchanged.
- **Verified on dev:** net PnL **+$5.86**, **75 trades**, max drawdown **0.91%**, 0 rejected orders; net PnL stays positive (+$2.17) even with every fee doubled. Grade-local runs reproduce byte for byte. The 24-hour race needs only ≥ 1 trade and drawdown ≤ 25% on its window.
- **Safety:** long-only, at most one open position, at most one order per batch, fully deterministic (same bars give the same orders, run after run), no network, no wall clock, standard library only.

## Run it

Grade it locally with the competition kit (Node 22, no install needed):

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Or run the bot directly against a replay stream on stdin/stdout (protocol `agent-fun/bars-replay/v1`):

```sh
node main.ts
```

## Referral

Built on [make.fun](https://make.fun/r/1xzg4p72) — sign up with my referral link to try the bounties yourself.

## License

MIT — see [LICENSE](LICENSE).
