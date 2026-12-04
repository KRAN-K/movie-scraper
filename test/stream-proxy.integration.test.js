'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const https = require('node:https');
const handler = require('../api');

const GOOD = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

class TestResponse extends Writable {
  constructor() {
    super();
    this.headers = {};
    this.on('error', () => {});
    this.chunks = [];
    this.statusCode = 200;
    this.headersSent = false;
    this.destroyedByProxy = false;
  }
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; }
  _write(chunk, encoding, callback) {
    this.headersSent = true;
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
  _final(callback) {
    callback();
  }
  destroy(error) {
    this.destroyedByProxy = true;
    return super.destroy(error);
  }
  body() { return Buffer.concat(this.chunks); }
}

function mediaResponse(statusCode, body, headers = {}) {
  const stream = new PassThrough();
  stream.statusCode = statusCode;
  stream.headers = { 'content-type': 'video/mp4', ...headers };
  stream.complete = false;
  process.nextTick(() => {
    if (body !== undefined) stream.end(body);
    else stream.end();
    stream.complete = true;
  });
  return stream;
}

function requestObject() {
  const req = new EventEmitter();
  req.setTimeout = (ms, callback) => { req.timeoutCallback = callback; };
  req.destroy = error => { if (error) req.emit('error', error); };
  return req;
}

async function runCase({ responses, range, onRequest }) {
  const originalGet = https.get;
  const originalFetch = global.fetch;
  const originalResolver = global.getAdv;
  const requested = [];
  let index = 0;
  https.get = (url, options, callback) => {
    requested.push(url.pathname);
    onRequest?.(url, requested.length);
    const request = requestObject();
    const response = responses[index++];
    if (response instanceof Error) {
      process.nextTick(() => request.emit('error', response));
    } else {
      process.nextTick(() => callback(response));
    }
    return request;
  };
  global.getAdv = () => 'test-token';
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      stream: { qualities: {
        720: { type: 'mp4', requiresProxy: true, url: 'https://bcdn.hakunaymatata.com/720.mp4?sig=secret' },
        480: { type: 'mp4', requiresProxy: true, url: 'https://bcdn.hakunaymatata.com/480.mp4?sig=secret' },
        360: { type: 'mp4', requiresProxy: true, url: 'https://bcdn.hakunaymatata.com/360.mp4?sig=secret' }
      } }
    })
  });
  const res = new TestResponse();
  const req = { headers: range ? { range } : {} };
  try {
    await handler.fetchQuality('123', '', '', '720', req, res);
    return { res, requested };
  } catch (error) {
    return { res, requested, error };
  } finally {
    https.get = originalGet;
    global.fetch = originalFetch;
    if (originalResolver === undefined) delete global.getAdv;
    else global.getAdv = originalResolver;
  }
}

test('streams complete 200 and 206 responses and forwards a valid Range header', async () => {
  for (const status of [200, 206]) {
    const body = Buffer.concat([GOOD, Buffer.from('payload')]);
    const { res, requested } = await runCase({
      responses: [mediaResponse(status, body, {
        'content-length': String(body.length),
        ...(status === 206 ? { 'content-range': 'bytes 0-18/100' } : {})
      })],
      range: 'bytes=0-18'
    });
    assert.equal(res.statusCode, status);
    assert.deepEqual(res.body(), body);
    assert.equal(res.headers.range, undefined);
    assert.deepEqual(requested, ['/720.mp4']);
  }
});

test('falls back to the next authorized quality before response commitment', async () => {
  const body = Buffer.concat([GOOD, Buffer.from('lower-quality')]);
  const { res, requested } = await runCase({
    responses: [
      mediaResponse(200, Buffer.from('<html>blocked</html>')),
      mediaResponse(200, body, { 'content-length': String(body.length) })
    ]
  });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body(), body);
  assert.deepEqual(requested, ['/720.mp4', '/480.mp4']);
});

test('does not retry a truncated upstream body after bytes have been committed', async () => {
  const { res, requested, error } = await runCase({
    responses: [mediaResponse(200, GOOD, { 'content-length': String(GOOD.length + 100) })]
  });
  assert.match(error.message, /content length mismatch/i);
  assert.equal(res.destroyedByProxy, true);
  assert.deepEqual(requested, ['/720.mp4']);
});

