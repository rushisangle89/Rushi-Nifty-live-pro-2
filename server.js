require("dotenv").config();
const express = require("express");
const path = require("path");
const WebSocket = require("ws");
const protobuf = require("protobufjs");

const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
console.log("TOKEN CHECK:", Boolean(TOKEN), "LENGTH:", TOKEN?.length || 0);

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
app.get("/api/websocket-status", async (req, res) => {
  try {
    const data = await upstoxGet(
      "/v3/feed/market-data-feed/authorize"
    );

    res.json({
      status: "success",
      authorized: !!data?.authorized_redirect_uri,
      message: "WebSocket authorization successful"
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

function cached(key, ttl, fn) {
  const old = cache.get(key);

  if (old && Date.now() - old.time < ttl) {
    return Promise.resolve(old.value);
  }

  return fn().then(value => {
    cache.set(key, { time: Date.now(), value });
    return value;
  });
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function nullable(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function getIndex(value) {
  return INDEXES[value] ? value : "nifty";
}

async function upstoxGet(url) {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN missing in Render");
  }

  const response = await fetch("https://api.upstox.com" + url, {
    headers: {
      Accept: "application/json",
      Authorization: "Bearer " + TOKEN
    }
  });

  const result = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      result.message ||
      result.errors?.[0]?.message ||
      "Upstox API error " + response.status
    );
  }

  return result.data;
}

function firstValue(obj) {
  if (!obj) return null;
  const keys = Object.keys(obj);
  return keys.length ? obj[keys[0]] : null;
}

async function getQuote(index) {
  const key = INDEXES[index].key;

  return cached("quote:" + index, 1500, async () => {
    const data = await upstoxGet(
      "/v2/market-quote/ltp?instrument_key=" +
      encodeURIComponent(key)
    );

    const q = firstValue(data);
    if (!q) throw new Error("Quote data unavailable");

    return {
      ltp: num(q.last_price),
      instrumentToken: q.instrument_token || key
    };
  });
}

async function getFullQuote(index) {
  const key = INDEXES[index].key;

  return cached("fullquote:" + index, 1500, async () => {
    const data = await upstoxGet(
      "/v2/market-quote/ohlc?instrument_key=" +
      encodeURIComponent(key)
    );

    return firstValue(data) || {};
  });
}

async function getContracts(index) {
  return cached("contracts:" + index, 300000, async () => {
    return await upstoxGet(
      "/v2/option/contract?instrument_key=" +
      encodeURIComponent(INDEXES[index].key)
    );
  });
}

function nearestExpiry(contracts) {
  const today = new Date().toLocaleDateString("en-CA", {
    timeZone: "Asia/Kolkata"
  });

  const expiries = [...new Set(
    (contracts || [])
      .map(x => x.expiry)
      .filter(x => x && x >= today)
  )].sort();

  return expiries[0] || null;
}

async function getOptionChain(index, expiry) {
  return cached("chain:" + index + ":" + expiry, 3000, async () => {
    return await upstoxGet(
      "/v2/option/chain?instrument_key=" +
      encodeURIComponent(INDEXES[index].key) +
      "&expiry_date=" + encodeURIComponent(expiry)
    );
  });
}

function marketData(option) {
  return option?.market_data || option?.marketData || {};
}

function greeks(option) {
  return option?.option_greeks || option?.optionGreeks || {};
}

function normalizeSide(option) {
  const m = marketData(option);
  const g = greeks(option);

  const oi = num(m.oi);
  const prevOI = nullable(m.prev_oi);

  return {
    oi,
    prevOI,
    oiChange: prevOI === null ? null : oi - prevOI,
    ltp: nullable(m.ltp),
    closePrice: nullable(m.close_price),
    volume: num(m.volume),
    bidQty: num(m.bid_qty),
    askQty: num(m.ask_qty),
    bidPrice: nullable(m.bid_price),
    askPrice: nullable(m.ask_price),
    delta: nullable(g.delta),
    iv: nullable(g.iv ?? g.implied_volatility ?? g.impliedVolatility)
  };
}

function maxPain(rows) {
  if (!rows.length) return null;

  const strikes = rows.map(r => num(r.strike_price));
  let best = null;
  let minPain = Infinity;

  for (const settlement of strikes) {
    let pain = 0;

    for (const row of rows) {
      const strike = num(row.strike_price);
      const ce = normalizeSide(row.call_options);
      const pe = normalizeSide(row.put_options);

      pain += Math.max(0, settlement - strike) * ce.oi;
      pain += Math.max(0, strike - settlement) * pe.oi;
    }

    if (pain < minPain) {
      minPain = pain;
      best = settlement;
    }
  }

  return best;
}

/* FIXED INTRADAY CANDLE API */
function getCandles(index) {
  return cached("candles:" + index, 10000, async () => {
    const key = INDEXES[index].key;

    // Current date in Indian time
    const toDate = new Date(
      Date.now() + 330 * 60 * 1000
    ).toISOString().slice(0, 10);

    // Previous 29 days
    const from = new Date(toDate + "T00:00:00Z");
    from.setUTCDate(from.getUTCDate() - 29);
    const fromDate = from.toISOString().slice(0, 10);

    // Historical data (cached for 5 minutes)
    const historical = await cached(
      "history:" + index,
      300000,
      async () => {
        const data = await upstoxGet(
          "/v3/historical-candle/" +
          encodeURIComponent(key) +
          "/minutes/1/" + toDate + "/" + fromDate
        );

        return data?.candles || [];
      }
    );

    // Today's live intraday candles
    const intradayData = await upstoxGet(
      "/v3/historical-candle/intraday/" +
      encodeURIComponent(key) + "/minutes/1"
    );

    const intraday = intradayData?.candles || [];

    // Combine and remove duplicate timestamps
    const all = [...historical, ...intraday];
    const unique = new Map();

    for (const c of all) {
      unique.set(c[0], {
        time: c[0],
        open: num(c[1]),
        high: num(c[2]),
        low: num(c[3]),
        close: num(c[4]),
        volume: num(c[5]),
        oi: num(c[6])
      });
    }

    const candles = [...unique.values()].sort(
      (a, b) => new Date(a.time) - new Date(b.time)
    );

    if (!candles.length) {
      throw new Error("Upstox returned no candle data");
    }

    return candles;
  });
}

function detectCandlePattern(candles) {
  if (!Array.isArray(candles) || candles.length < 3) {
    return {
      name: "NOT DETECTED",
      direction: "NEUTRAL",
      status: "WAITING"
    };
  }

  const a = candles[candles.length - 3];
  const b = candles[candles.length - 2];
  const c = candles[candles.length - 1];

  const body = Math.abs(c.close - c.open);
  const range = c.high - c.low;
  const upper = c.high - Math.max(c.open, c.close);
  const lower = Math.min(c.open, c.close) - c.low;

  const bullish = c.close > c.open;
  const bearish = c.close < c.open;

  const previousBullish = b.close > b.open;
  const previousBearish = b.close < b.open;

  if (range <= 0) {
    return {
      name: "NOT DETECTED",
      direction: "NEUTRAL",
      status: "NO PATTERN"
    };
  }

  let name = "NOT DETECTED";
  let direction = "NEUTRAL";

  // Bullish / Bearish Engulfing
  if (
    previousBearish && bullish &&
    c.open <= b.close && c.close >= b.open
  ) {
    name = "BULLISH ENGULFING";
    direction = "BULLISH";
  }
  else if (
    previousBullish && bearish &&
    c.open >= b.close && c.close <= b.open
  ) {
    name = "BEARISH ENGULFING";
    direction = "BEARISH";
  }

  // Morning Star / Evening Star
  else if (
    a.close < a.open &&
    Math.abs(b.close - b.open) < (b.high - b.low) * 0.3 &&
    bullish && c.close > (a.open + a.close) / 2
  ) {
    name = "MORNING STAR";
    direction = "BULLISH";
  }
  else if (
    a.close > a.open &&
    Math.abs(b.close - b.open) < (b.high - b.low) * 0.3 &&
    bearish && c.close < (a.open + a.close) / 2
  ) {
    name = "EVENING STAR";
    direction = "BEARISH";
  }

  // Hammer / Shooting Star
  else if (
    lower >= body * 2 &&
    upper <= body &&
    c.close > c.open
  ) {
    name = "HAMMER";
    direction = "BULLISH";
  }
  else if (
    upper >= body * 2 &&
    lower <= body &&
    bearish
  ) {
    name = "SHOOTING STAR";
    direction = "BEARISH";
  }

  // Doji
  else if (body <= range * 0.1) {
    name = "DOJI";
    direction = "NEUTRAL";
  }

  // Harami
  else if (
    previousBearish && bullish &&
    c.open > b.close && c.close < b.open
  ) {
    name = "BULLISH HARAMI";
    direction = "BULLISH";
  }
  else if (
    previousBullish && bearish &&
    c.open < b.close && c.close > b.open
  ) {
    name = "BEARISH HARAMI";
    direction = "BEARISH";
  }

  // Pin Bar
  else if (lower >= range * 0.6) {
    name = "BULLISH PIN BAR";
    direction = "BULLISH";
  }
  else if (upper >= range * 0.6) {
    name = "BEARISH PIN BAR";
    direction = "BEARISH";
  }

  return {
    name,
    direction,
    status: name === "NOT DETECTED" ? "NO PATTERN" : "DETECTED"
  };
}


function aggregateCandles(candles, minutes) {
  const result = [];
  const groups = new Map();

  for (const c of candles) {
    const d = new Date(c.time);
    const minute = d.getMinutes();
    const rounded = Math.floor(minute / minutes) * minutes;

    d.setMinutes(rounded, 0, 0);
    const key = d.toISOString();

    if (!groups.has(key)) {
      groups.set(key, {
        time: key,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        oi: c.oi
      });
    } else {
      const g = groups.get(key);
      g.high = Math.max(g.high, c.high);
      g.low = Math.min(g.low, c.low);
      g.close = c.close;
      g.volume += c.volume;
      g.oi = c.oi;
    }
  }

  for (const g of groups.values()) result.push(g);
  return result;
}

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let value = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    value = values[i] * multiplier +
      value * (1 - multiplier);
  }

  return value;
}

function rsi(candles, period = 14) {
  if (candles.length <= period) return null;

  let gain = 0;
  let loss = 0;

  for (let i = 1; i <= period; i++) {
    const change = candles[i].close - candles[i - 1].close;
    if (change > 0) gain += change;
    else loss -= change;
  }

  let avgGain = gain / period;
  let avgLoss = loss / period;

  for (let i = period + 1; i < candles.length; i++) {
    const change = candles[i].close - candles[i - 1].close;
    avgGain = (avgGain * (period - 1) + Math.max(change, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-change, 0)) / period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;

  const tr = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];

    tr.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - prev.close),
      Math.abs(c.low - prev.close)
    ));
  }

  let value = tr.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < tr.length; i++) {
    value = (value * (period - 1) + tr[i]) / period;
  }

  return value;
}

