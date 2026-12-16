// Solana 1H bars sprint bot: confirmed-trend rotation with cash as the default.
//
// Idea, in one paragraph: over a 72-hour forward window the expensive mistake
// is being fully invested through a correlated drawdown, and the second most
// expensive is churning every hour (10 bps fee + 5 bps slippage each way, plus
// a one-bar fill latency, means hourly rebalancing pays ~30 bps per round trip
// for mostly noise). So this bot only takes real exposure after a 12-hour
// trend is confirmed, rebalances on a 12-hour cadence, scales total exposure
// by market breadth, caps the volatile meme names below the majors, and uses
// hourly checks only for exits (stop, trailing stop, market-crash brake).
// A tiny equal-weight probe basket in the first bar keeps a toe in the water
// if the window rallies immediately and guarantees the minimum-activity
// guardrail is met even if no trend ever confirms.
//
// Deterministic: no randomness, no clock, no network, no files. The same bar
// stream always produces byte-identical replies.

import { createInterface } from "node:readline";

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Order {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

// ---- strategy constants (chosen for round-trip cost and 72h horizon) ----
const PROBE_WEIGHT = 0.01;        // 1% per symbol in bar 0 (7% total)
const REBALANCE_EVERY = 12;       // hours between full rebalances
const ENTRY_GATE = 0.011;         // blended 6h/12h score must exceed +1.1%
const FOURTH_GATE = 0.0165;       // a 4th name needs a stronger score
const EARLY_GATE = 0.02;          // 6h breakout entry needs +2% and breadth
const STOP_LOSS = -0.025;         // exit a position down 2.5% from cost
const TRAIL_ARM = 0.02;           // trailing stop arms after +2% unrealised
const TRAIL_GIVEBACK = 0.04;      // ...and exits on a 4% giveback from peak
const CRASH_3H = -0.018;          // market-average 3h drop that brakes all
const COOLDOWN_BARS = 6;          // no re-entry for 6h after a crash brake
const MAJORS = new Set(["SOL", "WETH", "JITOSOL"]);
const CAP_MAJOR = 0.24;           // under the harness 25% weight cap
const CAP_MINOR = 0.18;           // memes/RAY are ~1.5x as volatile hourly
const MAX_SLIPPAGE_BPS = 100;     // generous: impact at our size is ~0 bps
const MIN_TRADE_USD = 25;         // below this, fees/noise dominate

const closes = new Map<string, number[]>();
const scales = new Map<string, HelloSymbol>();
const peakValue = new Map<string, number>();
let quoteScale = 6;
let warmupBars = 0;
let orderSeq = 0;
let cooldownUntil = -1;

function ret(symbol: string, bars: number): number {
  const h = closes.get(symbol);
  if (!h || h.length === 0) return 0;
  const now = h[h.length - 1];
  const then = h[Math.max(0, h.length - 1 - bars)];
  return then > 0 ? now / then - 1 : 0;
}

function score(symbol: string): number {
  return 0.5 * ret(symbol, 6) + 0.5 * ret(symbol, 12);
}

function positionValueUsd(pos: Position): number {
  const h = closes.get(pos.symbol);
  const s = scales.get(pos.symbol);
  if (!h || h.length === 0 || !s) return 0;
  const qty = Number(BigInt(pos.qty)) / 10 ** s.qty_scale;
  const price = h[h.length - 1] / 10 ** s.price_scale;
  return qty * price;
}

function buy(symbol: string, usd: number): Order {
  const units = BigInt(Math.max(1, Math.floor(usd * 10 ** quoteScale)));
  return {
    side: "buy",
    client_id: `b${++orderSeq}`,
    symbol,
    notional_quote_units: units.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

function sell(symbol: string, qty: bigint): Order {
  return {
    side: "sell",
    client_id: `s${++orderSeq}`,
    symbol,
    qty: qty.toString(),
    max_slippage_bps: MAX_SLIPPAGE_BPS,
  };
}

// Score-proportional weights with per-symbol caps; excess from capped names
// is redistributed to uncapped names in proportion to score.
function targetWeights(chosen: string[], exposure: number): Map<string, number> {
  const weights = new Map<string, number>();
  let pool = chosen.slice();
  let remaining = exposure;
  while (pool.length > 0) {
    const totalScore = pool.reduce((a, s) => a + Math.max(score(s), 0.002), 0);
    let cappedAny = false;
    for (const s of pool.slice()) {
      const cap = MAJORS.has(s) ? CAP_MAJOR : CAP_MINOR;
      const w = (remaining * Math.max(score(s), 0.002)) / totalScore;
      if (w >= cap) {
        weights.set(s, cap);
        remaining -= cap;
        pool = pool.filter((x) => x !== s);
        cappedAny = true;
      }
    }
    if (!cappedAny) {
      for (const s of pool) {
        weights.set(s, (remaining * Math.max(score(s), 0.002)) / totalScore);
      }
      break;
    }
    if (remaining <= 0) break;
  }
  return weights;
}

function decide(seq: number, account: Account): Order[] {
  const t = seq - warmupBars;
  if (t < 0) return [];
  const symbols = [...scales.keys()];
  const equityUsd = Number(BigInt(account.equity_quote_units)) / 10 ** quoteScale;
  const cashUsd = Number(BigInt(account.cash_quote_units)) / 10 ** quoteScale;
  const held = new Map<string, { pos: Position; value: number; cost: number }>();
  for (const pos of account.positions) {
    const value = positionValueUsd(pos);
    if (value > 1) {
      held.set(pos.symbol, {
        pos,
        value,
        cost: Number(BigInt(pos.cost_quote_units)) / 10 ** quoteScale,
      });
      peakValue.set(pos.symbol, Math.max(peakValue.get(pos.symbol) ?? value, value));
    }
  }
  for (const s of [...peakValue.keys()]) {
    if (!held.has(s)) peakValue.delete(s);
  }

  // Bar 0: probe basket only. One close is not a trend. Only symbols that
  // actually printed a bar are bought (a buy with no bar is rejected).
  if (t === 0) {
    if (equityUsd <= 0) return [];
    return symbols
      .filter((s) => (closes.get(s)?.length ?? 0) > 0)
      .map((s) => buy(s, equityUsd * PROBE_WEIGHT));
  }

  const isRebalance = t % REBALANCE_EVERY === 0;
  const isEarlyCheck = t === 6;

  // Hourly exit checks (not on rebalance bars, which recompute targets).
  if (!isRebalance && held.size > 0) {
    const marketRet3 = symbols.reduce((a, s) => a + ret(s, 3), 0) / symbols.length;
    if (marketRet3 < CRASH_3H) {
      cooldownUntil = t + COOLDOWN_BARS;
      return [...held.values()].map(({ pos }) => sell(pos.symbol, BigInt(pos.qty)));
    }
    const exits: Order[] = [];
    for (const { pos, value, cost } of held.values()) {
      const pnl = cost > 0 ? value / cost - 1 : 0;
      const peak = peakValue.get(pos.symbol) ?? value;
      const trailHit = pnl > 0 && cost > 0 && peak / cost - 1 > TRAIL_ARM && value < peak * (1 - TRAIL_GIVEBACK);
      if (pnl < STOP_LOSS || trailHit) exits.push(sell(pos.symbol, BigInt(pos.qty)));
    }
    if (exits.length > 0) return exits;
  }

  if (!isRebalance && !isEarlyCheck) return [];
  if (t < cooldownUntil) {
    // Stay in cash after a crash brake; exit anything still held.
    return [...held.values()].map(({ pos }) => sell(pos.symbol, BigInt(pos.qty)));
  }

  const ranked = symbols.slice().sort((a, b) => score(b) - score(a) || (a < b ? -1 : 1));
  const gate = isEarlyCheck && !isRebalance ? EARLY_GATE : ENTRY_GATE;
  let chosen = ranked.slice(0, 3).filter((s) => score(s) > gate && ret(s, 3) > -0.01);
  if (ranked.length > 3 && score(ranked[3]) > FOURTH_GATE && ret(ranked[3], 3) > -0.01) {
    chosen.push(ranked[3]);
  }
  const breadth = symbols.filter((s) => score(s) > 0).length / symbols.length;
  if (isEarlyCheck && !isRebalance && breadth < 5 / 7) chosen = [];

  const marketScore = symbols.reduce((a, s) => a + score(s), 0) / symbols.length;
  let exposure = marketScore < 0 ? 0.45 : marketScore < 0.005 ? 0.7 : 1.0;
  exposure *= 0.5 + 0.5 * breadth;
  if (marketScore > 0.01) exposure = Math.max(exposure, 0.9);
  if (isEarlyCheck && !isRebalance) exposure *= 0.5; // half size until confirmed
  const weights = chosen.length > 0 ? targetWeights(chosen, exposure) : new Map<string, number>();

  // Translate target weights into orders, sells first so buys can use the
  // proceeds; skip dust adjustments that would only pay fees.
  const orders: Order[] = [];
  const tolerance = Math.max(MIN_TRADE_USD, equityUsd * 0.012);
  let expectedProceeds = 0;
  for (const { pos, value } of held.values()) {
    const target = (weights.get(pos.symbol) ?? 0) * equityUsd;
    if (value - target > tolerance) {
      const frac = Math.min(1, (value - target) / value);
      const qty = (BigInt(pos.qty) * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        orders.push(sell(pos.symbol, qty));
        expectedProceeds += value - target;
      }
    }
  }
  let buyBudget = cashUsd + expectedProceeds * 0.9;
  for (const [symbol, w] of weights) {
    const current = held.get(symbol)?.value ?? 0;
    const delta = w * equityUsd - current;
    if (delta > tolerance) {
      const spend = Math.min(delta, buyBudget);
      if (spend > MIN_TRADE_USD) {
        orders.push(buy(symbol, spend));
        buyBudget -= spend;
      }
    }
  }
  return orders.slice(0, 16);
}

async function main(): Promise<void> {
  const rl = createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as Record<string, unknown>;
    if (msg.type === "hello") {
      quoteScale = (msg.capital as { quote_scale: number }).quote_scale;
      warmupBars = (msg.warmup_bars as number | undefined) ?? 0;
      for (const s of msg.symbols as HelloSymbol[]) scales.set(s.symbol, s);
    } else if (msg.type === "batch") {
      for (const bar of msg.bars as Bar[]) {
        const h = closes.get(bar.symbol) ?? [];
        h.push(Number(BigInt(bar.c)));
        closes.set(bar.symbol, h);
      }
      const orders = decide(msg.seq as number, msg.account as Account);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      rl.close();
      process.stdin.destroy();
      return;
    }
  }
}

main();
