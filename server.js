
const express = require("express");
const dotenv = require("dotenv");

dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const ACCESS_TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

const BASE_URL = "https://api.upstox.com";
const V3_URL = "https://api.upstox.com/v3";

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

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function getIndex(id = "nifty") {
  const key = String(id).toLowerCase();
  const index = INDEXES[key];

  if (!index) {
    throw new Error("Invalid index. Use nifty, banknifty or sensex.");
  }

  return { id: key, ...index };
}

function cached(key, ms, fn) {
  const old = cache.get(key);

  if (old && Date.now() - old.time < ms) {
    return old.promise;
  }

  const promise = fn().catch(error => {
    cache.delete(key);
    throw error;
  });

  cache.set(key, {
    time: Date.now(),
    promise
  });

  return promise;
}

async function upstoxGet(path) {
  if (!ACCESS_TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN is missing in Render environment.");
  }

  const response = await fetch(BASE_URL + path, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "Authorization": "Bearer " + ACCESS_TOKEN
    },
    signal: AbortSignal.timeout(15000)
  });

  const text = await response.text();

  let json;

  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("Invalid Upstox response: " + text.slice(0, 200));
  }

  if (!response.ok || json.status === "error") {
    throw new Error(
      json.errors?.[0]?.message ||
      json.message ||
      "Upstox API error: " + response.status
    );
  }

  return json;
}

async function upstoxV3Get(path) {
  if (!ACCESS_TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN is missing in Render environment.");
  }

  const response = await fetch(V3_URL + path, {
    method: "GET",
    headers: {
      "Accept": "application/json",
      "Authorization": "Bearer " + ACCESS_TOKEN
    },
    signal: AbortSignal.timeout(20000)
  });

  const json = await response.json();

  if (!response.ok || json.status === "error") {
    throw new Error(
      json.errors?.[0]?.message ||
      json.message ||
      "Upstox V3 API error: " + response.status
    );
  }

  return json;
}

function firstValue(data) {
  if (!data) return {};

  if (Array.isArray(data)) {
    return data[0] || {};
  }

  const values = Object.values(data);

  return values[0] || {};
}

function indiaDate(offset = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const p = {};

  parts.forEach(x => {
    p[x.type] = x.value;
  });

  const d = new Date(Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day)
  ));

  d.setUTCDate(d.getUTCDate() + offset);

  return d.toISOString().slice(0, 10);
}

function getMarketData(option) {
  return option?.market_data || {};
}

function getOI(option) {
  return num(getMarketData(option).oi) || 0;
}

function getChangeOI(option) {
  const m = getMarketData(option);

  if (num(m.change_oi) !== null) {
    return num(m.change_oi);
  }

  if (num(m.prev_oi) !== null && num(m.oi) !== null) {
    return num(m.oi) - num(m.prev_oi);
  }

  return 0;
}

function classifyOI(option) {
  const m = getMarketData(option);
  const oiChange = getChangeOI(option);
  const ltp = num(m.ltp);
  const previous = num(m.close_price);

  if (oiChange === 0 || ltp === null || previous === null) {
    return "waiting";
  }

  const priceUp = ltp > previous;

  if (oiChange > 0 && priceUp) return "longBuildup";
  if (oiChange > 0 && !priceUp) return "shortBuildup";
  if (oiChange < 0 && priceUp) return "shortCovering";

  return "longUnwinding";
}

function createBuildup(chain) {
  const result = {
    CE: {
      longBuildup: 0,
      shortBuildup: 0,
      shortCovering: 0,
      longUnwinding: 0,
      waiting: 0
    },
    PE: {
      longBuildup: 0,
      shortBuildup: 0,
      shortCovering: 0,
      longUnwinding: 0,
      waiting: 0
    }
  };

  for (const row of chain) {
    for (const side of ["CE", "PE"]) {
      const option = side === "CE"
        ? row.call_options
        : row.put_options;

      if (!option) continue;

      const type = classifyOI(option);
      result[side][type]++;
    }
  }

  return result;
}

