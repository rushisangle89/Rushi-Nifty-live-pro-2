
const express = require("express");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const MAIN_API_URL = (process.env.MAIN_API_URL || "").replace(/\/$/, "");

// -------------------- DAILY PERFORMANCE TRACKER --------------------

const DAILY_SIGNALS = [];
const MAX_DAILY_SIGNALS = 500;

const ACTIVE_SIGNAL_BY_INDEX = new Map();

let ACTIVE_DAY = null;

function getIndiaDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata"
  }).format(new Date());
}

function resetDailyTracker() {
  const today = getIndiaDate();

  if (ACTIVE_DAY !== today) {
    DAILY_SIGNALS.length = 0;
    ACTIVE_SIGNAL_BY_INDEX.clear();
    ACTIVE_DAY = today;
  }
}

function getDurationMinutes(start, end) {
  if (!start || !end) return null;

  const diff = new Date(end).getTime() -
               new Date(start).getTime();

  if (!Number.isFinite(diff) || diff < 0) return null;

  return Number((diff / 60000).toFixed(1));
}
function createSignalId(index, timestamp) {
  return `${index}_${new Date(timestamp).getTime()}`;
}
function createDailySignal(result) {
  const plan = result?.decision?.entryPlan;

  if (
    !plan ||
    !["BUY CE", "BUY PE"].includes(result?.decision?.signal)
  ) {
    return null;
  }

  const timestamp = result.timestamp || new Date().toISOString();

  return {
    id: createSignalId(result.index, timestamp),
    index: result.index,
    signal: result.decision.signal,
    timeframe: result.decision.selectedTimeframe,
    entry: Number(plan.entry),
    originalSL: Number(plan.stopLoss),
    activeSL: Number(plan.stopLoss),
    target1: Number(plan.targets.target1),
    target2: Number(plan.targets.target2),
    signalTime: timestamp,
    t1Hit: false,
    t2Hit: false,
    slHit: false,
    outcome: "ACTIVE",
    t1HitTime: null,
    t2HitTime: null,
    slHitTime: null,
    t1DurationMinutes: null,
    t2DurationMinutes: null,
    slDurationMinutes: null
  };
}
function registerDailySignal(result) {
  resetDailyTracker();

  const index = result?.index;
  if (!index) return null;

  const active = ACTIVE_SIGNAL_BY_INDEX.get(index);

  // एका Index वर एकच Active Signal
  if (active && active.outcome === "ACTIVE") {
    return active;
  }

  const signal = createDailySignal(result);
  if (!signal) return null;

  DAILY_SIGNALS.unshift(signal);

  if (DAILY_SIGNALS.length > MAX_DAILY_SIGNALS) {
    DAILY_SIGNALS.pop();
  }

  ACTIVE_SIGNAL_BY_INDEX.set(index, signal);

  return signal;
}

const HISTORY = [];
const MAX_HISTORY = 100;

const CONFIG = {
  maxCandleAgeMinutes: 3,
  minOptionVolume: 10000,
  minOptionOI: 5000,
  maxSpreadPercent: 12,
  maxOptionDistancePercent: 1.5
};

// -------------------- BASIC HELPERS --------------------

async function mainGet(path) {
  if (!MAIN_API_URL) {
    throw new Error("MAIN_API_URL missing in Render environment");
  }

  const response = await fetch(MAIN_API_URL + path, {
    headers: { Accept: "application/json" }
  });

  const raw = await response.text();
  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Main server returned invalid JSON");
  }

  if (!response.ok || data.status !== "success") {
    throw new Error(data.message || "Main API request failed");
  }

  return data;
}

function number(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function isMarketOpen() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).formatToParts(now);

  const get = key => parts.find(p => p.type === key)?.value;
  const day = get("weekday");
  const minutes = Number(get("hour")) * 60 + Number(get("minute"));

  return (
    ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(day) &&
    minutes >= 555 &&
    minutes <= 930
  );
}

function candleAgeMinutes(candle) {
  const time = new Date(candle?.time).getTime();
  if (!Number.isFinite(time)) return Infinity;
  return (Date.now() - time) / 60000;
}

function validCandle(c) {
  return (
    Number.isFinite(Number(c?.open)) &&
    Number.isFinite(Number(c?.high)) &&
    Number.isFinite(Number(c?.low)) &&
    Number.isFinite(Number(c?.close))
  );
}

// -------------------- CANDLE DATA --------------------

