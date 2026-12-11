// Reserve Runner — sharpest sprint edition.
// Idea in one line: only chase a Pump.fun curve after real SOL has already
// piled into it and the price has proved it can climb, then bank a fixed
// gain, cut a fixed loss, and never let a position go stale.
//
// Why reserves first: a curve with almost no real SOL can print any price
// on a single wallet. Once tens of SOL of real money sit in the curve, a
// rising price means a crowd is paying up, and the exit door is wide
// enough for our size (the harness caps one buy at 1% of real reserves).
// Momentum second: we want the climb to be underway, not a guess at a
// bottom. Fixed exits third: in a six-hour sprint, discipline beats hope.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (swept on the kit dev window, see README) ----
const RESERVE_FLOOR_SOL = 50; // real SOL reserves needed before we look
const MOMENTUM_X = 1.15; // price multiple over the lookback window
const LOOKBACK_SLOTS = 120; // ~48 seconds of chain time
const MIN_TRADES_RECENT = 4; // trades inside the lookback window
const TAKE_PROFIT = 1.2; // bank +20% (dev sweep: tighter beat +30%)
const STOP_LOSS = 0.9; // cut at -10% under cost (sweep: -8% stopped out winners)
const MAX_HOLD_SLOTS = 4500; // ~30 min: stale positions are dead weight
const MOMENTUM_CAP = 2.5; // a vertical already printed is someone else's exit
const FLOW_MIN_BUY_SHARE = 0.6; // buy SOL share of recent flow (0 = off)
const TRAIL_ARM = 1.18; // trailing exit arms once up this much
const TRAIL_GIVEBACK = 0.88; // exit after giving back 12% from the peak
const MAX_OPEN_SELF = 5; // our own cap, at most the harness cap
const ENTRY_GAP_SLOTS = 0; // minimum slots between two buys (0 = off)
const STALE_SLOTS = 1500; // no trade on the mint for this long -> exit
const SIZE_FRACTION = 0.95; // share of the harness per-buy cap we use
const PER_POSITION_CAP_SOL = 2.0;
const CASH_FRACTION_CAP = 0.4; // one buy never takes >40% of free cash
const REBUY_COOLDOWN_SLOTS = 3000;
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 1500;
// Guardrail pacing: the bar needs round trips on 20 distinct coins. If we
// are deep into the window and still short, relax the entry gate in steps
// rather than miss the bar entirely (missing it ranks below everyone).
const PACE_START_SLOT = 25000;
const PACE_TARGET_MINTS = 22;

interface Sample {
  slot: number;
  price: number; // virtual quote per virtual token, scaled
  realSol: number;
}

interface FlowMark {
  slot: number;
  buySol: number;
  sellSol: number;
}

interface MintTrack {
  samples: Sample[];
  tradeSlots: number[];
  flow: FlowMark[];
  lastTradeSlot: number;
}

interface PositionMeta {
  firstSeenSlot: number;
  peakValueRatio: number;
}

const tracks = new Map<string, MintTrack>();
const meta = new Map<string, PositionMeta>();
const tradedMints = new Set<string>();
const lastSellSlot = new Map<string, number>();
let firstSlot = -1;
let lastBuySlot = -1_000_000;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  // Scale by 1e12 before dividing so small prices keep precision.
  return Number((virtualQuote * 1_000_000_000_000n) / virtualToken);
}

