
require("dotenv").config();

const express = require("express");
const path = require("path");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;

const BASE = "https://api.upstox.com/v2";
const V3 = "https://api.upstox.com/v3";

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

function cacheGet(key, seconds) {
  const item = cache.get(key);
  if (!item) return null;

  if (Date.now() - item.time > seconds * 1000) {
    cache.delete(key);
    return null;
  }

  return item.data;
}

function cacheSet(key, data) {
  cache.set(key, {
    time: Date.now(),
    data
  });
}

async function apiGet(url) {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN missing");
  }

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${TOKEN}`
    }
  });

  const json = await response.json();

  if (!response.ok) {
    throw new Error(
      json.message || `Upstox API error ${response.status}`
    );
  }

  return json.data;
}

function encodeKey(key) {
  return encodeURIComponent(key);
}

function indiaDate(offset = 0) {
  const date = new Date(
    Date.now() + offset * 86400000
  );

  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(date);
}

function normalizeCandles(data) {
  if (!Array.isArray(data)) return [];

  return data.map(c => ({
    time: c[0],
    open: Number(c[1]),
    high: Number(c[2]),
    low: Number(c[3]),
    close: Number(c[4]),
    volume: Number(c[5] || 0),
    oi: Number(c[6] || 0)
  })).filter(c =>
    c.time &&
    Number.isFinite(c.close) &&
    Number.isFinite(c.open)
  );
}

async function getCandles(indexId) {
  const cached = cacheGet(`candles_${indexId}`, 10);
  if (cached) return cached;

  const index = INDEXES[indexId];
  if (!index) throw new Error("Invalid index");

  const key = encodeKey(index.key);

  const intradayUrl =
    `${V3}/historical-candle/intraday/${key}/minutes/1`;

  const historicalUrl =
    `${V3}/historical-candle/${key}/minutes/1/` +
    `${indiaDate(0)}/${indiaDate(-28)}`;

  const results = await Promise.allSettled([
    apiGet(intradayUrl),
    apiGet(historicalUrl)
  ]);

  const intradayOK = results[0].status === "fulfilled";
  const historicalOK = results[1].status === "fulfilled";

  const intraday = intradayOK
    ? normalizeCandles(results[0].value.candles)
    : [];

  const historical = historicalOK
    ? normalizeCandles(results[1].value.candles)
    : [];

  const merged = new Map();

  [...historical, ...intraday].forEach(c => {
    merged.set(c.time, c);
  });

  const candles = [...merged.values()]
    .sort((a, b) =>
      new Date(a.time) - new Date(b.time)
    );

  const last = candles[candles.length - 1];

  const ageSeconds = last
    ? Math.max(
        0,
        Math.floor(
          (Date.now() - new Date(last.time).getTime()) / 1000
        )
      )
    : null;

  const isFresh =
    ageSeconds !== null &&
    ageSeconds <= 180;

  candles.meta = {
    source: "Upstox V3 REST API",
    intradayApi: intradayOK,
    historicalApi: historicalOK,
    lastCandleTime: last?.time || null,
    ageSeconds,
    isFresh,
    status: isFresh ? "FRESH" : "STALE",
    intradayError: intradayOK
      ? null
      : String(results[0].reason)
  };

  cacheSet(`candles_${indexId}`, candles);

  return candles;
}

function ema(values, period) {
  if (!values || values.length < period) return null;

  const multiplier = 2 / (period + 1);

  let result = values
    .slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result =
      (values[i] - result) * multiplier + result;
  }

  return result;
}

function aggregateCandles(candles, minutes) {
  const groups = new Map();

  candles.forEach(c => {
    const ms = new Date(c.time).getTime();
    if (!Number.isFinite(ms)) return;

    const istMs = ms + 330 * 60000;
    const bucketIst =
      Math.floor(istMs / (minutes * 60000)) *
      (minutes * 60000);

    const bucketUtcMs = bucketIst - 330 * 60000;
    const bucketTime = new Date(bucketUtcMs).toISOString();

    if (!groups.has(bucketTime)) {
      groups.set(bucketTime, {
        time: bucketTime,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        oi: c.oi
      });
    } else {
      const g = groups.get(bucketTime);
      g.high = Math.max(g.high, c.high);
      g.low = Math.min(g.low, c.low);
      g.close = c.close;
      g.volume += c.volume;
      g.oi = c.oi;
    }
  });

  return [...groups.values()]
    .sort((a, b) =>
      new Date(a.time) - new Date(b.time)
    );
}

function rsi(values, period = 14) {
  if (values.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const diff = values[i] - values[i - 1];

    if (diff > 0) gains += diff;
    else losses -= diff;
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < values.length; i++) {
    const diff = values[i] - values[i - 1];

    avgGain =
      (avgGain * (period - 1) + Math.max(diff, 0)) /
      period;

    avgLoss =
      (avgLoss * (period - 1) + Math.max(-diff, 0)) /
      period;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

function trendData(candles) {
  const closes = candles.map(c => c.close);

  if (closes.length < 50) {
    return {
      trend: "WAITING FOR DATA",
      ema9: null,
      ema20: null,
      ema50: null,
      rsi: null
    };
  }

  const e9 = ema(closes, 9);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const current = closes[closes.length - 1];

  let trend = "SIDEWAYS";

  if (current > e9 && e9 > e20 && e20 > e50) {
    trend = "BULLISH";
  } else if (
    current < e9 &&
    e9 < e20 &&
    e20 < e50
  ) {
    trend = "BEARISH";
  }

  return {
    trend,
    close: current,
    ema9: e9,
    ema20: e20,
    ema50: e50,
    rsi: rsi(closes)
  };
}

function marketStructure(candles, fresh) {
  if (!fresh) {
    return {
      status: "STALE",
      trend: "WAIT",
      bos: null,
      choch: null,
      swingHigh: null,
      swingLow: null
    };
  }

  if (candles.length < 10) {
    return { status: "WAITING FOR DATA" };
  }

  const recent = candles.slice(-30);

  const swingHigh = Math.max(...recent.map(c => c.high));
  const swingLow = Math.min(...recent.map(c => c.low));

  const previous = candles.slice(-60, -30);

  const previousHigh = previous.length
    ? Math.max(...previous.map(c => c.high))
    : null;

  const previousLow = previous.length
    ? Math.min(...previous.map(c => c.low))
    : null;

  const close = candles[candles.length - 1].close;

  let bos = "NONE";
  let choch = "NONE";

  if (previousHigh && close > previousHigh) bos = "BULLISH BOS";
  if (previousLow && close < previousLow) bos = "BEARISH BOS";

  if (bos === "BULLISH BOS" && close < swingLow) {
    choch = "BEARISH CHoCH";
  }

  if (bos === "BEARISH BOS" && close > swingHigh) {
    choch = "BULLISH CHoCH";
  }

  return {
    status: "LIVE",
    swingHigh,
    swingLow,
    bos,
    choch
  };
}

function technicalAnalysis(candles) {
  const one = candles;
  const five = aggregateCandles(candles, 5);
  const fifteen = aggregateCandles(candles, 15);

  return {
    "1m": trendData(one),
    "5m": trendData(five),
    "15m": trendData(fifteen),
    structure: marketStructure(candles, candles.meta.isFresh)
  };
}

function supportResistance(candles) {
  if (candles.length < 20) {
    return { support: null, resistance: null };
  }

  const recent = candles.slice(-30);

  return {
    support: Math.min(...recent.map(c => c.low)),
    resistance: Math.max(...recent.map(c => c.high))
  };
}

function pressure(candles) {
  const recent = candles.slice(-10);

  let buying = 0;
  let selling = 0;

  recent.forEach(c => {
    const range = c.high - c.low;
    if (range <= 0) return;

    const buyRatio = (c.close - c.low) / range;

    buying += buyRatio * c.volume;
    selling += (1 - buyRatio) * c.volume;
  });

  const total = buying + selling;

  return {
    buying,
    selling,
    buyPercent: total ? buying / total * 100 : 0,
    sellPercent: total ? selling / total * 100 : 0,
    bias: buying > selling ? "BUYING HIGHER" : "SELLING HIGHER"
  };
}

async function getQuote(indexId) {
  const index = INDEXES[indexId];
  if (!index) throw new Error("Invalid index");

  const key = encodeKey(index.key);

  const data = await apiGet(
    `${BASE}/market-quote/ltp?instrument_key=${key}`
  );

  const item = Object.values(data)[0];

  return {
    name: index.name,
    ltp: item?.last_price ?? null,
    instrumentToken: item?.instrument_token ?? null
  };
}

async function getExpiry(indexId) {
  const key = encodeKey(INDEXES[indexId].key);

  const data = await apiGet(
    `${BASE}/option/contract?instrument_key=${key}`
  );

  const expiries = [
    ...new Set(
      data.map(x => x.expiry).filter(Boolean)
    )
  ].sort();

  return expiries;
}

async function getOptionChain(indexId, expiry) {
  const key = encodeKey(INDEXES[indexId].key);

  const data = await apiGet(
    `${BASE}/option/chain?instrument_key=${key}` +
    `&expiry_date=${encodeURIComponent(expiry)}`
  );

  const rows = data || [];

  let callOI = 0;
  let putOI = 0;
  let callVolume = 0;
  let putVolume = 0;

  const strikes = rows.map(row => {
    const ce = row.call_options || {};
    const pe = row.put_options || {};

    const ceM = ce.market_data || {};
    const peM = pe.market_data || {};

    callOI += Number(ceM.oi || 0);
    putOI += Number(peM.oi || 0);

    callVolume += Number(ceM.volume || 0);
    putVolume += Number(peM.volume || 0);

    return {
      strike: row.strike_price,
      call: {
        ltp: ceM.ltp ?? null,
        oi: ceM.oi ?? 0,
        volume: ceM.volume ?? 0,
        instrumentKey: ce.instrument_key ?? null,
        bidPrice: ceM.bid_price ?? null,
        askPrice: ceM.ask_price ?? null
      },
      put: {
        ltp: peM.ltp ?? null,
        oi: peM.oi ?? 0,
        volume: peM.volume ?? 0,
        instrumentKey: pe.instrument_key ?? null,
        bidPrice: peM.bid_price ?? null,
        askPrice: peM.ask_price ?? null
      }
    };
  });

  const totalOI = callOI + putOI;
  const pcr = callOI ? putOI / callOI : null;

  let maxPain = null;
  let minimumPain = Infinity;

  strikes.forEach(s => {
    let pain = 0;

    strikes.forEach(x => {
      pain +=
        Math.max(0, s.strike - x.strike) * x.call.oi +
        Math.max(0, x.strike - s.strike) * x.put.oi;
    });

    if (pain < minimumPain) {
      minimumPain = pain;
      maxPain = s.strike;
    }
  });

  return {
    expiry,
    callOI,
    putOI,
    totalOI,
    callVolume,
    putVolume,
    pcr,
    maxPain,
    activity:
      callVolume > putVolume
        ? "CE ACTIVITY HIGHER"
        : "PE ACTIVITY HIGHER",
    strikes
  };
}

function premiumOption(chain, spot, technical) {
  if (!chain || !chain.strikes?.length) return null;

  const sorted = [...chain.strikes].sort(
    (a, b) =>
      Math.abs(a.strike - spot) -
      Math.abs(b.strike - spot)
  );

  const atm = sorted[0];

  if (!atm) return null;

  const one = technical["1m"];
  const five = technical["5m"];

  const bullish =
    one.trend === "BULLISH" &&
    five.trend === "BULLISH";

  const bearish =
    one.trend === "BEARISH" &&
    five.trend === "BEARISH";

  if (!bullish && !bearish) return null;

  const side = bullish ? "CE" : "PE";
  const option = side === "CE" ? atm.call : atm.put;

  if (!option.ltp || option.ltp <= 0) return null;

  const entry = option.ltp;
  const stopLoss = Number((entry * 0.85).toFixed(2));
  const target = Number((entry * 1.20).toFixed(2));

  return {
    type: side,
    strike: atm.strike,
    premium: entry,
    instrumentKey: option.instrumentKey,
    entry,
    target,
    stopLoss,
    exitRule: "Exit if premium falls below stop loss or trend reverses",
    status: "ANALYSIS ONLY"
  };
}

async function buildAnalysis(indexId) {
  const [quote, candles] = await Promise.all([
    getQuote(indexId),
    getCandles(indexId)
  ]);

  const technical = technicalAnalysis(candles);

  return {
    index: quote.name,
    spot: quote.ltp,
    candleInfo: candles.meta,
    technical,
    supportResistance: supportResistance(candles),
    pressure: pressure(candles),
    lastHour: candles.slice(-60)
  };
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.get("/premium", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "premium.html"));
});

app.get("/api/status", (req, res) => {
  res.json({
    status: "success",
    connected: Boolean(TOKEN),
    server: "RUSHI NIFTY LIVE PRO",
    time: new Date().toISOString(),
    indexes: Object.keys(INDEXES)
  });
});

app.get("/api/indexes", (req, res) => {
  res.json(INDEXES);
});

app.get("/api/quote", async (req, res) => {
  try {
    const index = req.query.index || "nifty";
    res.json({
      status: "success",
      ...(await getQuote(index))
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/expiries", async (req, res) => {
  try {
    const index = req.query.index || "nifty";

    res.json({
      status: "success",
      expiries: await getExpiry(index)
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
    const index = req.query.index || "nifty";
    const expiries = await getExpiry(index);

    const expiry = req.query.expiry || expiries[0];

    if (!expiry) {
      throw new Error("No expiry available");
    }

    res.json({
      status: "success",
      ...(await getOptionChain(index, expiry))
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/analysis", async (req, res) => {
  try {
    const index = req.query.index || "nifty";

    res.json({
      status: "success",
      ...(await buildAnalysis(index))
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.get("/api/premium-signal", async (req, res) => {
  try {
    const index = req.query.index || "nifty";

    const analysis = await buildAnalysis(index);
    const fresh = analysis.candleInfo.isFresh;

    let option = null;
    let signal = "WAIT";
    let reason = "TREND NOT ALIGNED";

    if (!fresh) {
      reason = "STALE CANDLE DATA";
    } else {
      const expiries = await getExpiry(index);
      const expiry = req.query.expiry || expiries[0];

      if (expiry) {
        const chain = await getOptionChain(index, expiry);

        option = premiumOption(
          chain,
          analysis.spot,
          analysis.technical
        );

        if (option) {
          signal = option.type;
          reason = "1M AND 5M TREND ALIGNED";
        }
      }
    }

    res.json({
      status: "success",
      index: analysis.index,
      spot: analysis.spot,
      signal,
      reason,
      option: signal === "WAIT" ? null : option,
      premiumPlan: signal === "WAIT"
        ? {
            entry: null,
            target: null,
            stopLoss: null
          }
        : {
            entry: option.entry,
            target: option.target,
            stopLoss: option.stopLoss
          },
      technical: analysis.technical,
      structure: analysis.technical.structure,
      supportResistance: analysis.supportResistance,
      pressure: analysis.pressure,
      candleInfo: analysis.candleInfo,
      dataInfo: {
        source: "Upstox REST API",
        refreshType: "REST polling with 10-second cache",
        candleCacheSeconds: 10,
        marketDepth: "Not connected",
        orderExecution: false
      }
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

app.use((error, req, res, next) => {
  res.status(500).json({
    status: "error",
    message: error.message
  });
});

app.listen(PORT, () => {
  console.log(
    `RUSHI NIFTY LIVE PRO running on port ${PORT}`
  );
});