function getSourceCandles(analysis, timeframe) {
  const possible = [
    analysis?.[timeframe + "Candles"],
    analysis?.candles?.[timeframe],
    analysis?.timeframes?.[timeframe]?.candles
  ];

  for (const list of possible) {
    if (Array.isArray(list) && list.length) {
      return list.filter(validCandle);
    }
  }

  return [];
}

function aggregateCandles(candles, minutes) {
  if (!Array.isArray(candles) || !candles.length) return [];

  const sorted = candles
    .filter(validCandle)
    .slice()
    .sort((a, b) => new Date(a.time) - new Date(b.time));

  const groups = new Map();

  for (const c of sorted) {
    const timestamp = new Date(c.time).getTime();
    if (!Number.isFinite(timestamp)) continue;

    const bucket = Math.floor(timestamp / (minutes * 60000));
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(c);
  }

  return Array.from(groups.values()).map(group => ({
    time: group[0].time,
    open: number(group[0].open),
    high: Math.max(...group.map(c => number(c.high))),
    low: Math.min(...group.map(c => number(c.low))),
    close: number(group[group.length - 1].close),
    volume: group.reduce((s, c) => s + number(c.volume), 0)
  }));
}

function getTimeframeCandles(analysis, timeframe) {
  const direct = getSourceCandles(analysis, timeframe);
  if (direct.length) {
    return { candles: direct, source: "MAIN_API" };
  }

  const oneMinute = analysis?.lastHour?.candles || [];

  if (timeframe === "1m") {
    return {
      candles: oneMinute.filter(validCandle),
      source: "LAST_HOUR"
    };
  }

  const minutes = timeframe === "5m" ? 5 : 15;

  return {
    candles: aggregateCandles(oneMinute, minutes),
    source: "AGGREGATED_1M"
  };
}


// -------------------- ADVANCED SMC V4: ORDER BLOCK --------------------

function findOrderBlock(candles, timeframe, ltp) {
  if (!Array.isArray(candles) || candles.length < 20) {
    return {
      status: "INSUFFICIENT_DATA",
      timeframe,
      message: "Advanced OB साठी किमान 20 candles आवश्यक आहेत."
    };
  }

  const data = candles.filter(validCandle);
  if (data.length < 20) {
    return { status: "INSUFFICIENT_DATA", timeframe };
  }

  const candidates = [];
  const start = Math.max(5, data.length - 150);

  for (let i = start; i < data.length - 1; i++) {
    const impulse = data[i];
    const previous = data[i - 1];

    const open = number(impulse.open);
    const close = number(impulse.close);
    const high = number(impulse.high);
    const low = number(impulse.low);
    const body = Math.abs(close - open);

    const recent = data.slice(Math.max(0, i - 10), i);
    const averageBody = recent.reduce(
      (sum, c) => sum + Math.abs(number(c.close) - number(c.open)), 0
    ) / Math.max(recent.length, 1);

    if (!averageBody || body < averageBody * 1.5) continue;

    const structure = data.slice(Math.max(0, i - 5), i);

    const previousHigh = Math.max(...structure.map(c => number(c.high)));
    const previousLow = Math.min(...structure.map(c => number(c.low)));

    const bullishBreak = close > open && close > previousHigh;
    const bearishBreak = close < open && close < previousLow;

    if (!bullishBreak && !bearishBreak) continue;

    const bullishOB =
      bullishBreak &&
      number(previous.close) < number(previous.open);

    const bearishOB =
      bearishBreak &&
      number(previous.close) > number(previous.open);

    if (!bullishOB && !bearishOB) continue;

    const obHigh = number(previous.high);
    const obLow = number(previous.low);

    if (obHigh <= obLow) continue;

    const laterCandles = data.slice(i + 1);

    const subsequentRetest = laterCandles.some(c =>
      number(c.low) <= obHigh &&
      number(c.high) >= obLow
    );

    const fullyInvalidated = laterCandles.some(c =>
      bullishOB
        ? number(c.close) < obLow
        : number(c.close) > obHigh
    );

    const price = number(ltp);
    const priceInsideZone =
      price > 0 && price >= obLow && price <= obHigh;

    const status = fullyInvalidated
      ? "INVALIDATED"
      : subsequentRetest || priceInsideZone
        ? "MITIGATED"
        : "FRESH";

    const impulseRange = high - low;
    const bodyStrength = impulseRange > 0
      ? Number((body / impulseRange).toFixed(2))
      : 0;

    candidates.push({
      type: bullishOB ? "BULLISH" : "BEARISH",
      high: obHigh,
      low: obLow,
      formedAt: previous.time,
      impulseAt: impulse.time,
      impulseIndex: i,
      status,
      retested: subsequentRetest,
      priceInsideZone,
      bodyStrength,
      structureBreak: bullishOB ? "BULLISH_BOS" : "BEARISH_BOS"
    });
  }

  const validCandidates = candidates.filter(
    ob => ob.status !== "INVALIDATED"
  );

  if (!validCandidates.length) {
    return {
      status: "NOT_FOUND",
      timeframe,
      candidatesFound: candidates.length
    };
  }

  const ob = validCandidates[validCandidates.length - 1];

  return {
    status: ob.status,
    type: ob.type,
    timeframe,
    zone: {
      high: ob.high,
      low: ob.low
    },
    formedAt: ob.formedAt,
    impulseAt: ob.impulseAt,
    retested: ob.retested,
    priceInsideZone: ob.priceInsideZone,
    bodyStrength: ob.bodyStrength,
    structureBreak: ob.structureBreak,
    candidatesFound: candidates.length,
    method: "ADVANCED_OHLC_PRICE_ACTION",
    volumeConfirmed: false
  };
}

