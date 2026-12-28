
require("dotenv").config();

const express = require("express");
const path = require("path");
const https = require("https");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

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

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function cached(key, ms, fn) {
  const old = cache.get(key);
  if (old && Date.now() - old.time < ms) {
    return Promise.resolve(old.value);
  }

  return fn().then(value => {
    cache.set(key, { time: Date.now(), value });
    return value;
  });
}

function upstoxGet(url) {
  return new Promise((resolve, reject) => {
    if (!TOKEN) return reject(new Error("UPSTOX_ACCESS_TOKEN missing"));

    const options = {
      hostname: "api.upstox.com",
      path: url,
      method: "GET",
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/json"
      }
    };

    const req = https.request(options, res => {
      let body = "";

      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        let json;

        try {
          json = JSON.parse(body);
        } catch {
          return reject(new Error("Invalid Upstox response"));
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(
            json.errors?.[0]?.message ||
            json.message ||
            `Upstox HTTP ${res.statusCode}`
          ));
        }

        resolve(json.data ?? json);
      });
    });

    req.on("error", reject);
    req.end();
  });
}

function getIndex(id) {
  const index = INDEXES[id || "nifty"];
  if (!index) throw new Error("Invalid index");
  return index;
}

function firstValue(obj) {
  if (!obj || typeof obj !== "object") return {};
  const keys = Object.keys(obj);
  return keys.length ? obj[keys[0]] : {};
}

function marketData(option) {
  return option?.market_data || {};
}

function ema(values, period) {
  if (values.length < period) return null;

  const k = 2 / (period + 1);
  let result = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result = values[i] * k + result * (1 - k);
  }

  return result;
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = values.length - period; i < values.length; i++) {
    const diff = values[i] - values[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }

  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function atr(candles, period = 14) {
  if (candles.length <= period) return null;

  const ranges = [];

  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];

    ranges.push(Math.max(
      c.high - c.low,
      Math.abs(c.high - prev.close),
      Math.abs(c.low - prev.close)
    ));
  }

  const recent = ranges.slice(-period);
  return recent.reduce((a, b) => a + b, 0) / recent.length;
}

function aggregateCandles(candles, minutes) {
  const groups = new Map();

  for (const c of candles) {
    const time = new Date(c.time).getTime();
    const bucket = Math.floor(time / (minutes * 60000));

    if (!groups.has(bucket)) {
      groups.set(bucket, {
        time: c.time,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume || 0
      });
    } else {
      const g = groups.get(bucket);
      g.high = Math.max(g.high, c.high);
      g.low = Math.min(g.low, c.low);
      g.close = c.close;
      g.volume += c.volume || 0;
    }
  }

  return [...groups.values()];
}

function analyzeTrend(candles) {
  const closes = candles.map(c => c.close);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const last = closes.at(-1);
  const strength = rsi(closes);

  if (e20 === null || e50 === null || last == null) {
    return {
      trend: "WAITING FOR DATA",
      ema20: e20,
      ema50: e50,
      rsi: strength
    };
  }

  let trend = "SIDEWAYS";

  if (e20 > e50 && last > e20) trend = "BULLISH";
  if (e20 < e50 && last < e20) trend = "BEARISH";

  return {
    trend,
    ema20: e20,
    ema50: e50,
    rsi: strength
  };
}

function marketStructure(candles) {
  if (candles.length < 10) {
    return { status: "WAITING FOR DATA" };
  }

  const recent = candles.slice(-20);
  const previous = recent.slice(0, -1);

  const swingHigh = Math.max(...previous.map(c => c.high));
  const swingLow = Math.min(...previous.map(c => c.low));
  const last = recent.at(-1);

  let structure = "RANGE";
  let event = "NONE";

  if (last.close > swingHigh) {
    structure = "BULLISH";
    event = "BOS";
  } else if (last.close < swingLow) {
    structure = "BEARISH";
    event = "BOS";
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
    return { status: "WAITING FOR DATA" };
  }

  const first = recent[0];
  const last = recent.at(-1);
  const high = Math.max(...recent.map(c => c.high));
  const low = Math.min(...recent.map(c => c.low));
  const volume = recent.reduce((a, c) => a + (c.volume || 0), 0);

  return {
    status: "LIVE",
    open: first.open,
    high,
    low,
    close: last.close,
    change: last.close - first.open,
    volume,
    candles: recent.length
  };
}

