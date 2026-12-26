require('dotenv').config();
const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.INDSTOCKS_ACCESS_TOKEN;
const INDEX_INSTRUMENT = process.env.NIFTY_WS_INSTRUMENT || 'NIDX:26000';
const EXPIRY = process.env.NIFTY_EXPIRY;

app.use(express.static(path.join(__dirname, 'public')));
app.get('/api/status', (_req, res) => {
  res.json({ configured: Boolean(TOKEN && TOKEN !== 'PASTE_YOUR_TOKEN_HERE'), expiryConfigured: Boolean(EXPIRY && EXPIRY !== 'YYYY-MM-DD'), instrument: INDEX_INSTRUMENT });
});

// Token stays on this server; browser never receives it.
app.get('/api/option-chain', async (_req, res) => {
  if (!TOKEN || !EXPIRY || EXPIRY === 'YYYY-MM-DD') return res.status(503).json({ error: 'Set INDSTOCKS_ACCESS_TOKEN and NIFTY_EXPIRY in the private .env file.' });
  const url = new URL('https://api.indstocks.com/market/option-chain');
  url.search = new URLSearchParams({ exchange: 'NSE', segment: 'INDEX', 'underlying-scrip': '40000001', expiry: EXPIRY, strike_count: '10' }).toString();
  try {
    const r = await fetch(url, { headers: { Authorization: TOKEN } });
    const data = await r.json();
    res.status(r.status).json(data);
  } catch (e) { res.status(502).json({ error: 'Could not reach INDstocks option-chain API.' }); }
});

const clients = new Set();
const upstream = new WebSocket('wss://ws-prices.indstocks.com/api/v1/ws/prices', {
  headers: TOKEN ? { Authorization: TOKEN } : {}
});
upstream.on('open', () => {
  if (TOKEN && TOKEN !== 'PASTE_YOUR_TOKEN_HERE') {
    upstream.send(JSON.stringify({ action: 'subscribe', mode: 'quote', instruments: [INDEX_INSTRUMENT] }));
  }
});
upstream.on('message', raw => {
  const msg = raw.toString();
  for (const c of clients) if (c.readyState === WebSocket.OPEN) c.send(msg);
});
upstream.on('error', () => {});
upstream.on('close', () => {});

const wss = new WebSocket.Server({ server, path: '/live' });
wss.on('connection', ws => {
  clients.add(ws);
  ws.on('close', () => clients.delete(ws));
  if (!TOKEN || TOKEN === 'PASTE_YOUR_TOKEN_HERE') ws.send(JSON.stringify({ mode: 'status', data: { message: 'Add INDstocks token to .env and restart server.' } }));
});

server.listen(PORT, () => console.log(`RUSHI NIFTY LIVE PRO running on port ${PORT}`));
