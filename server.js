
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

// Simple server-side cache
const cache = new Map();

async function cached(key, ttl, callback) {
  const old = cache.get(key);

  if (old && Date.now() - old.time < ttl) {
    return old.data;
  }

  const data = await callback();
  cache.set(key, { time: Date.now(), data });
  return data;
}

// Upstox API helper
async function upstoxGet(url) {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN missing in Render.");
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      data.errors?.[0]?.message ||
      `Upstox API error ${response.status}`
    );
  }

  return data;
}

function getIndex(req) {
  const name = String(req.query.index || "nifty").toLowerCase();
  const selected = INDEXES[name];

  if (!selected) {
    throw new Error("Invalid index selection");
  }

  return { id: name, ...selected };
}

function makeUrl(base, params) {
  const url = new URL(base);

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  return url.toString();
}

// Connection status
app.get("/api/status", (req, res) => {
  res.json({
    connected: Boolean(TOKEN),
    source: "Upstox",
    mode: "READ ONLY",
    indexes: Object.keys(INDEXES),
    message: TOKEN ? "Token configured" : "Token missing"
  });
});

// All index prices
app.get("/api/indexes", async (req, res) => {
  try {
    const result = await cached("all-index-quotes", 2000, async () => {
      const keys = Object.values(INDEXES)
        .map(x => x.key)
        .join(",");

      const data = await upstoxGet(makeUrl(
        "https://api.upstox.com/v3/market-quote/quotes",
        { instrument_key: keys }
      ));

      return data.data || {};
    });

    const output = {};

    for (const [id, item] of Object.entries(INDEXES)) {
      const q = result[item.key] || {};

      const ltp = Number(q.last_price || 0);
      const close = Number(q.prev_close_price || q.ohlc?.close || 0);

      output[id] = {
        name: item.name,
        ltp,
        close,
        change: ltp - close,
        changePercent: close ? ((ltp - close) / close) * 100 : 0,
        volume: Number(q.volume || 0),
        timestamp: q.last_trade_time || null
      };
    }

    res.json(output);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Single index quote
app.get("/api/quote", async (req, res) => {
  try {
    const index = getIndex(req);

    const data = await cached(
      `quote-${index.id}`,
      2000,
      async () => {
        const result = await upstoxGet(makeUrl(
          "https://api.upstox.com/v3/market-quote/quotes",
          { instrument_key: index.key }
        ));

        const q = result.data?.[index.key] ||
          Object.values(result.data || {})[0];

        if (!q) throw new Error("Quote not available");

        const ltp = Number(q.last_price || 0);
        const close = Number(q.prev_close_price || q.ohlc?.close || 0);

        return {
          symbol: index.name,
          ltp,
          close,
          change: ltp - close,
          changePercent: close ? ((ltp - close) / close) * 100 : 0,
          volume: Number(q.volume || 0),
          totalBuyQty: Number(q.total_buy_quantity || 0),
          totalSellQty: Number(q.total_sell_quantity || 0),
          timestamp: q.last_trade_time || null
        };
      }
    );

    res.json(data);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Dynamic option expiry list
app.get("/api/expiries", async (req, res) => {
  try {
    const index = getIndex(req);

    const contracts = await cached(
      `contracts-${index.id}`,
      300000,
      async () => {
        const result = await upstoxGet(makeUrl(
          "https://api.upstox.com/v2/option/contract",
          { instrument_key: index.key }
        ));

        return result.data || [];
      }
    );

    const today = new Date().toISOString().slice(0, 10);

    const expiries = [...new Set(
      contracts
        .map(x => x.expiry)
        .filter(x => x && x >= today)
    )].sort();

    res.json({
      index: index.name,
      expiries,
      contractsCount: contracts.length
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Option chain + OI + PCR + Max Pain
app.get("/api/option-chain", async (req, res) => {
  try {
    const index = getIndex(req);
    const expiry = String(req.query.expiry || "current_week");

    if (
      !["current_week", "next_week", "far_week",
        "current_month", "next_month", "far_month"].includes(expiry) &&
      !/^\d{4}-\d{2}-\d{2}$/.test(expiry)
    ) {
      return res.status(400).json({ error: "Invalid expiry" });
    }

    const data = await cached(
      `chain-${index.id}-${expiry}`,
      5000,
      async () => {
        const result = await upstoxGet(makeUrl(
          "https://api.upstox.com/v2/option/chain",
          {
            instrument_key: index.key,
            expiry_date: expiry
          }
        ));

        const sourceRows = result.data || [];

        if (!sourceRows.length) {
          return {
            index: index.name,
            expiry,
            rows: [],
            message: "Option chain unavailable"
          };
        }

        let callOI = 0;
        let putOI = 0;
        let callVolume = 0;
        let putVolume = 0;
        let callBidQty = 0;
        let putBidQty = 0;
        let callAskQty = 0;
        let putAskQty = 0;

        const rows = sourceRows.map(item => {
          const c = item.call_options?.market_data || {};
          const p = item.put_options?.market_data || {};

          const cOI = Number(c.oi || 0);
          const pOI = Number(p.oi || 0);

          callOI += cOI;
          putOI += pOI;
          callVolume += Number(c.volume || 0);
          putVolume += Number(p.volume || 0);

          callBidQty += Number(c.bid_qty || 0);
          putBidQty += Number(p.bid_qty || 0);
          callAskQty += Number(c.ask_qty || 0);
          putAskQty += Number(p.ask_qty || 0);

          return {
            strike: Number(item.strike_price),
            call: {
              instrumentKey: item.call_options?.instrument_key || null,
              ltp: Number(c.ltp || 0),
              oi: cOI,
              oiChange: cOI - Number(c.prev_oi || 0),
              volume: Number(c.volume || 0),
              bid: Number(c.bid_price || 0),
              bidQty: Number(c.bid_qty || 0),
              ask: Number(c.ask_price || 0),
              askQty: Number(c.ask_qty || 0)
            },
            put: {
              instrumentKey: item.put_options?.instrument_key || null,
              ltp: Number(p.ltp || 0),
              oi: pOI,
              oiChange: pOI - Number(p.prev_oi || 0),
              volume: Number(p.volume || 0),
              bid: Number(p.bid_price || 0),
              bidQty: Number(p.bid_qty || 0),
              ask: Number(p.ask_price || 0),
              askQty: Number(p.ask_qty || 0)
            }
          };
        }).sort((a, b) => a.strike - b.strike);

        let maxPain = null;
        let minimumPain = Infinity;

        for (const settlement of rows) {
          let pain = 0;

          for (const row of rows) {
            pain += Math.max(0, settlement.strike - row.strike)
              * row.call.oi;

            pain += Math.max(0, row.strike - settlement.strike)
              * row.put.oi;
          }

          if (pain < minimumPain) {
            minimumPain = pain;
            maxPain = settlement.strike;
          }
        }

        const totalOI = callOI + putOI;

        return {
          index: index.name,
          expiry: sourceRows[0].expiry || expiry,
          spot: Number(sourceRows[0].underlying_spot_price || 0),
          pcr: callOI ? putOI / callOI : 0,
          maxPain,
          callOI,
          putOI,
          totalOI,
          callVolume,
          putVolume,
          callBidQty,
          putBidQty,
          callAskQty,
          putAskQty,
          activity: callVolume > putVolume
            ? "CE ACTIVITY HIGHER"
            : putVolume > callVolume
              ? "PE ACTIVITY HIGHER"
              : "BALANCED",
          rows
        };
      }
    );

    res.json(data);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Candle data
async function getCandles(index, interval) {
  return cached(
    `candles-${index.id}-${interval}`,
    20000,
    async () => {
      const encoded = encodeURIComponent(index.key);

      const url =
        `https://api.upstox.com/v3/historical-candle/intraday/` +
        `${encoded}/minutes/${interval}`;

      const result = await upstoxGet(url);
      return result.data?.candles || [];
    }
  );
}

// Aggregate 1m candles into 5m / 15m
function aggregateCandles(candles, size) {
  const sorted = [...candles].reverse();
  const groups = new Map();

  for (const c of sorted) {
    const time = Date.parse(c[0]);
    const bucket = Math.floor(time / (size * 60000));

    if (!groups.has(bucket)) {
      groups.set(bucket, {
        time: c[0],
        open: Number(c[1]),
        high: Number(c[2]),
        low: Number(c[3]),
        close: Number(c[4]),
        volume: Number(c[5] || 0)
      });
    } else {
      const g = groups.get(bucket);
      g.high = Math.max(g.high, Number(c[2]));
      g.low = Math.min(g.low, Number(c[3]));
      g.close = Number(c[4]);
      g.volume += Number(c[5] || 0);
    }
  }

  return [...groups.values()];
}

function ema(values, period) {
  if (values.length < period) return null;

  const multiplier = 2 / (period + 1);
  let result = values.slice(0, period)
    .reduce((a, b) => a + b, 0) / period;

  for (let i = period; i < values.length; i++) {
    result = (values[i] - result) * multiplier + result;
  }

  return result;
}

function timeframeAnalysis(candles) {
  const data = [...candles].reverse();

  if (data.length < 50) {
    return {
      trend: "INSUFFICIENT DATA",
      ema20: null,
      ema50: null,
      candles: data.length
    };
  }

  const closes = data.map(c => Number(c[4]));
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const last = closes[closes.length - 1];

  let trend = "NEUTRAL";

  if (last > e20 && e20 > e50) trend = "BULLISH";
  if (last < e20 && e20 < e50) trend = "BEARISH";

  return {
    trend,
    close: last,
    ema20: e20,
    ema50: e50,
    candles: data.length
  };
}

function structureAnalysis(candles) {
  const data = [...candles].reverse().slice(-60);

  if (data.length < 10) {
    return {
      status: "INSUFFICIENT DATA",
      direction: "NEUTRAL"
    };
  }

  const highs = data.map(c => Number(c[2]));
  const lows = data.map(c => Number(c[3]));

  const lastHigh = Math.max(...highs.slice(-10, -1));
  const lastLow = Math.min(...lows.slice(-10, -1));
  const close = Number(data[data.length - 1][4]);

  let direction = "RANGE";
  let structure = "SIDEWAYS";

  if (close > lastHigh) {
    direction = "BULLISH";
    structure = "BOS UP";
  } else if (close < lastLow) {
    direction = "BEARISH";
    structure = "BOS DOWN";
  }

  return {
    status: "AVAILABLE",
    direction,
    structure,
    resistance: lastHigh,
    support: lastLow,
    candles: data.length
  };
}

// Technical analysis + trade plan
app.get("/api/analysis", async (req, res) => {
  try {
    const index = getIndex(req);

    const candles = await getCandles(index, 1);

    const one = timeframeAnalysis(candles);
    const five = timeframeAnalysis(aggregateCandles(candles, 5)
      .map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

    const fifteen = timeframeAnalysis(aggregateCandles(candles, 15)
      .map(c => [c.time, c.open, c.high, c.low, c.close, c.volume]));

    const structure = structureAnalysis(candles);

    const latest = candles[0];
    const latestTime = latest ? Date.parse(latest[0]) : 0;
    const fresh = latestTime &&
      Date.now() - latestTime < 3 * 60 * 1000;

    const bullish =
      one.trend === "BULLISH" &&
      five.trend === "BULLISH" &&
      fifteen.trend === "BULLISH" &&
      structure.direction === "BULLISH";

    const bearish =
      one.trend === "BEARISH" &&
      five.trend === "BEARISH" &&
      fifteen.trend === "BEARISH" &&
      structure.direction === "BEARISH";

    let signal = "WAIT";
    let reason = "Trend confirmation not complete.";

    if (!fresh) {
      reason = "Live candle data is stale or market is closed.";
    } else if (bullish) {
      signal = "CE BUY";
      reason = "15m, 5m and 1m trends are bullish with structure confirmation.";
    } else if (bearish) {
      signal = "PE BUY";
      reason = "15m, 5m and 1m trends are bearish with structure confirmation.";
    }

    const lastPrice = Number(latest?.[4] || 0);

    res.json({
      symbol: index.name,
      updatedAt: latest?.[0] || null,
      dataFresh: Boolean(fresh),
      timeframes: {
        "1m": one,
        "5m": five,
        "15m": fifteen
      },
      lastHour: structure,
      signal,
      reason,
      entry: signal === "WAIT" ? null : lastPrice,
      stopLoss: null,
      target1: null,
      target2: null,
      scalper: {
        status: "WAITING_FOR_10_SECOND_LIVE_FEED",
        entryTimeframe: "1m",
        confirmationTimeframe: "10s",
        signal: "WAIT",
        message: "10-second confirmation requires live WebSocket tick data."
      },
      warning: "Analysis only. Not a guaranteed trading signal."
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Health check
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`RUSHI NIFTY LIVE PRO running on port ${PORT}`);
});
