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
