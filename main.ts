// BTC Ledger bot: trend-following momentum on ETH/SOL/RAY quoted in BTC.
//
// Protocol (agent-fun/btc-ledger/v1): stdin delivers one JSON line per asset
// candle {"asset","t","open","high","low","close","volume":"0"} with prices as
// integer decimal strings in pBTC per whole unit. The bot answers each line
// with exactly one JSON decision: {"action":"hold"} or
// {"action":"buy"|"sell","pct":N} with N an integer 20..100 (percent of
// total holdings). Orders fill at the asset's next candle open with a 0.3%
// fee. Score = final BTC x (1 - worst drawdown), so drawdown control is as
// important as gains.
//
// Strategy, in one paragraph: per asset, follow the 6-hour trend only when it
// agrees with the 24-hour trend (fast 24-candle log-price mean above the slow
// 96-candle mean, plus positive 24-candle momentum above +1%). Buy a volatility-scaled
// slice of total holdings (40%, or 20% when recent volatility is high), at
// most 80% invested across assets. Exit the whole position when the fast
// trend breaks or the position is 3% underwater. A portfolio-wide guard
// liquidates everything on a 4% drawdown from the running peak and blocks
// new buys until equity recovers. No clock, no randomness: every decision is
// a pure function of the candles seen so far, so two runs agree exactly.

import * as readline from "node:readline";

type Asset = "ETH" | "SOL" | "RAY";
const ASSETS: Asset[] = ["ETH", "SOL", "RAY"];

// Tunables (round numbers, chosen for robustness across windows, not fitted).
const FAST_N = 24; // 6 hours of 15-minute candles
const SLOW_N = 96; // 24 hours
const VOL_N = 24; // 6 hours for the volatility read
const MOM_MIN = 0.01; // +1.0% over the fast window to enter
const BUY_PCT = 40; // percent of total holdings per entry
const BUY_PCT_HOT = 20; // smaller slice when volatility is high
const VOL_HOT = 0.012; // mean |15m log return| above this counts as hot
const MAX_INVESTED_PCT = 80; // cap on total deployed across assets
const STOP_LOSS = -0.04; // exit a position 4% underwater (log terms)
const COOLDOWN_STEPS = 16; // 4 hours after a sell before re-buying
const DD_GUARD = 0.04; // liquidate everything at a 4% drawdown from peak
const DD_REARM = 0.005; // re-enable buys once within 0.5% of the peak

const P_BTC = 1000000000000n; // 1 BTC in pBTC
const FEE_NUM = 9970n; // 0.3% fee: keep 9970/10000
const FEE_DEN = 10000n;
const UNIT = 1000000000000n; // 1e12 sub-units per whole unit of an asset

interface Candle {
  asset: string;
  t: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume: string;
}

interface Pending {
  kind: "buy" | "sell";
  spend: bigint; // buy: pBTC committed; sell: quantity in sub-units
}

interface AssetState {
  closes: number[]; // log of close prices, newest last
  lastClose: bigint; // latest close in pBTC, 0n until the first line
  lastOpen: bigint; // open of the latest line (fill price for pending)
  qty: bigint; // position in sub-units of the asset
  entryLog: number; // log close at which the position was opened
  pending: Pending | null;
  lastSellStep: number; // step index of the last sell, -1e9 if none
}

const state = new Map<Asset, AssetState>();
for (const a of ASSETS) {
  state.set(a, {
    closes: [],
    lastClose: 0n,
    lastOpen: 0n,
    qty: 0n,
    entryLog: 0,
    pending: null,
    lastSellStep: -1000000,
  });
}

let btcBalance = P_BTC; // pBTC
let peakE = P_BTC; // running peak of total holdings, pBTC
let guardActive = false;
let stepIndex = -1;
let lastT = -1;

function valueOf(qty: bigint, price: bigint): bigint {
  if (qty <= 0n || price <= 0n) return 0n;
  return (qty * price) / UNIT;
}

// Total holdings E: BTC balance + every position at its latest close.
function totalHoldings(): bigint {
  let e = btcBalance;
  for (const a of ASSETS) {
    const s = state.get(a)!;
    e += valueOf(s.qty, s.lastClose);
  }
  return e;
}

// Committed BTC of buys still waiting to fill.
function pendingBuySpend(): bigint {
  let sum = 0n;
  for (const a of ASSETS) {
    const p = state.get(a)!.pending;
    if (p && p.kind === "buy") sum += p.spend;
  }
  return sum;
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

// Mean absolute 15-minute log return over the last VOL_N closes.
function recentVol(closes: number[]): number {
  const n = Math.min(VOL_N, closes.length - 1);
  if (n <= 0) return 0;
  let s = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    s += Math.abs(closes[i] - closes[i - 1]);
  }
  return s / n;
}

