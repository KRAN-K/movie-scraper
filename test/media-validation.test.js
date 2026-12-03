'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isValidRangeHeader,
  isAllowedMediaContentType,
  isPlausibleMediaChunk,
  selectAuthorizedQualities,
  isUnsatisfiedContentRange
} = require('../api/media-validation');

test('accepts valid byte ranges and rejects malformed ranges', () => {
  assert.equal(isValidRangeHeader('bytes=0-1023'), true);
  assert.equal(isValidRangeHeader('bytes=500-'), true);
  assert.equal(isValidRangeHeader('bytes=-500'), true);
  assert.equal(isValidRangeHeader('bytes=abc-def'), false);
  assert.equal(isValidRangeHeader('bytes=0-1,4-5'), false);
});

test('allows MP4 and generic binary content types but rejects HTML', () => {
  assert.equal(isAllowedMediaContentType('video/mp4'), true);
  assert.equal(isAllowedMediaContentType('video/mp4; charset=binary'), true);
  assert.equal(isAllowedMediaContentType('application/octet-stream'), true);
  assert.equal(isAllowedMediaContentType('text/html'), false);
});

test('rejects empty and common HTML or structured error bodies before playback', () => {
  assert.equal(isPlausibleMediaChunk(Buffer.alloc(0)), false);
  assert.equal(isPlausibleMediaChunk(Buffer.from('<!doctype html><html>error</html>')), false);
  assert.equal(isPlausibleMediaChunk(Buffer.from('{"error":"upstream unavailable"}')), false);
  assert.equal(isPlausibleMediaChunk(Buffer.from('<?xml version="1.0"?>')), false);
  assert.equal(isPlausibleMediaChunk(Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70])), true);
});

test('selects only explicitly proxy-authorized MP4 qualities from requested quality downward', () => {
  const qualities = {
    '720': { type: 'mp4', requiresProxy: true, url: 'https://approved/720.mp4' },
    '480': { type: 'mp4', requiresProxy: true, url: 'https://approved/480.mp4' },
    '360': { type: 'hls', requiresProxy: true, url: 'https://approved/360.m3u8' }
  };
  const validate = value => value && value.startsWith('https://approved/');
  assert.deepEqual(selectAuthorizedQualities(qualities, '480', validate), ['480']);
  assert.deepEqual(selectAuthorizedQualities(qualities, '720', validate), ['720', '480']);
  assert.deepEqual(selectAuthorizedQualities({ '720': { type: 'mp4', url: 'https://approved/a.mp4' } }, '720', validate), []);
});

test('recognizes a valid unsatisfied byte-range response', () => {
  assert.equal(isUnsatisfiedContentRange('bytes */12345'), true);
  assert.equal(isUnsatisfiedContentRange('bytes 0-10/12345'), false);
  assert.equal(isUnsatisfiedContentRange(undefined), false);
});
