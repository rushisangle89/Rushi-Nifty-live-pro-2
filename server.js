// ==========================================
// RUSHI NIFTY LIVE PRO - SERVER.JS
// Upstox API Backend
// ==========================================

require("dotenv").config();

const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const INDEXES = {
  nifty: {
    name: "NIFTY 50",
    key: "NSE_INDEX|Nifty 50"
  },
  banknifty: {
    name: "BANK NIFTY",
    key: "NSE_INDEX|Nifty Bank"
  },
  sensex: {
    name: "SENSEX",
    key: "BSE_INDEX|SENSEX"
  }
};

const cache = new Map();

function cached(key, ttl, callback) {
  const now = Date.now();
  const old = cache.get(key);

  if (old && now - old.time < ttl) {
    return Promise.resolve(old.data);
  }

  return callback().then(data => {
    cache.set(key, {
      time: now,
      data
    });
    return data;
  });
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function nullable(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getIndex(value) {
  const index = INDEXES[String(value || "nifty").toLowerCase()];

  if (!index) {
    throw new Error("Invalid index. Use nifty, banknifty or sensex.");
  }

  return index;
}

async function upstoxGet(url) {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN is missing in Render Environment Variables.");
  }

  const response = await fetch(url, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "Api-Version": "2.0",
      "Authorization": `Bearer ${TOKEN}`
    }
  });

  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message =
      body?.errors?.[0]?.message ||
      body?.message ||
      `Upstox API error: ${response.status}`;

    throw new Error(message);
  }

  if (body.status === "error") {
    throw new Error(body.message || "Upstox returned an API error.");
  }

  return body;
}

function apiError(res, error) {
  console.error("API ERROR:", error.message);

  res.status(500).json({
    status: "error",
    message: error.message
  });
}

// ==========================================
// STATUS
// ==========================================

app.get("/api/status", (req, res) => {
  res.json({
    status: "success",
    connected: Boolean(TOKEN),
    service: "RUSHI NIFTY LIVE PRO",
    indexes: Object.keys(INDEXES),
    serverTime: new Date().toISOString()
  });
});

// ==========================================
// INDEX LIST
// ==========================================

app.get("/api/indexes", (req, res) => {
  res.json({
    status: "success",
    data: Object.entries(INDEXES).map(([id, item]) => ({
      id,
      name: item.name,
      instrumentKey: item.key
    }))
  });
});

// ==========================================
// LIVE INDEX QUOTE
// ==========================================

app.get("/api/quote", async (req, res) => {
  try {
    const index = getIndex(req.query.index);

    const result = await cached(
      `quote-${index.key}`,
      2000,
      () => upstoxGet(
        "https://api.upstox.com/v2/market-quote/ltp" +
        `?instrument_key=${encodeURIComponent(index.key)}`
      )
    );

    const quoteData = result.data || {};
    const first = Object.values(quoteData)[0] || {};

    res.json({
      status: "success",
      index: index.name,
      instrumentKey: index.key,
      ltp: nullable(first.last_price),
      close: nullable(first.close_price),
      timestamp: first.timestamp || null,
      raw: first
    });
  } catch (error) {
    apiError(res, error);
  }
});

// ==========================================
// OPTION EXPIRIES
// ==========================================

app.get("/api/expiries", async (req, res) => {
  try {
    const index = getIndex(req.query.index);

    const result = await cached(
      `expiries-${index.key}`,
      300000,
      () => upstoxGet(
        "https://api.upstox.com/v2/option/contract" +
        `?instrument_key=${encodeURIComponent(index.key)}`
      )
    );

    const rows = Array.isArray(result.data) ? result.data : [];

    const expiries = [
      ...new Set(
        rows
          .map(item => item.expiry)
          .filter(Boolean)
      )
    ].sort();

    res.json({
      status: "success",
      index: index.name,
      expiries,
      contractsCount: rows.length
    });
  } catch (error) {
    apiError(res, error);
  }
});

// ==========================================
// OPTION CHAIN
// ==========================================

