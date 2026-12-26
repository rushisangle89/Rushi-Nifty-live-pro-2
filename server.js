
require("dotenv").config();

const express = require("express");
const path = require("path");

const app = express();
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.UPSTOX_ACCESS_TOKEN;
const NIFTY_KEY = "NSE_INDEX|Nifty 50";

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

async function upstoxGet(url) {
  if (!TOKEN) {
    throw new Error("UPSTOX_ACCESS_TOKEN Render Environment मध्ये सेट केलेला नाही.");
  }

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/json",
      "Content-Type": "application/json"
    },
    signal: AbortSignal.timeout(15000)
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.errors?.[0]?.message || `Upstox API error: ${response.status}`);
  }

  return data;
}

// Connection status
app.get("/api/status", (req, res) => {
  res.json({
    connected: Boolean(TOKEN),
    source: "Upstox",
    mode: "READ ONLY",
    message: TOKEN ? "Token configured" : "Token missing"
  });
});

// NIFTY live quote
app.get("/api/quote", async (req, res) => {
  try {
    const url = new URL("https://api.upstox.com/v3/market-quote/quotes");
    url.searchParams.set("instrument_key", NIFTY_KEY);

    const result = await upstoxGet(url.toString());
    const quote = result.data?.[NIFTY_KEY] ||
      Object.values(result.data || {})[0];

    if (!quote) throw new Error("NIFTY quote not available");

    const ltp = Number(quote.last_price || 0);
    const close = Number(
      quote.ohlc?.close ?? quote.close_price ?? 0
    );

    res.json({
      symbol: "NIFTY 50",
      ltp,
      close,
      change: ltp - close,
      changePercent: close ? ((ltp - close) / close) * 100 : 0,
      volume: quote.volume || quote.ohlc?.volume || 0,
      timestamp: quote.timestamp || null
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Option chain: CE / PE activity
app.get("/api/option-chain", async (req, res) => {
  try {
    const allowed = [
      "current_week",
      "next_week",
      "far_week",
      "current_month",
      "next_month",
      "far_month"
    ];

    const expiry = req.query.expiry || "current_week";

    if (!allowed.includes(expiry) &&
        !/^\d{4}-\d{2}-\d{2}$/.test(expiry)) {
      return res.status(400).json({ error: "Invalid expiry" });
    }

    const url = new URL("https://api.upstox.com/v2/option/chain");
    url.searchParams.set("instrument_key", NIFTY_KEY);
    url.searchParams.set("expiry_date", expiry);

    const result = await upstoxGet(url.toString());
    const sourceRows = result.data || [];

    if (!sourceRows.length) {
      return res.json({
        expiry,
        rows: [],
        message: "Option chain data not available"
      });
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
      const cVol = Number(c.volume || 0);
      const pVol = Number(p.volume || 0);

      callOI += cOI;
      putOI += pOI;
      callVolume += cVol;
      putVolume += pVol;

      callBidQty += Number(c.bid_qty || 0);
      putBidQty += Number(p.bid_qty || 0);
      callAskQty += Number(c.ask_qty || 0);
      putAskQty += Number(p.ask_qty || 0);

      return {
        strike: item.strike_price,
        call: {
          ltp: c.ltp || 0,
          oi: cOI,
          oiChange: cOI - Number(c.prev_oi || 0),
          volume: cVol,
          bid: c.bid_price || 0,
          bidQty: c.bid_qty || 0,
          ask: c.ask_price || 0,
          askQty: c.ask_qty || 0
        },
        put: {
          ltp: p.ltp || 0,
          oi: pOI,
          oiChange: pOI - Number(p.prev_oi || 0),
          volume: pVol,
          bid: p.bid_price || 0,
          bidQty: p.bid_qty || 0,
          ask: p.ask_price || 0,
          askQty: p.ask_qty || 0
        }
      };
    });

    // Max Pain calculation
    let maxPain = null;
    let minimumPain = Infinity;

    for (const settlement of rows) {
      let pain = 0;

      for (const row of rows) {
        pain += Math.max(0, settlement.strike - row.strike) *
          row.call.oi;

        pain += Math.max(0, row.strike - settlement.strike) *
          row.put.oi;
      }

      if (pain < minimumPain) {
        minimumPain = pain;
        maxPain = settlement.strike;
      }
    }

    const totalOI = callOI + putOI;
    const pcr = callOI ? putOI / callOI : 0;

    res.json({
      expiry: sourceRows[0].expiry || expiry,
      spot: sourceRows[0].underlying_spot_price || 0,
      pcr,
      maxPain,
      callOI,
      putOI,
      callVolume,
      putVolume,
      callBidQty,
      putBidQty,
      callAskQty,
      putAskQty,
      totalOI,
      activity: callVolume > putVolume
        ? "CE ACTIVITY HIGHER"
        : putVolume > callVolume
          ? "PE ACTIVITY HIGHER"
          : "BALANCED",
      rows
    });
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// Analysis status
app.get("/api/analysis", (req, res) => {
  res.json({
    symbol: "NIFTY 50",
    status: "WAITING_FOR_MARKET_DATA",
    trend: "NEUTRAL",
    structure: "DATA REQUIRED",
    message: "Live candles required for reliable structure analysis."
  });
});

// Health check
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

app.listen(PORT, () => {
  console.log(`RUSHI NIFTY LIVE PRO running on port ${PORT}`);
});

