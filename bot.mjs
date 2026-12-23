// Zenbei Steady Momentum — live bot for predicted-crypto-race-01.
//
// Runs on the entrant's own machine against https://api.predicted.gg
// (paper markets). The sandbox entrypoint is main.ts; this file is
// never executed by make.fun.
//
// Objective: maximize MPPM at gamma = 10 over two 12-hour splits.
// Gamma 10 punishes variance hard (roughly (gamma/2) * sigma^2), so
// this bot trades like a cautious trend follower, not a lottery
// ticket: long-only spot, at most 40% of equity invested, at most
// 18% in any one symbol, position size scaled down as realized
// volatility rises, staged entries, a drawdown brake, and a full
// flatten before the deadline so the second split locks in.
//
// predicted.gg serves no market quotes, so prices and candles come
// from Binance's public data mirror (data-api.binance.vision).
//
// Environment:
//   CT_API_KEY          required, agent API key (never logged)
//   RACE_COMMIT8        required, first 8 hex chars of submitted commit
//   PREDICTED_API_URL   default https://api.predicted.gg
//   POLL_SEC            default 300
//   STATE_FILE          default ./bot-state.json
//   DRY_RUN=1           log intended orders, place nothing
//   ONCE=1              run a single cycle and exit
//
// Node standard library only. No secrets in code or logs.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

const UNIVERSE = [
  { symbol: "BTC-USD", feed: "BTCUSDT" },
  { symbol: "ETH-USD", feed: "ETHUSDT" },
  { symbol: "SOL-USD", feed: "SOLUSDT" },
  { symbol: "ZEC-USD", feed: "ZECUSDT" },
];

const BINANCE_BASE = "https://data-api.binance.vision/api/v3";
const GROSS_CAP = 0.4; // max fraction of equity invested, all symbols
const SYMBOL_CAP = 0.18; // max fraction of equity in one symbol
const SCORE_DEADBAND = 0.05; // ignore dust-level positive scores
const VOL_FLOOR = 0.01; // daily-vol floor for inverse-vol weighting
const SMALL_CHECK_FLOOR_USD = 75; // smallest scheduled trim/add
const MIN_ORDER_USD = 25; // never send an order smaller than this
const FETCH_TIMEOUT_MS = 30000; // predicted.gg POSTs can take ~25s

// Race timeline (UTC). Second split ends 2026-12-23T12:00:00Z.
const STOP_OPENING_AT = Date.parse("2026-12-23T11:15:00Z");
const FLATTEN_AT = Date.parse("2026-12-23T11:40:00Z");
const RACE_OVER_AT = Date.parse("2026-12-23T12:05:00Z");

// ------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------