function calculateMaxPain(chain) {
  if (!chain.length) return null;

  let bestStrike = null;
  let lowestPain = Infinity;

  for (const candidate of chain) {
    const strike = num(candidate.strike_price);

    if (strike === null) continue;

    let pain = 0;

    for (const row of chain) {
      const otherStrike = num(row.strike_price);

      if (otherStrike === null) continue;

      const callOI = getOI(row.call_options);
      const putOI = getOI(row.put_options);

      pain += Math.max(0, strike - otherStrike) * callOI;
      pain += Math.max(0, otherStrike - strike) * putOI;
    }

    if (pain < lowestPain) {
      lowestPain = pain;
      bestStrike = strike;
    }
  }

  return bestStrike;
}

async function getQuote(indexId) {
  return cached("quote:" + indexId, 2000, async () => {
    const index = getIndex(indexId);

    const url =
      "/v2/market-quote/ohlc?instrument_key=" +
      encodeURIComponent(index.key) +
      "&interval=1d";

    const data = await upstoxGet(url);
    const quote = firstValue(data.data);

    const ltp = num(quote.last_price);
    const close = num(quote.ohlc?.close);

    return {
      index: index.name,
      ltp,
      close,
      change: ltp !== null && close !== null
        ? ltp - close
        : null,
      changePercent:
        ltp !== null && close !== null && close !== 0
          ? ((ltp - close) / close) * 100
          : null
    };
  });
}

async function getExpiries(indexId) {
  return cached("expiries:" + indexId, 60000, async () => {
    const index = getIndex(indexId);

    const url =
      "/v2/option/contract?instrument_key=" +
      encodeURIComponent(index.key);

    const data = await upstoxGet(url);

    const expiries = [
      ...new Set(
        (data.data || [])
          .map(x => x.expiry)
          .filter(Boolean)
      )
    ].sort();

    return expiries;
  });
}

async function getOptionChain(indexId, expiry) {
  const index = getIndex(indexId);

  if (!expiry) {
    const expiries = await getExpiries(indexId);
    expiry = expiries[0];
  }

  if (!expiry) {
    throw new Error("No option expiry available from Upstox.");
  }

  return cached("chain:" + indexId + ":" + expiry, 5000, async () => {
    const url =
      "/v2/option/chain?instrument_key=" +
      encodeURIComponent(index.key) +
      "&expiry_date=" +
      encodeURIComponent(expiry);

    const response = await upstoxGet(url);
    const chain = response.data || [];

    if (!Array.isArray(chain)) {
      throw new Error("Invalid option chain response.");
    }

    const spot =
      num(chain[0]?.underlying_spot_price) ||
      (await getQuote(indexId)).ltp;

    const sorted = chain
      .filter(x => num(x.strike_price) !== null)
      .sort((a, b) => a.strike_price - b.strike_price);

    const callOI = sorted.reduce(
      (sum, row) => sum + getOI(row.call_options), 0
    );

    const putOI = sorted.reduce(
      (sum, row) => sum + getOI(row.put_options), 0
    );

    const callChangeOI = sorted.reduce(
      (sum, row) => sum + getChangeOI(row.call_options), 0
    );

    const putChangeOI = sorted.reduce(
      (sum, row) => sum + getChangeOI(row.put_options), 0
    );

    const callVolume = sorted.reduce(
      (sum, row) => sum + (num(getMarketData(row.call_options).volume) || 0), 0
    );

    const putVolume = sorted.reduce(
      (sum, row) => sum + (num(getMarketData(row.put_options).volume) || 0), 0
    );

    const atmIndex = sorted.reduce((best, row, i) => {
      if (best === -1) return i;

      return Math.abs(row.strike_price - spot) <
        Math.abs(sorted[best].strike_price - spot)
        ? i
        : best;
    }, -1);

    const nearby = atmIndex >= 0
      ? sorted.slice(Math.max(0, atmIndex - 7), atmIndex + 8)
      : [];

    const nearbyCallOI = nearby.reduce(
      (s, r) => s + getOI(r.call_options), 0
    );

    const nearbyPutOI = nearby.reduce(
      (s, r) => s + getOI(r.put_options), 0
    );

    const itmCE = sorted
      .filter(r => r.strike_price < spot)
      .sort((a, b) => b.strike_price - a.strike_price)
      .slice(0, 5);

    const itmPE = sorted
      .filter(r => r.strike_price > spot)
      .sort((a, b) => a.strike_price - b.strike_price)
      .slice(0, 5);

    const totalVolume = callVolume + putVolume;

    return {
      status: "success",
      index: index.name,
      expiry,
      spot,

      pcr: callOI > 0 ? putOI / callOI : null,
      nearbyPCR: nearbyCallOI > 0
        ? nearbyPutOI / nearbyCallOI
        : null,

      maxPain: calculateMaxPain(sorted),

      callOI,
      putOI,
      totalOI: callOI + putOI,

      callChangeOI,
      putChangeOI,
      totalChangeOI: callChangeOI + putChangeOI,

      callVolume,
      putVolume,
      totalVolume,

      oiBuildup: createBuildup(sorted),

      chain: sorted,
      nearby,
      itmCE,
      itmPE,

      totals: {
        nearbyCallOI,
        nearbyPutOI,
        nearbyCallChangeOI: nearby.reduce(
          (s, r) => s + getChangeOI(r.call_options), 0
        ),
        nearbyPutChangeOI: nearby.reduce(
          (s, r) => s + getChangeOI(r.put_options), 0
        )
      },

      callBidQty: nearby.reduce(
        (s, r) => s + (num(getMarketData(r.call_options).bid_qty) || 0), 0
      ),
      callAskQty: nearby.reduce(
        (s, r) => s + (num(getMarketData(r.call_options).ask_qty) || 0), 0
      ),
      putBidQty: nearby.reduce(
        (s, r) => s + (num(getMarketData(r.put_options).bid_qty) || 0), 0
      ),
      putAskQty: nearby.reduce(
        (s, r) => s + (num(getMarketData(r.put_options).ask_qty) || 0), 0
      )
    };
  });
}