function adx(candles, period = 14) {
  if (candles.length < period * 2 + 1) return null;

  const tr = [];
  const plusDM = [];
  const minusDM = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];

    const up = c.high - p.high;
    const down = p.low - c.low;

    plusDM.push(up > down && up > 0 ? up : 0);
    minusDM.push(down > up && down > 0 ? down : 0);

    tr.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close)
    ));
  }

  let smTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  let smPlus = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  let smMinus = minusDM.slice(0, period).reduce((a, b) => a + b, 0);

  const dx = [];

  for (let i = period; i < tr.length; i++) {
    if (i > period) {
      smTR = smTR - smTR / period + tr[i];
      smPlus = smPlus - smPlus / period + plusDM[i];
      smMinus = smMinus - smMinus / period + minusDM[i];
    }

    if (!smTR) continue;

    const pdi = 100 * smPlus / smTR;
    const mdi = 100 * smMinus / smTR;
    const total = pdi + mdi;

    dx.push(total ? 100 * Math.abs(pdi - mdi) / total : 0);
  }

  if (dx.length < period) return null;

  let value = dx.slice(0, period).reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < dx.length; i++) {
    value = (value * (period - 1) + dx[i]) / period;
  }

  return value;
}

function trend(candles) {
  const closes = candles.map(c => c.close);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const last = closes[closes.length - 1];

  if (e20 === null || e50 === null || last === undefined) {
    return {
      trend: "WAITING FOR DATA",
      ema20: e20,
      ema50: e50,
      bars: candles.length,
      requiredBars: 50
    };
  }

  return {
    trend: e20 > e50 && last > e20
      ? "BULLISH"
      : e20 < e50 && last < e20
        ? "BEARISH"
        : "SIDEWAYS",
    ema20: e20,
    ema50: e50,
    bars: candles.length,
    requiredBars: 50
  };
}

