async function getQuote(indexId) {
  return cached("quote:" + indexId, 2000, async () => {
    const index = getIndex(indexId);

    const url =
      "/v2/market-quote/ohlc?instrument_key=" +
      encodeURIComponent(index.key) +
      "&interval=1d";

    const data = await upstoxGet(url);
    const quote = firstValue(data);

    const ltp = num(quote.last_price);
    const close = num(quote.ohlc?.close);

    return {
      index: index.name,
      ltp,
      close,
      change: ltp !== null && close !== null
        ? ltp - close : null,
      changePercent:
        ltp !== null && close !== null && close !== 0
          ? ((ltp - close) / close) * 100
          : null
    };
  });
}
function indiaDate(offset = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const p = {};
  parts.forEach(x => p[x.type] = x.value);

  const d = new Date(Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day)
  ));

  d.setUTCDate(d.getUTCDate() + offset);

  return d.toISOString().slice(0, 10);
}

async function getCandles(indexId) {
  return cached("candles:" + indexId, 30000, async () => {
    const index = getIndex(indexId);

    const toDate = indiaDate(0);
    const fromDate = indiaDate(-28);

    const url =
      "/v3/historical-candle/" +
      encodeURIComponent(index.key) +
      "/minutes/1/" +
      toDate + "/" + fromDate;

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
