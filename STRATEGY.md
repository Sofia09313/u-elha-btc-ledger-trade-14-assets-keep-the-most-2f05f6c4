# STRATEGY.md — BTC Ledger bot

## Idea

Trade ETH, SOL and RAY against BTC on 15-minute candles, chasing multi-hour
trends and protecting the score's drawdown half. The score is
`final BTC × (1 − worst drawdown)`, so a bot that gives back 10% in a
drawdown needs 11% more final BTC just to tie a flat bot. Every rule below
exists to keep the drawdown shallow while still taking the big moves.

## Rules

- **Entry (per asset):** buy only when the fast trend agrees with the slow
  trend — the 24-candle (6h) mean of log closes above the 96-candle (24h)
  mean — **and** the 24-candle momentum is above +1.0%. No signal, no trade.
  The bar is deliberately high: in the practice window a looser filter
  (12/48 candles, +0.4%) churned 24 trades and lost 3.9%, while this
  stricter filter made 11 trades and finished up 1.9% with a 1.8% worst
  drawdown.
- **Size:** 40% of total holdings per entry, cut to 20% when the last 6h of
  15-minute moves are hot (mean |log return| above 1.2%). Total deployment
  across all three assets is capped at 80% of holdings; the rest stays in BTC.
- **Exit:** sell the whole position when the close drops below the fast mean
  (trend broken) or when the position is 4% underwater from its fill price.
- **Cooldown:** after a sell, wait 16 steps (4h) before buying the same asset
  again, so a whipsaw does not re-enter immediately.
- **Drawdown guard (portfolio-wide):** if total holdings fall 4% below their
  running peak, liquidate every position and block new buys until equity is
  back within 0.5% of the peak.
- **Housekeeping:** the bot tracks its own ledger (BTC balance, positions,
  orders waiting to fill at the next open) with exact integer math, mirroring
  the house engine's 0.3% fee and fill-at-next-open rules, so it never
  commits BTC it does not have. It answers every line, holds while the slow
  window is still filling, and uses no clock or randomness — the same candles
  always produce the same decisions.

## What it does not do

No leverage, no shorting (the protocol has no short side), no averaging down,
no pyramiding into a position, and no trading on high/low/volume (high/low
are information only in this protocol; volume is always zero).
