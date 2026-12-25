// Pump sprint bot: small, diversified momentum probes on fresh bonding curves.
// Guardrails shape the design: at least 20 distinct coins round-tripped at
// >= 0.01 SOL each, max 5 open positions, max order 1% of real SOL reserve,
// drawdown under 50%, and only a positive net PnL can take a paid place.
// So: many tiny bets, never re-buy a coin, cut losers fast, bank winners,
// pause after consecutive stops, and stop opening new risk after a loss budget.
import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_BUY = 12_000_000n; // 0.012 SOL, above the 0.01 round-trip floor
const MAX_BUY = 50_000_000n; // 0.05 SOL: fewer, better coins over many tiny ones
const MAX_COINS = 48; // tournament shape: guardrail is 20, upside needs focus
const MAX_HOLD_SLOTS = 1200; // ~8 minutes at ~0.4s/slot
const STALE_SLOTS = 350;
const TAKE_PROFIT = 0.32;
const STOP_LOSS = -0.12;
const TRAIL_ARM = 0.18;
const TRAIL_GIVEBACK = 0.10;
const LOSS_BUDGET = 300_000_000n; // stop new buys after -0.3 SOL realised
const ENTRY_GAP_SLOTS = 600; // spread the 48 coins across the window

interface Track {
  emaFast: number;
  emaSlow: number;
  peakPrice: number;
  firstSlot: number;
  lastSlot: number;
  buys: number;
  sells: number;
  buySol: number;
  sellSol: number;
  reserveSol: number;
  reserveStart: number;
  tradesSeen: number;
  buyers: Set<string>;
  biggestBuy: number;
}

const tracks = new Map<string, Track>();
const traded = new Set<string>(); // bought once, never again: diversify to 20+
const entrySlot = new Map<string, number>();
const peakGain = new Map<string, number>();
const sellPending = new Set<string>();
const buyPending = new Set<string>();
let realised = 0n;
let consecutiveStops = 0;
let pauseUntilSlot = -1;
let sizeScale = 1;
let lastEntrySlot = -100000;

function priceOf(vQuote: bigint, vToken: bigint): number {
  if (vToken <= 0n) return 0;
  // Scale both sides down so the ratio stays in float range.
  return Number(vQuote / 1000n) / Number(vToken / 1000n + 1n);
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event !== 'TradeEvent') continue;
    const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
    if (!(p > 0)) continue;
    const reserveSol = Number(BigInt(e.real_quote_reserves)) / LAMPORTS;
    let t = tracks.get(e.mint);
    if (!t) {
      t = {
        emaFast: p, emaSlow: p, peakPrice: p,
        firstSlot: e.slot, lastSlot: e.slot,
        buys: 0, sells: 0, buySol: 0, sellSol: 0,
        reserveSol, reserveStart: reserveSol, tradesSeen: 0,
        buyers: new Set<string>(), biggestBuy: 0,
      };
      tracks.set(e.mint, t);
    }
    t.emaFast += (p - t.emaFast) * 0.22;
    t.emaSlow += (p - t.emaSlow) * 0.045;
    if (p > t.peakPrice) t.peakPrice = p;
    t.lastSlot = e.slot;
    t.reserveSol = reserveSol;
    t.tradesSeen += 1;
    const sol = Number(BigInt(e.quote_amount)) / LAMPORTS;
    if (e.is_buy) {
      t.buys += 1;
      t.buySol += sol;
      t.buyers.add(e.user);
      if (sol > t.biggestBuy) t.biggestBuy = sol;
    } else { t.sells += 1; t.sellSol += sol; }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy') {
      buyPending.delete(f.mint);
      if (f.status === 'filled') entrySlot.set(f.mint, f.slot);
    } else {
      sellPending.delete(f.mint);
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        // Realised sign is judged against cost at decision time in exits;
        // here only the stop streak is maintained via markStop().
      }
    }
  }
}

function markStop(): void {
  consecutiveStops += 1;
  if (consecutiveStops >= 2) {
    pauseUntilSlot = Number.MAX_SAFE_INTEGER; // replaced by caller with slot+pause
    sizeScale = Math.max(0.5, sizeScale * 0.7);
    consecutiveStops = 0;
  }
}

