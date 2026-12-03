'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const REFERER = 'https://vidlink.pro/';
const ORIGIN  = 'https://vidlink.pro';
const UA      = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124';

// ── WASM singleton (survives warm invocations) ────────────────────────────────
let wasmReady = false;
let bootPromise = null;

function bootWasm() {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    globalThis.window = globalThis;
    globalThis.self = globalThis;
    globalThis.document = { createElement: () => ({}), body: { appendChild: () => {} } };

    const sodium = require('libsodium-wrappers');
    await sodium.ready;
    globalThis.sodium = sodium;

    eval(fs.readFileSync(path.join(__dirname, 'script.js'), 'utf8'));

    const go = new Dm();
    const wasmBuf = fs.readFileSync(path.join(__dirname, 'fu.wasm'));
    const { instance } = await WebAssembly.instantiate(wasmBuf, go.importObject);
    go.run(instance);

    await new Promise(r => setTimeout(r, 500));
    if (typeof globalThis.getAdv !== 'function') throw new Error('getAdv not found after WASM boot');
    wasmReady = true;
  })();
  return bootPromise;
}

// ── Stream URL resolver ───────────────────────────────────────────────────────
async function getStream(id, season, episode) {
  await bootWasm();
  const token = globalThis.getAdv(String(id));
  if (!token) throw new Error('getAdv returned null');

  const apiUrl = season
    ? `https://vidlink.pro/api/b/tv/${token}/${season}/${episode || 1}?multiLang=0`
    : `https://vidlink.pro/api/b/movie/${token}?multiLang=0`;

  const res = await fetch(apiUrl, {
    headers: { Referer: REFERER, Origin: ORIGIN, 'User-Agent': UA }
  });
  if (!res.ok) throw new Error(`vidlink API returned ${res.status}`);
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error(`Vidlink returned non-JSON data (HTTP ${res.status}, content-type ${contentType || 'unknown'})`);
  }

  // Vidlink may change its response envelope. Report only structural metadata
  // so deployments can be diagnosed without logging stream URLs or payloads.
  const playlist = data?.stream?.playlist ?? data?.data?.stream?.playlist;
  if (typeof playlist === 'string' && playlist.startsWith('https://')) return playlist;

  const keys = data && typeof data === 'object' ? Object.keys(data).slice(0, 12).join(',') : typeof data;
  const nestedKeys = data?.data && typeof data.data === 'object'
    ? Object.keys(data.data).slice(0, 12).join(',')
    : 'none';
  const streamType = Array.isArray(data?.stream) ? 'array' : typeof data?.stream;
  const streamKeys = data?.stream && typeof data.stream === 'object'
    ? Object.keys(data.stream).slice(0, 20).join(',')
    : 'none';
  const streamValueTypes = data?.stream && typeof data.stream === 'object'
    ? Object.entries(data.stream).slice(0, 12).map(([key, value]) =>
        `${key}:${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`
      ).join(',')
    : 'none';
  const qualities = data?.stream?.qualities;
  const qualityKeys = qualities && typeof qualities === 'object'
    ? Object.keys(qualities).slice(0, 12)
    : [];
  const describeQuality = value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return typeof value;
    const fields = Object.entries(value).slice(0, 12)
      .map(([k, v]) => `${k}:${Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v}`).join(',');
    let urlInfo = 'url:none';
    if (typeof value.url === 'string') {
      try {
        const parsed = new URL(value.url);
        const pathname = parsed.pathname.toLowerCase();
        const extension = /\.(m3u8|mp4|m4v|webm)$/.exec(pathname)?.[1] || 'none';
        const pathSegments = pathname.split('/').filter(Boolean);
        const pathPattern = pathSegments.length
          ? '/' + pathSegments.map((segment, index) => {
              if (/^(m3u8|mp4|m4v|webm)$/.test(segment)) return `{media}.${segment}`;
              if (/^(api|v[0-9]+|hls|dash|stream|video|manifest)$/i.test(segment)) return segment;
              return `{segment${index + 1}}`;
            }).join('/')
          : '/';
        const queryNames = [...parsed.searchParams.keys()].slice(0, 12).join(',') || 'none';
        urlInfo = `url:${parsed.protocol}//${parsed.host};pathPattern:${pathPattern};pathSegments:${pathSegments.length};queryNames:${queryNames};queryPresent:${parsed.search.length > 0};extension:${extension}`;
      } catch {
        urlInfo = 'url:invalid';
      }
    }
    const headerNames = value.headers && typeof value.headers === 'object'
      ? Object.keys(value.headers).slice(0, 12).join(',')
      : 'none';
    return `object(${fields};${urlInfo};requiresProxy:${typeof value.requiresProxy === 'boolean' ? value.requiresProxy : 'unknown'};headers:${headerNames})`;
  };
  const qualityShape = qualityKeys.map(key => `${key}:${describeQuality(qualities[key])}`).join(';') || 'none';
  const encryptedEnvelope = data?.encrypted === true || typeof data?.data === 'string';
  throw new Error(
    `Vidlink response has no supported playlist (HTTP ${res.status}; top-level keys: ${keys || 'none'}; data keys: ${nestedKeys}; stream type: ${streamType}; stream keys: ${streamKeys}; stream value types: ${streamValueTypes}; quality shape: ${qualityShape}; encrypted envelope: ${encryptedEnvelope})`
  );
}