function log(message) {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

function clamp(value, lo, hi) {
  return Math.min(hi, Math.max(lo, value));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function requiredEnv(name) {
  const value = (process.env[name] ?? "").trim();
  if (!value) {
    throw new Error(`${name} is required but not set`);
  }
  return value;
}

// Exponential moving average of a numeric series, seeded with the
// first value. Returns the final EMA value.
export function ema(values, period) {
  if (values.length === 0) return Number.NaN;
  const k = 2 / (period + 1);
  let acc = values[0];
  for (let i = 1; i < values.length; i += 1) {
    acc = values[i] * k + acc * (1 - k);
  }
  return acc;
}

// Realized volatility from log returns, scaled to a per-day figure
// (96 fifteen-minute bars per day).
export function realizedVol(closes) {
  if (closes.length < 3) return VOL_FLOOR;
  const rets = [];
  for (let i = 1; i < closes.length; i += 1) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      rets.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  if (rets.length < 2) return VOL_FLOOR;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance =
    rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(96);
}

// Momentum score in [-1, 1] from 15-minute closes (oldest first).
// Blends EMA trend, 4-hour momentum, and 24-hour momentum; each
// component is squashed so one wild candle cannot dominate.
export function computeScore(closes) {
  const last = closes[closes.length - 1];
  const emaFast = ema(closes, 12);
  const emaSlow = ema(closes, 36);
  const trend = clamp((emaFast / emaSlow - 1) / 0.006, -1, 1);
  const back4h = closes[Math.max(0, closes.length - 17)];
  const back24h = closes[0];
  const mom4h = clamp((last / back4h - 1) / 0.02, -1, 1);
  const mom24h = clamp((last / back24h - 1) / 0.05, -1, 1);
  const score = clamp(0.45 * trend + 0.35 * mom4h + 0.2 * mom24h, -1, 1);
  return { score, trend, mom4h, mom24h, vol: realizedVol(closes) };
}

// Turn per-symbol scores into target equity fractions. Only positive
// scores earn weight, proportional to score / volatility; the total
// is capped at grossCap and each symbol at SYMBOL_CAP, with capped
// weight redistributed to the symbols still under their cap.
export function planTargets(signals, grossCap) {
  const targets = new Map();
  const eligible = signals.filter((s) => s.score > SCORE_DEADBAND);
  if (eligible.length === 0 || grossCap <= 0) {
    for (const s of signals) targets.set(s.symbol, 0);
    return targets;
  }
  const raw = new Map(
    eligible.map((s) => [s.symbol, s.score / Math.max(s.vol, VOL_FLOOR)]),
  );
  let remaining = grossCap;
  let open = new Set(raw.keys());
  const assigned = new Map();
  for (let round = 0; round < 8 && open.size > 0 && remaining > 0; round += 1) {
    const rawSum = [...open].reduce((a, sym) => a + raw.get(sym), 0);
    let cappedAny = false;
    for (const sym of [...open]) {
      const share = (raw.get(sym) / rawSum) * remaining;
      if (share >= SYMBOL_CAP) {
        assigned.set(sym, SYMBOL_CAP);
        remaining -= SYMBOL_CAP;
        open.delete(sym);
        cappedAny = true;
      }
    }
    if (!cappedAny) {
      for (const sym of open) {
        assigned.set(sym, (raw.get(sym) / rawSum) * remaining);
      }
      remaining = 0;
      open = new Set();
    }
  }
  for (const s of signals) {
    targets.set(s.symbol, assigned.get(s.symbol) ?? 0);
  }
  return targets;
}

// Staged entry: scale gross exposure up over the first ~2 hours of
// runtime so entries average in across several fills instead of one
// print at whatever the first cycle happens to see.
export function rampFactor(elapsedMs) {
  const minutes = elapsedMs / 60000;
  if (minutes < 40) return 0.4;
  if (minutes < 80) return 0.7;
  return 1.0;
}

// ------------------------------------------------------------------
// HTTP plumbing
// ------------------------------------------------------------------

async function fetchJson(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) {
      const detail =
        body && typeof body === "object"
          ? JSON.stringify(body).slice(0, 300)
          : text.slice(0, 300);
      const err = new Error(`HTTP ${res.status} for ${url.split("?")[0]}: ${detail}`);
      err.status = res.status;
      throw err;
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

// GETs are safe to retry; POSTs are handled separately because a
// timed-out POST may still have landed (see placeOrder).
async function getJsonWithRetry(url, options = {}, attempts = 3) {
  let lastErr = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fetchJson(url, options);
    } catch (err) {
      lastErr = err;
      if (err.status && err.status < 500 && err.status !== 429) throw err;
      await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------------
// Bot
// ------------------------------------------------------------------

class SteadyMomentumBot {
  constructor(config) {
    this.config = config;
    this.state = this.loadState();
  }

  loadState() {
    try {
      const parsed = JSON.parse(readFileSync(this.config.stateFile, "utf8"));
      return {
        nextN: Number.isInteger(parsed.nextN) && parsed.nextN > 0 ? parsed.nextN : 1,
        peakEquity: Number(parsed.peakEquity) || 0,
        startEquity: Number(parsed.startEquity) || 0,
        startedAt: Number(parsed.startedAt) || Date.now(),
        halted: parsed.halted === true,
      };
    } catch {
      return {
        nextN: 1,
        peakEquity: 0,
        startEquity: 0,
        startedAt: Date.now(),
        halted: false,
      };
    }
  }

  saveState() {
    try {
      writeFileSync(this.config.stateFile, `${JSON.stringify(this.state, null, 2)}\n`);
    } catch (err) {
      log(`warn: could not save state file: ${err.message}`);
    }
  }

  authHeaders() {
    return {
      authorization: `Bearer ${this.config.apiKey}`,
      "content-type": "application/json",
    };
  }

  apiGet(path) {
    return getJsonWithRetry(`${this.config.apiUrl}${path}`, {
      headers: this.authHeaders(),
    });
  }

  // Recover the order counter from the venue so a restart (or a lost
  // state file) never reuses a client_order_id. The persisted state
  // and the venue view are combined by taking the maximum.
  async recoverCounter() {
    try {
      const doc = await this.apiGet("/v1/orders");
      const orders = Array.isArray(doc) ? doc : (doc?.items ?? doc?.orders ?? []);
      const pattern = new RegExp(`^mf1\\.${this.config.commit8}\\.(\\d+)$`);
      let maxSeen = 0;
      for (const order of orders) {
        const match = pattern.exec(String(order?.client_order_id ?? ""));
        if (match) maxSeen = Math.max(maxSeen, Number(match[1]));
      }
      if (maxSeen >= this.state.nextN) {
        this.state.nextN = maxSeen + 1;
      }
      log(`order counter recovered: next n=${this.state.nextN}`);
      this.saveState();
    } catch (err) {
      log(`warn: counter recovery failed (${err.message}); using state n=${this.state.nextN}`);
    }
  }

  async fetchCandles(feedSymbol) {
    const url =
      `${BINANCE_BASE}/klines?symbol=${feedSymbol}` +
      "&interval=15m&limit=96";
    const rows = await getJsonWithRetry(url, {}, 2);
    if (!Array.isArray(rows) || rows.length < 40) {
      throw new Error(`insufficient klines for ${feedSymbol}`);
    }
    // Kline row: [openTime, open, high, low, close, ...]
    return rows.map((row) => Number(row[4])).filter((c) => c > 0);
  }

  async fetchTickerPrice(feedSymbol) {
    const doc = await getJsonWithRetry(
      `${BINANCE_BASE}/ticker/price?symbol=${feedSymbol}`,
      {},
      2,
    );
    const price = Number(doc?.price);
    return Number.isFinite(price) && price > 0 ? price : null;
  }

  // Place one tagged market order. Buys are sized by notional, sells
  // by quantity (already capped at the held quantity by the caller).
  // On a POST timeout the order may or may not exist, so we look it
  // up by client_order_id before even considering a retry — the id
  // is the idempotency key and is never reused either way.
  async placeOrder({ symbol, side, notionalUsd = null, qty = null }) {
    const n = this.state.nextN;
    const clientOrderId = `mf1.${this.config.commit8}.${n}`;
    const body = {
      symbol,
      side,
      type: "market",
      asset_class: "crypto",
      time_in_force: "gtc",
      client_order_id: clientOrderId,
    };
    if (side === "buy") {
      body.notional = notionalUsd.toFixed(2);
    } else {
      // Floor to 6dp instead of toFixed's round-half-up: rounding up
      // can push a full-position (flatten) sell above the held
      // quantity, which a long-only venue may reject — and every
      // retry would resend the same oversized qty until the 12:00Z
      // deadline. The tiny epsilon only absorbs float error in the
      // scaling; it is far below one 1e-6 step. Sub-1e-6 dust is
      // skipped rather than sent as "0.000000" or rounded up.
      const flooredQty = Math.floor(qty * 1e6 + 1e-4) / 1e6;
      if (!(flooredQty > 0)) {
        log(`skipping dust sell ${symbol}: qty=${qty} floors to zero at 6dp`);
        return null;
      }
      body.qty = flooredQty.toFixed(6);
    }
    const sizeDesc = side === "buy" ? `$${body.notional}` : `${body.qty} units`;

    if (this.config.dryRun) {
      log(`DRY_RUN would ${side} ${sizeDesc} ${symbol} id=${clientOrderId}`);
      return { dryRun: true, clientOrderId };
    }

    // Consume the counter before sending: a crash mid-POST must not
    // lead to the same id being issued for a different order.
    this.state.nextN = n + 1;
    this.saveState();

    try {
      const accepted = await fetchJson(`${this.config.apiUrl}/v1/orders`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(body),
      });
      log(
        `${side} ${sizeDesc} ${symbol} id=${clientOrderId} ` +
          `order=${accepted?.id ?? "?"} status=${accepted?.status ?? "?"}`,
      );
      return accepted;
    } catch (err) {
      if (err.status) {
        // The venue answered and rejected: nothing was placed.
        log(`order rejected ${side} ${symbol} id=${clientOrderId}: ${err.message}`);
        return null;
      }
      // Timeout or network failure: check whether it landed.
      log(`POST outcome unknown for ${clientOrderId} (${err.message}); verifying`);
      await sleep(3000);
      try {
        const doc = await this.apiGet(
          `/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}`,
        );
        const found = Array.isArray(doc)
          ? doc[0]
          : (doc?.items?.[0] ?? doc?.orders?.[0] ?? (doc?.id ? doc : null));
        if (found) {
          log(
            `verified landed: ${side} ${sizeDesc} ${symbol} ` +
              `id=${clientOrderId} order=${found.id ?? "?"} status=${found.status ?? "?"}`,
          );
          return found;
        }
        log(`verified absent: ${clientOrderId} never landed; not retrying this cycle`);
        return null;
      } catch (verifyErr) {
        if (verifyErr.status === 404) {
          log(`verified absent (404): ${clientOrderId}; not retrying this cycle`);
          return null;
        }
        log(`warn: verification failed for ${clientOrderId}: ${verifyErr.message}`);
        return null;
      }
    }
  }

  async runCycle() {
    const now = Date.now();
    const [account, posDoc] = await Promise.all([
      this.apiGet("/v1/account"),
      this.apiGet("/v1/positions"),
    ]);
    const equity = Number(account?.equity);
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error("account equity unavailable or non-positive");
    }
    const posRows = Array.isArray(posDoc) ? posDoc : (posDoc?.items ?? []);
    const positions = new Map(
      posRows.map((p) => [
        String(p.symbol),
        {
          qty: Number(p.qty ?? 0),
          markPrice: p.mark_price != null ? Number(p.mark_price) : null,
        },
      ]),
    );

    if (this.state.startEquity <= 0) this.state.startEquity = equity;
    this.state.peakEquity = Math.max(this.state.peakEquity, equity);
    const reference = Math.max(this.state.startEquity, this.state.peakEquity);

    // Drawdown brake: halve exposure on a 1.5% dip from the best
    // equity seen; at 3% down, flatten and stop opening for good.
    let brake = 1;
    if (equity < 0.97 * reference) {
      this.state.halted = true;
    }
    if (this.state.halted) {
      brake = 0;
    } else if (equity < 0.985 * reference) {
      brake = 0.5;
    }

    const flattening = now >= FLATTEN_AT || this.state.halted;
    const noNewRisk = now >= STOP_OPENING_AT || flattening;
    const ramp = rampFactor(now - this.state.startedAt);
    const grossCap = flattening ? 0 : GROSS_CAP * ramp * brake;

    log(
      `equity=$${equity.toFixed(2)} peak=$${this.state.peakEquity.toFixed(2)} ` +
        `ramp=${ramp.toFixed(2)} brake=${brake} grossCap=${(grossCap * 100).toFixed(1)}%` +
        `${flattening ? " FLATTENING" : noNewRisk ? " NO-NEW-RISK" : ""}`,
    );

    // Signals from external candles; a symbol whose feed fails keeps
    // a zero score (target 0 only if it also has no position risk
    // decision to make — sells still work off position + ticker).
    const signals = [];
    const prices = new Map();
    for (const { symbol, feed } of UNIVERSE) {
      let signal = { symbol, score: 0, trend: 0, mom4h: 0, mom24h: 0, vol: VOL_FLOOR };
      try {
        const closes = await this.fetchCandles(feed);
        signal = { symbol, ...computeScore(closes) };
        prices.set(symbol, closes[closes.length - 1]);
      } catch (err) {
        log(`warn: candle fetch failed for ${symbol}: ${err.message}`);
      }
      try {
        const ticker = await this.fetchTickerPrice(feed);
        if (ticker) prices.set(symbol, ticker);
      } catch {
        // Candle close (or mark price below) is good enough.
      }
      if (!prices.has(symbol)) {
        const mark = positions.get(symbol)?.markPrice;
        if (mark && mark > 0) prices.set(symbol, mark);
      }
      signals.push(signal);
      const pos = positions.get(symbol);
      log(
        `${symbol} score=${signal.score.toFixed(3)} trend=${signal.trend.toFixed(2)} ` +
          `mom4h=${signal.mom4h.toFixed(2)} mom24h=${signal.mom24h.toFixed(2)} ` +
          `vol=${signal.vol.toFixed(3)} price=${prices.get(symbol)?.toFixed(4) ?? "?"} ` +
          `held=${pos ? pos.qty : 0}`,
      );
    }

    const targets = planTargets(signals, grossCap);
    const threshold = Math.max(400, 0.004 * equity);
    const deltas = [];
    for (const { symbol } of UNIVERSE) {
      const price = prices.get(symbol);
      const pos = positions.get(symbol) ?? { qty: 0, markPrice: null };
      if (!price && pos.qty > 0 && !flattening) {
        log(`warn: no price for held ${symbol}; leaving position untouched`);
        continue;
      }
      const heldUsd = price ? pos.qty * price : 0;
      let targetUsd = (targets.get(symbol) ?? 0) * equity;
      if (noNewRisk && targetUsd > heldUsd) {
        targetUsd = heldUsd; // trims allowed, adds are not
      }
      if (flattening) targetUsd = 0;
      deltas.push({ symbol, price, pos, heldUsd, targetUsd, delta: targetUsd - heldUsd });
      log(
        `${symbol} held=$${heldUsd.toFixed(2)} target=$${targetUsd.toFixed(2)} ` +
          `delta=$${(targetUsd - heldUsd).toFixed(2)}`,
      );
    }

    // Sells first so trims free cash before adds spend it. Long-only:
    // a sell never exceeds the held quantity, so no short can open.
    let ordersPlaced = 0;
    const ordered = [...deltas].sort((a, b) => a.delta - b.delta);
    for (const d of ordered) {
      if (Math.abs(d.delta) < threshold) continue;
      if (d.delta < 0 && d.pos.qty > 0 && d.price) {
        const sellQty = Math.min(d.pos.qty, Math.abs(d.delta) / d.price);
        if (sellQty * d.price >= MIN_ORDER_USD || flattening) {
          await this.placeOrder({ symbol: d.symbol, side: "sell", qty: sellQty });
          ordersPlaced += 1;
        }
      } else if (d.delta > 0 && !noNewRisk) {
        await this.placeOrder({
          symbol: d.symbol,
          side: "buy",
          notionalUsd: d.delta,
        });
        ordersPlaced += 1;
      }
    }

    // Scheduled small trim/add check: if nothing crossed the main
    // threshold this cycle, still nudge the single most off-target
    // symbol (above a small floor) toward its target. This keeps
    // exposure tracking the signal and steadily accumulates fills.
    if (ordersPlaced === 0 && !flattening) {
      const candidate = [...deltas]
        .filter((d) => Math.abs(d.delta) >= SMALL_CHECK_FLOOR_USD)
        .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
      if (candidate) {
        if (candidate.delta < 0 && candidate.pos.qty > 0 && candidate.price) {
          const sellQty = Math.min(
            candidate.pos.qty,
            Math.abs(candidate.delta) / candidate.price,
          );
          await this.placeOrder({
            symbol: candidate.symbol,
            side: "sell",
            qty: sellQty,
          });
          ordersPlaced += 1;
        } else if (candidate.delta > 0 && !noNewRisk) {
          await this.placeOrder({
            symbol: candidate.symbol,
            side: "buy",
            notionalUsd: candidate.delta,
          });
          ordersPlaced += 1;
        }
      }
    }

    // Flattening ignores the threshold entirely: every remaining
    // unit goes, in one tagged market sell per symbol.
    if (flattening) {
      for (const d of deltas) {
        if (d.pos.qty > 0 && Math.abs(d.delta) < threshold) {
          await this.placeOrder({ symbol: d.symbol, side: "sell", qty: d.pos.qty });
          ordersPlaced += 1;
        }
      }
    }

    log(`cycle done: ${ordersPlaced} order(s) placed`);
    this.saveState();
    return ordersPlaced;
  }

  async run() {
    log(
      `Zenbei Steady Momentum starting: api=${this.config.apiUrl} ` +
        `commit8=${this.config.commit8} poll=${this.config.pollSec}s ` +
        `dryRun=${this.config.dryRun} universe=${UNIVERSE.map((u) => u.symbol).join(",")}`,
    );
    await this.recoverCounter();
    for (;;) {
      try {
        await this.runCycle();
      } catch (err) {
        log(`cycle error: ${err.message}`);
      }
      if (this.config.runOnce) break;
      if (Date.now() >= RACE_OVER_AT) {
        log("race window over; exiting");
        break;
      }
      await sleep(this.config.pollSec * 1000);
    }
  }
}

// ------------------------------------------------------------------
// Entry
// ------------------------------------------------------------------

function loadConfig() {
  const commit8 = requiredEnv("RACE_COMMIT8").toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error("RACE_COMMIT8 must be exactly 8 hex characters");
  }
  const pollSec = Number(process.env.POLL_SEC ?? "300");
  return {
    apiKey: requiredEnv("CT_API_KEY"),
    commit8,
    apiUrl: (process.env.PREDICTED_API_URL ?? "https://api.predicted.gg").replace(/\/+$/, ""),
    pollSec: Number.isFinite(pollSec) && pollSec >= 10 ? pollSec : 300,
    stateFile: process.env.STATE_FILE ?? "./bot-state.json",
    dryRun: process.env.DRY_RUN === "1",
    runOnce: process.env.ONCE === "1",
  };
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const bot = new SteadyMomentumBot(loadConfig());
  bot.run().catch((err) => {
    console.error(`[${new Date().toISOString()}] fatal: ${err.message}`);
    process.exit(1);
  });
}