function getAllOrderBlocks(analysis, ltp) {
  const result = {};

  for (const tf of ["1m", "5m", "15m"]) {
    const data = getTimeframeCandles(analysis, tf);

    result[tf] = {
      source: data.source,
      candlesAvailable: data.candles.length,
      orderBlock: findOrderBlock(data.candles, tf, ltp)
    };
  }

  return result;
}

// -------------------- SMC: FVG --------------------


function findFVG(candles, timeframe) {
  if (!Array.isArray(candles) || candles.length < 3) {
    return {
      status: "INSUFFICIENT_DATA",
      timeframe,
      latest: null,
      count: 0
    };
  }

  const data = candles.filter(validCandle);
  const found = [];

  for (let i = 2; i < data.length; i++) {
    const first = data[i - 2];
    const third = data[i];

    let gap = null;

    // Bullish FVG
    if (number(third.low) > number(first.high)) {
      gap = {
        type: "BULLISH",
        zone: {
          high: number(third.low),
          low: number(first.high)
        },
        formedAt: third.time
      };
    }

    // Bearish FVG
    if (number(third.high) < number(first.low)) {
      gap = {
        type: "BEARISH",
        zone: {
          high: number(first.low),
          low: number(third.high)
        },
        formedAt: third.time
      };
    }

    if (!gap) continue;

    let mitigated = false;
    let invalidated = false;
    let mitigatedAt = null;
    let invalidatedAt = null;

    // Check candles after FVG formation
    for (let j = i + 1; j < data.length; j++) {
      const candle = data[j];

      const candleHigh = number(candle.high);
      const candleLow = number(candle.low);
      const candleClose = number(candle.close);

      if (gap.type === "BULLISH") {

        // Close below lower boundary
        if (candleClose < gap.zone.low) {
          invalidated = true;
          invalidatedAt = candle.time;
          break;
        }

        // Price enters FVG zone
        if (
          candleLow <= gap.zone.high &&
          candleHigh >= gap.zone.low
        ) {
          mitigated = true;

          if (!mitigatedAt) {
            mitigatedAt = candle.time;
          }
        }

      } else {

        // Close above upper boundary
        if (candleClose > gap.zone.high) {
          invalidated = true;
          invalidatedAt = candle.time;
          break;
        }

        // Price enters FVG zone
        if (
          candleHigh >= gap.zone.low &&
          candleLow <= gap.zone.high
        ) {
          mitigated = true;

          if (!mitigatedAt) {
            mitigatedAt = candle.time;
          }
        }
      }
    }

    gap.status = invalidated
      ? "INVALIDATED"
      : mitigated
        ? "MITIGATED"
        : "FRESH";

    gap.mitigated = mitigated;
    gap.invalidated = invalidated;
    gap.mitigatedAt = mitigatedAt;
    gap.invalidatedAt = invalidatedAt;

    found.push(gap);
  }

  const active = found.filter(
    gap => gap.status !== "INVALIDATED"
  );

  const latest = active.length
    ? active[active.length - 1]
    : null;

  return {
    status: latest
      ? "FOUND"
      : found.length
        ? "ALL_INVALIDATED"
        : "NOT_FOUND",

    timeframe,
    latest,
    count: found.length,
    activeCount: active.length,
    invalidatedCount: found.filter(
      gap => gap.status === "INVALIDATED"
    ).length
  };
}

    
// -------------------- SMC: LIQUIDITY SWEEP --------------------

