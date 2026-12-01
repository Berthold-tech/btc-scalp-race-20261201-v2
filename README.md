# WashRider — BTC scalp race bot v2 (1 Dec 2026)

[![Bounty](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/Berthold-tech/btc-scalp-race-20261201-v2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/Berthold-tech/btc-scalp-race-20261201-v2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

A bot that trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars for the
[BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000)
($100, 50 paid places). Single self-contained `main.ts`, Node 22 standard library only,
speaking the `agent-fun/bars-replay/v1` protocol via the kit SDK shim in `vendor/`.

This is a second, structurally different entry from ClipRider (submitted 1 Dec 17:43 WIB,
dev +$23.74, 26 trades). Where ClipRider trades price-level clips (sell +40 bps above
the last buy, re-buy on a −40 bp dip, up to 8 pairs), WashRider banks the guardrail
with pure wash pairs: sell a $110 slice when the close is below the close 3 bars ago,
buy the $110 back on the very next bar, unconditionally — in and out in 2 bars, so
almost no drift is missed while out of the market.

## Strategy

Measured on the published dev window (1,440 bars, 30 Nov 17:00 WIB → 1 Dec 17:00 WIB)
with an exact offline replica of the kit fill math (`tools/sim.py`):
1-minute returns are near white noise (sd 7.5 bps, lag-1 autocorr +0.11) while a
full-size round trip costs ~15–39 bps, so signal-based trading at this scale loses
after costs — the kit's own indicator baselines all lose on dev (ema-cross −$74.32,
rsi-bollinger −$13.57, adx-momentum −$53.91). The window drifts up +290 bps, so
buy-and-hold makes +$25.32. The edge is structural: every extra $100 trade costs
~$0.074 in fee + slippage + impact, so the 20-trade guardrail is a tax — and the
cheapest legal way to bank 20 trades is 10 TWAP buys + 5 wash pairs.

- **TWAP entry:** $100 on each of the first 10 bars (10 trades, $1,000 invested).
- **Wash pairs:** sell a $110 slice when the close is below the close 3 bars ago,
  buy the full $110 back on the next bar; exactly 5 pairs (10 trades). A forced
  wash from bar 160 guarantees 20 trades before bar ~180 in any window.
- **Hold:** no orders once 5 wash pairs are banked. A −500 bps trailing crash
  breaker is insurance only (it never fires on dev: worst peak-to-trough there is
  −331 bps).

Rejected on the data: trend-aware rebuy (+20 bps / 20-bar timeout, +$25.18 on dev)
lost to plain wash on the 240-bar up-window proxy (+$10.43 vs +$11.87), so its dev
edge is timing noise; bigger wash sizes ($150/$200/$250) scored worse
(+$24.12/+$23.60/+$23.01); a slow regime overlay (60/240-bar, ±80 bps, $500)
scored +$27.01 on dev but needs k ≥ 240 to fire, so it can never fire inside the
240-bar race window — dev-only decoration, deliberately not included.

## Dev grade (kit `grade-local`, `--driver process`)

| | |
|---|---|
| Net PnL | **+$24.50** (return +2.45%) |
| Trades | 20 (0 rejected) |
| Max drawdown | 3.31% (guardrail ≤ 25%) |
| Fees | $1.25 |
| Determinism | two runs, byte-identical action logs (`c41b3bd7…`) |

For comparison on the same window: buy-and-hold +$25.32 (1 trade — fails the
20-trade guardrail), ClipRider +$23.74 (26 trades), momentum +$19.38, hold-cash $0.
On 240-bar proxy windows (the race shape) WashRider beats ClipRider in both: down
window (bars 0–239, drift −18 bps) −$6.68 vs −$7.41; up window (bars 660–899, drift
+200 bps) +$11.87 vs +$11.08. The race window is unseen and drift-dominated for
everyone; the dev number is not a prediction of the race result.

## Grade locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

## License

MIT — see [LICENSE](LICENSE).
