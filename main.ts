// Hourly Trend Core + 15-min Rotation Sleeve — btc-race-24h-20261201-1800.
//
// Strategy (all decisions on bar closes, 1-minute bars, long-only):
//   * Core: hourly trend. ret60 = close vs 60 bars ago, ret240 = close vs 240
//     bars ago. Trend up only on a STRONG pop: ret60 > +0.50% AND ret240 >
//     +0.25%. On a confirmed uptrend, accumulate to full-long in 3 fast
//     tranches (33% + 33% + 34% of equity) on 3 consecutive bars. A dip of
//     >=0.5% below the 60-bar high, while the trend is still up, tops the
//     core up to full in one order. Weak 1-hour pops on a flat 4-hour trend
//     are NOT chased: measured on the 29/30 Nov windows, they buy the top
//     of a weak rally and the exit then locks in a multi-hour decline.
//   * Sleeve: once fully long, rotate a ladder of three independent $150
//     legs at +0.50% / +1.00% / +1.50% above the last core buy price. A leg
//     is bought back on a -0.35% dip from the 15-bar high, never more than
//     +0.20% above its own sell price, only while the trend is up. A leg
//     re-fires after its buy-back, so the ladder ratchets up with the
//     market. The sleeve is what makes the action log distinct from the
//     1-trade baselines and what carries the trade count; the core is what
//     captures the drift.
//   * Exit: sell everything when ret60 < -0.60% after entry, or when equity
//     has drawn down more than 8% from its peak. No tight trailing stop:
//     the hourly exit is deliberately slow, because the observed declines
//     (-1.5% over 4h) mean-revert within hours and a fast exit locks the
//     loss in right before the recovery.
//   * End of window: no new core positions in the last 60 bars. If no trade
//     has happened by bar ~1300 and the close sits above its 360-bar average,
//     take one full long (guardrail: at least 1 trade); below the average,
//     stay in cash.
//   * Deterministic: no network, no wall clock, no randomness, no files
//     outside the repo. Two runs on the same bars answer identically.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Trend thresholds (fractions, not bps).
const RET60_UP = 0.005; // +0.50% over the last hour
const RET240_UP = 0.0025; // +0.25% over the last 4 hours
const RET60_EXIT = -0.006; // -0.60% over the last hour -> exit core
const DIP_PCT = 0.005; // 0.50% below the 60-bar high -> dip top-up
const SLEEVE_LEVELS = [0.005, 0.01, 0.015]; // ladder rips above last buy
const SLEEVE_DIP15 = 0.0035; // buy back on a -0.35% dip from the 15-bar high
const SLEEVE_BUYBACK_CAP = 0.002; // never buy a leg back >0.20% above its sell
const SLEEVE_COOLDOWN = 10; // bars between sleeve trades
const DD_GUARD = 0.08; // 8% equity drawdown from peak -> exit core
const NO_NEW_AFTER = 1380; // stop opening new core positions, last 60 bars
const FALLBACK_BAR = 1300; // guardrail check from here on
const MAX_SLIP = 150; // bps, generous vs ~52 bps max 1-min move seen

// Quote units: 1 USDC = 1_000_000 units.
const SLEEVE_USD = 150_000_000n; // $150 sleeve notional
const MIN_NOTIONAL = 1_000_000n; // $1
const BPS_DEN = 10_000n;

// Price scale: close is an integer at 1e-5 USDC, so divide by 1e5 for USDC.
const PRICE_DIV = 1e5;