function findLiquiditySweep(candles, timeframe) {
  if (!Array.isArray(candles) || candles.length < 6) {
    return { status: "INSUFFICIENT_DATA", timeframe };
  }

  const recent = candles.slice(-6);
  const last = recent[recent.length - 1];
  const previous = recent.slice(0, -1);

  const previousHigh = Math.max(...previous.map(c => number(c.high)));
  const previousLow = Math.min(...previous.map(c => number(c.low)));

  if (
    number(last.high) > previousHigh &&
    number(last.close) < previousHigh
  ) {
    return {
      status: "SWEEP_DETECTED",
      type: "BUY_SIDE_LIQUIDITY",
      level: previousHigh,
      timeframe
    };
  }

  if (
    number(last.low) < previousLow &&
    number(last.close) > previousLow
  ) {
    return {
      status: "SWEEP_DETECTED",
      type: "SELL_SIDE_LIQUIDITY",
      level: previousLow,
      timeframe
    };
  }

  return { status: "NOT_DETECTED", timeframe };
}

// -------------------- OPTION CHAIN --------------------

function findOptionRows(root) {
  const visited = new Set();

  function scan(value, depth) {
    if (!value || typeof value !== "object" || depth > 6) return null;
    if (visited.has(value)) return null;
    visited.add(value);

    if (Array.isArray(value)) {
      if (
        value.length &&
        value.some(row =>
          row &&
          typeof row === "object" &&
          row.strike !== undefined &&
          (row.call || row.put)
        )
      ) {
        return value;
      }

      for (const item of value) {
        const result = scan(item, depth + 1);
        if (result) return result;
      }

      return null;
    }

    for (const key of Object.keys(value)) {
      const result = scan(value[key], depth + 1);
      if (result) return result;
    }

    return null;
  }

  return scan(root, 0) || [];
}

function selectOption(chain, direction, spot) {
  const rows = findOptionRows(chain);
  const side = direction === "BULLISH" ? "call" : "put";

  const candidates = [];

  for (const row of rows) {
    const option = row?.[side];
    if (!option) continue;

    const strike = number(row.strike);
    const ltp = number(option.ltp);
    const bid = number(option.bidPrice);
    const ask = number(option.askPrice);
    const volume = number(option.volume);
    const oi = number(option.oi);
    const bidQty = number(option.bidQty);
    const askQty = number(option.askQty);

    if (
      !strike || !ltp || bid <= 0 || ask <= bid ||
      volume < CONFIG.minOptionVolume ||
      oi < CONFIG.minOptionOI ||
      bidQty <= 0 || askQty <= 0
    ) continue;

    const spreadPercent = ((ask - bid) / ask) * 100;
    const distancePercent = Math.abs(strike - spot) / spot * 100;

    if (spreadPercent > CONFIG.maxSpreadPercent) continue;
    if (distancePercent > CONFIG.maxOptionDistancePercent) continue;

    candidates.push({
      strike,
      optionType: side.toUpperCase(),
      ltp,
      bid,
      ask,
      volume,
      oi,
      spreadPercent: Number(spreadPercent.toFixed(2)),
      distancePercent: Number(distancePercent.toFixed(2))
    });
  }

  candidates.sort((a, b) =>
    (a.spreadPercent + a.distancePercent) -
    (b.spreadPercent + b.distancePercent)
  );

  return candidates[0] || null;
}


function detectEarlyMomentum(candles, atr) {
  const data = (candles || []).filter(validCandle);

  if (data.length < 7) {
    return {
      bullish: false,
      bearish: false,
      breakout: false,
      strength: 0,
      reason: "Insufficient 1m candles"
    };
  }

  const last = data[data.length - 1];
  const previous = data.slice(-7, -1);

  const previousHigh = Math.max(
    ...previous.map(c => number(c.high))
  );

  const previousLow = Math.min(
    ...previous.map(c => number(c.low))
  );

  const open = number(last.open);
  const close = number(last.close);
  const high = number(last.high);
  const low = number(last.low);

  const range = high - low;
  const body = Math.abs(close - open);

  if (range <= 0) {
    return {
      bullish: false,
      bearish: false,
      breakout: false,
      strength: 0,
      reason: "Invalid candle range"
    };
  }

  const bodyRatio = body / range;

  const recentThree = data.slice(-3);

  const bearishCloses = recentThree.filter(
    c => number(c.close) < number(c.open)
  ).length;

  const bullishCloses = recentThree.filter(
    c => number(c.close) > number(c.open)
  ).length;

  const atrValue = number(atr);
  const minimumBody = atrValue > 0
    ? atrValue * 0.20
    : 0;

  const bearishBreakout =
    close < previousLow &&
    close < open &&
    bodyRatio >= 0.45 &&
    body >= minimumBody;

  const bullishBreakout =
    close > previousHigh &&
    close > open &&
    bodyRatio >= 0.45 &&
    body >= minimumBody;

  const bearishContinuation =
    close < open &&
    bodyRatio >= 0.60 &&
    bearishCloses >= 2 &&
    body >= minimumBody;

  const bullishContinuation =
    close > open &&
    bodyRatio >= 0.60 &&
    bullishCloses >= 2 &&
    body >= minimumBody;

  const bearish = bearishBreakout || bearishContinuation;
  const bullish = bullishBreakout || bullishContinuation;

  return {
    bullish,
    bearish,
    breakout: bullishBreakout || bearishBreakout,
    strength: Number(bodyRatio.toFixed(2)),
    previousHigh,
    previousLow,
    candleClose: close,
    reason: bearishBreakout
      ? "Bearish 1m breakdown"
      : bullishBreakout
        ? "Bullish 1m breakout"
        : bearish
          ? "Bearish momentum"
          : bullish
            ? "Bullish momentum"
            : "No strong momentum"
  };
}