app.get("/api/option-chain", async (req, res) => {
  try {
    const index = getIndex(req.query.index);
    const expiry = String(req.query.expiry || "");

    if (!/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
      return res.status(400).json({
        status: "error",
        message: "Please provide expiry in YYYY-MM-DD format."
      });
    }

    const result = await cached(
      `chain-${index.key}-${expiry}`,
      5000,
      () => upstoxGet(
        "https://api.upstox.com/v2/option/chain" +
        `?instrument_key=${encodeURIComponent(index.key)}` +
        `&expiry_date=${encodeURIComponent(expiry)}`
      )
    );

    const sourceRows = Array.isArray(result.data) ? result.data : [];

    let callOI = 0;
    let putOI = 0;
    let callChangeOI = 0;
    let putChangeOI = 0;
    let callVolume = 0;
    let putVolume = 0;
    let callBidQty = 0;
    let putBidQty = 0;
    let callAskQty = 0;
    let putAskQty = 0;

    let callChangeAvailable = false;
    let putChangeAvailable = false;

    const rows = sourceRows.map(item => {
      const c = item.call_options?.market_data || {};
      const p = item.put_options?.market_data || {};

      const cOI = nullable(c.oi);
      const pOI = nullable(p.oi);

      const cPrevOI = nullable(c.prev_oi);
      const pPrevOI = nullable(p.prev_oi);

      const cChange =
        cOI !== null && cPrevOI !== null
          ? cOI - cPrevOI
          : null;

      const pChange =
        pOI !== null && pPrevOI !== null
          ? pOI - pPrevOI
          : null;

      if (cOI !== null) callOI += cOI;
      if (pOI !== null) putOI += pOI;

      if (cChange !== null) {
        callChangeOI += cChange;
        callChangeAvailable = true;
      }

      if (pChange !== null) {
        putChangeOI += pChange;
        putChangeAvailable = true;
      }

      callVolume += num(c.volume);
      putVolume += num(p.volume);

      callBidQty += num(c.bid_qty);
      putBidQty += num(p.bid_qty);

      callAskQty += num(c.ask_qty);
      putAskQty += num(p.ask_qty);

      const call = {
        instrumentKey: item.call_options?.instrument_key || null,
        oi: cOI,
        prevOI: cPrevOI,
        oiChange: cChange,
        changeOI: cChange,
        oiChangeAvailable: cChange !== null,
        volume: num(c.volume),
        ltp: num(c.ltp),
        bid: num(c.bid_price),
        bidQty: num(c.bid_qty),
        ask: num(c.ask_price),
        askQty: num(c.ask_qty)
      };

      const put = {
        instrumentKey: item.put_options?.instrument_key || null,
        oi: pOI,
        prevOI: pPrevOI,
        oiChange: pChange,
        changeOI: pChange,
        oiChangeAvailable: pChange !== null,
        volume: num(p.volume),
        ltp: num(p.ltp),
        bid: num(p.bid_price),
        bidQty: num(p.bid_qty),
        ask: num(p.ask_price),
        askQty: num(p.ask_qty)
      };

      return {
        strike: num(item.strike_price),
        strike_price: num(item.strike_price),
        expiry: item.expiry,
        call,
        put,
        call_options: item.call_options,
        put_options: item.put_options
      };
    });

    rows.sort((a, b) => a.strike - b.strike);

    const spot = num(sourceRows[0]?.underlying_spot_price);
    const pcr = putOI / (callOI || 1);

    // MAX PAIN
    let maxPain = null;
    let lowestPain = Infinity;

    for (const candidate of rows) {
      let pain = 0;

      for (const option of rows) {
        const callOIValue = num(option.call.oi);
        const putOIValue = num(option.put.oi);

        pain += Math.max(0, candidate.strike - option.strike) * callOIValue;
        pain += Math.max(0, option.strike - candidate.strike) * putOIValue;
      }

      if (pain < lowestPain) {
        lowestPain = pain;
        maxPain = candidate.strike;
      }
    }

    res.json({
      status: "success",
      index: index.name,
      expiry,
      spot,
      pcr,
      maxPain,

      callOI,
      putOI,
      totalOI: callOI + putOI,

      callChangeOI,
      putChangeOI,
      totalChangeOI: callChangeOI + putChangeOI,

      callChangeAvailable,
      putChangeAvailable,

      callVolume,
      putVolume,

      callBidQty,
      putBidQty,
      callAskQty,
      putAskQty,

      activity:
        callVolume > putVolume
          ? "CE ACTIVITY HIGHER"
          : putVolume > callVolume
            ? "PE ACTIVITY HIGHER"
            : "ACTIVITY BALANCED",

      rows
    });
  } catch (error) {
    apiError(res, error);
  }
});

// ==========================================
// CANDLE DATA
// ==========================================