function getOiBuildup(chain) {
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

      const m = marketData(option);
      const ltp = num(m.ltp);
      const oi = num(m.oi);
      const prevOi = num(m.prev_oi);
      const close = num(m.close_price);

      if (ltp === null || oi === null || prevOi === null || close === null) {
        result[side].waiting++;
        continue;
      }

      const oiChange = oi - prevOi;
      const priceChange = ltp - close;

      if (oiChange > 0 && priceChange > 0) {
        result[side].longBuildup++;
      } else if (oiChange > 0 && priceChange < 0) {
        result[side].shortBuildup++;
      } else if (oiChange < 0 && priceChange > 0) {
        result[side].shortCovering++;
      } else if (oiChange < 0 && priceChange < 0) {
        result[side].longUnwinding++;
      } else {
        result[side].waiting++;
      }
    }
  }

  return result;
}

function maxPain(chain) {
  const strikes = chain.map(r => num(r.strike_price))
    .filter(v => v !== null);

  if (!strikes.length) return null;

  let bestStrike = null;
  let lowestPain = Infinity;

  for (const settlement of strikes) {
    let pain = 0;

    for (const row of chain) {
      const strike = num(row.strike_price);
      const ceOi = num(marketData(row.call_options).oi) || 0;
      const peOi = num(marketData(row.put_options).oi) || 0;

      pain += Math.max(0, settlement - strike) * ceOi;
      pain += Math.max(0, strike - settlement) * peOi;
    }

    if (pain < lowestPain) {
      lowestPain = pain;
      bestStrike = settlement;
    }
  }

  return bestStrike;
}

async function getQuote(indexId) {
  return cached("quote:" + indexId, 2000, async () => {
    const index = getIndex(indexId);
    const url = "/v2/market-quote/ltp?instrument_key=" +
      encodeURIComponent(index.key);

    const data = await upstoxGet(url);
    const quote = firstValue(data);

    const ltp = num(quote.last_price);
    const close = num(quote.ohlc?.close);

    return {
      index: index.name,
      ltp,
      close,
      change: ltp !== null && close !== null ? ltp - close : null,
      changePercent:
        ltp !== null && close !== null && close !== 0
          ? ((ltp - close) / close) * 100
          : null
    };
  });
}

async function getExpiries(indexId) {
  const index = getIndex(indexId);

  const data = await upstoxGet(
    "/v2/option/contract?instrument_key=" +
    encodeURIComponent(index.key)
  );

  const dates = [...new Set(
    (Array.isArray(data) ? data : [])
      .map(x => x.expiry)
      .filter(Boolean)
  )].sort();

  return dates;
}

async function getOptionChain(indexId, expiry) {
  return cached("chain:" + indexId + ":" + expiry, 5000, async () => {
    const index = getIndex(indexId);

    const url = "/v2/option/chain?instrument_key=" +
      encodeURIComponent(index.key) +
      "&expiry_date=" + encodeURIComponent(expiry);

    const data = await upstoxGet(url);
    return Array.isArray(data) ? data : [];
  });
}

async function getCandles(indexId) {
  return cached("candles:" + indexId, 10000, async () => {
    const index = getIndex(indexId);

    const url = "/v3/historical-candle/intraday/" +
      encodeURIComponent(index.key) + "/minutes/1";

    const data = await upstoxGet(url);

    return (data.candles || []).map(c => ({
      time: c[0],
      open: num(c[1]),
      high: num(c[2]),
      low: num(c[3]),
      close: num(c[4]),
      volume: num(c[5]) || 0,
      oi: num(c[6])
    })).reverse();
  });
}

function makeTradePlan(trends, quote, candles) {
  const bullish = ["1m", "5m", "15m"].every(
    t => trends[t]?.trend === "BULLISH"
  );

  const bearish = ["1m", "5m", "15m"].every(
    t => trends[t]?.trend === "BEARISH"
  );

  if ((!bullish && !bearish) || quote.ltp == null) {
    return {
      signal: "WAIT",
      reason: "All timeframe trends are not aligned",
      entry: null,
      sl: null,
      target1: null,
      target2: null
    };
  }

  const volatility = atr(candles) || quote.ltp * 0.002;
  const direction = bullish ? 1 : -1;
  const entry = quote.ltp;

  return {
    signal: bullish ? "BUY CE" : "BUY PE",
    reason: "1m, 5m and 15m trends aligned",
    entry,
    sl: entry - direction * volatility,
    target1: entry + direction * volatility * 1.5,
    target2: entry + direction * volatility * 2.5
  };
}