// ---------- CANDLES & TECHNICAL ANALYSIS ----------


async function getCandles(indexId) {
  return cached("candles:" + indexId, 15000, async () => {
    const index = getIndex(indexId);
    const encodedKey = encodeURIComponent(index.key);

    const historicalPath =
      "/historical-candle/" +
      encodedKey +
      "/minutes/1/" +
      indiaDate(0) + "/" +
      indiaDate(-28);

    const intradayPath =
      "/historical-candle/intraday/" +
      encodedKey +
      "/minutes/1";

    const [historicalResult, intradayResult] =
      await Promise.allSettled([
        upstoxV3Get(historicalPath),
        upstoxV3Get(intradayPath)
      ]);

    const historical =
      historicalResult.status === "fulfilled"
        ? historicalResult.value.data?.candles || []
        : [];

    const intraday =
      intradayResult.status === "fulfilled"
        ? intradayResult.value.data?.candles || []
        : [];

    if (!historical.length && !intraday.length) {
      const errors = [
        historicalResult.status === "rejected"
          ? historicalResult.reason.message : null,
        intradayResult.status === "rejected"
          ? intradayResult.reason.message : null
      ].filter(Boolean);

      throw new Error(
        "Upstox candle data unavailable: " + errors.join(" | ")
      );
    }

    const candleMap = new Map();

    for (const c of historical) {
      candleMap.set(c[0], c);
    }

    // Intraday data takes priority over historical data.
    for (const c of intraday) {
      candleMap.set(c[0], c);
    }

    const candles = [...candleMap.values()]
      .map(c => ({
        time: c[0],
        open: num(c[1]),
        high: num(c[2]),
        low: num(c[3]),
        close: num(c[4]),
        volume: num(c[5]) || 0,
        oi: num(c[6])
      }))
      .filter(c =>
        c.time &&
        c.open !== null &&
        c.high !== null &&
        c.low !== null &&
        c.close !== null
      )
      .sort((a, b) =>
        new Date(a.time).getTime() -
        new Date(b.time).getTime()
      );

    return candles;
  });
}


  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses += Math.abs(change);
  }

  if (losses === 0) return 100;

  const rs = gains / losses;

  return 100 - (100 / (1 + rs));
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const previous = candles[i - 1].close;

    ranges.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - previous),
      Math.abs(c.low - previous)
    ));
  }

  const recent = ranges.slice(-period);

  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

