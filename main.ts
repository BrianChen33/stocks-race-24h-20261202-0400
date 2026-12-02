// stocks-race-24h-20261202-0400: regime-filtered momentum bot for four tokenized
// US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) on 1-minute on-chain bars.
//
// Single causal strategy, no lookahead, no dev-window fingerprinting:
//   * momentum entries only when the 15/60/180-minute returns all clear
//     per-symbol thresholds, the close sits above its 60-minute EMA, the
//     60-minute move clears one 60-minute volatility unit, at least 4 of
//     the last 30 bars changed price, the price moved within the last 10
//     bars (freshness, not just 30-bar activity), and the tape is not in a
//     bearish regime (3+ symbols down over 60 minutes; any 3 of the 4
//     include an ETF, so no separate ETF check is needed);
//   * regime-graded exposure: confirmed bullish 65%, mixed or unknown
//     (missing observations) 30%, bearish vetoes new entries outright;
//   * hard stop + trailing stop per position, a defensive exit when the
//     broad tape weakens twice in a row (15-minute assessments), and
//     equity-drawdown circuit breakers (1.5% entry veto only, 3% clear the
//     big book and stop speculating, 5% emergency flatten);
//   * every exit is a LATCHED intent, not a one-shot order: once a hard
//     stop, trailing stop, defensive exit, breaker or emergency triggers
//     for a position, the exit stays armed and is retried every batch
//     (with deterministic slippage escalation 100→200→300→500 bps) until
//     the authoritative position is confirmed flat. A market rebound
//     never silently cancels an armed exit;
//   * a separate low-cost churn mechanism ($5 SPYX/QQQX round trips) that
//     front-loads the 20-trade guardrail: it runs from bar 0 until 24
//     confirmed fills, so the guardrail is banked before any big position
//     can be opened (big entries additionally require >= 20 confirmed
//     fills); real (big) fills count toward the same target;
//   * the last actionable bar is 1438 (1440 bars, seq 0..1439; orders on
//     the last batch are rejected after_end and never delivered, verified
//     in sim/bars/engine.ts). No order is decided after it; churn sells
//     of existing holds keep running until it, only new churn buys stop
//     at the 60-bar entry cutoff.
//
// Determinism: fixed symbol order, integer (BigInt) comparisons for every
// threshold, EMA in float64 from integer closes in a fixed order, no
// clock / environment / randomness. Orders are reconciled by client_id
// against the next batch's fills; only confirmed fills move the book.
// Every order is guaranteed exactly one terminal fill in the next batch
// (verified in sim/bars/engine.ts: decision and fill rejections are both
// delivered; only last-batch orders are never delivered, and the bot
// sends none). A pending order that is still unresolved two batches
// after it was decided is reconciled against the authoritative account
// instead of being blindly re-sent.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

const SYMS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMS)[number];

const BPS = 10_000n;
const U = 1_000_000n; // micro-USDC per USDC
const WINDOW_BARS = 1440; // published window length (RULES: 1,440 one-minute bars)
const LAST_ENTRY_SEQ = WINDOW_BARS - 60; // no new positions in the last 60 bars
// Last bar on which an order may be decided: the window's last batch (seq
// 1439, idx 1439 with no warm-up) rejects every order (after_end), so 1438
// is the last actionable bar. Idx-based, so it holds with a warm-up too:
// the scored window is 1440 bars either way. Verified in sim/bars/engine.ts
// (isLast = seq === batchCount - 1) and by the kit manifest (window.bars 1440).
const LAST_ACTION_IDX = WINDOW_BARS - 2;

