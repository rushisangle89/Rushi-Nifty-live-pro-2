
const express = require("express");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const MAIN_API_URL = (process.env.MAIN_API_URL || "").replace(/\/$/, "");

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

  const start = Math.max(1, candles.length - 30);
  const candidates = [];

  for (let i = start; i < candles.length - 1; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    const body = Math.abs(number(current.close) - number(current.open));

    const recentBodies = candles
      .slice(Math.max(0, i - 5), i)
      .map(c => Math.abs(number(c.close) - number(c.open)));

    const averageBody = recentBodies.reduce((a, b) => a + b, 0) /
      Math.max(recentBodies.length, 1);

    if (!averageBody || body < averageBody * 1.5) continue;

    const previousHigh = Math.max(
      ...candles.slice(Math.max(0, i - 5), i).map(c => number(c.high))
    );

    const previousLow = Math.min(
      ...candles.slice(Math.max(0, i - 5), i).map(c => number(c.low))
    );

    // Bullish OB: last bearish candle before bullish displacement
    if (
      number(current.close) > number(current.open) &&
      number(current.close) > previousHigh &&
      number(previous.close) < number(previous.open)
    ) {
      candidates.push({
        type: "BULLISH",
        high: number(previous.high),
        low: number(previous.low),
        formedAt: previous.time,
        impulseAt: current.time,
        impulseIndex: i
      });
    }

    // Bearish OB: last bullish candle before bearish displacement
    if (
      number(current.close) < number(current.open) &&
      number(current.close) < previousLow &&
      number(previous.close) > number(previous.open)
    ) {
      candidates.push({
        type: "BEARISH",
        high: number(previous.high),
        low: number(previous.low),
        formedAt: previous.time,
        impulseAt: current.time,
        impulseIndex: i
      });
    }
  }

  if (!candidates.length) {
    return { status: "NOT_FOUND", timeframe };
  }

  const ob = candidates[candidates.length - 1];

  const laterCandles = candles.slice(ob.impulseIndex + 1);

  const retested = laterCandles.some(c =>
    number(c.low) <= ob.high && number(c.high) >= ob.low
  );

  const priceInsideZone = number(ltp) <= ob.high &&
    number(ltp) >= ob.low;

  return {
    status: retested || priceInsideZone ? "MITIGATED" : "FRESH",
    type: ob.type,
    timeframe,
    zone: {
      high: ob.high,
      low: ob.low
    },
    formedAt: ob.formedAt,
    impulseAt: ob.impulseAt,
    retested,
    priceInsideZone,
    method: "OHLC_PRICE_ACTION",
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
    return { status: "INSUFFICIENT_DATA", timeframe };
  }

  const found = [];

  for (let i = 2; i < candles.length; i++) {
    const first = candles[i - 2];
    const third = candles[i];

    if (number(third.low) > number(first.high)) {
      found.push({
        type: "BULLISH",
        zone: {
          high: number(third.low),
          low: number(first.high)
        },
        formedAt: third.time
      });
    }

    if (number(third.high) < number(first.low)) {
      found.push({
        type: "BEARISH",
        zone: {
          high: number(first.low),
          low: number(third.high)
        },
        formedAt: third.time
      });
    }
  }

  return {
    status: found.length ? "FOUND" : "NOT_FOUND",
    timeframe,
    latest: found.length ? found[found.length - 1] : null,
    count: found.length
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

  const orderBlocks = getAllOrderBlocks(analysis, spot);

  const smc = {};

  for (const tf of ["1m", "5m", "15m"]) {
    const data = getTimeframeCandles(analysis, tf);

    smc[tf] = {
      fvg: findFVG(data.candles, tf),
      liquiditySweep: findLiquiditySweep(data.candles, tf)
    };
  }

  const score = calculateScore(analysis);

  const alignedBull =
    trends["1m"] === "BULLISH" &&
    trends["5m"] === "BULLISH" &&
    trends["15m"] === "BULLISH";

  const alignedBear =
    trends["1m"] === "BEARISH" &&
    trends["5m"] === "BEARISH" &&
    trends["15m"] === "BEARISH";

  const latestCandle = analysis.currentCandle ||
    analysis.lastHour?.candles?.slice(-1)[0];

  const freshCandle = latestCandle &&
    candleAgeMinutes(latestCandle) <= CONFIG.maxCandleAgeMinutes;

  const expiry = expiryCheck(chain.expiry);
  const marketOpen = isMarketOpen();

  let signal = "WAIT";
  let direction = "NEUTRAL";
  let selectedOption = null;

  if (alignedBull) {
    direction = "BULLISH";
    selectedOption = selectOption(chain, direction, spot);
  } else if (alignedBear) {
    direction = "BEARISH";
    selectedOption = selectOption(chain, direction, spot);
  }

  const rsi = number(indicators.rsi);
  const rsiAllowed = direction === "BULLISH"
    ? rsi < 75
    : direction === "BEARISH"
      ? rsi > 25
      : false;

  const ready =
    marketOpen &&
    freshCandle &&
    expiry.valid &&
    rsiAllowed &&
    selectedOption !== null;

  if (ready && direction === "BULLISH") signal = "BUY CE";
  if (ready && direction === "BEARISH") signal = "BUY PE";

  const total = score.bull + score.bear;
  const scorePercent = total
    ? Math.round(Math.max(score.bull, score.bear) / total * 100)
    : 0;

  const result = {
    status: "success",
    engine: "RUSHI NIFTY PRO MAX V3.1",
    index,
    timestamp: new Date().toISOString(),
    marketOpen,
    spot,
    trends,
    indicators,
    marketStructure: analysis.marketStructure || {},
    oiBuildup: analysis.oiBuildup || {},
    optionChainSummary: {
      expiry: chain.expiry,
      pcr: chain.pcr ?? null,
      maxPain: chain.maxPain ?? null
    },
    smc: {
      orderBlocks,
      priceAction: smc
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
      reason: signal === "WAIT"
        ? "Market, timeframe, expiry, candle freshness किंवा option quote filters पूर्ण नाहीत."
        : "Three timeframes aligned and validation filters passed."
    },
    validation: {
      allTimeframesAligned: alignedBull || alignedBear,
      freshCandle: Boolean(freshCandle),
      candleAgeMinutes: latestCandle
        ? Number(candleAgeMinutes(latestCandle).toFixed(2))
        : null,
      expiry,
      rsiAllowed,
      optionQuoteValid: Boolean(selectedOption),
      marketOpen
    },
    warnings: [
      "Directional strength is a rule-based score, not a win probability.",
      "Order Blocks, FVG and liquidity sweeps are OHLC price-action estimates.",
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
