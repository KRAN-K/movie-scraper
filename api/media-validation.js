'use strict';

const QUALITY_ORDER = ['720', '480', '360'];

function isValidRangeHeader(value) {
  return typeof value === 'string' && /^bytes=(?:\\d+-\\d*|-\\d+)$/.test(value);
}

function isAllowedMediaContentType(value) {
  const type = String(value || '').split(';')[0].trim().toLowerCase();
  return !type || type === 'video/mp4' || type === 'application/octet-stream';
}

function isPlausibleMediaChunk(chunk) {
  if (!chunk || !chunk.length) return false;
  const sample = Buffer.from(chunk).subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  return !(sample.startsWith('<!doctype html') || sample.startsWith('<html') ||
    sample.startsWith('{') || sample.startsWith('[') || sample.startsWith('<?xml'));
}

function selectAuthorizedQualities(qualities, requestedQuality, validateMediaUrl) {
  const requestedIndex = QUALITY_ORDER.indexOf(requestedQuality);
  return QUALITY_ORDER.slice(requestedIndex < 0 ? 0 : requestedIndex)
    .filter(candidate => qualities?.[candidate]?.type === 'mp4' &&
      qualities[candidate]?.requiresProxy === true &&
      validateMediaUrl(qualities[candidate]?.url));
}

function isUnsatisfiedContentRange(value) {
  return typeof value === 'string' && /^bytes \\*\\/\\d+$/.test(value);
}

module.exports = {
  isValidRangeHeader,
  isAllowedMediaContentType,
  isPlausibleMediaChunk,
  selectAuthorizedQualities,
  isUnsatisfiedContentRange
};