// --- run state (closure, deterministic: only bar data feeds it) ---
// Declared before runBars: top-level await would leave anything below it
// in the temporal dead zone while batches are answered.
const closes: number[] = [];
let peakEquity = 1_000_000_000n; // $1,000 start
let phase: 'flat' | 'building' | 'full' = 'flat';
let trancheCount = 0;
let pendingCore = false;
let topUpPending = false;
let pendingExit = false;
let pendingFallback = false;
let lastSleeveBar = -100;
// Ladder sleeve: up to 3 independent $150 legs at +0.5/+1.0/+1.5% over the
// last buy. Each leg re-fires after its buy-back.
const legOpen = [false, false, false];
const legSellPrice = [0, 0, 0];
let pendingLegSell = -1;
let pendingLegBuy = -1;
let lastBuyPrice: number | null = null;
let everTraded = false;

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    if (state.warmingUp) return [];

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const closeRaw = BigInt(bar.c);
    const close = Number(closeRaw) / PRICE_DIV;

    // --- fold the fills of the orders decided on the previous batch ---
    for (const fill of batch.fills) {
      if (fill.status !== 'filled' || fill.symbol !== SYMBOL) continue;
      if (fill.side === 'buy') {
        lastBuyPrice = Number(BigInt(fill.price)) / PRICE_DIV;
        everTraded = true;
        if (pendingCore) {
          pendingCore = false;
          trancheCount += 1;
          if (topUpPending || trancheCount >= 3) {
            topUpPending = false;
            phase = 'full';
          }
        } else if (pendingLegBuy >= 0) {
          legOpen[pendingLegBuy] = false;
          pendingLegBuy = -1;
          lastSleeveBar = state.seq;
        } else if (pendingFallback) {
          pendingFallback = false;
          phase = 'full';
        }
      } else {
        everTraded = true;
        if (pendingLegSell >= 0) {
          legOpen[pendingLegSell] = true;
          legSellPrice[pendingLegSell] = Number(BigInt(fill.price)) / PRICE_DIV;
          pendingLegSell = -1;
          lastSleeveBar = state.seq;
        } else if (pendingExit) {
          pendingExit = false;
          phase = 'flat';
          trancheCount = 0;
          legOpen[0] = legOpen[1] = legOpen[2] = false;
          pendingLegSell = -1;
          pendingLegBuy = -1;
        }
      }
    }

    // --- history + indicators on closes ---
    closes.push(close);
    const n = closes.length;
    const pos = state.positions.get(SYMBOL);
    const posQty = pos === undefined ? 0n : pos.qty;
    const posValue = posQty === 0n ? 0n : state.value(SYMBOL, posQty);
    const equity = state.equity;
    if (equity > peakEquity) peakEquity = equity;
    const drawdown =
      peakEquity > 0n ? Number(peakEquity - equity) / Number(peakEquity) : 0;

    const ret60 = n > 60 ? close / closes[n - 61] - 1 : 0;
    const ret240 = n > 240 ? close / closes[n - 241] - 1 : 0;
    const trendUp = n > 240 && ret60 > RET60_UP && ret240 > RET240_UP;

    let high60 = close;
    for (let i = Math.max(0, n - 60); i < n; i++) {
      if (closes[i] > high60) high60 = closes[i];
    }
    let high15 = close;
    for (let i = Math.max(0, n - 15); i < n; i++) {
      if (closes[i] > high15) high15 = closes[i];
    }
    let sma360 = 0;
    if (n >= 360) {
      let sum = 0;
      for (let i = n - 360; i < n; i++) sum += closes[i];
      sma360 = sum / 360;
    }

    const seq = state.seq;
    const inPosition = posQty > 0n;

    // --- exit core: slow hourly reversal (-0.60%) or 8% drawdown guard ---
    if (inPosition && phase !== 'flat' && (ret60 < RET60_EXIT || drawdown > DD_GUARD)) {
      pendingExit = true;
      return [
        { side: 'sell', symbol: SYMBOL, qty: posQty, max_slippage_bps: MAX_SLIP },
      ];
    }

    // --- ladder sleeve buy-back: -0.35% dip from the 15-bar high, never
    // more than +0.20% above the leg's own sell price ---
    if (phase === 'full' && seq < 1438) {
      for (let i = 0; i < 3; i++) {
        if (!legOpen[i]) continue;
        if (close <= high15 * (1 - SLEEVE_DIP15) && close <= legSellPrice[i] * (1 + SLEEVE_BUYBACK_CAP)) {
          const buyNotional = SLEEVE_USD <= state.cash ? SLEEVE_USD : state.cash;
          if (buyNotional >= MIN_NOTIONAL) {
            pendingLegBuy = i;
            return [
              {
                side: 'buy',
                symbol: SYMBOL,
                notional_quote_units: buyNotional,
                max_slippage_bps: MAX_SLIP,
              },
            ];
          }
        }
      }
    }

    // --- ladder sleeve sell: one $150 leg per rip level above last buy ---
    if (phase === 'full' && trendUp && lastBuyPrice !== null && seq < 1438 && seq - lastSleeveBar >= SLEEVE_COOLDOWN && posValue > SLEEVE_USD + 50_000_000n) {
      for (let i = 0; i < 3; i++) {
        if (legOpen[i]) continue;
        if (close < lastBuyPrice * (1 + SLEEVE_LEVELS[i])) continue;
        // Quantity worth ~$150 at the latest close:
        // value = qty * price / 10^7 (qty_scale 8 + price_scale 5 - quote_scale 6).
        const qty = (SLEEVE_USD * 10_000_000n) / closeRaw;
        if (qty > 0n && qty < posQty) {
          pendingLegSell = i;
          return [
            { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIP },
          ];
        }
      }
    }

    // --- core entry: 3 fast tranches on a confirmed uptrend ---
    if (phase !== 'full' && !pendingCore && trendUp && seq < NO_NEW_AFTER) {
      const dipTopUp =
        inPosition && close <= high60 * (1 - DIP_PCT);
      if (trancheCount < 3 || dipTopUp) {
        let notional: bigint;
        if (dipTopUp || trancheCount >= 2) {
          // Top up to full-long in one order (dip, or the 3rd tranche).
          notional = equity - posValue;
          topUpPending = dipTopUp || trancheCount >= 2;
        } else {
          notional = (equity * 33n) / 100n;
          topUpPending = false;
        }
        if (notional > state.cash) notional = state.cash;
        if (notional >= MIN_NOTIONAL) {
          pendingCore = true;
          phase = 'building';
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: MAX_SLIP,
            },
          ];
        }
      }
    }

    // --- fallback guardrail: one long if nothing traded by bar ~1300 ---
    if (
      !everTraded &&
      !pendingFallback &&
      seq >= FALLBACK_BAR &&
      seq < NO_NEW_AFTER &&
      n >= 360 &&
      close > sma360 &&
      state.cash >= MIN_NOTIONAL
    ) {
      pendingFallback = true;
      return [
        {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: state.cash,
          max_slippage_bps: MAX_SLIP,
        },
      ];
    }

    return [];
  },
});