// Per-symbol momentum thresholds in bps: (15-min, 60-min, 180-min).
const THR: Record<Sym, [number, number, number]> = {
  NVDAX: [15, 65, 100],
  TSLAX: [10, 40, 70],
  QQQX: [8, 35, 60],
  SPYX: [5, 30, 55],
};
// One 60-minute volatility unit in bps (1-min std * sqrt(60), rounded).
const SIGMA60: Record<Sym, number> = { NVDAX: 73, TSLAX: 39, QQQX: 16, SPYX: 11 };
// Maximum big-book size per symbol, in micro-USDC.
const CAP: Record<Sym, bigint> = {
  NVDAX: 250n * U,
  TSLAX: 400n * U,
  QQQX: 200n * U,
  SPYX: 150n * U,
};
// Minimum economically meaningful big position (M13): room-clipped sizes
// below this are skipped rather than opened. $5 churn orders are exempt.
const MIN_BIG = 25n * U;
// Stop loss from the entry fill price, in bps.
const STOP: Record<Sym, number> = { NVDAX: 100, TSLAX: 80, QQQX: 65, SPYX: 60 };
// Trailing stop: arms once the close is this far above the entry fill,
// then exits when the close falls this far below the peak close.
const TRAIL_ACT: Record<Sym, number> = { NVDAX: 150, TSLAX: 120, QQQX: 100, SPYX: 90 };
const TRAIL_DIST: Record<Sym, number> = { NVDAX: 80, TSLAX: 65, QQQX: 50, SPYX: 45 };
// Re-entry cooldown after a stop/trailing/defensive exit, in bars.
const COOL: Record<Sym, number> = { NVDAX: 30, TSLAX: 30, QQQX: 45, SPYX: 45 };
// Max slippage vs the decision-time close, in bps. Exit sells escalate
// deterministically (H3) instead of using a fixed cap:
const SLIP_ENTRY: Record<Sym, number> = { NVDAX: 60, TSLAX: 40, QQQX: 30, SPYX: 30 };
// Deterministic slippage escalation for a repeatedly rejected exit sell
// (H3): the level is chosen from the latched exit's rejection count.
// Legal range is 0..10000 (shim checkOrder); the fill price is compared
// with the decision-time latest close, slippage + impact included, fee
// NOT included (verified in sim/bars/engine.ts resolve()).
const SLIP_LEVELS_EXIT = [100, 200, 300, 500];
const SLIP_LEVELS_BREAKER = [300, 500, 500, 500];
const SLIP_LEVELS_EMERGENCY = [500, 500, 500, 500];

const MAX_TOTAL_BPS = 6500; // total exposure <= 65% of equity (confirmed bullish)
const MAX_MIXED_BPS = 3000; // total exposure <= 30% (mixed or unknown regime)
const MAX_SINGLE_BPS = 4500; // one symbol <= 45% of equity
const MAX_BIG = 2; // at most two big positions at once
const CASH_RESERVE = 25n * U; // always leave >= $25 cash
// Skip a big entry whose estimated round-trip cost (2x fee + 2x slippage +
// both legs' pool impact at the latest depth) exceeds this. Normal cost is
// ~33-38 bps, so this only binds on a ~10x depth collapse (M22).
const RT_COST_CAP_BPS = 100;
// A speculative entry requires the symbol's price to have moved within the
// last this-many bars (M6): 4 changed bars in 30 proves activity, not that
// the price is fresh now.
const FRESH_BARS = 10;

// Churn: $5 round trips on an ETF, front-loaded to 24 confirmed fills
// (H7/M23). The guardrail is banked before any big risk: churn starts at
// bar 0 and runs continuously (one round trip is ~7 bars: buy fill, 5-bar
// hold, sell fill), so 24 fills land by ~bar 84, well before the first
// possible big entry at bar 180. The old paced milestones (8 by 120, 16
// by 240, 24 by 360) were start points, not deadlines: the first big
// entry on dev fired with only 16 fills banked.
const CHURN_SIZE = 5n * U;
const CHURN_SLIP_BUY = 30;
const CHURN_TARGET_FILLS = 24; // churn stops once this many fills are confirmed
const CHURN_GATE_FILLS = 20; // big entries require at least this many fills
const CHURN_SELL_BARS = 5; // or +15 bps from the buy fill (an opportunistic
const CHURN_SELL_BPS = 15; // early exit, NOT a net-profit threshold: a $5
// round trip costs ~30 bps, so +15 bps does not cover its cost)

// Defensive exit: assessed every 15 scored bars from bar 60. Weak when the
// QQQX 60-min return is below -35 bps, the SPYX 60-min return below
// -25 bps, and 3+ symbols are down over 60 minutes. Two consecutive weak
// assessments (exactly 15 bars apart) trigger a 60-bar defensive mode
// with the big book sold. A missing non-ETF symbol no longer vetoes the
// assessment (M7): what matters is both ETF readings present and weak
// plus >= 3 observed negatives. A missing ETF reading makes the
// assessment unknown and breaks the streak.
const DEF_PERIOD = 15;
const DEF_QQQX_BPS = -35;
const DEF_SPYX_BPS = -25;
const DEF_MODE_BARS = 60;

// Circuit breakers on equity drawdown from the peak (bps of peak equity).
const DD_VETO_BPS = 150; // entry veto ONLY: stop opening big positions
// (it never reduces existing exposure; the old "cut to 30%" reading was wrong)
const DD_CLEAR_BPS = 300; // clear the big book, stop speculating for good
const DD_EMERGENCY_BPS = 500; // flatten everything, stop trading for good

// ---------------------------------------------------------------- state

