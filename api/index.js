'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const REFERER = 'https://vidlink.pro/';
const ORIGIN = 'https://vidlink.pro';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124';
const MEDIA_HOSTS = new Set(['bcdn.hakunaymatata.com']);
const QUALITIES = new Set(['360', '480', '720']);
const { isValidRangeHeader, isAllowedMediaContentType, isPlausibleMediaChunk, selectAuthorizedQualities, isUnsatisfiedContentRange } = require('./media-validation');

let bootPromise = null;
function bootWasm() {
  // Test harnesses may inject the resolver without loading the bundled WASM runtime.
  if (typeof globalThis.getAdv === 'function') return Promise.resolve();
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
    await new Promise(resolve => setTimeout(resolve, 500));
    if (typeof globalThis.getAdv !== 'function') throw new Error('Stream resolver initialization failed');
  })();
  return bootPromise;
}

function validateMediaUrl(raw) {
  let url;
  try { url = new URL(String(raw || '')); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password ||
      !MEDIA_HOSTS.has(url.hostname.toLowerCase()) ||
      !/\.mp4$/i.test(url.pathname)) return null;
  return url;
}

async function getStream(id, season, episode) {
  await bootWasm();
  const token = globalThis.getAdv(String(id));
  if (!token) throw new Error('Stream lookup failed');
  const apiUrl = season
    ? `https://vidlink.pro/api/b/tv/${token}/${season}/${episode || 1}?multiLang=0`
    : `https://vidlink.pro/api/b/movie/${token}?multiLang=0`;
  const response = await fetch(apiUrl, {
    headers: { Referer: REFERER, Origin: ORIGIN, 'User-Agent': UA },
    redirect: 'error',
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) throw new Error(`Stream provider returned HTTP ${response.status}`);
  const data = await response.json();
  const playlist = data?.stream?.playlist ?? data?.data?.stream?.playlist;
  if (typeof playlist === 'string') {
    let parsed;
    try { parsed = new URL(playlist); } catch { parsed = null; }
    if (parsed?.protocol === 'https:' && !parsed.username && !parsed.password) {
      return { url: parsed.toString(), mimeType: 'application/vnd.apple.mpegurl', proxied: false };
    }
  }
  const qualities = data?.stream?.qualities;
  if (!qualities || typeof qualities !== 'object') throw new Error('No supported media stream was returned');
  for (const quality of ['720', '480', '360']) {
    const candidate = qualities[quality];
    if (!candidate || candidate.type !== 'mp4' || candidate.requiresProxy !== true) continue;
    const mediaUrl = validateMediaUrl(candidate.url);
    if (mediaUrl) return { url: mediaUrl.toString(), mimeType: 'video/mp4', proxied: true, quality };
  }
  throw new Error('No authorized MP4 quality was available from the configured media host');
}

function proxyLegacyUrl(req, res, rawUrl) {
  const mediaUrl = validateMediaUrl(rawUrl);
  if (!mediaUrl) {
    res.statusCode = 403;
    return res.end('URL is not on the approved media host list');
  }
  if (req.method !== 'GET') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET');
    return res.end('Method not allowed');
  }

  const headers = { Referer: REFERER, Origin: ORIGIN, 'User-Agent': UA, Accept: '*/*' };
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  const upstreamReq = https.get(mediaUrl, { headers }, upstream => {
    if (upstream.statusCode >= 300 && upstream.statusCode < 400) {
      upstream.resume();
      res.statusCode = 502;
      return res.end('Media redirect rejected');
    }
    res.statusCode = [200, 206, 416].includes(upstream.statusCode) ? upstream.statusCode : 502;
    res.setHeader('Content-Type', 'video/mp4');
    for (const name of ['content-length', 'content-range', 'accept-ranges']) {
      if (upstream.headers[name]) res.setHeader(name, upstream.headers[name]);
    }
    res.setHeader('Cache-Control', 'private, no-store');
    upstream.on('error', () => {
      if (!res.headersSent) res.statusCode = 502;
      res.destroy();
    });
    upstream.pipe(res);
  });
  upstreamReq.setTimeout(15000, () => upstreamReq.destroy(new Error('Media request timed out')));
  upstreamReq.on('error', () => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.end('Media source unavailable');
    } else {
      res.destroy();
    }
  });
}

