'use strict';

const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'config.json');
const NTFY_PATH = path.join(ROOT_DIR, 'ntfy.json');

const CONSTANTS = Object.freeze({
  VERSION: '1.0.0',
  SCAN_INTERVAL_MS: 10 * 1000,
  HEARTBEAT_TIMEOUT_MS: 120 * 1000,
  OFFLINE_ALERT_DELAY_MS: 300 * 1000,
  SITE_ROUND_DELAY_MS: 180 * 1000,
  SITE_FETCH_TIMEOUT_MS: 10 * 1000,
  AGENT_REPORT_TIMEOUT_MS: 8 * 1000,
  INCIDENT_WINDOW_MS: 24 * 60 * 60 * 1000,
  INCIDENT_MAX_COUNT: 100,
  INCIDENT_DESC_PROTECT_COUNT: 10,
  NOTICE_WINDOW_MS: 24 * 60 * 60 * 1000,
  NOTICE_MAX_COUNT: 100,
  NOTICE_PROTECT_COUNT: 10,
  MAX_NODE_SAMPLES: 60,
  DIR_MEASURE_INTERVAL_MS: 10 * 60 * 1000,
  DIR_DU_TIMEOUT_MS: 60 * 1000,
  DIR_STALE_MS: 15 * 60 * 1000,
  RECOVERY_COOLDOWN_SEC: 3600,
  SITE_WATCHDOG_MS: 10 * 60 * 1000,
  NTFY_TIMEOUT_MS: 10 * 1000,
});

const DEFAULT_CONFIG = {
  server: {
    host: '0.0.0.0',
    port: 3000,
    adminToken: 'change-me',
    vps_key: '',
    service_key: '',
    dataDir: './data',
  },
  thresholds: {
    usagePct: 90,
    consecutiveHits: 2,
    siteFailStreak: 3,
    alertCooldownSec: 86400,
    sslWarnDays: 30,
    successStatuses: ['OK', 'Success', 'Done'],
  },
};

const DEFAULT_NTFY = {
  enabled: true,
  baseUrl: 'https://ntfy.example.com',
  topic: 'vps_alerts',
  token: '',
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) {
      return { exists: false, data: fallback };
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { exists: true, data: parsed && typeof parsed === 'object' ? parsed : fallback };
  } catch (err) {
    console.error(`[config] 读取 ${path.basename(filePath)} 失败: ${err.message}`);
    return { exists: true, data: fallback };
  }
}

function loadConfig() {
  const { exists, data } = readJsonSafe(CONFIG_PATH, {});
  if (!exists) {
    console.warn('[config] 未找到 config.json，将使用默认配置并创建模板。');
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n', 'utf8');
    } catch (err) {
      console.error(`[config] 创建 config.json 模板失败: ${err.message}`);
    }
  }

  const serverSrc = data.server && typeof data.server === 'object' ? data.server : {};
  const threshSrc = data.thresholds && typeof data.thresholds === 'object' ? data.thresholds : {};

  const successStatuses = Array.isArray(threshSrc.successStatuses) && threshSrc.successStatuses.length > 0
    ? threshSrc.successStatuses.map((s) => String(s).trim()).filter(Boolean)
    : [...DEFAULT_CONFIG.thresholds.successStatuses];

  const dataDirRaw = typeof serverSrc.dataDir === 'string' && serverSrc.dataDir.trim()
    ? serverSrc.dataDir.trim()
    : DEFAULT_CONFIG.server.dataDir;

  const resolvedDataDir = path.isAbsolute(dataDirRaw)
    ? dataDirRaw
    : path.resolve(ROOT_DIR, dataDirRaw);

  const cfg = {
    server: {
      host: typeof serverSrc.host === 'string' && serverSrc.host.trim() ? serverSrc.host.trim() : DEFAULT_CONFIG.server.host,
      port: Number.isInteger(serverSrc.port) && serverSrc.port > 0 ? serverSrc.port : DEFAULT_CONFIG.server.port,
      adminToken: typeof serverSrc.adminToken === 'string' ? serverSrc.adminToken : DEFAULT_CONFIG.server.adminToken,
      vps_key: typeof serverSrc.vps_key === 'string' ? serverSrc.vps_key.trim() : '',
      service_key: typeof serverSrc.service_key === 'string' ? serverSrc.service_key.trim() : '',
      dataDir: dataDirRaw,
      resolvedDataDir,
    },
    thresholds: {
      usagePct: Number.isFinite(Number(threshSrc.usagePct)) ? Number(threshSrc.usagePct) : DEFAULT_CONFIG.thresholds.usagePct,
      consecutiveHits: Number.isInteger(threshSrc.consecutiveHits) && threshSrc.consecutiveHits > 0
        ? threshSrc.consecutiveHits
        : DEFAULT_CONFIG.thresholds.consecutiveHits,
      siteFailStreak: Number.isInteger(threshSrc.siteFailStreak) && threshSrc.siteFailStreak > 0
        ? threshSrc.siteFailStreak
        : DEFAULT_CONFIG.thresholds.siteFailStreak,
      alertCooldownSec: Number.isFinite(Number(threshSrc.alertCooldownSec)) && Number(threshSrc.alertCooldownSec) >= 0
        ? Number(threshSrc.alertCooldownSec)
        : DEFAULT_CONFIG.thresholds.alertCooldownSec,
      sslWarnDays: Number.isFinite(Number(threshSrc.sslWarnDays)) && Number(threshSrc.sslWarnDays) > 0
        ? Number(threshSrc.sslWarnDays)
        : DEFAULT_CONFIG.thresholds.sslWarnDays,
      successStatuses,
    },
  };

  if (!cfg.server.vps_key) {
    console.error('[config] ⚠️ 警告：server.vps_key 缺失或为空，所有 VPS 上报请求将被拒绝 (401)！');
  }
  if (!cfg.server.service_key) {
    console.error('[config] ⚠️ 警告：server.service_key 缺失或为空，所有业务服务上报请求将被拒绝 (401)！');
  }

  Object.freeze(cfg.server);
  Object.freeze(cfg.thresholds.successStatuses);
  Object.freeze(cfg.thresholds);
  return Object.freeze(cfg);
}

function loadNtfyConfig() {
  const { exists, data } = readJsonSafe(NTFY_PATH, {});
  if (!exists) {
    console.warn('[config] 未找到 ntfy.json，已自动创建模板（token 留空）。');
    try {
      fs.writeFileSync(NTFY_PATH, JSON.stringify(DEFAULT_NTFY, null, 2) + '\n', 'utf8');
    } catch (err) {
      console.error(`[config] 创建 ntfy.json 模板失败: ${err.message}`);
    }
  }

  const ntfy = {
    enabled: typeof data.enabled === 'boolean' ? data.enabled : DEFAULT_NTFY.enabled,
    baseUrl: typeof data.baseUrl === 'string' && data.baseUrl.trim()
      ? data.baseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_NTFY.baseUrl,
    topic: typeof data.topic === 'string' && data.topic.trim() ? data.topic.trim() : DEFAULT_NTFY.topic,
    token: typeof data.token === 'string' ? data.token.trim() : '',
  };

  if (ntfy.enabled && !ntfy.token) {
    console.warn('[config] ntfy.json 中 token 为空，通知推送将静默跳过，不影响监控运行。');
  }

  return Object.freeze(ntfy);
}

const config = loadConfig();
const ntfyConfig = loadNtfyConfig();

module.exports = {
  ROOT_DIR,
  CONSTANTS,
  config,
  ntfyConfig,
};
