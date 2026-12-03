'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REQUEST_TIMEOUT_MS = 8000;
const CONFIG_FILE = path.join(__dirname, 'monitor.json');

let cachedConfig = null;
let configLoaded = false;

function loadMonitorConfig() {
  if (configLoaded) return cachedConfig;
  configLoaded = true;
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.serverUrl === 'string' &&
      parsed.serverUrl.trim() &&
      typeof parsed.service_key === 'string' &&
      parsed.service_key.trim()
    ) {
      cachedConfig = {
        serverUrl: parsed.serverUrl.trim().replace(/\/+$/, ''),
        serviceKey: parsed.service_key.trim(),
      };
    }
  } catch (_) {
    cachedConfig = null;
  }
  return cachedConfig;
}

/**
 * Report business service status to monitor server.
 * Never throws, never rejects, no retry, no disk cache.
 *
 * @param {string} name
 * @param {string} status
 * @param {string} [desc]
 * @returns {Promise<void>}
 */
async function report(name, status, desc) {
  try {
    const cfg = loadMonitorConfig();
    if (!cfg) return;
    if (typeof name !== 'string' || !name.trim()) return;
    if (typeof status !== 'string' || !status.trim()) return;

    const payload = {
      name: name.trim(),
      status: status.trim(),
      ts: Date.now(),
    };
    if (typeof desc === 'string' && desc.trim()) {
      payload.desc = desc.trim();
    }

    await fetch(`${cfg.serverUrl}/api/v1/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.serviceKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => {});
  } catch (_) {
    // Swallow all errors so business logic is never affected
  }
}

module.exports = {
  report,
};