function adx(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;

  const trs = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    const up = c.high - p.high;
    const down = p.low - c.low;

    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);

    trs.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    ));
  }

  const dx = [];

  for (let i = period; i < trs.length; i++) {
    const tr = trs.slice(i - period + 1, i + 1)
      .reduce((a, b) => a + b, 0);

    const p = plusDM.slice(i - period + 1, i + 1)
      .reduce((a, b) => a + b, 0);

    const m = minusDM.slice(i - period + 1, i + 1)
      .reduce((a, b) => a + b, 0);

    if (!tr) continue;

    const pDI = 100 * p / tr;
    const mDI = 100 * m / tr;

    dx.push(
      100 * Math.abs(pDI - mDI) /
      Math.max(pDI + mDI, 0.000001)
    );
  }

  if (dx.length < period) return null;

  return dx.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function trendData(candles) {
  const closes = candles.map(c => c.close);

  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const last = closes[closes.length - 1];

  let trend = "WAITING FOR DATA";

  if (e20 !== null && e50 !== null && last !== undefined) {
    if (e20 > e50 && last > e20) trend = "BULLISH";
    else if (e20 < e50 && last < e20) trend = "BEARISH";
    else trend = "SIDEWAYS";
  }

  return {
    trend,
    ema20: e20,
    ema50: e50,
    rsi: rsi(closes),
    adx: adx(candles),
    atr: atr(candles),
    candles: candles.length
  };
}

function marketStructure(candles) {
  if (!candles.length) {
    return {
      status: "NO DATA",
      structure: "WAITING",
      event: "NONE",
      swingHigh: null,
      swingLow: null,
      support: null,
      resistance: null
    };
  }

  const recent = candles.slice(-60);

  const swingHigh = Math.max(...recent.map(c => c.high));
  const swingLow = Math.min(...recent.map(c => c.low));

  const last = recent[recent.length - 1];
  const previous = recent[recent.length - 2];

  let event = "NONE";
  let structure = "RANGE";

  if (previous && last.close > previous.high) {
    event = "BOS";
    structure = "BULLISH";
  } else if (previous && last.close < previous.low) {
    event = "BOS";
    structure = "BEARISH";
  } else if (last.close > (swingHigh + swingLow) / 2) {
    structure = "BULLISH RANGE";
  } else if (last.close < (swingHigh + swingLow) / 2) {
    structure = "BEARISH RANGE";
  }

  return {
    status: "LIVE",
    structure,
    event,
    swingHigh,
    swingLow,
    support: swingLow,
    resistance: swingHigh
  };
}

function lastHourActivity(candles) {
  const recent = candles.slice(-60);

  if (!recent.length) {
    return {
      status: "NO DATA",
      direction: "WAITING",
      volume: 0,
      candles: 0
    };
  }

  const open = recent[0].open;
  const close = recent[recent.length - 1].close;

  return {
    status: "LIVE",
    open,
    high: Math.max(...recent.map(c => c.high)),
    low: Math.min(...recent.map(c => c.low)),
    close,
    change: close - open,
    direction: close > open
      ? "BULLISH"
      : close < open
        ? "BEARISH"
        : "SIDEWAYS",
    volume: recent.reduce((s, c) => s + (c.volume || 0), 0),
    candles: recent.length
  };
}

async function getAnalysis(indexId) {
  return cached("analysis:" + indexId, 10000, async () => {
    const [quote, oneMinute] = await Promise.all([
      getQuote(indexId),
      getCandles(indexId)
    ]);

    const candles1m = oneMinute;
    const candles5m = aggregateCandles(oneMinute, 5);
    const candles15m = aggregateCandles(oneMinute, 15);

    const t1 = trendData(candles1m);
    const t5 = trendData(candles5m);
    const t15 = trendData(candles15m);

    const structure = marketStructure(candles1m);
    const hour = lastHourActivity(candles1m);

    const allBullish = [
      t1.trend, t5.trend, t15.trend
    ].every(x => x === "BULLISH");

    const allBearish = [
      t1.trend, t5.trend, t15.trend
    ].every(x => x === "BEARISH");

    let signal = "WAIT";
    let reason = "All timeframe trends are not aligned.";

    if (allBullish) {
      signal = "CE";
      reason = "1m, 5m and 15m trends are bullish.";
    } else if (allBearish) {
      signal = "PE";
      reason = "1m, 5m and 15m trends are bearish.";
    }

    return {
      status: "success",
      index: getIndex(indexId).name,
      ltp: quote.ltp,
      change: quote.change,
      changePercent: quote.changePercent,

      trends: {
        "1m": t1,
        "5m": t5,
        "15m": t15
      },

      timeframes: {
        "1m": t1,
        "5m": t5,
        "15m": t15
      },

      marketStructure: structure,
      structure,

      lastHour: hour,

      support: structure.support,
      resistance: structure.resistance,

      tradePlan: {
        signal,
        reason,
        entry: null,
        sl: null,
        target1: null,
        target2: null
      },

      dataInfo: {
        candleCount1m: candles1m.length,
        candleCount5m: candles5m.length,
        candleCount15m: candles15m.length,
        candleInterval: "1 minute source",
        marketDepth: "NOT CONNECTED",
        scalper10s: "NOT CONNECTED"
      }
    };
  });
}