function proxyMedia(req, res, params) {
  const id = params.get('id') || '';
  const season = params.get('s') || '';
  const episode = params.get('e') || '';
  const quality = params.get('q') || '720';
  if (!/^\d{1,12}$/.test(id) || !QUALITIES.has(quality) ||
      (!!season !== !!episode) ||
      (season && (!/^\d{1,4}$/.test(season) || !/^\d{1,4}$/.test(episode)))) {
    res.statusCode = 400;
    return res.end('Invalid stream request');
  }

  // Resolve provider qualities once. The caller supplies identifiers only; no media URL is trusted.
  fetchQuality(id, season, episode, quality, req, res).catch(() => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.end('Media source unavailable');
    }
  });
}

async function fetchQuality(id, season, episode, quality, req, res) {
  await bootWasm();
  const token = globalThis.getAdv(String(id));
  if (!token) throw new Error('Stream lookup failed');
  const apiUrl = season
    ? `https://vidlink.pro/api/b/tv/${token}/${season}/${episode}?multiLang=0`
    : `https://vidlink.pro/api/b/movie/${token}?multiLang=0`;
  const response = await fetch(apiUrl, {
    headers: { Referer: REFERER, Origin: ORIGIN, 'User-Agent': UA },
    redirect: 'error',
    signal: AbortSignal.timeout(12000)
  });
  if (!response.ok) {
    console.warn('[stream-proxy] provider lookup failed', { status: response.status });
    throw new Error('Stream lookup failed');
  }
  const data = await response.json();
  const qualities = data?.stream?.qualities;
  const candidates = selectAuthorizedQualities(qualities, quality, validateMediaUrl);

  if (!candidates.length) throw new Error('No authorized MP4 quality is available');

  const headers = { Referer: REFERER, Origin: ORIGIN, 'User-Agent': UA, Accept: '*/*' };
  const range = req.headers.range;
  if (isValidRangeHeader(range)) headers.Range = range;

  let lastFailure = 'upstream_unavailable';
  for (const candidateQuality of candidates) {
    const mediaUrl = validateMediaUrl(qualities[candidateQuality].url);
    try {
      const outcome = await new Promise((resolve, reject) => {
        let upstreamReq;
        let upstreamResponse;
        let settled = false;
        const finish = value => {
          if (settled) return;
          settled = true;
          res.removeListener('close', onClientClose);
          resolve(value);
        };
        const fail = error => {
          if (settled) return;
          settled = true;
          res.removeListener('close', onClientClose);
          reject(error);
        };
        const onClientClose = () => {
          if (!res.writableEnded) {
            upstreamResponse?.destroy();
            upstreamReq?.destroy();
            fail(new Error('Client disconnected'));
          }
        };
        res.once('close', onClientClose);

        upstreamReq = https.get(mediaUrl, { headers }, upstream => {
          upstreamResponse = upstream;
          const status = upstream.statusCode || 0;
          if (status === 416) {
            upstream.resume();
            if (isUnsatisfiedContentRange(upstream.headers['content-range'])) {
              res.statusCode = 416;
              res.setHeader('Content-Range', upstream.headers['content-range']);
              res.setHeader('Accept-Ranges', 'bytes');
              res.end();
              return finish({ usable: true });
            }
            return finish({ usable: false, failure: 'range_not_satisfiable' });
          }
          if (status >= 300 && status < 400) {
            upstream.resume();
            console.warn('[stream-proxy] media redirect rejected', { quality: candidateQuality, status });
            return finish({ usable: false, failure: 'redirect_rejected' });
          }
          if (status !== 200 && status !== 206) {
            upstream.resume();
            console.warn('[stream-proxy] media upstream status rejected', { quality: candidateQuality, status });
            return finish({ usable: false, failure: `http_${status || 'unknown'}` });
          }

          if (!isAllowedMediaContentType(upstream.headers['content-type'])) {
            upstream.resume();
            return finish({ usable: false, failure: 'invalid_content_type' });
          }

          let firstChunkSeen = false;
          let upstreamEnded = false;
          let responseFinished = false;
          let receivedBytes = 0;
          const declaredLength = Number(upstream.headers['content-length']);
          const onUpstreamError = error => {
            if (res.headersSent) res.destroy(error);
            fail(error);
          };
          upstream.on('data', chunk => { receivedBytes += chunk.length; });
          upstream.once('data', chunk => {
            upstream.pause();
            if (!isPlausibleMediaChunk(chunk)) {
              upstream.destroy();
              return finish({ usable: false, failure: 'invalid_media_body' });
            }
            firstChunkSeen = true;
            res.statusCode = status;
            res.setHeader('Content-Type', 'video/mp4');
            for (const name of ['content-length', 'content-range', 'accept-ranges']) {
              if (upstream.headers[name]) res.setHeader(name, upstream.headers[name]);
            }
            res.setHeader('Cache-Control', 'private, no-store');
            res.write(chunk);
            res.once('finish', () => {
              responseFinished = true;
              if (upstreamEnded) finish({ usable: true });
            });
            upstream.once('error', onUpstreamError);
            upstream.pipe(res);
            upstream.resume();
          });
          upstream.once('end', () => {
            if (!firstChunkSeen) {
              return finish({ usable: false, failure: 'empty_media_body' });
            }
            if (Number.isFinite(declaredLength) && declaredLength >= 0 && receivedBytes !== declaredLength) {
              const error = new Error('Upstream content length mismatch');
              if (res.headersSent) res.destroy(error);
              return fail(error);
            }
            upstreamEnded = true;
            if (responseFinished) finish({ usable: true });
          });
          upstream.once('aborted', () => {
            const error = new Error('Upstream response aborted');
            if (res.headersSent) res.destroy(error);
            fail(error);
          });
          upstream.once('close', () => {
            if (!upstream.complete && !settled) {
              const error = new Error('Upstream response closed before completion');
              if (res.headersSent) res.destroy(error);
              fail(error);
            }
          });
          upstream.once('error', onUpstreamError);
        });
        upstreamReq.setTimeout(15000, () => upstreamReq.destroy(new Error('Media request timed out')));
        upstreamReq.on('error', error => {
          if (res.headersSent) res.destroy(error);
          fail(error);
        });
      });
      if (outcome.usable) return;
      lastFailure = outcome.failure;
    } catch (error) {
      lastFailure = error?.code === 'ETIMEDOUT' || /timed out/i.test(error?.message || '')
        ? 'timeout' : 'network_error';
      console.warn('[stream-proxy] media request failed', { quality: candidateQuality, failure: lastFailure });
      if (res.headersSent || res.destroyed) throw error;
    }
  }

  console.warn('[stream-proxy] all authorized qualities failed', { attempted: candidates.length, failure: lastFailure });
  if (!res.headersSent) {
    res.statusCode = 502;
    res.end('Media source unavailable');
  }
}

