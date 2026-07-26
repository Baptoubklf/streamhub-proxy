// StreamHub Proxy — Glitch (serveur Node.js persistant)
//
// Contrairement aux plateformes serverless (Val Town, Cloudflare Workers),
// ce serveur tourne en continu avec une IP stable : pas de limite de durée
// d'exécution par requête, et pas de changement d'IP entre le handshake et
// la lecture — les deux problèmes rencontrés jusqu'ici.

const express = require('express');
const fetch = require('node-fetch');
const app = express();

function buildProxyUrl(selfOrigin, target, headers) {
  const u = new URL(selfOrigin);
  u.searchParams.set('url', target);
  if (headers) u.searchParams.set('headers', JSON.stringify(headers));
  return u.toString();
}

function rewritePlaylist(text, manifestUrl, selfOrigin, headers) {
  const base = new URL(manifestUrl);
  const lines = text.split(/\r?\n/);
  return lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith('#')) {
      const m = trimmed.match(/URI="([^"]+)"/);
      if (m) {
        const resolved = new URL(m[1], base).toString();
        return line.replace(m[1], buildProxyUrl(selfOrigin, resolved, headers));
      }
      return line;
    }
    const resolved = new URL(trimmed, base).toString();
    return buildProxyUrl(selfOrigin, resolved, headers);
  }).join('\n');
}

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/', async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) {
    return res.status(400).json({ error: 'Paramètre "url" manquant.' });
  }

  let extraHeaders = {};
  if (req.query.headers) {
    try { extraHeaders = JSON.parse(req.query.headers); } catch (e) { /* ignoré si mal formé */ }
  }

  try {
    const forwardHeaders = { 'User-Agent': 'Mozilla/5.0 (SmartTV; StreamHub-Proxy)', ...extraHeaders };
    // Transmet la requête "Range" du lecteur (indispensable pour avancer/
    // reculer dans une vidéo — sans ça, seul le tout début est accessible).
    if (req.headers.range) forwardHeaders['Range'] = req.headers.range;

    const upstream = await fetch(targetUrl, { headers: forwardHeaders });

    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    const selfOrigin = `${req.protocol}://${req.get('host')}${req.path}`;
    const looksLikeM3U8 = /\.m3u8?(\?|#|$)/i.test(targetUrl);

    if (contentType.includes('mpegurl') || contentType.includes('vnd.apple') || looksLikeM3U8) {
      const text = await upstream.text();
      const rewritten = rewritePlaylist(text, targetUrl, selfOrigin, extraHeaders);
      res.status(upstream.status);
      res.set('Content-Type', 'application/vnd.apple.mpegurl');
      return res.send(rewritten);
    }

    // Segments/flux binaires (.ts, .m4s, .mp4, etc.) : relais en flux continu,
    // sans bufferiser — indispensable pour un direct TV qui ne se termine
    // jamais. On relaie aussi les en-têtes liés au "Range" pour permettre
    // d'avancer/reculer dans la vidéo.
    res.status(upstream.status);
    res.set('Content-Type', contentType);
    res.set('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
    if (upstream.headers.get('content-range')) res.set('Content-Range', upstream.headers.get('content-range'));
    if (upstream.headers.get('content-length')) res.set('Content-Length', upstream.headers.get('content-length'));
    upstream.body.pipe(res);
  } catch (err) {
    res.status(502).json({ error: 'Impossible de joindre le portail cible.', detail: err.message });
  }
});

const listener = app.listen(process.env.PORT || 3000, () => {
  console.log('StreamHub proxy listening on port ' + listener.address().port);
});