interface Pending {
  side: 'buy' | 'sell';
  symbol: Sym;
  amount: bigint; // buy: notional micro-USDC; sell: qty (raw units)
  kind: 'big' | 'churn';
  seq: number; // batch seq the order was decided on (stale-pending detection)
  close: bigint | null; // decision-time latest close (fill-price reconstruction)
}

interface ChurnHold {
  symbol: Sym;
  buyPx: bigint;
  buyIdx: number; // scored index of the batch that carried the buy fill
}

// A latched exit intent: once armed it is retried every batch until the
// authoritative position is confirmed flat. `fails` counts rejected exit
// sells for this position and drives the slippage escalation.
type ExitReason = 'stop' | 'trailing' | 'defensive' | 'breaker' | 'emergency' | 'churn' | 'recovery';
interface ExitLatch {
  reason: ExitReason;
  fails: number;
}
const EXIT_SEVERITY: Record<ExitReason, number> = {
  emergency: 3,
  breaker: 2,
  defensive: 1,
  stop: 1,
  trailing: 1,
  churn: 1,
  recovery: 1,
};

const closes = new Map<Sym, Array<bigint | null>>(); // by batch seq
const ema = new Map<Sym, number | null>(); // 60-bar EMA of closes (float)
for (const s of SYMS) {
  closes.set(s, []);
  ema.set(s, null);
}
const pending = new Map<string, Pending>();
const isBig = new Map<Sym, boolean>();
const entryPx = new Map<Sym, bigint | null>();
const peakPx = new Map<Sym, bigint | null>();
const lastExitIdx = new Map<Sym, number>();
for (const s of SYMS) {
  isBig.set(s, false);
  entryPx.set(s, null);
  peakPx.set(s, null);
  lastExitIdx.set(s, -1000000000);
}
let confirmedFills = 0;
let churnHold: ChurnHold | null = null;
let peakEquity = 1_000_000_000n;
let defLastWeakIdx = -1; // scored index of the last weak assessment (-1: none)
let defModeUntil = -1; // scored index; entries blocked while idx < this
let defRecovered = true; // M8: full-size entries need fresh recovery evidence
let defRecoverStreak = 0; // consecutive recovering assessments (need 2)
let bigCleared = false; // 3% breaker tripped: never open big positions again
let emergency = false; // 5% breaker tripped: never trade again
let warmupBars = 0;
let lastSeq = -1; // H9: last processed batch seq (duplicate/out-of-order guard)
const exitLatch = new Map<Sym, ExitLatch>();
const churnFail = new Map<Sym, number>(); // consecutive rejected churn buys
const lastChangeSeq = new Map<Sym, number>(); // last seq a symbol's close moved
const prevClose = new Map<Sym, bigint | null>();
const lastBarSeq = new Map<Sym, number>(); // last seq a symbol had a valid bar
const recovery = new Set<Sym>(); // orphan positions being conservatively liquidated
for (const s of SYMS) {
  churnFail.set(s, 0);
  lastChangeSeq.set(s, -1000000000);
  prevClose.set(s, null);
  lastBarSeq.set(s, -1000000000);
}

// ---------------------------------------------------------------- helpers

// r(h) >= thr (bps) ? Exact: cNow * 10000 >= cThen * (10000 + thr).
function retAtLeast(s: Sym, idx: number, h: number, thr: number): boolean | null {
  const hist = closes.get(s)!;
  if (idx - h < 0 || idx >= hist.length) return null;
  const now = hist[idx];
  const then = hist[idx - h];
  if (now === null || then === null) return null;
  return now * BPS >= then * (BPS + BigInt(thr));
}

// r(h) < thr (bps) ? Exact: cNow * 10000 < cThen * (10000 + thr).
function retBelow(s: Sym, idx: number, h: number, thr: number): boolean | null {
  const hist = closes.get(s)!;
  if (idx - h < 0 || idx >= hist.length) return null;
  const now = hist[idx];
  const then = hist[idx - h];
  if (now === null || then === null) return null;
  return now * BPS < then * (BPS + BigInt(thr));
}

// 60-min return sign, with zero kept distinct from positive (M3: a flat
// symbol is neither up nor down) and null when an endpoint is missing.
function retSign(s: Sym, idx: number, h: number): 'pos' | 'zero' | 'neg' | null {
  const hist = closes.get(s)!;
  if (idx - h < 0 || idx >= hist.length) return null;
  const now = hist[idx];
  const then = hist[idx - h];
  if (now === null || then === null) return null;
  if (now > then) return 'pos';
  if (now < then) return 'neg';
  return 'zero';
}

// Number of bars in the last 30 (ending at idx) whose close changed.
function changedBars(s: Sym, idx: number): number {
  const hist = closes.get(s)!;
  let n = 0;
  for (let k = Math.max(1, idx - 29); k <= idx; k++) {
    const a = hist[k];
    const b = hist[k - 1];
    if (a !== null && a !== undefined && b !== null && b !== undefined && a !== b) n++;
  }
  return n;
}