async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range');
  const parsed = new URL(req.url, 'https://movie-scraper-cyan.vercel.app');
  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  // Backwards-compatible ?url= entry point, restricted to the approved HTTPS MP4 host.
  if (parsed.searchParams.has('url')) {
    return proxyLegacyUrl(req, res, parsed.searchParams.get('url'));
  }

  if (parsed.pathname === '/api/stream') {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405;
      return res.end('Method not allowed');
    }
    if (req.method === 'HEAD') {
      res.statusCode = 405;
      return res.end('HEAD not supported');
    }
    return proxyMedia(req, res, parsed.searchParams);
  }

  const id = parsed.searchParams.get('id');
  const season = parsed.searchParams.get('s');
  const episode = parsed.searchParams.get('e');
  if (!id) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify({ error: 'missing id' }));
  }
  if (!/^\d{1,12}$/.test(id) || (!!season !== !!episode) ||
      (season && (!/^\d{1,4}$/.test(season) || !/^\d{1,4}$/.test(episode)))) {
    res.statusCode = 400;
    return res.end(JSON.stringify({ error: 'invalid media identifier' }));
  }

  res.setHeader('Content-Type', 'application/json');
  try {
    const stream = await getStream(id, season, episode);
    const url = stream.proxied
      ? new URL('/api/stream', 'https://movie-scraper-cyan.vercel.app')
      : new URL(stream.url);
    if (stream.proxied) {
      url.searchParams.set('id', id);
      url.searchParams.set('q', stream.quality);
      if (season) {
        url.searchParams.set('s', season);
        url.searchParams.set('e', episode);
      }
    }
    return res.end(JSON.stringify({ url: url.toString(), mimeType: stream.mimeType }));
  } catch (error) {
    res.statusCode = 502;
    return res.end(JSON.stringify({ error: error.message }));
  }
};

module.exports = handler;
module.exports.fetchQuality = fetchQuality;
module.exports.validateMediaUrl = validateMediaUrl;