// Approximate SOL a full sell would return right now, fees shaved off.
function sellValue(state: BotState, mint: string, tokens: bigint): bigint {
  const c = state.curves.get(mint);
  if (!c || tokens <= 0n) return 0n;
  const gross = (c.virtual_quote_reserves * tokens) / (c.virtual_token_reserves + tokens);
  return (gross * 9875n) / 10000n; // ~125 bps curve fees
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (sellPending.has(mint)) continue;
    const value = sellValue(state, mint, pos.token_amount);
    if (pos.cost_lamports <= 0n) continue;
    const gain = Number(value - pos.cost_lamports) / Number(pos.cost_lamports);
    const peak = Math.max(peakGain.get(mint) ?? gain, gain);
    peakGain.set(mint, peak);
    const held = batch.slot - (entrySlot.get(mint) ?? batch.slot);
    const curve = state.curves.get(mint);
    const dead = curve !== undefined && batch.slot - curve.reserves_slot > 4000;
    let reason = '';
    if (gain >= TAKE_PROFIT) reason = 'take-profit';
    else if (gain <= STOP_LOSS) reason = 'stop-loss';
    else if (peak >= TRAIL_ARM && gain <= peak - TRAIL_GIVEBACK) reason = 'trailing-stop';
    else if (held >= MAX_HOLD_SLOTS) reason = 'time-exit';
    else if (held >= STALE_SLOTS && gain < 0.03) reason = 'stale-exit';
    else if (dead) reason = 'dead-curve';
    if (!reason) continue;
    if (gain < 0) {
      realised -= pos.cost_lamports - value;
      if (reason === 'stop-loss' || reason === 'dead-curve') {
        markStop();
        if (pauseUntilSlot === Number.MAX_SAFE_INTEGER) pauseUntilSlot = batch.slot + 1800;
      }
    } else {
      realised += value - pos.cost_lamports;
      consecutiveStops = 0;
    }
    sellPending.add(mint);
    orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 2500 });
  }
  return orders;
}

interface Candidate { mint: string; score: number; size: bigint }

function candidates(state: BotState, batch: Batch): Candidate[] {
  const out: Candidate[] = [];
  for (const [mint, t] of tracks) {
    if (traded.has(mint) || state.positions.has(mint) || buyPending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (batch.slot - t.lastSlot > 80) continue; // must be actively trading now
    if (batch.slot - t.firstSlot > 9000) continue; // fresh curve, not a zombie
    if (t.tradesSeen < 25) continue; // some history, not the first print
    if (t.buyers.size < 12) continue; // a crowd, not one wallet painting it
    if (t.biggestBuy > t.buySol * 0.45) continue; // no single-buyer dominance
    if (t.reserveSol < 4 || t.reserveSol > 45) continue; // liquid, room to run
    const total = t.buys + t.sells;
    if (total < 25) continue;
    const buyRatio = t.buys / total;
    if (buyRatio < 0.72) continue; // crowd still buying
    if (t.buySol < t.sellSol * 2.5 + 1) continue; // strong net SOL inflow
    if (t.emaFast < t.emaSlow * 1.08) continue; // regime: short trend clearly up
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price < t.peakPrice * 0.78) continue; // already dumped off its peak
    if (price > t.peakPrice * 0.995 && t.emaFast > t.emaSlow * 1.45) continue; // parabolic top
    if (t.reserveSol < t.reserveStart + 1.5) continue; // reserve must be building
    const cap = state.maxBuyLamports(mint);
    let size = BigInt(Math.floor(Number(MAX_BUY) * sizeScale));
    if (size > (cap * 90n) / 100n) size = (cap * 90n) / 100n;
    if (size < MIN_BUY) continue;
    const momentum = t.emaFast / t.emaSlow - 1;
    const score = momentum * 2 + (buyRatio - 0.5) + Math.min(0.3, t.reserveSol / 200);
    out.push({ mint, score, size });
  }
  out.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  return out;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(batch);
    const orders = exits(state, batch);
    const openCount = state.committedPositionCount();
    const room = state.hello.caps.max_open_positions - openCount;
    if (room <= 0) return orders;
    if (batch.slot < pauseUntilSlot) return orders;
    if (traded.size >= MAX_COINS) return orders;
    if (realised < -LOSS_BUDGET) return orders; // protect the bankroll
    if (state.freeCashLamports() < 200_000_000n) return orders;
    if (batch.slot - lastEntrySlot < ENTRY_GAP_SLOTS) return orders;
    // One entry at a time; the dev lesson was 299 coins bleeding fees.
    const slots = Math.min(room, 1, state.hello.caps.max_orders_per_batch - orders.length);
    if (slots <= 0) return orders;
    for (const c of candidates(state, batch).slice(0, slots)) {
      lastEntrySlot = batch.slot;
      traded.add(c.mint);
      buyPending.add(c.mint);
      entrySlot.set(c.mint, batch.slot);
      peakGain.set(c.mint, 0);
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size, max_slippage_bps: 1800 });
    }
    return orders;
  },
});
