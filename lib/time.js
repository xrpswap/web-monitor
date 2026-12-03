'use strict';

const BJT_OFFSET_MS = 8 * 60 * 60 * 1000;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function toBJTDateObj(ts) {
  const num = typeof ts === 'number' && Number.isFinite(ts) ? ts : Date.now();
  return new Date(num + BJT_OFFSET_MS);
}

/**
 * Format timestamp in Beijing Time (UTC+8): YYYY-MM-DD HH:mm:ss
 */
function formatBJT(ts) {
  if (ts === null || ts === undefined || !Number.isFinite(Number(ts))) {
    return '—';
  }
  const d = toBJTDateObj(Number(ts));
  return (
    d.getUTCFullYear() +
    '-' +
    pad2(d.getUTCMonth() + 1) +
    '-' +
    pad2(d.getUTCDate()) +
    ' ' +
    pad2(d.getUTCHours()) +
    ':' +
    pad2(d.getUTCMinutes()) +
    ':' +
    pad2(d.getUTCSeconds())
  );
}

/**
 * Format timestamp in Beijing Time (UTC+8) date only: YYYY-MM-DD
 */
function formatBJTDate(ts) {
  if (ts === null || ts === undefined || !Number.isFinite(Number(ts))) {
    return '—';
  }
  const d = toBJTDateObj(Number(ts));
  return (
    d.getUTCFullYear() +
    '-' +
    pad2(d.getUTCMonth() + 1) +
    '-' +
    pad2(d.getUTCDate())
  );
}

/**
 * Format duration in minutes (approximate, integer >= 1 when > 0)
 */
function formatDurationMinutes(ms) {
  if (!Number.isFinite(ms) || ms <= 0) {
    return 0;
  }
  return Math.max(1, Math.round(ms / 60000));
}

module.exports = {
  formatBJT,
  formatBJTDate,
  formatDurationMinutes,
};
