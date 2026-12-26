# RUSHI NIFTY LIVE PRO — starter website

A mobile-first dashboard starter for INDstocks market data. It has **no order-placement code**.

## What works after configuration
- INDstocks price WebSocket proxy (token remains server-side)
- NIFTY option-chain API display (requires current expiry)
- Responsive dashboard UI

## Important limitations
- This is a starter project, not a hosted/public website yet.
- The NIFTY WebSocket instrument string must be verified against the current INDstocks instrument master. `NIDX:26000` is shown as the documented NIFTY-index example format, not guaranteed for every account/feed mapping.
- Set the current valid expiry date in `.env` before option-chain requests.
- Trend cards remain WAITING until candle aggregation/indicator logic is implemented. Do not treat the dashboard as a live CE/PE recommendation yet.
- Do not expose your API token in frontend JavaScript or send it in chat.

## Run on a computer/server
1. Install Node.js 18+.
2. In this folder run `npm install`.
3. Copy `.env.example` to `.env`.
4. Put your INDstocks access token in `INDSTOCKS_ACCESS_TOKEN` and current NIFTY expiry in `NIFTY_EXPIRY`.
5. Verify `NIFTY_WS_INSTRUMENT` using the INDstocks instruments master.
6. Run `npm start` and open `http://localhost:3000`.

## Hosting
Deploy the Node app to a trusted HTTPS host that supports WebSocket connections. Add secrets as environment variables in the host dashboard; do not upload `.env` to a public repository. The user will need to control access to the deployed dashboard.

## Official docs
- https://api-docs.indstocks.com/Websockets/
- https://api-docs.indstocks.com/utility/
- https://api-docs.indstocks.com/getting-started/