function marketStructure(candles) {
  if (candles.length < 10) {
    return {
      trend: "WAITING FOR DATA",
      continuation: "WAITING",
      bos: "NOT CONFIRMED",
      choch: "NOT CONFIRMED",
      swingHigh: null,
      swingLow: null,
      support: null,
      resistance: null
    };
  }

  const recent = candles.slice(-20);
  const previous = recent.slice(0, -5);
  const latest = recent.slice(-5);

  const swingHigh = Math.max(...previous.map(c => c.high));
  const swingLow = Math.min(...previous.map(c => c.low));

  const close = latest[latest.length - 1].close;
  const oldClose = previous[previous.length - 1].close;

  let direction = "SIDEWAYS";
  let bos = "NOT CONFIRMED";
  let choch = "NOT CONFIRMED";

  if (close > swingHigh) {
    direction = "BULLISH";
    bos = "BULLISH BOS";
    if (oldClose < swingLow) choch = "BULLISH CHoCH";
  } else if (close < swingLow) {
    direction = "BEARISH";
    bos = "BEARISH BOS";
    if (oldClose > swingHigh) choch = "BEARISH CHoCH";
  }

  return {
    trend: direction,
    continuation: direction,
    bos,
    choch,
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
      direction: "WAITING FOR DATA",
      high: null,
      low: null,
      buyPressure: "VOLUME DATA NOT AVAILABLE",
      sellPressure: "VOLUME DATA NOT AVAILABLE",
      volumeAvailable: false,
      candles: []
    };
  }

  const high = Math.max(...recent.map(c => c.high));
  const low = Math.min(...recent.map(c => c.low));
  const first = recent[0].open;
  const last = recent[recent.length - 1].close;

  const direction = last > first
    ? "BULLISH"
    : last < first
      ? "BEARISH"
      : "SIDEWAYS";

  const upVolume = recent
    .filter(c => c.close > c.open)
    .reduce((a, c) => a + c.volume, 0);

  const downVolume = recent
    .filter(c => c.close < c.open)
    .reduce((a, c) => a + c.volume, 0);

  const volumeAvailable = upVolume + downVolume > 0;

  return {
    direction,
    high,
    low,
    change: last - first,
    changePercent: first ? ((last - first) / first) * 100 : null,
    buyPressure: volumeAvailable
      ? (upVolume / (upVolume + downVolume) * 100).toFixed(1) + "%"
      : "VOLUME DATA NOT AVAILABLE",
    sellPressure: volumeAvailable
      ? (downVolume / (upVolume + downVolume) * 100).toFixed(1) + "%"
      : "VOLUME DATA NOT AVAILABLE",
    volumeAvailable,
    upVolume,
    downVolume,
    candles: recent
  };
}