function decide(asset: Asset, line: Candle): string {
  const s = state.get(asset)!;
  const open = BigInt(line.open);
  const close = BigInt(line.close);
  s.lastOpen = open;

  // 1. Settle any order decided on this asset's previous candle: it fills
  //    at this candle's open, before this line is answered.
  if (s.pending) {
    const p = s.pending;
    s.pending = null;
    if (p.kind === "buy") {
      const afterFee = (p.spend * FEE_NUM) / FEE_DEN;
      const qty = (afterFee * UNIT) / open;
      if (qty > 0n) {
        s.qty += qty;
        btcBalance -= p.spend;
        if (s.entryLog === 0) s.entryLog = Math.log(Number(open));
      }
    } else {
      const qty = p.spend; // stored quantity for sells
      const take = qty <= s.qty ? qty : s.qty;
      if (take > 0n) {
        const proceeds = (valueOf(take, open) * FEE_NUM) / FEE_DEN;
        btcBalance += proceeds;
        s.qty -= take;
        if (s.qty === 0n) s.entryLog = 0;
      }
    }
  }

  // 2. Record this candle and advance the step clock (a new t = a new step).
  if (line.t !== lastT) {
    lastT = line.t;
    stepIndex += 1;
  }
  if (close <= 0n) return '{"action":"hold"}';
  const logClose = Math.log(Number(close));
  s.closes.push(logClose);
  s.lastClose = close;

  // 3. Update the equity peak and the drawdown guard.
  const e = totalHoldings();
  if (e > peakE) peakE = e;
  const dd = Number(peakE - e) / Number(peakE);
  if (guardActive) {
    if (dd <= DD_REARM) guardActive = false;
  } else if (dd >= DD_GUARD) {
    guardActive = true;
  }

  // 4. Guard: liquidate any position held in this asset, one line at a time.
  if (guardActive && s.qty > 0n) {
    s.pending = { kind: "sell", spend: s.qty };
    s.lastSellStep = stepIndex;
    return '{"action":"sell","pct":100}';
  }
  if (guardActive) return '{"action":"hold"}';

  // Need a full slow window before any signal is trusted.
  if (s.closes.length < SLOW_N) return '{"action":"hold"}';

  const fast = mean(s.closes.slice(-FAST_N));
  const slow = mean(s.closes.slice(-SLOW_N));
  const mom = logClose - s.closes[s.closes.length - FAST_N];
  const vol = recentVol(s.closes);

  // 5. Exit: trend broken, or the stop-loss trips.
  if (s.qty > 0n) {
    const underwater = logClose - s.entryLog;
    if (logClose < fast || underwater <= STOP_LOSS) {
      s.pending = { kind: "sell", spend: s.qty };
      s.lastSellStep = stepIndex;
      return '{"action":"sell","pct":100}';
    }
    return '{"action":"hold"}';
  }

  // 6. Enter: fast trend above slow trend, positive momentum, cooled down.
  if (fast > slow && mom > MOM_MIN) {
    if (stepIndex - s.lastSellStep < COOLDOWN_STEPS) {
      return '{"action":"hold"}';
    }
    // Cap total deployment at MAX_INVESTED_PCT of holdings.
    let invested = 0n;
    for (const a of ASSETS) {
      const o = state.get(a)!;
      invested += valueOf(o.qty, o.lastClose);
    }
    const eNow = totalHoldings();
    if (invested >= (eNow * BigInt(MAX_INVESTED_PCT)) / 100n) {
      return '{"action":"hold"}';
    }
    const pct = vol > VOL_HOT ? BUY_PCT_HOT : BUY_PCT;
    let spend = (eNow * BigInt(pct)) / 100n;
    const free = btcBalance - pendingBuySpend();
    if (spend > free) spend = free;
    // Never commit more than the deployment cap allows.
    const headroom = (eNow * BigInt(MAX_INVESTED_PCT)) / 100n - invested;
    if (spend > headroom) spend = headroom;
    if (spend <= 0n) return '{"action":"hold"}';
    const outPct = Number((spend * 100n) / eNow);
    const pctInt = Math.floor(outPct);
    // Below the 20% minimum a forced 20% would overspend the free balance
    // or the cap, so hold instead of forcing it.
    if (pctInt < 20) return '{"action":"hold"}';
    s.pending = { kind: "buy", spend };
    return `{"action":"buy","pct":${pctInt}}`;
  }

  return '{"action":"hold"}';
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (raw: string) => {
  let answer = '{"action":"hold"}';
  try {
    const line = JSON.parse(raw) as Candle;
    if (
      typeof line.asset === "string" &&
      (line.asset === "ETH" || line.asset === "SOL" || line.asset === "RAY") &&
      typeof line.close === "string" &&
      typeof line.open === "string"
    ) {
      answer = decide(line.asset, line);
    }
  } catch {
    answer = '{"action":"hold"}';
  }
  process.stdout.write(answer + "\n");
});