// ── HLS upstream fetcher with redirect support ────────────────────────────────
function fetchUpstream(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    (url.startsWith('https') ? https : http).get(url, {
      headers: { Referer: REFERER, Origin: ORIGIN, 'User-Agent': UA, Accept: '*/*' }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        const loc = res.headers.location;
        return resolve(fetchUpstream(loc.startsWith('http') ? loc : new URL(loc, url).href, redirects + 1));
      }
      resolve(res);
    }).on('error', reject);
  });
}

function rewriteM3u8(body, url) {
  const base = url.split('?')[0];
  const baseDir = base.substring(0, base.lastIndexOf('/') + 1);
  const origin = new URL(url).origin;
  return body.split('\n').map(line => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return line;
    const abs = t.startsWith('http') ? t : t.startsWith('/') ? origin + t : baseDir + t;
    return '/api?url=' + encodeURIComponent(abs);
  }).join('\n');
}

// ── Vercel serverless handler ─────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');

  const { searchParams } = new URL(req.url, 'http://localhost');
  const q = Object.fromEntries(searchParams);

  // Proxy mode: /api?url=...
  if (q.url) {
    const url = decodeURIComponent(q.url);
    try {
      const upstream = await fetchUpstream(url);
      const ct = (upstream.headers['content-type'] || '').toLowerCase();
      const isM3u8 = ct.includes('mpegurl') || ct.includes('m3u8') || /\.m3u8?(\?|$)/i.test(url.split('?')[0]);

      if (isM3u8) {
        const chunks = [];
        for await (const chunk of upstream) chunks.push(chunk);
        const body = Buffer.concat(chunks).toString('utf8');
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
        return res.end(rewriteM3u8(body, url));
      } else {
        res.setHeader('Content-Type', ct || 'application/octet-stream');
        if (upstream.headers['content-length']) res.setHeader('Content-Length', upstream.headers['content-length']);
        res.statusCode = upstream.statusCode;
        upstream.pipe(res);
      }
    } catch (err) {
      res.statusCode = 502;
      res.end(err.message);
    }
    return;
  }

  // Stream lookup: /api?id=550  or  /api?id=456&s=1&e=2
  if (!q.id) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'missing id' }));
  }

  res.setHeader('Content-Type', 'application/json');
  try {
    const url = await getStream(q.id, q.s, q.e);
    res.end(JSON.stringify({ url }));
  } catch (err) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: err.message }));
  }
};