function classifyBuildup(oiChange, ltp, closePrice) {
  if (
    oiChange === null ||
    ltp === null ||
    closePrice === null ||
    closePrice <= 0
  ) return "WAITING";

  if (oiChange > 0 && ltp > closePrice) return "LONG BUILDUP";
  if (oiChange > 0 && ltp < closePrice) return "SHORT BUILDUP";
  if (oiChange < 0 && ltp > closePrice) return "SHORT COVERING";
  if (oiChange < 0 && ltp < closePrice) return "LONG UNWINDING";

  return "NEUTRAL";
}

async function getOiBuildup(index) {
  try {
    const contracts = await getContracts(index);
    const expiry = nearestExpiry(contracts);

    if (!expiry) {
      return { status: "WAITING", note: "No upcoming expiry found." };
    }

    const chain = await getOptionChain(index, expiry);
    const rows = chain || [];

    if (!rows.length) {
      return { status: "WAITING", note: "Option chain unavailable." };
    }

    const spot = num(rows[0].underlying_spot_price);
    const sorted = rows.slice().sort(
      (a, b) => num(a.strike_price) - num(b.strike_price)
    );

    let atmIndex = 0;
    let minDistance = Infinity;

    sorted.forEach((row, i) => {
      const distance = Math.abs(num(row.strike_price) - spot);
      if (distance < minDistance) {
        minDistance = distance;
        atmIndex = i;
      }
    });

    const nearby = sorted.slice(
      Math.max(0, atmIndex - 7),
      atmIndex + 8
    );

    const counts = {
      longBuildup: 0,
      shortBuildup: 0,
      shortCovering: 0,
      longUnwinding: 0,
      neutral: 0,
      waiting: 0
    };

    const sideCounts = { CE: {}, PE: {} };

    for (const row of nearby) {
      for (const [name, option] of [
        ["CE", row.call_options],
        ["PE", row.put_options]
      ]) {
        const m = marketData(option);
        const oi = nullable(m.oi);
        const prevOI = nullable(m.prev_oi);
        const ltp = nullable(m.ltp);
        const close = nullable(m.close_price);

        const change = oi === null || prevOI === null
          ? null
          : oi - prevOI;

        const type = classifyBuildup(change, ltp, close);

        if (type === "LONG BUILDUP") counts.longBuildup++;
        else if (type === "SHORT BUILDUP") counts.shortBuildup++;
        else if (type === "SHORT COVERING") counts.shortCovering++;
        else if (type === "LONG UNWINDING") counts.longUnwinding++;
        else if (type === "NEUTRAL") counts.neutral++;
        else counts.waiting++;

        sideCounts[name][type] = (sideCounts[name][type] || 0) + 1;
      }
    }

    function dominant(side) {
      const entries = Object.entries(sideCounts[side])
        .filter(([name]) => name !== "WAITING")
        .sort((a, b) => b[1] - a[1]);

      return entries.length ? entries[0][0] : "WAITING";
    }

    return {
      status: counts.waiting === nearby.length * 2 ? "WAITING" : "SUCCESS",
      expiry,
      CE: dominant("CE"),
      PE: dominant("PE"),
      longBuildup: counts.longBuildup,
      shortBuildup: counts.shortBuildup,
      shortCovering: counts.shortCovering,
      longUnwinding: counts.longUnwinding,
      neutral: counts.neutral,
      waiting: counts.waiting,
      contractsAnalyzed: nearby.length * 2,
      unit: "strike classifications",
      method: "OI change + LTP compared with previous close",
      note: "Classification is based on available option-chain data. It is not a guaranteed market direction."
    };
  } catch (e) {
    return {
      status: "WAITING",
      CE: "WAITING",
      PE: "WAITING",
      longBuildup: 0,
      shortBuildup: 0,
      shortCovering: 0,
      longUnwinding: 0,
      note: e.message
    };
  }
}

function makeTradePlan(t1, t5, t15, price, volatility) {
  const aligned = [t1.trend, t5.trend, t15.trend];

  let signal = "WAIT";
  let bias = "NEUTRAL";
  let reason = "All three timeframes are not aligned.";

  if (aligned.every(x => x === "BULLISH")) {
    signal = "BUY CE";
    bias = "BULLISH";
    reason = "1m, 5m and 15m trends are bullish.";
  } else if (aligned.every(x => x === "BEARISH")) {
    signal = "BUY PE";
    bias = "BEARISH";
    reason = "1m, 5m and 15m trends are bearish.";
  }

  if (
    signal === "WAIT" ||
    !price ||
    volatility === null ||
    volatility <= 0
  ) {
    return {
      bias,
      signal: "WAIT",
      entry: null,
      sl: null,
      t1: null,
      t2: null,
      reason
    };
  }

  const distance = volatility;

  return {
    bias,
    signal,
    entry: price,
    sl: signal === "BUY CE"
      ? price - distance
      : price + distance,
    t1: signal === "BUY CE"
      ? price + distance
      : price - distance,
    t2: signal === "BUY CE"
      ? price + distance * 2
      : price - distance * 2,
    reason: reason + " Entry, SL and targets are index points, not option premium."
  };
}

/* STATUS */
app.get("/api/status", (req, res) => {
  res.json({
    status: "success",
    connected: !!TOKEN,
    message: TOKEN ? "UPSTOX TOKEN FOUND" : "UPSTOX TOKEN MISSING"
  });
});

