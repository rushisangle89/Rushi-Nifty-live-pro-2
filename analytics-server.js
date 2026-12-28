
require("dotenv").config();
const express = require("express");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3001;
const MAIN_API_URL = (process.env.MAIN_API_URL || "").replace(/\/$/, "");

const cache = new Map();
const signalHistory = [];
const MAX_HISTORY = 500;

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

function n(v) {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function round(v, digits = 2) {
  return v === null || v === undefined ? null : Number(v.toFixed(digits));
}

function validIndex(v) {
  return ["nifty", "banknifty", "sensex"].includes(v) ? v : "nifty";
}

async function mainApi(path) {
  if (!MAIN_API_URL) {
    throw new Error("MAIN_API_URL is missing in Server 2 environment");
  }

  const response = await fetch(MAIN_API_URL + path, {
    headers: { Accept: "application/json" }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok || data.status === "error") {
    throw new Error(data.message || "Main Server API failed");
  }

  return data;
}

async function getData(index) {
  const key = "data:" + index;
  const old = cache.get(key);

  if (old && Date.now() - old.time < 2500) return old.value;

  const [quote, chain, analysis] = await Promise.all([
    mainApi("/api/quote?index=" + index),
    mainApi("/api/option-chain?index=" + index),
    mainApi("/api/analysis?index=" + index)
  ]);

  const result = { quote, chain, analysis };
  cache.set(key, { time: Date.now(), value: result });
  return result;
}

function addScore(state, points, reason) {
  state.score += points;
  state.reasons.push({
    factor: reason,
    points
  });
}

function calculateMarketScore(analysis, chain) {
  const result = {
    score: 0,
    reasons: [],
    dataChecks: []
  };

  const trends = analysis.trends || {};
  const t1 = trends["1m"];
  const t5 = trends["5m"];
  const t15 = trends["15m"];

  if (t1 && t5 && t15) {
    result.dataChecks.push("Three timeframe trends available");

    if (t1 === "BULLISH") addScore(result, 12, "1m bullish trend");
    if (t1 === "BEARISH") addScore(result, -12, "1m bearish trend");

    if (t5 === "BULLISH") addScore(result, 20, "5m bullish trend");
    if (t5 === "BEARISH") addScore(result, -20, "5m bearish trend");

    if (t15 === "BULLISH") addScore(result, 18, "15m bullish trend");
    if (t15 === "BEARISH") addScore(result, -18, "15m bearish trend");
  } else {
    result.dataChecks.push("Some timeframe trends missing");
  }

  const indicators = analysis.indicators || {};
  const rsi = n(indicators.rsi);
  const adx = n(indicators.adx);

  if (rsi !== null) {
    if (rsi >= 55 && rsi < 75) addScore(result, 10, "RSI bullish momentum");
    else if (rsi <= 45 && rsi > 25) addScore(result, -10, "RSI bearish momentum");
    else if (rsi >= 75) addScore(result, -3, "RSI overbought caution");
    else if (rsi <= 25) addScore(result, 3, "RSI oversold caution");
    result.dataChecks.push("RSI available");
  }

  if (adx !== null) {
    if (adx >= 25) {
      const direction = t5 === "BULLISH" ? 5 : t5 === "BEARISH" ? -5 : 0;
      addScore(result, direction, "ADX confirms trend strength");
    } else if (adx < 15) {
      addScore(result, 0, "ADX indicates weak trend");
    }
    result.dataChecks.push("ADX available");
  }

  const structure = analysis.marketStructure || {};

  if (structure.bos === "BULLISH BOS") {
    addScore(result, 10, "Bullish break of structure");
  } else if (structure.bos === "BEARISH BOS") {
    addScore(result, -10, "Bearish break of structure");
  }

  if (structure.choch === "BULLISH CHoCH") {
    addScore(result, 6, "Bullish change of character");
  } else if (structure.choch === "BEARISH CHoCH") {
    addScore(result, -6, "Bearish change of character");
  }

  const pcr = n(chain.pcr);
  if (pcr !== null) {
    if (pcr >= 1.2) addScore(result, 4, "PCR mildly bullish context");
    else if (pcr <= 0.8) addScore(result, -4, "PCR mildly bearish context");
    result.dataChecks.push("PCR available");
  }

  const oi = analysis.oiBuildup || {};
  if (oi.status === "SUCCESS") {
    if (oi.CE === "LONG BUILDUP") addScore(result, 5, "Call long buildup");
    if (oi.CE === "SHORT BUILDUP") addScore(result, -5, "Call short buildup");
    if (oi.PE === "LONG BUILDUP") addScore(result, -5, "Put long buildup");
    if (oi.PE === "SHORT BUILDUP") addScore(result, 5, "Put short buildup");
    result.dataChecks.push("Option OI buildup available");
  }

  result.score = Math.max(-100, Math.min(100, result.score));
  return result;
}

function marketDecision(score, analysis) {
  const t1 = analysis.trends?.["1m"];
  const t5 = analysis.trends?.["5m"];
  const t15 = analysis.trends?.["15m"];

  if (t1 === "WAITING FOR DATA" ||
      t5 === "WAITING FOR DATA" ||
      t15 === "WAITING FOR DATA") {
    return {
      signal: "WAIT",
      bias: "INSUFFICIENT DATA",
      reason: "Required timeframe data is not ready."
    };
  }

  if (score >= 35 && t5 === "BULLISH" && t15 === "BULLISH") {
    return {
      signal: "BUY CE",
      bias: "BULLISH",
      reason: "Positive score with 5m and 15m bullish confirmation."
    };
  }

  if (score <= -35 && t5 === "BEARISH" && t15 === "BEARISH") {
    return {
      signal: "BUY PE",
      bias: "BEARISH",
      reason: "Negative score with 5m and 15m bearish confirmation."
    };
  }

  return {
    signal: "WAIT",
    bias: score > 15 ? "MILDLY BULLISH" :
          score < -15 ? "MILDLY BEARISH" : "NEUTRAL",
    reason: "Signal confirmation threshold not met."
  };
}

function selectOption(chain, side) {
  const rows = chain.rows || [];
  const spot = n(chain.spot);

  if (!rows.length || spot === null) return null;

  const sorted = rows
    .filter(r => n(r.strike) !== null)
    .sort((a, b) => a.strike - b.strike);

  if (!sorted.length) return null;

  let atm = 0;
  let distance = Infinity;

  sorted.forEach((r, i) => {
    const d = Math.abs(r.strike - spot);
    if (d < distance) {
      distance = d;
      atm = i;
    }
  });

  const candidates = sorted.slice(
    Math.max(0, atm - 5),
    Math.min(sorted.length, atm + 6)
  );

  const optionSide = side === "CE" ? "call" : "put";

  const usable = candidates
    .map(row => {
      const option = row[optionSide] || {};
      const ltp = n(option.ltp);
      const volume = n(option.volume) || 0;
      const oi = n(option.oi) || 0;

      let moneyness = "ATM";
      if (side === "CE") {
        if (row.strike < spot) moneyness = "ITM";
        if (row.strike > spot) moneyness = "OTM";
      } else {
        if (row.strike > spot) moneyness = "ITM";
        if (row.strike < spot) moneyness = "OTM";
      }

      return {
        strike: row.strike,
        side,
        moneyness,
        ltp,
        volume,
        oi,
        oiChange: n(option.oiChange),
        delta: n(option.delta)
      };
    })
    .filter(x => x.ltp !== null && x.ltp > 0);

  if (!usable.length) return null;

  usable.sort((a, b) => {
    const aRank = (a.volume > 0 ? 2 : 0) +
      (a.oi > 0 ? 1 : 0) -
      Math.abs(a.strike - spot) / Math.max(spot, 1) * 100;
    const bRank = (b.volume > 0 ? 2 : 0) +
      (b.oi > 0 ? 1 : 0) -
      Math.abs(b.strike - spot) / Math.max(spot, 1) * 100;
    return bRank - aRank;
  });

  return usable[0];
}

function optionRiskPlan(option) {
  if (!option || !option.ltp) return null;

  const entry = option.ltp;
  const sl = entry * 0.80;
  const target1 = entry * 1.25;
  const target2 = entry * 1.50;

  return {
    entry: round(entry),
    stopLoss: round(sl),
    target1: round(target1),
    target2: round(target2),
    method: "Illustrative premium percentage model; requires backtesting and live execution checks."
  };
}

function buildAnalysis(data, index) {
  const scoreData = calculateMarketScore(data.analysis, data.chain);
  const decision = marketDecision(scoreData.score, data.analysis);

  const selectedSide =
    decision.signal === "BUY CE" ? "CE" :
    decision.signal === "BUY PE" ? "PE" : null;

  const selectedOption = selectedSide
    ? selectOption(data.chain, selectedSide)
    : null;

  const plan = selectedOption
    ? optionRiskPlan(selectedOption)
    : null;

  const quality = scoreData.dataChecks.length;
  const confidenceScore = Math.min(
    100,
    Math.round(Math.abs(scoreData.score) * 0.8 + quality * 3)
  );

  return {
    status: "success",
    engine: "RUSHI AI MARKET ENGINE PRO",
    index,
    generatedAt: new Date().toISOString(),
    spot: data.quote.ltp,
    market: {
      bias: decision.bias,
      signal: decision.signal,
      score: scoreData.score,
      confidenceScore,
      scoreMeaning: "Model strength score, not win probability.",
      reason: decision.reason,
      factors: scoreData.reasons
    },
    selectedOption,
    optionPlan: plan,
    optionChainSummary: {
      expiry: data.chain.expiry,
      pcr: data.chain.pcr,
      maxPain: data.chain.maxPain,
      total: data.chain.total
    },
    technical: {
      trends: data.analysis.trends,
      indicators: data.analysis.indicators,
      structure: data.analysis.marketStructure,
      oiBuildup: data.analysis.oiBuildup
    },
    dataQuality: {
      checksPassed: quality,
      checks: scoreData.dataChecks,
      note: "Only fields supplied by the connected Upstox API are analyzed."
    },
    risk: {
      tradeAllowed: decision.signal !== "WAIT" && !!selectedOption,
      warning: "This is an analysis output, not an order. Verify live quotes, liquidity, spread and risk before trading."
    }
  };
}

function saveSignal(result) {
  const signal = result.market.signal;
  if (signal === "WAIT") return;

  const signature = [
    result.index,
    signal,
    result.selectedOption?.strike,
    result.selectedOption?.ltp
  ].join(":");

  const last = signalHistory[0];
  if (last && last.signature === signature &&
      Date.now() - last.createdAtMs < 60000) return;

  signalHistory.unshift({
    id: Date.now().toString(),
    signature,
    createdAt: result.generatedAt,
    createdAtMs: Date.now(),
    index: result.index,
    signal,
    score: result.market.score,
    strike: result.selectedOption?.strike ?? null,
    premium: result.selectedOption?.ltp ?? null,
    status: "OPEN"
  });

  if (signalHistory.length > MAX_HISTORY) signalHistory.pop();
}

/* SERVER STATUS */
app.get("/api/ai/health", (req, res) => {
  res.json({
    status: "success",
    server: "RUSHI AI MARKET ENGINE PRO",
    connectedToMainServer: !!MAIN_API_URL,
    port: PORT,
    historyRecords: signalHistory.length
  });
});

/* AUTOMATIC ANALYSIS */
app.get("/api/ai/analyze", async (req, res) => {
  try {
    const index = validIndex(req.query.index);
    const data = await getData(index);
    const result = buildAnalysis(data, index);
    saveSignal(result);
    res.json(result);
  } catch (error) {
    res.status(502).json({
      status: "error",
      engine: "RUSHI AI MARKET ENGINE PRO",
      message: error.message
    });
  }
});

/* SIGNAL HISTORY - MEMORY ONLY */
app.get("/api/ai/history", (req, res) => {
  res.json({
    status: "success",
    storage: "IN-MEMORY",
    note: "Records reset when this server restarts or redeploys.",
    count: signalHistory.length,
    records: signalHistory
  });
});

/* CLEAR CACHE */
app.post("/api/ai/refresh", (req, res) => {
  cache.clear();
  res.json({
    status: "success",
    message: "Analytics cache cleared."
  });
});

app.get("/", (req, res) => {
  res.json({
    status: "success",
    server: "RUSHI AI MARKET ENGINE PRO",
    endpoints: [
      "/api/ai/health",
      "/api/ai/analyze?index=nifty",
      "/api/ai/history"
    ]
  });
});

app.listen(PORT, () => {
  console.log("RUSHI AI MARKET ENGINE PRO running on port " + PORT);
  console.log("Main API:", MAIN_API_URL || "NOT CONFIGURED");
});