function trackFor(mint: string): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = { samples: [], tradeSlots: [], flow: [], lastTradeSlot: -1 };
    tracks.set(mint, t);
  }
  return t;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'TradeEvent') {
      const t = trackFor(e.mint);
      t.tradeSlots.push(e.slot);
      t.lastTradeSlot = e.slot;
      const sol = Number(BigInt(e.quote_amount)) / 1e9;
      t.flow.push({ slot: e.slot, buySol: e.is_buy ? sol : 0, sellSol: e.is_buy ? 0 : sol });
      t.samples.push({
        slot: e.slot,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        realSol: Number(BigInt(e.real_quote_reserves)) / 1e9,
      });
      // Keep only what the lookback plus a safety margin needs.
      const cutoff = e.slot - LOOKBACK_SLOTS * 4;
      while (t.samples.length > 2 && t.samples[0].slot < cutoff) t.samples.shift();
      while (t.tradeSlots.length > 0 && t.tradeSlots[0] < cutoff) t.tradeSlots.shift();
      while (t.flow.length > 0 && t.flow[0].slot < cutoff) t.flow.shift();
    } else if (e.event === 'CreateEvent') {
      const t = trackFor(e.mint);
      t.samples.push({
        slot: e.slot,
        price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        realSol: 0,
      });
    }
  }
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'sell') {
      lastSellSlot.set(f.mint, batch.slot);
      meta.delete(f.mint);
    }
    if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
  }
}

// Price roughly `slotsAgo` before now: the newest sample at or before the
// target slot, or null when the mint is too young to judge.
function priceAgo(t: MintTrack, nowSlot: number, slotsAgo: number): number | null {
  const target = nowSlot - slotsAgo;
  let best: Sample | null = null;
  for (const s of t.samples) {
    if (s.slot <= target) best = s;
    else break;
  }
  if (!best || best.price <= 0) return null;
  // The reference must not be ancient history from a dead phase.
  if (target - best.slot > LOOKBACK_SLOTS * 2) return null;
  return best.price;
}

function recentTrades(t: MintTrack, nowSlot: number): number {
  let n = 0;
  for (let i = t.tradeSlots.length - 1; i >= 0; i--) {
    if (t.tradeSlots[i] >= nowSlot - LOOKBACK_SLOTS) n += 1;
    else break;
  }
  return n;
}

// Share of recent traded SOL that was buying. A price can rise on one
// wallet; flow share tells us whether the crowd agrees or is exiting
// into the rise. Returns 1 when there is no flow to judge.
function buyShare(t: MintTrack, nowSlot: number): number {
  let buy = 0;
  let sell = 0;
  for (let i = t.flow.length - 1; i >= 0; i--) {
    if (t.flow[i].slot < nowSlot - LOOKBACK_SLOTS) break;
    buy += t.flow[i].buySol;
    sell += t.flow[i].sellSol;
  }
  if (buy + sell <= 0) return 1;
  return buy / (buy + sell);
}

// What the position would fetch right now, ignoring fees, over its cost.
// Selling into the curve: tokens out, quote in, constant product on the
// virtual reserves. Fees (~1.25% + tx) make the true figure a bit lower,
// which is why the take-profit bar sits comfortably above break-even.
function valueRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || pos.cost_lamports === 0n) return null;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (vt === 0n || vq === 0n) return null;
  const proceeds = (vq * pos.token_amount) / (vt + pos.token_amount);
  return Number(proceeds) / Number(pos.cost_lamports);
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSells.add(p.order.mint);
  }
  for (const [mint, pos] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let m = meta.get(mint);
    if (!m) {
      m = { firstSeenSlot: batch.slot, peakValueRatio: 1 };
      meta.set(mint, m);
    }
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > m.peakValueRatio) m.peakValueRatio = ratio;
    const held = batch.slot - m.firstSeenSlot;
    const t = tracks.get(mint);
    const quietFor = t && t.lastTradeSlot >= 0 ? batch.slot - t.lastTradeSlot : 0;
    const trailing =
      m.peakValueRatio >= TRAIL_ARM && ratio <= m.peakValueRatio * TRAIL_GIVEBACK;
    const shouldExit =
      ratio >= TAKE_PROFIT ||
      trailing ||
      ratio <= STOP_LOSS ||
      held >= MAX_HOLD_SLOTS ||
      (held >= STALE_SLOTS && quietFor >= STALE_SLOTS);
    if (shouldExit && pos.token_amount > 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  sizeLamports: bigint;
}