/* INDEXES */
app.get("/api/indexes", (req, res) => {
  res.json({
    status: "success",
    indexes: Object.entries(INDEXES).map(([id, x]) => ({
      id,
      name: x.name
    }))
  });
});

/* LIVE QUOTE */
app.get("/api/quote", async (req, res) => {
  try {
    const index = getIndex(req.query.index);

    const [q, full] = await Promise.all([
      getQuote(index),
      getFullQuote(index).catch(() => ({}))
    ]);

    const close = num(full.ohlc?.close || full.close_price);
    const change = close ? q.ltp - close : 0;

    res.json({
      status: "success",
      index: INDEXES[index].name,
      ltp: q.ltp,
      close,
      change,
      changePercent: close ? change / close * 100 : 0
    });
  } catch (e) {
    res.status(500).json({
      status: "error",
      message: e.message
    });
  }
});

/* EXPIRIES */
app.get("/api/expiries", async (req, res) => {
  try {
    const index = getIndex(req.query.index);
    const contracts = await getContracts(index);

    const today = new Date().toLocaleDateString("en-CA", {
      timeZone: "Asia/Kolkata"
    });

    const expiries = [...new Set(
      contracts.map(x => x.expiry).filter(x => x && x >= today)
    )].sort();

    res.json({ status: "success", expiries });
  } catch (e) {
    res.status(500).json({
      status: "error",
      message: e.message
    });
  }
});

/* LIVE OPTION CHAIN */
app.get("/api/option-chain", async (req, res) => {
  try {
    const index = getIndex(req.query.index);
    const contracts = await getContracts(index);

    const expiry = req.query.expiry || nearestExpiry(contracts);
    if (!expiry) throw new Error("No expiry available");

    const raw = await getOptionChain(index, expiry);
    const rows = raw || [];

    const spot = num(rows[0]?.underlying_spot_price);

    const formatted = rows.map(row => {
      const c = normalizeSide(row.call_options);
      const p = normalizeSide(row.put_options);

      return {
        strike: num(row.strike_price),
        call: c,
        put: p
      };
    });

    const total = formatted.reduce((a, r) => {
      a.callOI += r.call.oi;
      a.putOI += r.put.oi;
      a.callChangeOI += r.call.oiChange || 0;
      a.putChangeOI += r.put.oiChange || 0;
      a.callVolume += r.call.volume;
      a.putVolume += r.put.volume;
      a.callBidQty += r.call.bidQty;
      a.callAskQty += r.call.askQty;
      a.putBidQty += r.put.bidQty;
      a.putAskQty += r.put.askQty;
      return a;
    }, {
      callOI: 0,
      putOI: 0,
      callChangeOI: 0,
      putChangeOI: 0,
      callVolume: 0,
      putVolume: 0,
      callBidQty: 0,
      callAskQty: 0,
      putBidQty: 0,
      putAskQty: 0
    });

    res.json({
      status: "success",
      index: INDEXES[index].name,
      expiry,
      spot,
      pcr: total.callOI ? total.putOI / total.callOI : null,
      maxPain: maxPain(rows),
      total,
      rows: formatted
    });
  } catch (e) {
    res.status(500).json({
      status: "error",
      message: e.message
    });
  }
});

/* TECHNICAL ANALYSIS */
app.get("/api/analysis", async (req, res) => {
  try {
    const index = getIndex(req.query.index);

    const [quote, candles, oiBuildup] = await Promise.all([
      getQuote(index),
      getCandles(index),
      getOiBuildup(index)
    ]);

    const candles5 = aggregateCandles(candles, 5);
    const candles15 = aggregateCandles(candles, 15);
    const candles60 = aggregateCandles(candles, 60);

    const t1 = trend(candles);
    const t5 = trend(candles5);
    const t15 = trend(candles15);

    const candlePattern = detectCandlePattern(candles);

    const indicators = {
      ema20: t1.ema20,
      ema50: t1.ema50,
      rsi: rsi(candles),
      atr: atr(candles),
      adx: adx(candles),
      adxPeriod: 14
    };

    const structure1 = marketStructure(candles);
    const structure5 = marketStructure(candles5);
    const structure15 = marketStructure(candles15);
    const structure60 = marketStructure(candles60);

    const hour = lastHourActivity(candles);

    const plan = makeTradePlan(
      t1,
      t5,
      t15,
      quote.ltp,
      indicators.atr
    );
    
const current = candles.length
  ? candles[candles.length - 1]
  : null;
    res.json({
      status: "success",
      index: INDEXES[index].name,
      ltp: quote.ltp,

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

      indicators,
      
      candlePattern,

      marketStructure: {
        trend: structure5.trend,
        continuation: structure5.continuation,
        bos: structure5.bos,
        choch: structure5.choch,
        swingHigh: structure5.swingHigh,
        swingLow: structure5.swingLow,
        support: structure5.support,
        resistance: structure5.resistance,
        "1h": structure60.trend,
        "15m": structure15.trend,
        "5m": structure5.trend
      },
            candles: {
        "1m": candles.slice(-500),
        "5m": candles5.slice(-300),
        "15m": candles15.slice(-200)
      },

      lastHour: hour,
      oiBuildup,

      depth: {
        status: "TOP OF BOOK ONLY",
        connected: false,
        fullDepthConnected: false,
        totalBuyQty: null,
        totalSellQty: null,
        imbalance: "FULL DEPTH NOT CONNECTED",
        levels: [],
        note: "Five-level market depth requires a live market WebSocket feed."
      },

      scalper: {
        status: "NOT CONNECTED",
        tenSecondConfirmation: "NOT CONNECTED",
        note: "10-second tick confirmation requires WebSocket."
      },

      bias: plan.bias,
      signal: plan.signal,
      entry: plan.entry,
      sl: plan.sl,
      t1: plan.t1,
      t2: plan.t2,
      reason: plan.reason,

      candlesAvailable: candles.length,
      candles5mAvailable: candles5.length,
      candles15mAvailable: candles15.length,
      currentCandle: current
    });
  } catch (e) {
    res.status(500).json({
      status: "error",
      message: e.message
    });
  }
});
/* ================= PAGE 3 PREDICTION + TRAILING API =================
   Uses existing helpers: getIndex, getQuote, getCandles, trend, rsi,
   atr, adx, marketStructure, getOiBuildup, getContracts,
   nearestExpiry, getOptionChain, normalizeSide.
   This is a transparent rule-based scoring engine, NOT a trained ML model.
*/
const predictionState = new Map();