// STATUS
app.get("/api/status", (req, res) => {
  res.json({
    status: "success",
    connection: TOKEN ? "CONNECTED" : "TOKEN MISSING",
    serverTime: new Date().toISOString()
  });
});

// INDEX LIST
app.get("/api/indexes", (req, res) => {
  res.json({
    status: "success",
    indexes: Object.keys(INDEXES).map(id => ({
      id,
      name: INDEXES[id].name
    }))
  });
});

// LIVE QUOTE
app.get("/api/quote", async (req, res) => {
  try {
    const quote = await getQuote(req.query.index || "nifty");
    res.json({ status: "success", ...quote });
  } catch (e) {
    res.status(502).json({ status: "error", message: e.message });
  }
});

// EXPIRIES
app.get("/api/expiries", async (req, res) => {
  try {
    const expiries = await getExpiries(req.query.index || "nifty");
    res.json({ status: "success", expiries });
  } catch (e) {
    res.status(502).json({ status: "error", message: e.message });
  }
});

// OPTION CHAIN
app.get("/api/option-chain", async (req, res) => {
  try {
    const indexId = req.query.index || "nifty";
    const expiries = await getExpiries(indexId);
    const expiry = req.query.expiry || expiries[0];

    if (!expiry) {
      return res.status(404).json({
        status: "error",
        message: "No expiry available"
      });
    }

    const chain = await getOptionChain(indexId, expiry);
    const quote = await getQuote(indexId);

    const callOI = chain.reduce(
      (s, r) => s + (num(marketData(r.call_options).oi) || 0), 0
    );
    const putOI = chain.reduce(
      (s, r) => s + (num(marketData(r.put_options).oi) || 0), 0
    );

    const callVolume = chain.reduce(
      (s, r) => s + (num(marketData(r.call_options).volume) || 0), 0
    );
    const putVolume = chain.reduce(
      (s, r) => s + (num(marketData(r.put_options).volume) || 0), 0
    );

    res.json({
      status: "success",
      index: getIndex(indexId).name,
      expiry,
      spot: quote.ltp,
      pcr: callOI ? putOI / callOI : null,
      maxPain: maxPain(chain),
      callOI,
      putOI,
      totalOI: callOI + putOI,
      callVolume,
      putVolume,
      totalVolume: callVolume + putVolume,
      oiBuildup: getOiBuildup(chain),
      chain
    });
  } catch (e) {
    res.status(502).json({ status: "error", message: e.message });
  }
});

// TECHNICAL ANALYSIS + MARKET STRUCTURE + TRADE PLAN
app.get("/api/analysis", async (req, res) => {
  try {
    const indexId = req.query.index || "nifty";

    const [quote, candles] = await Promise.all([
      getQuote(indexId),
      getCandles(indexId)
    ]);

    const c1 = candles;
    const c5 = aggregateCandles(candles, 5);
    const c15 = aggregateCandles(candles, 15);

    const trends = {
      "1m": analyzeTrend(c1),
      "5m": analyzeTrend(c5),
      "15m": analyzeTrend(c15)
    };

    const structure = marketStructure(c5);
    const hour = lastHourActivity(candles);
    const tradePlan = makeTradePlan(trends, quote, c1);

    res.json({
      status: "success",
      index: getIndex(indexId).name,
      ltp: quote.ltp,
      change: quote.change,
      changePercent: quote.changePercent,

      trends,
      timeframes: trends,

      marketStructure: structure,
      lastHour: hour,

      support: structure.support ?? null,
      resistance: structure.resistance ?? null,

      tradePlan,

      dataInfo: {
        candleCount1m: c1.length,
        candleCount5m: c5.length,
        candleCount15m: c15.length,
        candleInterval: "1 minute source",
        marketDepth: "NOT CONNECTED",
        scalper10s: "NOT CONNECTED"
      },

      updatedAt: new Date().toISOString()
    });
  } catch (e) {
    res.status(502).json({
      status: "error",
      message: e.message
    });
  }
});

// ROOT
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`RUSHI NIFTY LIVE PRO running on port ${PORT}`);
});