async function getCandles(instrumentKey) {
  const result = await cached(
    `candles-${instrumentKey}`,
    10000,
    () => upstoxGet(
      "https://api.upstox.com/v3/historical-candle/intraday/" +
      `${encodeURIComponent(instrumentKey)}/minutes/1`
    )
  );

  const candles = result.data?.candles || [];

  // Upstox candle format:
  // [timestamp, open, high, low, close, volume, oi]

  return candles
    .map(c => ({
      time: c[0],
      timestamp: new Date(c[0]).getTime(),
      open: num(c[1]),
      high: num(c[2]),
      low: num(c[3]),
      close: num(c[4]),
      volume: num(c[5]),
      oi: num(c[6])
    }))
    .filter(c => Number.isFinite(c.timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);
}

// ==========================================
// CANDLE AGGREGATION
// ==========================================

function aggregateCandles(candles, minutes) {
  const groups = new Map();

  for (const candle of candles) {
    const date = new Date(candle.timestamp);
    const bucket = Math.floor(candle.timestamp / (minutes * 60000));

    if (!groups.has(bucket)) {
      groups.set(bucket, {
        time: date.toISOString(),
        timestamp: bucket * minutes * 60000,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume: candle.volume
      });
    } else {
      const item = groups.get(bucket);

      item.high = Math.max(item.high, candle.high);
      item.low = Math.min(item.low, candle.low);
      item.close = candle.close;
      item.volume += candle.volume;
    }
  }

  return [...groups.values()].sort(
    (a, b) => a.timestamp - b.timestamp
  );
}

// ==========================================
// EMA
// ==========================================

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let value = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value = values[i] * multiplier + value * (1 - multiplier);
  }

  return value;
}

// ==========================================
// RSI
// ==========================================

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    if (change < 0) losses += Math.abs(change);
  }

  const avgGain = gains / period;
  const avgLoss = losses / period;

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;

  return 100 - 100 / (1 + rs);
}

// ==========================================
// ATR
// ==========================================