// ---------- API ROUTES ----------

app.get("/", (req, res) => {
  res.sendFile(__dirname + "/public/index.html");
});

app.get("/api/status", (req, res) => {
  res.json({
    status: "success",
    connected: Boolean(ACCESS_TOKEN),
    server: "RUSHI NIFTY LIVE PRO",
    time: new Date().toISOString(),
    indexes: Object.keys(INDEXES)
  });
});

app.get("/api/indexes", (req, res) => {
  res.json({
    status: "success",
    indexes: Object.entries(INDEXES).map(([id, x]) => ({
      id,
      name: x.name
    }))
  });
});

app.get("/api/quote", async (req, res) => {
  try {
    const result = await getQuote(req.query.index || "nifty");
    res.json({ status: "success", ...result });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/expiries", async (req, res) => {
  try {
    const expiries = await getExpiries(req.query.index || "nifty");

    res.json({
      status: "success",
      expiries
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/option-chain", async (req, res) => {
  try {
    const result = await getOptionChain(
      req.query.index || "nifty",
      req.query.expiry
    );

    res.json(result);
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/analysis", async (req, res) => {
  try {
    const result = await getAnalysis(req.query.index || "nifty");
    res.json(result);
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

// ---------- ERROR HANDLING ----------
// ---------- RUSHI PREMIUM ANALYZER ----------

function premiumTrend(candles) {
  const closes = candles.map(c => c.close).filter(Number.isFinite);
  const last = closes[closes.length - 1];

  const e9 = ema(closes, 9);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);

  let trend = "WAITING FOR DATA";

  if (e9 !== null && e20 !== null && e50 !== null) {
    if (last > e9 && e9 > e20 && e20 > e50) trend = "BULLISH";
    else if (last < e9 && e9 < e20 && e20 < e50) trend = "BEARISH";
    else trend = "SIDEWAYS";
  }

  return {
    trend,
    ltp: last ?? null,
    ema9: e9,
    ema20: e20,
    ema50: e50,
    rsi: rsi(closes),
    atr: atr(candles)
  };
}

function premiumPressure(candles) {
  const recent = candles.slice(-20);
  let buying = 0;
  let selling = 0;

  for (const c of recent) {
    const range = c.high - c.low;
    if (range <= 0) continue;

    const strength = Math.abs(c.close - c.open) / range;

    if (c.close > c.open) buying += strength;
    else if (c.close < c.open) selling += strength;
  }

  const total = buying + selling;

  return {
    buying: total ? +(buying / total * 100).toFixed(1) : null,
    selling: total ? +(selling / total * 100).toFixed(1) : null,
    method: "Candle body pressure estimate, not market depth"
  };
}

function premiumStructure(candles) {
  const recent = candles.slice(-60);

  if (recent.length < 5) {
    return {
      status: "WAITING",
      event: "NONE",
      swingHigh: null,
      swingLow: null,
      support: null,
      resistance: null
    };
  }

  const last = recent[recent.length - 1];
  const previous = recent.slice(0, -1);

  const swingHigh = Math.max(...previous.map(c => c.high));
  const swingLow = Math.min(...previous.map(c => c.low));

  let event = "NONE";
  let structure = "RANGE";

  if (last.close > swingHigh) {
    event = "BULLISH BOS";
    structure = "BULLISH";
  } else if (last.close < swingLow) {
    event = "BEARISH BOS";
    structure = "BEARISH";
  } else {
    structure = last.close > (swingHigh + swingLow) / 2
      ? "BULLISH RANGE"
      : "BEARISH RANGE";
  }

  return {
    status: "LIVE",
    structure,
    event,
    swingHigh,
    swingLow,
    support: swingLow,
    resistance: swingHigh
  };
}

function premiumOption(row, side) {
  const option = side === "CE"
    ? row.call_options
    : row.put_options;

  if (!option) return null;

  const market = option.market_data || {};

  return {
    side,
    strike: num(row.strike_price),
    premium: num(market.ltp),
    previousClose: num(market.close_price),
    volume: num(market.volume) || 0,
    instrumentKey: option.instrument_key || null
  };
}

app.get("/premium", (req, res) => {
  res.sendFile(__dirname + "/public/premium.html");
});

app.get("/api/premium-signal", async (req, res) => {
  try {
    const indexId = req.query.index || "nifty";
    getIndex(indexId);

    const [quote, oneMinute, chainData] = await Promise.all([
      getQuote(indexId),
      getCandles(indexId),
      getOptionChain(indexId, req.query.expiry)
    ]);

    const candles1m = oneMinute;
    const candles5m = aggregateCandles(oneMinute, 5);
    const candles15m = aggregateCandles(oneMinute, 15);

    const t1 = premiumTrend(candles1m);
    const t5 = premiumTrend(candles5m);
    const t15 = premiumTrend(candles15m);

    const structure = premiumStructure(candles1m);
    const pressure = premiumPressure(candles1m);

    let signal = "WAIT";
    let reason = "1m and 5m trends are not aligned.";

    if (t1.trend === "BULLISH" && t5.trend === "BULLISH") {
      signal = "CE";
      reason = "1m and 5m trends are bullish.";
    } else if (t1.trend === "BEARISH" && t5.trend === "BEARISH") {
      signal = "PE";
      reason = "1m and 5m trends are bearish.";
    }

    const spot = quote.ltp;
    const chain = chainData.chain || [];

    const candidates = chain
      .map(row => premiumOption(row, signal))
      .filter(x => x && x.premium !== null && x.premium > 0)
      .sort((a, b) =>
        Math.abs(a.strike - spot) - Math.abs(b.strike - spot)
      );

    const bestOption = signal === "WAIT"
      ? null
      : candidates[0] || null;

    const nearby = chainData.nearby || [];

    return res.json({
      status: "success",
      index: quote.index,
      spot,
      change: quote.change,
      changePercent: quote.changePercent,

      signal,
      reason,

      trends: {
        "1m": t1,
        "5m": t5,
        "15m": t15
      },

      structure,
      pressure,

      option: {
        expiry: chainData.expiry,
        best: bestOption,
        nearbyCE: nearby.map(r => premiumOption(r, "CE")),
        nearbyPE: nearby.map(r => premiumOption(r, "PE"))
      },

      premiumPlan: {
        entry: bestOption ? bestOption.premium : null,
        target: null,
        stopLoss: null,
        note: "Target and SL require verified option Greeks. Analysis only; no order execution."
      },

      charts: {
        "1m": candles1m.slice(-300),
        "5m": candles5m.slice(-250),
        "15m": candles15m.slice(-200)
      },

      dataInfo: {
        source: "Upstox REST API",
        refreshType: "Polling with cached candles",
        candleCacheSeconds: 30,
        marketDepth: "NOT CONNECTED",
        orderExecution: false
      },

      updatedAt: new Date().toISOString()
    });

  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

// ---------- END RUSHI PREMIUM ANALYZER ----------
// ---------- ERROR HANDLING ----------

app.use((err, req, res, next) => {
  console.error("SERVER ERROR:", err.message);

  if (res.headersSent) {
    return next(err);
  }

  res.status(500).json({
    status: "error",
    message: err.message || "Internal Server Error"
  });
});

// ---------- START SERVER ----------

app.listen(PORT, () => {
  console.log("RUSHI NIFTY LIVE PRO running on port " + PORT);
});
