
const express = require("express");
const dotenv = require("dotenv");
const path = require("path");

dotenv.config();

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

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
    name: "BANKNIFTY",
    key: "NSE_INDEX|Nifty Bank"
  },
  sensex: {
    name: "SENSEX",
    key: "BSE_INDEX|SENSEX"
  }
};

const cache = new Map();

async function apiGet(url) {
  if (!TOKEN) throw new Error("UPSTOX_ACCESS_TOKEN missing");

  const response = await fetch(url, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${TOKEN}`
    }
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.message || `Upstox API error ${response.status}`);
  }

  return data.data;
}

function cached(key, seconds, loader) {
  const old = cache.get(key);

  if (old && Date.now() - old.time < seconds * 1000) {
    return Promise.resolve(old.value);
  }

  return loader().then(value => {
    cache.set(key, { time: Date.now(), value });
    return value;
  });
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
    const change = values[i] - values[i - 1];

    if (change > 0) gains += change;
    else losses -= change;
  }

  if (losses === 0) return 100;

  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

function getTrend(candles) {
  if (!candles || candles.length < 50) {
    return {
      trend: "WAITING FOR DATA",
      ema20: null,
      ema50: null,
      rsi: null,
      close: null
    };
  }

  const closes = candles.map(c => Number(c[4]));
  const close = closes[closes.length - 1];
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const rv = rsi(closes);

  let trend = "SIDEWAYS";

  if (close > e20 && e20 > e50) trend = "BULLISH";
  if (close < e20 && e20 < e50) trend = "BEARISH";

  return {
    trend,
    close,
    ema20: e20,
    ema50: e50,
    rsi: rv
  };
}

function structure(candles) {
  if (!candles || candles.length < 10) {
    return {
      trend: "WAITING",
      bos: "NOT AVAILABLE",
      choch: "NOT AVAILABLE",
      swingHigh: null,
      swingLow: null
    };
  }

  const recent = candles.slice(-20);
  const highs = recent.map(c => Number(c[2]));
  const lows = recent.map(c => Number(c[3]));

  const swingHigh = Math.max(...highs.slice(0, -1));
  const swingLow = Math.min(...lows.slice(0, -1));
  const close = Number(recent[recent.length - 1][4]);

  let bos = "NO BOS";
  if (close > swingHigh) bos = "BULLISH BOS";
  if (close < swingLow) bos = "BEARISH BOS";

  return {
    trend: close > swingHigh ? "BULLISH" :
      close < swingLow ? "BEARISH" : "RANGE",
    bos,
    choch: "CONFIRMATION REQUIRED",
    swingHigh,
    swingLow
  };
}

async function getQuote(index) {
  const item = INDEXES[index];
  if (!item) throw new Error("Invalid index");

  return cached(`quote-${index}`, 2, async () => {
    const url = `${BASE}/market-quote/ltp?instrument_key=${encodeURIComponent(item.key)}`;
    const data = await apiGet(url);
    const quote = Object.values(data)[0];

    if (!quote) throw new Error("Quote unavailable");

    return {
      index: item.name,
      instrumentKey: item.key,
      ltp: quote.last_price,
      close: quote.close_price,
      change: Number(quote.last_price) - Number(quote.close_price),
      changePercent: quote.close_price
        ? ((quote.last_price - quote.close_price) / quote.close_price) * 100
        : 0
    };
  });
}

async function getCandles(index, interval = "1") {
  const item = INDEXES[index];
  if (!item) throw new Error("Invalid index");

  return cached(`candles-${index}-${interval}`, 10, async () => {
    const url = `${V3}/historical-candle/intraday/${encodeURIComponent(item.key)}/minutes/${interval}`;
    const data = await apiGet(url);
    return data.candles || [];
  });
}

function aggregateCandles(candles, size) {
  if (!candles || !candles.length) return [];

  const result = [];

  for (let i = 0; i < candles.length; i += size) {
    const group = candles.slice(i, i + size);
    if (!group.length) continue;

    result.push([
      group[0][0],
      group[0][1],
      Math.max(...group.map(c => Number(c[2]))),
      Math.min(...group.map(c => Number(c[3]))),
      group[group.length - 1][4],
      group.reduce((sum, c) => sum + Number(c[5] || 0), 0)
    ]);
  }

  return result;
}

function makeSignal(t1, t5) {
  if (!t1 || !t5) return {
    signal: "WAIT",
    reason: "DATA NOT AVAILABLE"
  };

  if (t1.trend === "BULLISH" && t5.trend === "BULLISH") {
    return {
      signal: "BUY CE",
      reason: "1m + 5m BULLISH CONFIRMATION"
    };
  }

  if (t1.trend === "BEARISH" && t5.trend === "BEARISH") {
    return {
      signal: "BUY PE",
      reason: "1m + 5m BEARISH CONFIRMATION"
    };
  }

  return {
    signal: "WAIT",
    reason: "TREND NOT ALIGNED"
  };
}

async function buildAnalysis(index) {
  const candles1 = await getCandles(index, "1");
  const candles5 = aggregateCandles(candles1, 5);
  const candles15 = aggregateCandles(candles1, 15);

  const t1 = getTrend(candles1);
  const t5 = getTrend(candles5);
  const t15 = getTrend(candles15);

  const signal = makeSignal(t1, t5);
  const marketStructure = structure(candles1);

  const volumes = candles1.slice(-10).map(c => Number(c[5] || 0));
  const totalVolume = volumes.reduce((a, b) => a + b, 0);

  let buyingPressure = "NOT AVAILABLE";
  let sellingPressure = "NOT AVAILABLE";

  if (totalVolume > 0) {
    const upVolume = candles1.slice(-10)
      .filter(c => Number(c[4]) >= Number(c[1]))
      .reduce((a, c) => a + Number(c[5] || 0), 0);

    const downVolume = totalVolume - upVolume;

    buyingPressure = `${(upVolume / totalVolume * 100).toFixed(1)}%`;
    sellingPressure = `${(downVolume / totalVolume * 100).toFixed(1)}%`;
  }

  return {
    status: "success",
    index: INDEXES[index].name,
    time: new Date().toISOString(),
    trends: {
      "1m": t1,
      "5m": t5,
      "15m": t15
    },
    technical: {
      "1m": t1,
      "5m": t5,
      "15m": t15
    },
    marketStructure,
    buyingPressure,
    sellingPressure,
    tradePlan: {
      signal: signal.signal,
      reason: signal.reason,
      entry: null,
      target: null,
      stopLoss: null,
      note: "Analysis only. Confirm option premium before trading."
    },
    premiumPlan: {
      signal: signal.signal,
      reason: signal.reason,
      entry: null,
      target: null,
      stopLoss: null
    },
    chart: candles1.map(c => ({
      time: Math.floor(new Date(c[0]).getTime() / 1000),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5] || 0)
    }))
  };
}

async function getExpiries(index) {
  const item = INDEXES[index];

  return cached(`expiries-${index}`, 300, async () => {
    const url = `${BASE}/option/contract?instrument_key=${encodeURIComponent(item.key)}`;
    const data = await apiGet(url);

    return [...new Set(
      (data || []).map(x => x.expiry).filter(Boolean)
    )].sort();
  });
}

async function getOptionChain(index, expiry) {
  const item = INDEXES[index];

  return cached(`chain-${index}-${expiry}`, 10, async () => {
    const url = `${BASE}/option/chain?instrument_key=${encodeURIComponent(item.key)}&expiry_date=${encodeURIComponent(expiry)}`;
    const data = await apiGet(url);

    const quote = await getQuote(index);
    const strikes = (data || []).map(row => {
      const ce = row.call_options || {};
      const pe = row.put_options || {};
      const cm = ce.market_data || {};
      const pm = pe.market_data || {};

      return {
        strike: row.strike_price,
        ce: {
          instrumentKey: ce.instrument_key || null,
          ltp: cm.ltp ?? null,
          oi: cm.oi ?? 0,
          prevOI: cm.prev_oi ?? 0,
          changeOI: Number(cm.oi || 0) - Number(cm.prev_oi || 0),
          volume: cm.volume ?? 0,
          bidPrice: cm.bid_price ?? 0,
          bidQty: cm.bid_qty ?? 0,
          askPrice: cm.ask_price ?? 0,
          askQty: cm.ask_qty ?? 0
        },
        pe: {
          instrumentKey: pe.instrument_key || null,
          ltp: pm.ltp ?? null,
          oi: pm.oi ?? 0,
          prevOI: pm.prev_oi ?? 0,
          changeOI: Number(pm.oi || 0) - Number(pm.prev_oi || 0),
          volume: pm.volume ?? 0,
          bidPrice: pm.bid_price ?? 0,
          bidQty: pm.bid_qty ?? 0,
          askPrice: pm.ask_price ?? 0,
          askQty: pm.ask_qty ?? 0
        }
      };
    }).sort((a, b) => a.strike - b.strike);

    const callOI = strikes.reduce((s, x) => s + Number(x.ce.oi), 0);
    const putOI = strikes.reduce((s, x) => s + Number(x.pe.oi), 0);

    let maxPain = null;
    let minPain = Infinity;

    for (const candidate of strikes) {
      let pain = 0;

      for (const option of strikes) {
        pain += Math.max(0, candidate.strike - option.strike) * option.ce.oi;
        pain += Math.max(0, option.strike - candidate.strike) * option.pe.oi;
      }

      if (pain < minPain) {
        minPain = pain;
        maxPain = candidate.strike;
      }
    }

    return {
      status: "success",
      index: item.name,
      spot: quote.ltp,
      expiry,
      strikes,
      chain: strikes,
      callOI,
      putOI,
      pcr: callOI ? putOI / callOI : null,
      maxPain,
      totalVolume: strikes.reduce(
        (s, x) => s + Number(x.ce.volume) + Number(x.pe.volume), 0
      )
    };
  });
}

app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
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
  res.json({
    status: "success",
    indexes: Object.entries(INDEXES).map(([key, value]) => ({
      key,
      name: value.name
    }))
  });
});

app.get("/api/quote", async (req, res) => {
  try {
    const index = req.query.index || "nifty";
    res.json({ status: "success", ...(await getQuote(index)) });
  } catch (error) {
    res.status(500).json({ status: "error", message: error.message });
  }
});

app.get("/api/analysis", async (req, res) => {
  try {
    const index = req.query.index || "nifty";
    res.json(await buildAnalysis(index));
  } catch (error) {
    res.status(500).json({ status: "error", message: error.message });
  }
});

app.get("/api/expiries", async (req, res) => {
  try {
    const index = req.query.index || "nifty";
    res.json({
      status: "success",
      expiries: await getExpiries(index)
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: error.message });
  }
});

app.get("/api/option-chain", async (req, res) => {
  try {
    const index = req.query.index || "nifty";
    const expiry = req.query.expiry;

    if (!expiry) {
      return res.status(400).json({
        status: "error",
        message: "expiry is required"
      });
    }

    res.json(await getOptionChain(index, expiry));
  } catch (error) {
    res.status(500).json({ status: "error", message: error.message });
  }
});

app.get("/api/premium-signal", async (req, res) => {
  try {
    const index = req.query.index || "nifty";
    const analysis = await buildAnalysis(index);

    res.json({
      status: "success",
      index: analysis.index,
      signal: analysis.tradePlan.signal,
      reason: analysis.tradePlan.reason,
      premiumPlan: analysis.premiumPlan
    });
  } catch (error) {
    res.status(500).json({ status: "error", message: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`RUSHI NIFTY LIVE PRO running on port ${PORT}`);
});