function clampScore(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function scorePrediction(analysis, chain) {
  const t1 = analysis.timeframes?.["1m"]?.trend;
  const t5 = analysis.timeframes?.["5m"]?.trend;
  const t15 = analysis.timeframes?.["15m"]?.trend;
  const ind = analysis.indicators || {};
  const oi = analysis.oiBuildup || {};
  const total = chain?.total || {};
  let up = 0, down = 0;
  const reasons = [];

  const add = (side, points, reason) => {
    if (side === "UP") up += points;
    if (side === "DOWN") down += points;
    if (reason) reasons.push((side === "UP" ? "Bullish: " : "Bearish: ") + reason);
  };

  if (t1 === "BULLISH") add("UP", 18, "1-minute trend bullish");
  else if (t1 === "BEARISH") add("DOWN", 18, "1-minute trend bearish");

  if (t5 === "BULLISH") add("UP", 15, "5-minute trend bullish");
  else if (t5 === "BEARISH") add("DOWN", 15, "5-minute trend bearish");

  if (t15 === "BULLISH") add("UP", 8, "15-minute trend bullish");
  else if (t15 === "BEARISH") add("DOWN", 8, "15-minute trend bearish");

  if (Number.isFinite(ind.rsi)) {
    if (ind.rsi >= 55 && ind.rsi <= 72) add("UP", 10, "RSI momentum supportive (" + ind.rsi.toFixed(1) + ")");
    else if (ind.rsi <= 45 && ind.rsi >= 28) add("DOWN", 10, "RSI momentum negative (" + ind.rsi.toFixed(1) + ")");
    else if (ind.rsi > 72) reasons.push("RSI elevated; avoid chasing upside");
    else if (ind.rsi < 28) reasons.push("RSI depressed; avoid chasing downside");
  }

  const struct = analysis.marketStructure || {};
  if (String(struct.bos).includes("BULLISH")) add("UP", 10, "bullish market-structure break");
  if (String(struct.bos).includes("BEARISH")) add("DOWN", 10, "bearish market-structure break");
  if (String(struct.choch).includes("BULLISH")) add("UP", 5, "bullish change of character");
  if (String(struct.choch).includes("BEARISH")) add("DOWN", 5, "bearish change of character");

  const ceOI = Number(total.callChangeOI || 0);
  const peOI = Number(total.putChangeOI || 0);
  if (ceOI < 0 && peOI > 0) add("UP", 12, "near-market aggregate CE OI falling while PE OI rising");
  else if (ceOI > 0 && peOI < 0) add("DOWN", 12, "near-market aggregate PE OI falling while CE OI rising");

  if (oi.CE === "SHORT COVERING" || oi.CE === "LONG BUILDUP") add("UP", 5, "CE option positioning supportive");
  if (oi.PE === "SHORT COVERING" || oi.PE === "LONG BUILDUP") add("DOWN", 5, "PE option positioning supportive");

  const gap = Math.abs(up - down);
  const direction = gap < 12 ? "NEUTRAL" : up > down ? "BULLISH" : "BEARISH";
  const score = clampScore(Math.max(up, down));
  return {
    direction,
    upScore: clampScore(up),
    downScore: clampScore(down),
    score,
    reasons,
    summary: direction === "NEUTRAL"
      ? "Signals are mixed or insufficient. Wait for stronger agreement."
      : direction + " bias from currently available live price, technical and option-chain fields. This is a score, not a probability of profit."
  };
}

function findAtmRow(rows, spot) {
  if (!Array.isArray(rows) || !rows.length || !spot) return null;
  return rows.reduce((best, row) =>
    !best || Math.abs(Number(row.strike_price) - spot) < Math.abs(Number(best.strike_price) - spot) ? row : best, null);
}

app.get("/api/prediction", async (req, res) => {
  try {
    const index = getIndex(req.query.index);
    const [quote, candles, oiBuildup, contracts] = await Promise.all([
      getQuote(index), getCandles(index), getOiBuildup(index), getContracts(index)
    ]);
    const expiry = nearestExpiry(contracts);
    if (!expiry) throw new Error("No upcoming option expiry found");
    const rawChain = await getOptionChain(index, expiry);
    const rows = rawChain || [];
    const spot = Number(rows[0]?.underlying_spot_price || quote.ltp);
    const chainRows = rows.slice().sort((a,b) => Number(a.strike_price)-Number(b.strike_price));
    const atm = findAtmRow(chainRows, spot);
    const ce = normalizeSide(atm?.call_options);
    const pe = normalizeSide(atm?.put_options);

    const c5 = aggregateCandles(candles, 5);
    const c15 = aggregateCandles(candles, 15);
    const t1 = trend(candles), t5 = trend(c5), t15 = trend(c15);
    const indicators = { rsi: rsi(candles), atr: atr(candles), adx: adx(candles) };
    const structure = marketStructure(candles);
    const analysis = {
      timeframes: {"1m":t1,"5m":t5,"15m":t15},
      indicators, marketStructure: structure, oiBuildup
    };
    const prediction = scorePrediction(analysis, {total: {
      callChangeOI: rows.reduce((s,r)=>s+(normalizeSide(r.call_options).oiChange || 0),0),
      putChangeOI: rows.reduce((s,r)=>s+(normalizeSide(r.put_options).oiChange || 0),0)
    }});

    const earlySide = prediction.direction === "BULLISH" ? "BUY CE" :
      prediction.direction === "BEARISH" ? "BUY PE" : "WAIT";
    const fiveMinuteConfirmed = earlySide !== "WAIT" && t5.trend === (earlySide === "BUY CE" ? "BULLISH" : "BEARISH");
    const atrValue = Number(indicators.atr);
    const validATR = Number.isFinite(atrValue) && atrValue > 0;
    const canSignal = earlySide !== "WAIT" && prediction.score >= 45 && validATR;
    const signal = canSignal ? earlySide : "WAIT";
    const distance = validATR ? Math.max(atrValue * 0.8, quote.ltp * 0.0005) : null;
    const entry = signal === "WAIT" ? null : quote.ltp;
    const initialSL = entry === null ? null : signal === "BUY CE" ? entry-distance : entry+distance;
    const target1 = entry === null ? null : signal === "BUY CE" ? entry+distance : entry-distance;
    const target2 = entry === null ? null : signal === "BUY CE" ? entry+distance*1.8 : entry-distance*1.8;

        
    let state = predictionState.get(index) || null;

    function createLockedTrade() {
      return {
        side: signal,
        strike: atm ? Number(atm.strike_price) : null,
        entry: quote.ltp,
        initialSL,
        activeSL: initialSL,
        target1,
        target2,
        distance,
        best: quote.ltp,
        target1Hit: false,
        completed: false,
        readyForNewSignal: false,
        exitStatus: "MONITORING",
        createdAt: Date.now()
      };
    }

    // First valid signal
    if (!state && signal !== "WAIT") {
      state = createLockedTrade();
    }

    // Completed trade: wait for a fresh signal
    else if (state && state.completed) {
  if (signal === "WAIT") {
    state.readyForNewSignal = true;
  }
  else if (
    signal !== "WAIT" &&
    (state.readyForNewSignal || signal !== state.side)
  ) {
    state = createLockedTrade();
  }
}

    // Existing trade: never overwrite its entry or targets
    else if (state && !state.completed) {

      const isCE = state.side === "BUY CE";

      // Update best favorable price
      if (isCE) {
        state.best = Math.max(state.best, quote.ltp);
      } else {
        state.best = Math.min(state.best, quote.ltp);
      }

      // Update trailing SL only in favorable direction
      if (fiveMinuteConfirmed && state.distance > 0) {
        if (isCE) {
          state.activeSL = Math.max(
            state.activeSL,
            state.best - state.distance
          );
        } else {
          state.activeSL = Math.min(
            state.activeSL,
            state.best + state.distance
          );
        }
      }

      // Target 1 milestone
      if (!state.target1Hit) {
        if (
          (isCE && quote.ltp >= state.target1) ||
          (!isCE && quote.ltp <= state.target1)
        ) {
          state.target1Hit = true;
          state.exitStatus = "T1 HIT - RUNNING TO T2";
        }
      }

      // Stop loss hit
      if (
        (isCE && quote.ltp <= state.activeSL) ||
        (!isCE && quote.ltp >= state.activeSL)
      ) {
        state.completed = true;
        state.exitStatus = "SL HIT - TRADE COMPLETE";
      }

      // Target 2 hit
      else if (
        (isCE && quote.ltp >= state.target2) ||
        (!isCE && quote.ltp <= state.target2)
      ) {
        state.completed = true;
        state.exitStatus = "T2 HIT - TRADE COMPLETE";
      }

      else if (!state.target1Hit) {
        state.exitStatus = "MONITORING";
      }
    }

    predictionState.set(index, state);
;

    
    
    res.json({
      status:"success", index:INDEXES[index].name, spot:quote.ltp,
      prediction,
      entry:{
        signal,
        reason: signal === "WAIT" ? "Prediction score/ATR not sufficient." :
          (fiveMinuteConfirmed ? "1-minute early signal with 5-minute trend confirmation." : "1-minute early signal; 5-minute confirmation pending."),
        fiveMinuteConfirmed
      },
      
      tradePlan: {
        optionSide: state?.side || "WAIT",
        strike: state?.strike ?? null,
        cePremium: ce.ltp,
        pePremium: pe.ltp,
        entry: state?.entry ?? null,
        stopLoss: state?.initialSL ?? null,
        target1: state?.target1 ?? null,
        target2: state?.target2 ?? null,
        target1Hit: state?.target1Hit || false,
        completed: state?.completed || false,
        status: state?.exitStatus || "NO ACTIVE SETUP",
        note: "Entry/SL/targets are locked index points, not option premium."
      },

      
      trailing: {
        initialSL: state?.initialSL ?? null,
        activeSL: state?.activeSL ?? null,
        mode: state && !state.completed
          ? "LOCKED TRADE - TRAILING"
          : "INACTIVE",
        exitStatus: state?.exitStatus || "NO ACTIVE SETUP",
        note: "Alert calculation only. No broker order is placed or modified. State is in server memory."
      },

      dataQuality:{
        candleCount:candles.length, fiveMinuteCandleCount:c5.length,
        fifteenMinuteCandleCount:c15.length,
        tenSecondFeed:"NOT CONNECTED",
        modelType:"RULE-BASED DATA SCORE; NOT A TRAINED MACHINE-LEARNING MODEL"
      }
    });
  } catch (e) {
    res.status(500).json({status:"error",message:e.message});
  }
});
/* ================= END PAGE 3 PREDICTION API ================= */


let marketSocket = null;
let marketFeedStatus = "DISCONNECTED";
let liveMarketData = {};
let liveTickHistory = {};
let feedProto = null;

async function startMarketDataFeed() {
  try {
    marketFeedStatus = "CONNECTING";

    if (!feedProto) {
      const root = await protobuf.load(
        path.join(__dirname, "MarketDataFeedV3.proto")
      );

      feedProto = root.lookupType(
        "com.upstox.marketdatafeederv3udapi.rpc.proto.FeedResponse"
      );
    }

    const auth = await upstoxGet(
      "/v3/feed/market-data-feed/authorize"
    );

    const wsUrl = auth.authorized_redirect_uri;

    marketSocket = new WebSocket(wsUrl, {
      followRedirects: true,
      headers: {
        Accept: "*/*"
      }
    });

    marketSocket.on("open", () => {
      marketFeedStatus = "CONNECTED";

      marketSocket.send(JSON.stringify({
        guid: "rushi-live-feed",
        method: "sub",
        data: {
          mode: "ltpc",
          instrumentKeys: [
            "NSE_INDEX|Nifty 50",
            "NSE_INDEX|Nifty Bank",
            "BSE_INDEX|SENSEX"
          ]
        }
      }));
    });

    marketSocket.on("message", (buffer) => {
      try {
        const decoded = feedProto.decode(buffer);
        const data = feedProto.toObject(decoded, {
          longs: String,
          enums: String,
          defaults: true
        });

        if (data.feeds) {
          for (const [key, feed] of Object.entries(data.feeds)) {
            const ltpc = feed.ltpc || feed.fullFeed?.indexFF?.ltpc;

            if (ltpc) {
              liveMarketData[key] = {
                ltp: ltpc.ltp,
                timestamp: Date.now()
              };
              if (!liveTickHistory[key]) {
  liveTickHistory[key] = [];
}

liveTickHistory[key].push({
  ltp: Number(ltpc.ltp),
  timestamp: Date.now()
});

if (liveTickHistory[key].length > 500) {
  liveTickHistory[key].shift();
}
            }
          }
        }
      } catch (error) {
        console.error("Feed decode error:", error.message);
      }
    });

    marketSocket.on("error", (error) => {
      marketFeedStatus = "ERROR";
      console.error("WebSocket error:", error.message);
    });

    marketSocket.on("close", () => {
      marketFeedStatus = "DISCONNECTED";
      console.log("Market WebSocket disconnected");
    });

  } catch (error) {
    marketFeedStatus = "ERROR";
    console.error("Market Feed error:", error.message);
  }
}

app.get("/api/live-feed", (req, res) => {
  res.json({
    status: marketFeedStatus,
    data: liveMarketData
  });
});
app.get("/api/scanner-10s", (req, res) => {
  const now = Date.now();
  const result = {};

  for (const [key, ticks] of Object.entries(liveTickHistory)) {
    const recent = ticks.filter(
      t => now - t.timestamp <= 10000
    );

    if (recent.length < 2) {
      result[key] = {
        signal: "WAIT",
        reason: "Not enough live ticks"
      };
      continue;
    }

    const first = recent[0].ltp;
    const last = recent[recent.length - 1].ltp;
    const change = last - first;
    const changePercent = (change / first) * 100;

    let signal = "WAIT";

    if (change > 0) signal = "BUY";
    if (change < 0) signal = "SELL";

    result[key] = {
      signal,
      firstPrice: first,
      currentPrice: last,
      change: Number(change.toFixed(2)),
      changePercent: Number(changePercent.toFixed(4)),
      ticks: recent.length
    };
  }

  res.json({
    status: "success",
    timeframe: "10 seconds",
    data: result
  });
});

/* PAGE ROUTE */
app.get("*", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log("RUSHI NIFTY LIVE PRO running on port " + PORT);
  startMarketDataFeed();
});