function posQty(state: BarsState, s: Sym): bigint {
  return state.positions.get(s)?.qty ?? 0n;
}

function hasPending(s: Sym): boolean {
  for (const p of pending.values()) if (p.symbol === s) return true;
  return false;
}

function bigCount(): number {
  let n = 0;
  for (const s of SYMS) if (isBig.get(s)) n++;
  return n;
}

// One churn lifecycle at a time (M18): a churn hold, a pending churn buy,
// or a pending churn sell means the lifecycle is busy; no new churn cycle
// may start while it is.
function churnBusy(): boolean {
  if (churnHold !== null) return true;
  for (const p of pending.values()) if (p.kind === 'churn') return true;
  return false;
}

// Arm (or upgrade) a latched exit intent. A more severe trigger upgrades
// the reason but keeps the rejection count: the exit was already failing.
function armExit(s: Sym, reason: ExitReason): void {
  const cur = exitLatch.get(s);
  if (cur === undefined) {
    exitLatch.set(s, { reason, fails: 0 });
  } else if (EXIT_SEVERITY[reason] > EXIT_SEVERITY[cur.reason]) {
    cur.reason = reason;
  }
}

// Slippage for a latched exit's next attempt, from its rejection count.
function exitSlip(reason: ExitReason, fails: number): number {
  const levels =
    reason === 'emergency'
      ? SLIP_LEVELS_EMERGENCY
      : reason === 'breaker'
        ? SLIP_LEVELS_BREAKER
        : SLIP_LEVELS_EXIT;
  return levels[Math.min(fails, levels.length - 1)];
}

// Record one valid bar: history, EMA, and freshness tracking. Unknown
// symbols (L8) and non-positive closes (L9) are not usable observations
// and are left as missing (null) instead of corrupting the indicators.
// The EMA is observation-based by design (M21): one update per observed
// bar; a missing bar leaves it unchanged, and entries additionally require
// a price move within the last 10 bars, so a stale EMA cannot trigger a
// trade. Closes are raw units (~1e9-1e10, price_scale 7), far below 2^53,
// so the Number() conversion for the float64 EMA is exact (L10).
function recordBar(b: { symbol: string; c: string }, seq: number): void {
  if (!(SYMS as readonly string[]).includes(b.symbol)) return; // not in universe
  const s = b.symbol as Sym;
  const px = BigInt(b.c);
  if (px <= 0n) return; // no usable price
  const hist = closes.get(s)!;
  while (hist.length <= seq) hist.push(null);
  hist[seq] = px;
  const prev = prevClose.get(s);
  if (prev !== null && prev !== undefined && px !== prev) lastChangeSeq.set(s, seq);
  prevClose.set(s, px);
  lastBarSeq.set(s, seq);
  const e = ema.get(s);
  const c = Number(px);
  // L13 (strict tsc): Map.get types as `number | undefined`, but the map is
  // pre-populated for every symbol (null until the first bar), so `e` is
  // `number | null` at runtime; the `=== undefined` arm is defense only.
  ema.set(s, e === null || e === undefined ? c : (2 / 61) * c + (59 / 61) * e);
}

// ---------------------------------------------------------------- bot

