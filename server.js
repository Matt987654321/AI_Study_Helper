// Screen Answer server for Render.
// Serves index.html and forwards screenshots to the Anthropic API using a key
// kept in Render's Environment settings, so visitors never see it.
//
// Environment variables (set them in Render → your service → Environment).
// Set ONE of these two:
//   OPENROUTER_API_KEY  your sk-or-... key from openrouter.ai
//   ANTHROPIC_API_KEY   your sk-ant-... key from console.anthropic.com
// Optional:
//   APP_PASSWORD        if set, visitors must enter it before scanning
//   MODEL               which model to use (defaults below)

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
// Trim spaces, line breaks and quote marks that often sneak in when pasting.
const clean = v => (v || '').trim().replace(/^["']|["']$/g, '').trim();
const KEY = clean(process.env.OPENROUTER_API_KEY) || clean(process.env.ANTHROPIC_API_KEY);
// An sk-or- key is an OpenRouter key, whichever name it was saved under.
const OPENROUTER = KEY.startsWith('sk-or-');
const PASSWORD = process.env.APP_PASSWORD || '';
const MODEL = clean(process.env.MODEL) || (OPENROUTER ? '~anthropic/claude-sonnet-latest' : 'claude-sonnet-5-5');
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
    if (!KEY) return send(res, 500, { error: 'The server has no API key. Add OPENROUTER_API_KEY (or ANTHROPIC_API_KEY) in Render → Environment.' });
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
      const type = TYPES.includes(media_type) ? media_type : 'image/jpeg';
      try {
        let r, j;
        if (OPENROUTER) {
          r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + KEY, 'X-Title': 'Screen Answer' },
            body: JSON.stringify({
              model: MODEL,
              max_tokens: 3000,
              messages: [{ role: 'user', content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: 'data:' + type + ';base64,' + image } }
              ] }]
            })
          });
          j = await r.json().catch(() => ({}));
          if (!r.ok || j.error) return send(res, r.ok ? 502 : r.status, { error: 'OpenRouter: ' + ((j.error && j.error.message) || ('error ' + r.status)) });
          const c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
          const text = Array.isArray(c) ? c.map(p => p.text || '').join('') : (c || '');
          return send(res, 200, { text });
        }
        r = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model: MODEL,
            max_tokens: 3000,
            messages: [{ role: 'user', content: [
              { type: 'image', source: { type: 'base64', media_type: type, data: image } },
              { type: 'text', text: prompt }
            ] }]
          })
        });
        j = await r.json().catch(() => ({}));
        if (!r.ok) return send(res, r.status, { error: 'Anthropic: ' + ((j.error && j.error.message) || ('error ' + r.status)) });
        send(res, 200, { text: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('') });
      } catch (e) {
        send(res, 502, { error: 'Could not reach the AI service: ' + e.message });
      }
    });
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not found');
}).listen(PORT, () => console.log('Screen Answer running on port ' + PORT + ' using ' +
  (!KEY ? 'NO API KEY' : (OPENROUTER ? 'OpenRouter' : 'Anthropic')) + ', model ' + MODEL));
