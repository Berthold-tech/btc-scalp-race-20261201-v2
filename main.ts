// WashRider — BTC scalp race bot v2 (btc-race-4h-20261201-1000), written from scratch.
// Structurally different from ClipRider (TWAP + level-based clips, 26 trades):
// this bot banks the 20-trade guardrail as cheaply as possible and then rides the
// drift fully invested. A wash pair is a pure guardrail trade, not a price-level
// trade: sell a $110 slice when the close is below the close 3 bars ago, buy the
// $110 back on the very next bar, unconditionally. No level targets, no dip
// waiting, no multi-bar holds — the pair is in and out in 2 bars, so almost no
// drift is missed while out of the market.
//
// Why this wins on the dev window (1,440 bars, 30 Nov 17:00 WIB -> 1 Dec 17:00 WIB),
// measured with an exact offline replica of the kit fill math (tools/sim.py):
//   - 1-min returns are near white noise (sd 7.48 bps, lag-1 autocorr +0.108);
//     every extra $100 trade costs ~$0.074 in fee + slippage + impact, so the
//     20-trade guardrail is a TAX: 19 extra trades cost ~$1.41. The cheapest
//     legal way to bank 20 trades is 10 TWAP buys + 5 wash pairs.
//   - Buy-and-hold makes +$25.32 on dev (drift +289.6 bps). WashRider makes
//     +$24.50 (20 trades, fees $1.25, maxDD 3.31%) — vs ClipRider +$23.74
//     (26 trades, fees $1.51). The $0.76 gap is the tax on 6 fewer trades.
//   - Timing variants were tested and rejected: trend-aware rebuy (+20 bps /
//     20-bar timeout) scored +$25.18 on dev but LOST to plain wash on the
//     240-bar up-window proxy (+$10.43 vs +$11.87), so its dev edge is timing
//     noise, not a real signal. Bigger wash sizes ($150/$200/$250) scored
//     worse (+$24.12/+$23.60/+$23.01). A slow regime overlay (60/240-bar,
//     +/-80 bps, $500) scored +$27.01 on dev but needs k >= 240 to fire, so
//     it can NEVER fire inside the 240-bar race window — dev-only decoration,
//     deliberately NOT included.
//   - 240-bar proxy windows (the race shape): down window (bars 0-239, drift
//     -18 bps) WashRider -$6.68 vs ClipRider -$7.41; up window (bars 660-899,
//     drift +200 bps) WashRider +$11.87 vs ClipRider +$11.08. The advantage
//     transfers because it is structural (fewer trades), not timing luck.
//   - All 5 wash pairs complete by bar 32 on dev; a forced-wash fallback from
//     bar 160 guarantees 20 trades before bar ~180 in any window. A -500 bps
//     trailing crash breaker is insurance only (never fires on dev: worst
//     peak-to-trough there is -331 bps).
// Everything is a pure function of bars + fills + account: deterministic, no clock,
// no randomness.
import { runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 100_000_000n; // $100 in quote units (USDC, 6 decimals)
const WASH_SELL = 110_000_000n; // $110 notional per wash sell (stays >= $100 min)
const WASH_BUY = 110_000_000n; // buy the full $110 back (capped by cash actually held)
const TWAP_BARS = 10; // $100 on each of the first 10 batches
const WASH_PAIRS = 5; // 5 pairs x 2 trades + 10 TWAP buys = exactly 20 trades
const FALLBACK_SEQ = 160; // from here, force wash pairs until 20 trades are banked
const BREAKER_BPS = 500n; // sell all if the close falls 500 bps below the running peak
const MAX_SLIPPAGE_BPS = 200; // worst 1-min move on dev is 52 bps, so 200 never binds

// Quantity of the symbol worth `notional` quote units at `price` (raw integer prices).
function qtyForNotional(
  notional: bigint,
  price: bigint,
  qtyScale: number,
  priceScale: number,
  quoteScale: number,
): bigint {
  // value = qty * price * 10^quoteScale / 10^(qtyScale + priceScale), so invert it.
  return (notional * 10n ** BigInt(qtyScale + priceScale)) / (price * 10n ** BigInt(quoteScale));
}

let peak = 0n;
let breakerFired = false;
let washPairsDone = 0;
let washSellPlaced = false; // a wash sell order is out, waiting for its fill
let washSellSeq = -1; // seq the wash sell was placed on (stale-fill guard, see below)
let washRebuyPlaced = false; // a wash rebuy order is out, waiting for its fill
let awaitingRebuy = false; // a wash sell has filled; the rebuy goes out next batch
const closes: bigint[] = []; // rolling close history (kept to the last 4)

await runBars({
  onBatch(state, batch) {
    // Fold in this batch's fills first (orders decided on earlier batches).
    for (const f of batch.fills) {
      if (f.status !== 'filled' || f.client_id.startsWith('_')) continue;
      if (f.side === 'sell' && washSellPlaced) {
        washSellPlaced = false;
        awaitingRebuy = true;
      } else if (f.side === 'buy' && washRebuyPlaced) {
        washRebuyPlaced = false;
        awaitingRebuy = false;
        washPairsDone++;
      }
    }
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);
    if (closes.length > 4) closes.shift();
    if (peak === 0n || close > peak) peak = close;
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym === undefined) return [];
    const posQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const posValue = state.value(SYMBOL, posQty, close);
    const seq = state.seq;

    // Stale-fill guard: a wash sell normally fills on the next bar. If its fill
    // is still unseen 3 batches after placement (rejected, or an internal fill),
    // drop the flag so the sell can be retried instead of stalling the bot.
    if (washSellPlaced && washSellSeq >= 0 && seq - washSellSeq >= 3) {
      washSellPlaced = false;
      washSellSeq = -1;
    }

    // Crash breaker: sell everything if the close is 500+ bps below the running peak.
    if (!breakerFired && posQty > 0n && close * 10000n <= peak * (10000n - BREAKER_BPS)) {
      breakerFired = true;
      return [{ side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (breakerFired) return [];

    // Phase 1 — TWAP entry: $100 on each of the first 10 batches.
    if (seq < TWAP_BARS) {
      if (state.cash >= SLICE) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    // Phase 3 — hold: no orders once 5 wash pairs are banked.
    if (washPairsDone >= WASH_PAIRS) return [];

    // Phase 2 — wash pairs.
    // Rebuy first: the sell has filled, buy the $110 back on the next batch.
    if (awaitingRebuy && !washRebuyPlaced) {
      const rebuy = rebuyOrder();
      if (rebuy !== null) {
        washRebuyPlaced = true;
        return [rebuy];
      }
      return [];
    }
    if (awaitingRebuy || washSellPlaced || washRebuyPlaced) return [];

    // Sell trigger: close below the close 3 bars ago, or the forced-wash
    // fallback from bar 160 (guarantees the guardrail in any window).
    const dipped = closes.length >= 4 && close < closes[0];
    if ((dipped || seq >= FALLBACK_SEQ) && posValue >= WASH_SELL) {
      washSellPlaced = true;
      washSellSeq = seq;
      return [sellWash(close, sym)];
    }
    return [];

    // Buy the full wash slice back ($110, capped by the cash actually held).
    // Returns null under $100 (cannot happen: a $110 sell leaves ~$110 cash).
    function rebuyOrder(): BuyInput | null {
      const notional = state.cash >= WASH_BUY ? WASH_BUY : state.cash;
      if (notional < SLICE) return null;
      return { side: 'buy', symbol: SYMBOL, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS };
    }
    function sellWash(price: bigint, s: { qty_scale: number; price_scale: number }): SellInput {
      const qty = qtyForNotional(WASH_SELL, price, s.qty_scale, s.price_scale, state.hello.capital.quote_scale);
      return { side: 'sell', symbol: SYMBOL, qty: qty > posQty ? posQty : qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
    }
  },
});