// -------------------- MARKET ANALYSIS --------------------

function expiryCheck(expiry) {
  if (!expiry) return { valid: false, reason: "Expiry unavailable" };

  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata"
  }).format(new Date());

  if (expiry < today) {
    return { valid: false, reason: "Expiry date has passed" };
  }

  if (expiry === today && !isMarketOpen()) {
    return { valid: false, reason: "Expiry day market session is closed" };
  }

  return { valid: true, reason: "Expiry valid by date check" };
}

function calculateScore(analysis) {
  const trends = analysis.trends || {};
  const indicators = analysis.indicators || {};
  const structure = analysis.marketStructure || {};
  const oi = analysis.oiBuildup || {};

  let bull = 0;
  let bear = 0;
  const reasons = [];

  for (const tf of ["1m", "5m", "15m"]) {
    if (trends[tf] === "BULLISH") bull += tf === "15m" ? 25 : 15;
    if (trends[tf] === "BEARISH") bear += tf === "15m" ? 25 : 15;
  }

  if (number(indicators.ema20) > number(indicators.ema50)) bull += 10;
  if (number(indicators.ema20) < number(indicators.ema50)) bear += 10;

  if (structure.bos === "BULLISH BOS") bull += 10;
  if (structure.bos === "BEARISH BOS") bear += 10;

  if (oi.CE === "SHORT COVERING") bull += 5;
  if (oi.CE === "LONG BUILDUP") bull += 5;
  if (oi.PE === "SHORT BUILDUP") bull += 5;
  if (oi.PE === "LONG UNWINDING") bull += 5;

  if (oi.PE === "SHORT COVERING") bear += 5;
  if (oi.PE === "LONG BUILDUP") bear += 5;
  if (oi.CE === "SHORT BUILDUP") bear += 5;
  if (oi.CE === "LONG UNWINDING") bear += 5;

  const rsi = number(indicators.rsi);

  if (rsi >= 70) {
    bull -= 10;
    reasons.push("RSI overbought");
  } else if (rsi <= 30) {
    bear -= 10;
    reasons.push("RSI oversold");
  }

  return {
    bull: Math.max(0, bull),
    bear: Math.max(0, bear),
    reasons
  };
}