function atr(candles, period = 14) {
  if (candles.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const current = candles[i];
    const previous = candles[i - 1];

    ranges.push(
      Math.max(
        current.high - current.low,
        Math.abs(current.high - previous.close),
        Math.abs(current.low - previous.close)
      )
    );
  }

  const recent = ranges.slice(-period);

  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

// ==========================================
// TREND
// ==========================================

function trend(candles) {
  const closes = candles.map(c => c.close);

  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const last = closes[closes.length - 1];

  if (e20 === null || e50 === null || last === undefined) {
    return {
      trend: "WAITING FOR DATA",
      ema20: e20,
      ema50: e50
    };
  }

  let direction = "SIDEWAYS";

  if (e20 > e50 && last > e20) {
    direction = "BULLISH";
  } else if (e20 < e50 && last < e20) {
    direction = "BEARISH";
  }

  return {
    trend: direction,
    ema20: e20,
    ema50: e50
  };
}

// ==========================================
// BASIC MARKET STRUCTURE
// ==========================================

function marketStructure(candles) {
  if (candles.length < 10) {
    return {
      trend: "WAITING FOR DATA",
      bos: "NOT CONFIRMED",
      choch: "NOT CONFIRMED",
      swingHigh: null,
      swingLow: null,
      support: null,
      resistance: null
    };
  }

  const recent = candles.slice(-20);
  const previous = candles.slice(-40, -20);

  const swingHigh = Math.max(...recent.map(c => c.high));
  const swingLow = Math.min(...recent.map(c => c.low));

  const previousHigh = previous.length
    ? Math.max(...previous.map(c => c.high))
    : swingHigh;

  const previousLow = previous.length
    ? Math.min(...previous.map(c => c.low))
    : swingLow;

  const last = recent[recent.length - 1].close;

  let direction = "SIDEWAYS";
  let bos = "NOT CONFIRMED";
  let choch = "NOT CONFIRMED";

  if (last > previousHigh) {
    direction = "BULLISH";
    bos = "BULLISH BOS";
  } else if (last < previousLow) {
    direction = "BEARISH";
    bos = "BEARISH BOS";
  }

  const oldTrend = previous.length
    ? trend(previous).trend
    : "SIDEWAYS";

  if (oldTrend === "BULLISH" && direction === "BEARISH") {
    choch = "BEARISH CHoCH";
  } else if (oldTrend === "BEARISH" && direction === "BULLISH") {
    choch = "BULLISH CHoCH";
  }

  return {
    trend: direction,
    bos,
    choch,
    swingHigh,
    swingLow,
    support: swingLow,
    resistance: swingHigh,
    note: "Basic candle breakout calculation; not a full institutional SMC model."
  };
}

// ==========================================
// LAST ONE HOUR ACTIVITY
// ==========================================

function lastHourActivity(candles) {
  const last = candles.slice(-60);

  if (!last.length) {
    return {
      status: "NO DATA",
      high: null,
      low: null,
      change: null,
      volume: 0,
      candles: []
    };
  }

  const first = last[0];
  const latest = last[last.length - 1];

  const high = Math.max(...last.map(c => c.high));
  const low = Math.min(...last.map(c => c.low));
  const volume = last.reduce((sum, c) => sum + c.volume, 0);

  return {
    status: "AVAILABLE",
    open: first.open,
    close: latest.close,
    high,
    low,
    change: latest.close - first.open,
    changePercent:
      first.open
        ? ((latest.close - first.open) / first.open) * 100
        : 0,
    volume,
    candles: last
  };
}

// ==========================================
// TECHNICAL ANALYSIS API
// ==========================================

app.get("/api/analysis", async (req, res) => {
  try {
    const index = getIndex(req.query.index);
    const candles1m = await getCandles(index.key);

    if (!candles1m.length) {
      return res.json({
        status: "success",
        index: index.name,
        message: "No candle data available.",
        signal: "WAIT",
        reason: "Waiting for market data."
      });
    }

    const candles5m = aggregateCandles(candles1m, 5);
    const candles15m = aggregateCandles(candles1m, 15);

    const t1 = trend(candles1m);
    const t5 = trend(candles5m);
    const t15 = trend(candles15m);

    const structure = marketStructure(candles1m);
    const lastHour = lastHourActivity(candles1m);

    const closes = candles1m.map(c => c.close);
    const current = closes[closes.length - 1];

    const currentATR = atr(candles1m);
    const currentRSI = rsi(closes);

    let signal = "WAIT";
    let reason = "Timeframe confirmation is not aligned.";

    if (
      t1.trend === "BULLISH" &&
      t5.trend === "BULLISH" &&
      t15.trend === "BULLISH"
    ) {
      signal = "CE";
      reason = "1m, 5m and 15m trends are bullish.";
    } else if (
      t1.trend === "BEARISH" &&
      t5.trend === "BEARISH" &&
      t15.trend === "BEARISH"
    ) {
      signal = "PE";
      reason = "1m, 5m and 15m trends are bearish.";
    }

    let stopLoss = null;
    let target1 = null;
    let target2 = null;

    if (currentATR !== null && signal === "CE") {
      stopLoss = current - currentATR * 1.2;
      target1 = current + currentATR * 1.5;
      target2 = current + currentATR * 2.5;
    }

    if (currentATR !== null && signal === "PE") {
      stopLoss = current + currentATR * 1.2;
      target1 = current - currentATR * 1.5;
      target2 = current - currentATR * 2.5;
    }

    const scalper = {
      signal: "WAIT",
      status: "10-SECOND CONFIRMATION NOT CONNECTED",
      note: "A live market WebSocket feed is required for 10-second confirmation."
    };

    res.json({
      status: "success",
      index: index.name,
      ltp: current,

      trends: {
        "1m": t1.trend,
        "5m": t5.trend,
        "15m": t15.trend
      },

      timeframes: {
        "1m": t1,
        "5m": t5,
        "15m": t15
      },

      indicators: {
        ema20: t1.ema20,
        ema50: t1.ema50,
        rsi: currentRSI,
        atr: currentATR
      },

      marketStructure: structure,
      lastHour,

      oiBuildup: {
        status: "WAITING FOR OPTION CHAIN",
        note: "OI buildup classification needs price and OI movement together."
      },

      depth: {
        status: "OPTION CHAIN BID/ASK SUMMARY ONLY",
        note: "This is not full five-level market depth."
      },

      signal,
      reason,
      entry: signal === "WAIT" ? null : current,
      stopLoss,
      target1,
      target2,

      scalper
    });
  } catch (error) {
    apiError(res, error);
  }
});

// ==========================================
// HOME FALLBACK
// ==========================================

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

// ==========================================
// SERVER START
// ==========================================

app.listen(PORT, () => {
  console.log(`RUSHI NIFTY LIVE PRO running on port ${PORT}`);
});