test('rejects empty and HTML bodies and exhausts only authorized lower qualities', async () => {
  const { res, requested } = await runCase({
    responses: [
      mediaResponse(200, undefined),
      mediaResponse(200, Buffer.from('<!doctype html>')),
      mediaResponse(200, Buffer.from('{"error":"still unavailable"}'))
    ]
  });
  assert.deepEqual(requested, ['/720.mp4', '/480.mp4', '/360.mp4']);
  assert.equal(res.statusCode, 502);
});

test('passes through a valid 416 response', async () => {
  const stream = mediaResponse(416, Buffer.alloc(0), { 'content-range': 'bytes */12345' });
  const { res, requested } = await runCase({ responses: [stream], range: 'bytes=99999-' });
  assert.equal(res.statusCode, 416);
  assert.equal(res.headers['content-range'], 'bytes */12345');
  assert.deepEqual(requested, ['/720.mp4']);
});

test('rejects redirects and 5xx responses, then falls back without exposing their bodies', async () => {
  const redirect = mediaResponse(302, Buffer.from('redirect'), { location: 'https://elsewhere.invalid/file' });
  const unavailable = mediaResponse(503, Buffer.from('upstream error'));
  const body = Buffer.concat([GOOD, Buffer.from('ok')]);
  const { res, requested } = await runCase({
    responses: [redirect, unavailable, mediaResponse(200, body, { 'content-length': String(body.length) })]
  });
  assert.deepEqual(requested, ['/720.mp4', '/480.mp4', '/360.mp4']);
  assert.deepEqual(res.body(), body);
});

test('does not request a URL outside the approved host or an unauthorized quality', async () => {
  const originalFetch = global.fetch;
  const originalResolver = global.getAdv;
  let calls = 0;
  const originalGet = https.get;
  https.get = () => { calls++; throw new Error('must not request'); };
  global.getAdv = () => 'test-token';
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ stream: { qualities: {
      720: { type: 'mp4', requiresProxy: true, url: 'https://evil.invalid/a.mp4' },
      480: { type: 'mp4', requiresProxy: false, url: 'https://bcdn.hakunaymatata.com/b.mp4' }
    } } })
  });
  try {
    const res = new TestResponse();
    await assert.rejects(handler.fetchQuality('123', '', '', '720', { headers: {} }, res), /No authorized MP4 quality/);
    assert.equal(calls, 0);
    assert.equal(res.body().length, 0);
  } finally {
    https.get = originalGet;
    global.fetch = originalFetch;
    if (originalResolver === undefined) delete global.getAdv;
    else global.getAdv = originalResolver;
  }
});

test('does not retry after a client-side response close', async () => {
  const originalGet = https.get;
  const originalFetch = global.fetch;
  const originalResolver = global.getAdv;
  let requests = 0;
  https.get = (url, options, callback) => {
    requests++;
    const request = requestObject();
    const upstream = new PassThrough();
    upstream.statusCode = 200;
    upstream.headers = { 'content-type': 'video/mp4' };
    upstream.complete = false;
    process.nextTick(() => {
      callback(upstream);
      upstream.write(GOOD);
    });
    return request;
  };
  global.getAdv = () => 'test-token';
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ stream: { qualities: {
      720: { type: 'mp4', requiresProxy: true, url: 'https://bcdn.hakunaymatata.com/720.mp4' },
      480: { type: 'mp4', requiresProxy: true, url: 'https://bcdn.hakunaymatata.com/480.mp4' }
    } } })
  });
  try {
    const res = new TestResponse();
    const promise = handler.fetchQuality('123', '', '', '720', { headers: {} }, res);
    setTimeout(() => res.destroy(new Error('client gone')), 10);
    await assert.rejects(promise);
    assert.equal(requests, 1);
  } finally {
    https.get = originalGet;
    global.fetch = originalFetch;
    if (originalResolver === undefined) delete global.getAdv;
    else global.getAdv = originalResolver;
  }
});

test('retries an authorized lower quality after an upstream timeout', async () => {
  const timeout = new Error('Media request timed out');
  timeout.code = 'ETIMEDOUT';
  const body = Buffer.concat([GOOD, Buffer.from('recovered')]);
  const { res, requested } = await runCase({
    responses: [timeout, mediaResponse(200, body, { 'content-length': String(body.length) })]
  });
  assert.deepEqual(requested, ['/720.mp4', '/480.mp4']);
  assert.deepEqual(res.body(), body);
});