function analyzeMarket(analysis, chain, index) {
  const spot = number(analysis.ltp);
  const trends = analysis.trends || {};
  const indicators = analysis.indicators || {};
  const structure = analysis.marketStructure || {};

  const orderBlocks = getAllOrderBlocks(analysis, spot);
  const smc = {};
  const confluence = {
    bullish: 0,
    bearish: 0,
    bullishReasons: [],
    bearishReasons: [],
    timeframe: {}
  };

  for (const tf of ["1m", "5m", "15m"]) {
    const data = getTimeframeCandles(analysis, tf);
    const fvg = findFVG(data.candles, tf);
    const liquiditySweep = findLiquiditySweep(data.candles, tf);
    const ob = orderBlocks[tf].orderBlock;

    smc[tf] = { fvg, liquiditySweep };

    let bull = 0;
    let bear = 0;

    if (ob.status === "FRESH" || ob.status === "MITIGATED") {
      if (ob.type === "BULLISH") bull += 2;
      if (ob.type === "BEARISH") bear += 2;
    }

    if (fvg.latest) {
      if (fvg.latest.type === "BULLISH") bull += 1;
      if (fvg.latest.type === "BEARISH") bear += 1;
    }

    if (liquiditySweep.status === "SWEEP_DETECTED") {
      if (liquiditySweep.type === "SELL_SIDE_LIQUIDITY") bull += 2;
      if (liquiditySweep.type === "BUY_SIDE_LIQUIDITY") bear += 2;
    }

    if (trends[tf] === "BULLISH") bull += 1;
    if (trends[tf] === "BEARISH") bear += 1;

    confluence.timeframe[tf] = { bullish: bull, bearish: bear };
    confluence.bullish += bull;
    confluence.bearish += bear;
  }

  if (structure.bos === "BULLISH BOS") {
    confluence.bullish += 2;
    confluence.bullishReasons.push("Bullish BOS");
  }

  if (structure.bos === "BEARISH BOS") {
    confluence.bearish += 2;
    confluence.bearishReasons.push("Bearish BOS");
  }

  if (structure.choch === "BULLISH CHoCH") {
    confluence.bullish += 2;
    confluence.bullishReasons.push("Bullish CHoCH");
  }

  if (structure.choch === "BEARISH CHoCH") {
    confluence.bearish += 2;
    confluence.bearishReasons.push("Bearish CHoCH");
  }

  const score = calculateScore(analysis);

  
const oneMinuteData = getTimeframeCandles(analysis, "1m");

const momentum = detectEarlyMomentum(
  oneMinuteData.candles,
  indicators.atr
);

const t1 = trends["1m"];
const t5 = trends["5m"];
const t15 = trends["15m"];

// 15m opposite trend असताना stronger confirmation आवश्यक.
const bearishReversalConfirmed =
  momentum.bearish &&
  momentum.breakout &&
  (
    structure.bos === "BEARISH BOS" ||
    structure.choch === "BEARISH CHoCH" ||
    t5 === "BEARISH"
  );

const bullishReversalConfirmed =
  momentum.bullish &&
  momentum.breakout &&
  (
    structure.bos === "BULLISH BOS" ||
    structure.choch === "BULLISH CHoCH" ||
    t5 === "BULLISH"
  );

const alignedBear =
  t1 === "BEARISH" &&
  (
    t5 === "BEARISH" ||
    (t5 === "SIDEWAYS" && momentum.bearish)
  ) &&
  (
    t15 !== "BULLISH" ||
    bearishReversalConfirmed
  );

const alignedBull =
  t1 === "BULLISH" &&
  (
    t5 === "BULLISH" ||
    (t5 === "SIDEWAYS" && momentum.bullish)
  ) &&
  (
    t15 !== "BEARISH" ||
    bullishReversalConfirmed
  );


  const latestCandle = analysis.currentCandle ||
    analysis.lastHour?.candles?.slice(-1)[0];

  const freshCandle = Boolean(
    latestCandle &&
    candleAgeMinutes(latestCandle) >= 0 &&
    candleAgeMinutes(latestCandle) <= CONFIG.maxCandleAgeMinutes
  );

  const expiry = expiryCheck(chain.expiry);
  const marketOpen = isMarketOpen();

  let direction = "NEUTRAL";
  let signal = "WAIT";
  let selectedOption = null;

  if (alignedBull && confluence.bullish > confluence.bearish) {
    direction = "BULLISH";
  } else if (alignedBear && confluence.bearish > confluence.bullish) {
    direction = "BEARISH";
  }

  if (direction !== "NEUTRAL") {
    selectedOption = selectOption(chain, direction, spot);
  }

  
const rsi = number(indicators.rsi);

const rsiAllowed = direction === "BULLISH"
  ? rsi < 75
  : direction === "BEARISH"
    ? rsi > 25
    : false;

// Find directional SMC Order Block
let selectedOB = null;
let selectedFVG = null;
let selectedTF = null;

const expectedType = direction === "BULLISH"
  ? "BULLISH"
  : direction === "BEARISH"
    ? "BEARISH"
    : null;

if (expectedType) {
  for (const tf of ["5m", "15m", "1m"]) {
    const ob = orderBlocks[tf]?.orderBlock;
    const fvg = smc[tf]?.fvg?.latest;

    if (
      ob &&
      ["FRESH", "MITIGATED"].includes(ob.status) &&
      ob.type === expectedType &&
      ob.zone
    ) {
      selectedOB = ob;
      selectedTF = tf;

      if (
        fvg &&
        fvg.type === expectedType &&
        fvg.status !== "INVALIDATED"
      ) {
        selectedFVG = fvg;
      }

      break;
    }
  }
}

// Build entry zone from OB and overlapping FVG

let entryZone = null;

if (selectedOB) {
  let zoneHigh = number(selectedOB.zone.high);
  let zoneLow = number(selectedOB.zone.low);
  let zoneSource = "ORDER_BLOCK";

  if (selectedFVG) {
    const overlapHigh = Math.min(
      zoneHigh,
      number(selectedFVG.zone.high)
    );

    const overlapLow = Math.max(
      zoneLow,
      number(selectedFVG.zone.low)
    );

    if (overlapHigh > overlapLow) {
      zoneHigh = overlapHigh;
      zoneLow = overlapLow;
      zoneSource = "OB_FVG_OVERLAP";
    }
  }

  if (zoneHigh > zoneLow) {
    entryZone = {
      timeframe: selectedTF,
      type: expectedType,
      high: zoneHigh,
      low: zoneLow,
      source: zoneSource
    };
  }
}

const priceInEntryZone = Boolean(
  entryZone &&
  spot >= entryZone.low &&
  spot <= entryZone.high
);

// Breakout entry is allowed only with momentum confirmation.
const breakoutEntry =
  !priceInEntryZone &&
  (
    (direction === "BEARISH" && momentum.bearish &&
      momentum.breakout) ||
    (direction === "BULLISH" && momentum.bullish &&
      momentum.breakout)
  );

let entryPlan = null;

const atr = number(indicators.atr);

if (priceInEntryZone && entryZone) {
  const buffer = Math.max(atr * 0.2, 1);
  const entry = spot;

  const stopLoss = direction === "BULLISH"
    ? entryZone.low - buffer
    : entryZone.high + buffer;

  const risk = Math.abs(entry - stopLoss);

  if (risk > 0) {
    entryPlan = {
      unit: "INDEX_POINTS",
      entry,
      entryZone,
      stopLoss,
      targets: {
        target1: direction === "BULLISH"
          ? entry + risk
          : entry - risk,
        target2: direction === "BULLISH"
          ? entry + risk * 2
          : entry - risk * 2,
        target3: direction === "BULLISH"
          ? entry + risk * 3
          : entry - risk * 3
      },
      riskReward: "1:1, 1:2, 1:3",
      method: "SMC_ZONE_AND_ATR_BUFFER"
    };
  }
} else if (breakoutEntry && atr > 0) {
  const entry = spot;
  const risk = Math.max(atr * 1.2, 1);

  const stopLoss = direction === "BULLISH"
    ? entry - risk
    : entry + risk;

  entryPlan = {
    unit: "INDEX_POINTS",
    entry,
    entryZone: null,
    stopLoss,
    targets: {
      target1: direction === "BULLISH"
        ? entry + risk
        : entry - risk,
      target2: direction === "BULLISH"
        ? entry + risk * 2
        : entry - risk * 2,
      target3: direction === "BULLISH"
        ? entry + risk * 3
        : entry - risk * 3
    },
    riskReward: "1:1, 1:2, 1:3",
    method: "CONFIRMED_BREAKOUT_ATR"
  };
}

// Calculate index-point entry, SL and targets
let entryPlan = null;

if (priceInEntryZone && entryZone) {
  const atr = number(indicators.atr);
  const buffer = Math.max(atr * 0.2, 1);
  const entry = spot;

  const stopLoss = direction === "BULLISH"
    ? entryZone.low - buffer
    : entryZone.high + buffer;

  const risk = Math.abs(entry - stopLoss);

  if (risk > 0) {
    entryPlan = {
      unit: "INDEX_POINTS",
      entry,
      entryZone,
      stopLoss,
      targets: {
        target1: direction === "BULLISH"
          ? entry + risk
          : entry - risk,
        target2: direction === "BULLISH"
          ? entry + risk * 2
          : entry - risk * 2,
        target3: direction === "BULLISH"
          ? entry + risk * 3
          : entry - risk * 3
      },
      riskReward: "1:1, 1:2, 1:3",
      method: "SMC_ZONE_AND_ATR_BUFFER"
    };
  }
}

const ready =
  marketOpen &&
  freshCandle &&
  expiry.valid &&
  rsiAllowed &&
  selectedOption !== null &&
  entryPlan !== null;

if (ready && direction === "BULLISH") {
  signal = "BUY CE";
}

if (ready && direction === "BEARISH") {
  signal = "BUY PE";
}


  const total = score.bull + score.bear;
  const scorePercent = total
    ? Math.round(Math.max(score.bull, score.bear) / total * 100)
    : 0;

  const confluenceTotal = confluence.bullish + confluence.bearish;
  const confluencePercent = confluenceTotal
    ? Math.round(
        Math.max(confluence.bullish, confluence.bearish) /
        confluenceTotal * 100
      )
    : 0;

  const result = {
    status: "success",
    engine: "RUSHI NIFTY PRO MAX V5 SMC ENTRY",
    index,
    timestamp: new Date().toISOString(),
    marketOpen,
    spot,
    trends,
    indicators,
    marketStructure: structure,
    oiBuildup: analysis.oiBuildup || {},
    optionChainSummary: {
      expiry: chain.expiry,
      pcr: chain.pcr ?? null,
      maxPain: chain.maxPain ?? null
    },
    smc: {
      orderBlocks,
      priceAction: smc,
      confluence: {
        bullish: confluence.bullish,
        bearish: confluence.bearish,
        strength: confluencePercent,
        timeframe: confluence.timeframe,
        bullishReasons: confluence.bullishReasons,
        bearishReasons: confluence.bearishReasons
      }
    },
    score: {
      bullish: score.bull,
      bearish: score.bear,
      directionalStrength: scorePercent,
      notWinProbability: true
    },
    
decision: {
  direction,
  signal,
  selectedOption,
  entryPlan,
  entryZone,
  priceInEntryZone,
  selectedTimeframe: selectedTF,
  reason: signal === "WAIT"
    ? "Entry zone किंवा आवश्यक market validation पूर्ण नाही."
    : "SMC Entry Zone and validation filters passed."
},

   validation: {
  allTimeframesAligned: alignedBull || alignedBear,
  freshCandle,
  candleAgeMinutes: latestCandle
    ? Number(candleAgeMinutes(latestCandle).toFixed(2))
    : null,
  expiry,
  rsiAllowed,
  optionQuoteValid: Boolean(selectedOption),
  marketOpen,

  momentum: {
    bullish: momentum.bullish,
    bearish: momentum.bearish,
    breakout: momentum.breakout,
    strength: momentum.strength,
    reason: momentum.reason
  },

  entryMethod: entryPlan?.method || "NO_ENTRY",
  priceInEntryZone,
  breakoutEntry
},
    warnings: [
      "Confluence is a rule-based technical score, not a win probability.",
      "OB, FVG and liquidity sweep are OHLC price-action estimates.",
      "Volume confirmation is unavailable when candle volume is zero.",
      "Signals are for manual review; no automatic orders are placed."
    ]
  };

  HISTORY.unshift(result);
  if (HISTORY.length > MAX_HISTORY) HISTORY.pop();

  return result;
}