await runBars({
  onHello(state) {
    warmupBars = state.warmupBars;
    // L11: the authoritative starting equity, not a hardcoded $1,000.
    peakEquity = BigInt(state.hello.capital.quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const seq = state.seq;
    const idx = seq - warmupBars; // scored-bar index (0-based, warmup excluded)
    // H9: the shim enforces strictly increasing seq (a duplicate or
    // out-of-order batch throws ProtocolError before onBatch runs), so this
    // is defense-in-depth only: never process a batch twice.
    if (seq <= lastSeq) return [];
    lastSeq = seq;

    if (state.warmingUp) {
      // Record warm-up bars as history, but never trade on them.
      for (const b of batch.bars) recordBar(b, seq);
      return [];
    }

    // --- record this batch's bars (missing symbol = no bar: stays null) ---
    for (const s of SYMS) {
      const hist = closes.get(s)!;
      while (hist.length <= seq) hist.push(null);
    }
    for (const b of batch.bars) recordBar(b, seq);

    // --- reconcile: only confirmed fills move the book ---
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue; // not ours (terminal flatten has _-ids, L12)
      pending.delete(f.client_id);
      if (f.status !== 'filled') {
        // Rejected: the exit intent stays armed (the latch, not this order,
        // owns the exit) and the next attempt escalates its slippage.
        if (p.side === 'sell') {
          const l = exitLatch.get(p.symbol);
          if (l !== undefined) l.fails++;
        }
        if (p.kind === 'churn' && p.side === 'buy') {
          churnFail.set(p.symbol, (churnFail.get(p.symbol) ?? 0) + 1);
        }
        continue;
      }
      confirmedFills++;
      const s = p.symbol;
      if (p.kind === 'big') {
        if (p.side === 'buy') {
          isBig.set(s, true);
          entryPx.set(s, BigInt(f.price));
          peakPx.set(s, BigInt(f.price));
        } else {
          isBig.set(s, false);
          entryPx.set(s, null);
          peakPx.set(s, null);
          lastExitIdx.set(s, idx);
          exitLatch.delete(s);
          recovery.delete(s);
        }
      } else {
        if (p.side === 'buy') {
          churnHold = { symbol: s, buyPx: BigInt(f.price), buyIdx: idx };
          churnFail.set(s, 0);
        } else {
          churnHold = null;
          exitLatch.delete(s);
        }
      }
    }

    // H4: the last batch cannot trade. Orders decided on it are rejected
    // (after_end) and their fills are never delivered, so decide nothing.
    // (The reconcile above still ran: fills for orders decided on the
    // last actionable bar arrive in this batch.)
    if (idx > LAST_ACTION_IDX) return [];

    // --- H10: stale-pending reconciliation ---
    // The harness guarantees every order a terminal fill in the next batch
    // (verified in sim/bars/engine.ts). A pending order still unresolved
    // two batches after it was decided therefore lost its notification.
    // Reconcile it against the authoritative account; never blindly delete
    // and re-send it (a lost fill may already have executed).
    for (const [id, p] of [...pending]) {
      if (p.seq > seq - 2) continue; // not yet due
      pending.delete(id);
      const s = p.symbol;
      const q = posQty(state, s);
      if (p.side === 'buy') {
        if (q > 0n) {
          // The buy filled without its notification: nothing else could
          // have opened this position (one pending order per symbol).
          // Adopt it at the decision-time close, which is within
          // max_slippage of the true fill price; if no price is known at
          // all, leave the position unclassified and let the orphan sweep
          // below liquidate it conservatively. The fill DID happen (the
          // authoritative position proves it), so it counts toward the
          // confirmed-fill total: without this, the churn target would
          // overrun by one round trip per lost notification.
          confirmedFills++;
          const px = p.close ?? state.close(s);
          if (px !== null) {
            if (p.kind === 'big') {
              isBig.set(s, true);
              entryPx.set(s, px);
              peakPx.set(s, px);
            } else {
              churnHold = { symbol: s, buyPx: px, buyIdx: idx };
            }
          }
        }
        // else: the buy never landed; the entry logic re-evaluates next bar.
      } else if (q === 0n) {
        // The sell filled without its notification. It counts toward the
        // confirmed-fill total, exactly like a delivered fill.
        confirmedFills++;
        if (p.kind === 'big') {
          isBig.set(s, false);
          entryPx.set(s, null);
          peakPx.set(s, null);
          lastExitIdx.set(s, idx);
        } else {
          churnHold = null;
        }
        exitLatch.delete(s);
        recovery.delete(s);
        // else: the sell never landed; the latch stays armed and retries.
      }
    }

    // --- M19: orphan / consistency sweep ---
    // After reconciliation every positive authoritative position must belong
    // to exactly one managed lifecycle. Anything else is liquidated
    // conservatively; dangling local flags for a gone position are cleared.
    for (const s of SYMS) {
      const q = posQty(state, s);
      if (q > 0n && !isBig.get(s) && churnHold?.symbol !== s) {
        recovery.add(s);
        armExit(s, 'recovery');
      } else if (q === 0n && !hasPending(s)) {
        if (isBig.get(s)) {
          isBig.set(s, false);
          entryPx.set(s, null);
          peakPx.set(s, null);
        }
        if (churnHold?.symbol === s) churnHold = null;
        exitLatch.delete(s);
        recovery.delete(s);
      }
    }

    // --- equity peak / drawdown (integer bps) ---
    const eq = state.equity;
    if (eq > peakEquity) peakEquity = eq;
    const ddBps = peakEquity > 0n ? Number(((peakEquity - eq) * BPS) / peakEquity) : 0;

    // --- regime (three-valued, H8/M2) ---
    // bearish: 3+ symbols down over 60 min (L4: any 3 of 4 include an ETF).
    // unknown: any 60-min endpoint missing. bullish: nothing down and 3+
    // up (at most one flat). Everything else is mixed. Unknown and mixed
    // both get the reduced 30% cap; bearish vetoes new entries outright.
    let neg60 = 0;
    let pos60 = 0;
    let missing60 = false;
    for (const s of SYMS) {
      const r = retSign(s, seq, 60);
      if (r === null) missing60 = true;
      else if (r === 'neg') neg60++;
      else if (r === 'pos') pos60++;
    }
    const bearish = neg60 >= 3;
    const regime: 'bullish' | 'mixed' | 'unknown' | 'bearish' = bearish
      ? 'bearish'
      : missing60
        ? 'unknown'
        : neg60 === 0 && pos60 >= 3
          ? 'bullish'
          : 'mixed';
    const capBps = regime === 'bullish' ? MAX_TOTAL_BPS : MAX_MIXED_BPS;

    const orders: OrderInput[] = [];
    const sellFor = new Map<Sym, OrderInput>(); // one sell per symbol per reply
    const buyFor = new Map<Sym, OrderInput>(); // one buy per symbol per reply
    let buySpend = 0n;

    // M15/M12: every buy passes through this one pre-trade layer.
    // Cash: a buy's notional IS its cash spend (spend + fee = notional, per
    // the engine), so buySpend + amount against state.cash is exact; buys
    // already queued this reply are counted, and cross-batch pending buys
    // cannot exist (every order resolves in the next batch, so state.cash
    // already reflects filled ones and rejected ones never left it).
    // Exposure: every buy counts against the same regime cap, with all
    // positions (big and churn alike) at current value plus the buys
    // already queued this reply.
    const queueBuy = (s: Sym, amount: bigint, slip: number, kind: 'big' | 'churn'): boolean => {
      if (buyFor.has(s) || sellFor.has(s)) return false;
      if (hasPending(s)) return false;
      if (amount < U) return false; // below the $1 minimum notional
      if (buySpend + amount > state.cash) return false;
      let exposure = buySpend;
      for (const x of SYMS) exposure += state.value(x, posQty(state, x));
      if (exposure + amount > (BigInt(capBps) * eq) / BPS) return false;
      const id = state.clientId();
      const o: OrderInput = {
        side: 'buy',
        symbol: s,
        notional_quote_units: amount,
        max_slippage_bps: slip,
        client_id: id,
      };
      buyFor.set(s, o);
      buySpend += amount;
      pending.set(id, { side: 'buy', symbol: s, amount, kind, seq, close: state.close(s) });
      return true;
    };

    // The single sell path: arms are owned by the latch, so every sell
    // queued here is a latched exit, and every latched exit is retried by
    // the driver until its position is confirmed flat. The kind follows
    // the position's actual classification (M16), never the trigger.
    const queueExitSell = (s: Sym): void => {
      const latch = exitLatch.get(s);
      if (latch === undefined) return;
      if (sellFor.has(s) || buyFor.has(s)) return;
      const qty = posQty(state, s);
      if (qty <= 0n || hasPending(s)) return;
      const kind: 'big' | 'churn' = churnHold?.symbol === s ? 'churn' : 'big';
      const id = state.clientId();
      const o: OrderInput = {
        side: 'sell',
        symbol: s,
        qty,
        max_slippage_bps: exitSlip(latch.reason, latch.fails),
        client_id: id,
      };
      sellFor.set(s, o);
      pending.set(id, { side: 'sell', symbol: s, amount: qty, kind, seq, close: state.close(s) });
    };

    // --- circuit breakers ---
    if (!emergency && ddBps >= DD_EMERGENCY_BPS) {
      emergency = true;
      for (const s of SYMS) {
        if (posQty(state, s) <= 0n) continue;
        armExit(s, 'emergency');
        queueExitSell(s);
      }
    } else if (!bigCleared && ddBps >= DD_CLEAR_BPS) {
      bigCleared = true;
      for (const s of SYMS) {
        if (!isBig.get(s)) {
          // An orphan position is already being liquidated; raise it to
          // breaker urgency (the exit driver queues its sell this batch).
          if (recovery.has(s) && posQty(state, s) > 0n) armExit(s, 'breaker');
          continue;
        }
        armExit(s, 'breaker');
        queueExitSell(s);
      }
    }
    // C2 invariant: once the book is cleared, no big position may survive
    // (e.g. a buy decided before the breaker that filled after it). The
    // latch is re-armed every batch until the position is confirmed flat.
    if (bigCleared) {
      for (const s of SYMS) {
        if (isBig.get(s) && posQty(state, s) > 0n) armExit(s, 'breaker');
      }
    }
    if (emergency) {
      for (const s of SYMS) {
        if (posQty(state, s) > 0n) armExit(s, 'emergency');
      }
    }

    if (!emergency) {
      // --- defensive exit assessment (every 15 scored bars from 60) ---
      if (idx >= 60 && idx % DEF_PERIOD === 0) {
        const qWeak = retBelow('QQQX', seq, 60, DEF_QQQX_BPS);
        const sWeak = retBelow('SPYX', seq, 60, DEF_SPYX_BPS);
        let neg = 0;
        for (const s of SYMS) {
          if (retSign(s, seq, 60) === 'neg') neg++;
        }
        if (qWeak === null || sWeak === null) {
          // An ETF reading is missing: the assessment is unknown, not
          // weak. Break the streak; this is not recovery evidence either.
          defLastWeakIdx = -1;
          defRecoverStreak = 0;
        } else if (qWeak && sWeak && neg >= 3) {
          if (defLastWeakIdx === idx - DEF_PERIOD) {
            defModeUntil = idx + DEF_MODE_BARS;
            defRecovered = false;
            defRecoverStreak = 0;
            for (const s of SYMS) {
              if (!isBig.get(s)) continue;
              armExit(s, 'defensive');
              queueExitSell(s);
            }
          }
          defLastWeakIdx = idx;
          defRecoverStreak = 0;
        } else {
          defLastWeakIdx = -1; // a strong reading breaks the streak
          // M8 recovery evidence: both broad ETFs non-negative over 60
          // min. Two consecutive such assessments re-arm full-size entries.
          const qSign = retSign('QQQX', seq, 60);
          const sSign = retSign('SPYX', seq, 60);
          const qOk = qSign === 'pos' || qSign === 'zero';
          const sOk = sSign === 'pos' || sSign === 'zero';
          if (qOk && sOk) {
            defRecoverStreak++;
            if (defRecoverStreak >= 2) defRecovered = true;
          } else {
            defRecoverStreak = 0;
          }
        }
      }

      // --- per-position stop / trailing stop (every bar) ---
      for (const s of SYMS) {
        if (!isBig.get(s)) continue;
        const qty = posQty(state, s);
        if (qty <= 0n) continue;
        const hist = closes.get(s)!;
        const cur = hist[seq];
        const entry = entryPx.get(s);
        const peak = peakPx.get(s);
        // M20: no fresh bar for a held symbol: the stop cannot be
        // evaluated (never invent a price), but an already-armed latch is
        // kept and retried by the driver; the first fresh bar resumes it.
        // L13 (strict tsc): entry/peak are pre-populated for every symbol
        // (null until a position opens), so they are `bigint | null` at
        // runtime; the `=== undefined` arms are defense only.
        if (cur === null || cur === undefined || entry === null || entry === undefined || peak === null || peak === undefined) continue;
        if (cur > peak) peakPx.set(s, cur);
        const pk = peakPx.get(s)!;
        let hit: 'stop' | 'trailing' | null = null;
        if (cur * BPS <= entry * (BPS - BigInt(STOP[s]))) hit = 'stop'; // hard stop
        else if (
          pk * BPS >= entry * (BPS + BigInt(TRAIL_ACT[s])) &&
          cur * BPS <= pk * (BPS - BigInt(TRAIL_DIST[s]))
        ) {
          hit = 'trailing'; // trailing stop
        }
        if (hit !== null) {
          armExit(s, hit);
          queueExitSell(s);
        }
      }

      // --- momentum entries ---
      // (L2: the old outer `idx >= 60` was redundant — the inner 180-bar
      // lookback below is the real warm-up — and is dropped.)
      if (
        !bigCleared &&
        idx < LAST_ENTRY_SEQ &&
        idx >= defModeUntil &&
        defRecovered &&
        ddBps < DD_VETO_BPS &&
        confirmedFills >= CHURN_GATE_FILLS &&
        regime !== 'bearish'
      ) {
        // Count queued buys too: fills land a bar later, so the confirmed
        // flags cannot see what this reply already decided.
        let queuedBig = bigCount();
        let queuedExposure = 0n;
        for (const s of SYMS) {
          if (queuedBig >= MAX_BIG) break;
          if (isBig.get(s) || posQty(state, s) > 0n) continue;
          if (idx - lastExitIdx.get(s)! < COOL[s]) continue;
          if (idx < 180) continue; // need the full 180-bar lookback
          const t15 = THR[s][0];
          const t60 = THR[s][1];
          const t180 = THR[s][2];
          const r15 = retAtLeast(s, seq, 15, t15);
          const r60 = retAtLeast(s, seq, 60, t60);
          const r180 = retAtLeast(s, seq, 180, t180);
          if (r15 !== true || r60 !== true || r180 !== true) continue;
          const e = ema.get(s);
          const cur = closes.get(s)![seq];
          // L13 (strict tsc): ema is pre-populated for every symbol, so `e`
          // is `number | null` at runtime; the `=== undefined` arm is defense only.
          if (e === null || e === undefined || cur === null || cur === undefined) continue;
          if (Number(cur) <= e) continue; // must sit above the 60-bar EMA
          const sig = retAtLeast(s, seq, 60, SIGMA60[s]);
          if (sig !== true) continue; // 60-min move must clear 1 sigma60
          if (changedBars(s, seq) < 4) continue; // need real movement, not flat bars
          if (seq - (lastChangeSeq.get(s) ?? -1000000000) > FRESH_BARS) continue; // M6
          // Size: per-symbol cap, regime-graded total / 45% single
          // exposure, $25 cash reserve. The 50% official weight cap is an
          // execution-time check (verified in sim/bars/engine.ts decide()),
          // not a continuous mark, so no trim is needed (M12).
          let exposure = 0n;
          for (const x of SYMS) exposure += state.value(x, posQty(state, x));
          const roomTotal = (BigInt(capBps) * eq) / BPS - exposure - queuedExposure;
          const roomSingle = (BigInt(MAX_SINGLE_BPS) * eq) / BPS;
          let size = CAP[s];
          if (size > roomTotal) size = roomTotal;
          if (size > roomSingle) size = roomSingle;
          const cashRoom = state.cash - buySpend - CASH_RESERVE;
          if (size > cashRoom) size = cashRoom;
          const weightRoom = state.weightRoom(s);
          if (size > weightRoom) size = weightRoom;
          if (size < MIN_BIG) continue; // M13: too small to be meaningful
          // M22: skip the entry when the estimated round-trip cost at the
          // latest depth (2x fee + 2x slippage + both legs' impact) is
          // beyond the cap; normal cost is ~33-38 bps.
          const impact = state.impactBps(s, size);
          if (impact !== null && 2n * impact + 30n > BigInt(RT_COST_CAP_BPS)) continue;
          if (queueBuy(s, size, SLIP_ENTRY[s], 'big')) {
            queuedBig++;
            queuedExposure += size;
          }
        }
      }

      // --- churn: front-load the 20-trade guardrail to 24 confirmed fills ---
      if (churnHold !== null) {
        // H5: the 60-bar entry cutoff bans NEW churn buys only. An existing
        // hold keeps being managed (including latch retries via the exit
        // driver) until the last actionable bar.
        if (idx <= LAST_ACTION_IDX) {
          const s = churnHold.symbol;
          const cur = closes.get(s)![seq];
          if (cur !== null && cur !== undefined) {
            const held = idx - churnHold.buyIdx >= CHURN_SELL_BARS;
            const up = cur * BPS >= churnHold.buyPx * (BPS + BigInt(CHURN_SELL_BPS));
            if (held || up) {
              armExit(s, 'churn');
              queueExitSell(s);
            }
          }
        }
      } else if (idx < LAST_ENTRY_SEQ && confirmedFills < CHURN_TARGET_FILLS && !churnBusy()) {
        // H6: pick only from symbols with a fresh bar this batch, a valid
        // close, no position, no pending order, no queued buy this reply,
        // and enough weight room. Deterministic fallback: SPYX first; after
        // two consecutive rejected SPYX churn buys, QQQX first. L7: a
        // symbol with a big buy already queued this reply is skipped in
        // favour of the other ETF.
        const order: Sym[] = (churnFail.get('SPYX') ?? 0) >= 2 ? ['QQQX', 'SPYX'] : ['SPYX', 'QQQX'];
        for (const cs of order) {
          const cur = closes.get(cs)![seq];
          if (cur === null || cur === undefined || cur <= 0n) continue; // no fresh bar
          if (isBig.get(cs) || posQty(state, cs) > 0n) continue;
          if (hasPending(cs) || buyFor.has(cs) || sellFor.has(cs)) continue;
          if (state.weightRoom(cs) < CHURN_SIZE) continue;
          if (queueBuy(cs, CHURN_SIZE, CHURN_SLIP_BUY, 'churn')) break;
        }
      }
    }

    // --- exit driver: retry every latched exit until the authoritative
    // position is confirmed flat (C1/C2/H1/H2). This is what makes a
    // rejected emergency / breaker / defensive / stop exit keep trying
    // instead of being silently dropped. First attempts are queued by
    // their trigger sites above (same bar, same order); the driver only
    // adds retries on later bars, so the normal path is untouched.
    if (idx <= LAST_ACTION_IDX) {
      for (const s of SYMS) {
        if (exitLatch.has(s)) queueExitSell(s);
      }
    }

    for (const o of sellFor.values()) orders.push(o);
    for (const o of buyFor.values()) orders.push(o);
    return orders;
  },
});