function entryOrders(state: BotState, batch: Batch, slotsUsed: number): OrderInput[] {
  const maxOpen = Math.min(state.hello.caps.max_open_positions, MAX_OPEN_SELF);
  const committed = state.committedPositionCount();
  let room = maxOpen - committed - slotsUsed;
  if (room <= 0) return [];
  if (ENTRY_GAP_SLOTS > 0) {
    if (batch.slot - lastBuySlot < ENTRY_GAP_SLOTS) return [];
    room = 1; // one decision at a time when pacing entries
  }
  const freeCash = state.freeCashLamports();
  if (freeCash <= LAMPORTS_PER_SOL / 20n) return []; // keep a fee buffer

  // Pacing relaxation: late and short on distinct coins -> lower gates.
  const elapsed = firstSlot >= 0 ? batch.slot - firstSlot : 0;
  const behind = elapsed > PACE_START_SLOT && tradedMints.size < PACE_TARGET_MINTS;
  const reserveFloor = behind ? RESERVE_FLOOR_SOL * 0.5 : RESERVE_FLOOR_SOL;
  const momentumNeed = behind ? 1.06 : MOMENTUM_X;

  const pendingBuys = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
  }

  const candidates: Candidate[] = [];
  for (const [mint, curve] of state.curves) {
    if (curve.complete) continue;
    if (state.positions.has(mint) || pendingBuys.has(mint)) continue;
    const cooled = lastSellSlot.get(mint);
    if (cooled !== undefined && batch.slot - cooled < REBUY_COOLDOWN_SLOTS) continue;
    const realSol = Number(curve.real_quote_reserves) / 1e9;
    if (realSol < reserveFloor) continue;
    const t = tracks.get(mint);
    if (!t || t.samples.length < 2) continue;
    if (batch.slot - t.lastTradeSlot > LOOKBACK_SLOTS) continue; // must be alive now
    if (recentTrades(t, batch.slot) < MIN_TRADES_RECENT) continue;
    const nowPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    const thenPrice = priceAgo(t, batch.slot, LOOKBACK_SLOTS);
    if (nowPrice <= 0 || thenPrice === null) continue;
    const momentum = nowPrice / thenPrice;
    if (momentum < momentumNeed || momentum > MOMENTUM_CAP) continue;
    if (FLOW_MIN_BUY_SHARE > 0 && buyShare(t, batch.slot) < FLOW_MIN_BUY_SHARE) continue;
    // Prefer fresh coins (guardrail breadth), then stronger momentum
    // backed by deeper reserves.
    const freshBonus = tradedMints.has(mint) ? 0 : 0.5;
    const score = momentum + Math.min(realSol, 300) / 1000 + freshBonus;
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) continue;
    let size = (cap * BigInt(Math.round(SIZE_FRACTION * 100))) / 100n;
    const perPosCap = BigInt(Math.round(PER_POSITION_CAP_SOL * 1e9));
    if (size > perPosCap) size = perPosCap;
    const cashCap = (freeCash * BigInt(Math.round(CASH_FRACTION_CAP * 100))) / 100n;
    if (size > cashCap) size = cashCap;
    if (size < LAMPORTS_PER_SOL / 50n) continue; // below 0.02 SOL is noise
    candidates.push({ mint, score, sizeLamports: size });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const orders: OrderInput[] = [];
  let cashLeft = freeCash;
  for (const c of candidates) {
    if (orders.length >= room) break;
    if (c.sizeLamports > cashLeft) continue;
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: c.sizeLamports,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
    cashLeft -= c.sizeLamports + state.txFeeLamports();
  }
  if (orders.length > 0) lastBuySlot = batch.slot;
  return orders;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const exits = exitOrders(state, batch);
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (exits.length >= maxOrders) return exits.slice(0, maxOrders);
    const entries = entryOrders(state, batch, 0);
    return [...exits, ...entries].slice(0, maxOrders);
  },
});
