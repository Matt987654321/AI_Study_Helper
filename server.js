// Screen Answer server for Render.
// Serves index.html and forwards screenshots to the Anthropic API using a key
// kept in Render's Environment settings, so visitors never see it.
//
// Environment variables (set them in Render → your service → Environment):
//   ANTHROPIC_API_KEY  required  your sk-ant-... key
//   APP_PASSWORD       optional  if set, visitors must enter it before scanning
//   MODEL              optional  defaults to claude-sonnet-5-5

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const KEY = process.env.ANTHROPIC_API_KEY || '';
const PASSWORD = process.env.APP_PASSWORD || '';
const MODEL = process.env.MODEL || 'claude-sonnet-5-5';
const PAGE = fs.readFileSync(path.join(__dirname, 'index.html'));
const TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// Simple limit: 20 scans per minute per visitor, so one person can't drain your credits.
const hits = new Map();
function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < 60000);
  list.push(now);
  hits.set(ip, list);
  return list.length > 20;
}

function send(res, code, obj) {
  if (res.writableEnded) return;
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

http.createServer((req, res) => {
  const url = req.url.split('?')[0];

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(PAGE);
  }

  if (req.method === 'GET' && url === '/api/health') {
    return send(res, 200, { ok: !!KEY, password: !!PASSWORD });
  }

  if (req.method === 'POST' && url === '/api/ask') {
    if (!KEY) return send(res, 500, { error: 'The server has no ANTHROPIC_API_KEY set. Add it in Render → Environment.' });
    if (PASSWORD && req.headers['x-app-password'] !== PASSWORD) {
      return send(res, 401, { error: 'Wrong or missing site password. Enter it under Settings.' });
    }
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    if (tooMany(ip)) return send(res, 429, { error: 'Too many scans in a minute. Wait a moment and try again.' });

    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > 10e6) { send(res, 413, { error: 'Screenshot is too large.' }); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { return send(res, 400, { error: 'Bad request.' }); }
      const { image, media_type, prompt } = body || {};
      if (typeof image !== 'string' || typeof prompt !== 'string' || prompt.length > 6000) {
        return send(res, 400, { error: 'Bad request.' });
      }
      try {
        const r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: 3000,
            messages: [{ role: 'user', content: [
              { type: 'image', source: { type: 'base64', media_type: TYPES.includes(media_type) ? media_type : 'image/jpeg', data: image } },
              { type: 'text', text: prompt }
            ] }]
          })
        });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) return send(res, r.status, { error: (j.error && j.error.message) || ('Anthropic API error ' + r.status) });
        send(res, 200, { text: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('') });
      } catch (e) {
        send(res, 502, { error: 'Could not reach the Anthropic API: ' + e.message });
      }
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not found');
}).listen(PORT, () => console.log('Screen Answer running on port ' + PORT));