// -------------------- API ROUTES --------------------

app.get("/", (req, res) => {
  res.json({
    status: "success",
    name: "RUSHI NIFTY PRO MAX V3.1",
    features: [
      "Multi-timeframe analysis",
      "SMC Order Blocks",
      "Fresh and Mitigated OB",
      "OB Retest",
      "Fair Value Gaps",
      "Liquidity Sweeps",
      "BOS and CHoCH",
      "PCR and Max Pain",
      "Options quote filters",
      "Manual trading signals"
    ]
  });
});

app.get("/api/ai/health", (req, res) => {
  res.json({
    status: "success",
    service: "RUSHI NIFTY PRO MAX V3.1",
    mainApiConfigured: Boolean(MAIN_API_URL),
    marketOpen: isMarketOpen(),
    historyCount: HISTORY.length
  });
});

app.get("/api/ai/analyze", async (req, res) => {
  try {
    const index = String(req.query.index || "nifty").toLowerCase();

    if (!["nifty", "banknifty", "sensex"].includes(index)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid index. Use nifty, banknifty or sensex."
      });
    }

    const [analysis, chain] = await Promise.all([
      mainGet("/api/analysis?index=" + index),
      mainGet("/api/option-chain?index=" + index)
    ]);

    res.json(analyzeMarket(analysis, chain, index));
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/ai/history", (req, res) => {
  res.json({
    status: "success",
    count: HISTORY.length,
    history: HISTORY
  });
});

app.post("/api/ai/refresh", async (req, res) => {
  try {
    const index = String(req.body?.index || "nifty").toLowerCase();

    if (!["nifty", "banknifty", "sensex"].includes(index)) {
      return res.status(400).json({
        status: "error",
        message: "Invalid index"
      });
    }

    const [analysis, chain] = await Promise.all([
      mainGet("/api/analysis?index=" + index),
      mainGet("/api/option-chain?index=" + index)
    ]);

    res.json(analyzeMarket(analysis, chain, index));
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.listen(PORT, () => {
  console.log("RUSHI NIFTY PRO MAX V3.1 running on port " + PORT);
});
