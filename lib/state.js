'use strict';

const crypto = require('node:crypto');
const { CONSTANTS } = require('./config');
const { readJson, scheduleWrite, writeJsonAtomic } = require('./storage');

const SITES_FILE = 'sites.json';
const SSL_FILE = 'ssl.json';
const INCIDENTS_FILE = 'incidents.json';
const NOTICES_FILE = 'notices.json';

const state = {
  sites: [],
  ssl: {},
  incidents: [],
  notices: [],
  vpsNodes: new Map(),
  serviceNodes: new Map(),
  siteRuntime: new Map(),
  siteCheck: {
    status: 'idle', // 'idle' | 'running'
    pending: false,
    startedAt: null,
    lastRoundAt: null,
    lastRoundDurationMs: null,
    nextRoundAt: null,
  },
};

function loadInitialState() {
  const sitesData = readJson(SITES_FILE, { sites: [] });
  state.sites = Array.isArray(sitesData.sites) ? sitesData.sites : [];

  const sslData = readJson(SSL_FILE, { ssl: {} });
  state.ssl = sslData.ssl && typeof sslData.ssl === 'object' ? sslData.ssl : {};

  const incidentsData = readJson(INCIDENTS_FILE, { incidents: [] });
  state.incidents = Array.isArray(incidentsData.incidents) ? incidentsData.incidents : [];

  const noticesData = readJson(NOTICES_FILE, { notices: [] });
  state.notices = Array.isArray(noticesData.notices) ? noticesData.notices : [];

  reconcileOnStartup(Date.now());
}

function saveSites(immediate = false) {
  const payload = { sites: state.sites };
  if (immediate) {
    return writeJsonAtomic(SITES_FILE, payload);
  }
  scheduleWrite(SITES_FILE, () => ({ sites: state.sites }));
  return Promise.resolve();
}

function saveSsl(immediate = false) {
  const payload = { ssl: state.ssl };
  if (immediate) {
    return writeJsonAtomic(SSL_FILE, payload);
  }
  scheduleWrite(SSL_FILE, () => ({ ssl: state.ssl }));
  return Promise.resolve();
}

function saveIncidents(immediate = false) {
  cleanupIncidents(Date.now());
  const payload = { incidents: state.incidents };
  if (immediate) {
    return writeJsonAtomic(INCIDENTS_FILE, payload);
  }
  scheduleWrite(INCIDENTS_FILE, () => ({ incidents: state.incidents }));
  return Promise.resolve();
}

function getProtectedIncidentIds(incidents) {
  const withDesc = incidents
    .filter((i) => typeof i.desc === 'string' && i.desc.trim().length > 0)
    .sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0))
    .slice(0, CONSTANTS.INCIDENT_DESC_PROTECT_COUNT);
  return new Set(withDesc.map((i) => i.id));
}

/**
 * §4.4 Incident Retention Policy:
 * 1. Always keep latest 10 incidents that have non-empty `desc`.
 * 2. Keep incidents within 24h window up to 100 max.
 * 3. Drop everything else.
 */
function cleanupIncidents(now = Date.now()) {
  if (!Array.isArray(state.incidents) || state.incidents.length === 0) {
    state.incidents = [];
    return;
  }

  const protectedIds = getProtectedIncidentIds(state.incidents);
  const cutoff = now - CONSTANTS.INCIDENT_WINDOW_MS;

  const within24h = state.incidents
    .filter((i) => (i.openedAt || 0) >= cutoff)
    .sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0))
    .slice(0, CONSTANTS.INCIDENT_MAX_COUNT);

  const keptMap = new Map();
  for (const item of within24h) {
    keptMap.set(item.id, item);
  }
  for (const item of state.incidents) {
    if (protectedIds.has(item.id) && !keptMap.has(item.id)) {
      keptMap.set(item.id, item);
    }
  }

  state.incidents = Array.from(keptMap.values()).sort(
    (a, b) => (b.openedAt || 0) - (a.openedAt || 0)
  );
}

function saveNotices(immediate = false) {
  cleanupNotices(Date.now());
  const payload = { notices: state.notices };
  if (immediate) {
    return writeJsonAtomic(NOTICES_FILE, payload);
  }
  scheduleWrite(NOTICES_FILE, () => ({ notices: state.notices }));
  return Promise.resolve();
}

/**
 * Notice Retention Policy:
 * 1. Always protect the latest 10 notices.
 * 2. Keep notices within 24h window up to 100 max.
 * 3. Drop everything else.
 */
function cleanupNotices(now = Date.now()) {
  if (!Array.isArray(state.notices) || state.notices.length === 0) {
    state.notices = [];
    return;
  }

  const sorted = [...state.notices].sort(
    (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
  );
  const protectedLatest = sorted.slice(0, CONSTANTS.NOTICE_PROTECT_COUNT);
  const cutoff = now - CONSTANTS.NOTICE_WINDOW_MS;
  const within24h = sorted
    .filter((n) => (n.createdAt || 0) >= cutoff)
    .slice(0, CONSTANTS.NOTICE_MAX_COUNT);

  const keptMap = new Map();
  for (const item of within24h) {
    keptMap.set(item.id, item);
  }
  for (const item of protectedLatest) {
    if (!keptMap.has(item.id)) {
      keptMap.set(item.id, item);
    }
  }

  state.notices = Array.from(keptMap.values()).sort(
    (a, b) => (b.createdAt || 0) - (a.createdAt || 0)
  );
}

function getActiveSiteHostsSet() {
  const hosts = new Set();
  for (const site of state.sites) {
    try {
      const u = new URL(site.url);
      if (u.protocol === 'https:') {
        hosts.add(u.hostname.toLowerCase());
      }
    } catch (_) {
      // ignore invalid
    }
  }
  return hosts;
}

/**
 * §4.5 Startup Reconciliation
 */
function reconcileOnStartup(now = Date.now()) {
  const siteIds = new Set(state.sites.map((s) => s.id));
  const activeHosts = getActiveSiteHostsSet();
  const protectedIds = getProtectedIncidentIds(state.incidents);
  const cutoff = now - CONSTANTS.INCIDENT_WINDOW_MS;

  let incidentsChanged = false;
  for (const inc of state.incidents) {
    if (inc.status !== 'open') continue;

    if (inc.nodeType === 'vps' || inc.nodeType === 'service') {
      inc.status = 'resolved';
      inc.resolvedReason = 'restart_orphan';
      inc.resolvedAt = now;
      incidentsChanged = true;
    } else if (inc.nodeType === 'site') {
      if (!siteIds.has(inc.nodeName)) {
        inc.status = 'resolved';
        inc.resolvedReason = 'site_deleted';
        inc.resolvedAt = now;
        incidentsChanged = true;
      }
    } else if (inc.nodeType === 'ssl') {
      if (!activeHosts.has(String(inc.nodeName || '').toLowerCase())) {
        inc.status = 'resolved';
        inc.resolvedReason = 'site_deleted';
        inc.resolvedAt = now;
        incidentsChanged = true;
      }
    }

    if (inc.status === 'open' && (inc.openedAt || 0) < cutoff && !protectedIds.has(inc.id)) {
      inc.status = 'resolved';
      inc.resolvedReason = 'expired';
      inc.resolvedAt = now;
      incidentsChanged = true;
    }
  }

  // Also clean orphaned SSL records whose hosts are no longer referenced
  let sslChanged = false;
  for (const host of Object.keys(state.ssl)) {
    if (!activeHosts.has(host.toLowerCase())) {
      delete state.ssl[host];
      sslChanged = true;
    }
  }

  const beforeLen = state.incidents.length;
  cleanupIncidents(now);
  if (incidentsChanged || state.incidents.length !== beforeLen) {
    writeJsonAtomic(INCIDENTS_FILE, { incidents: state.incidents });
  }
  const beforeNoticeLen = state.notices.length;
  cleanupNotices(now);
  if (state.notices.length !== beforeNoticeLen) {
    writeJsonAtomic(NOTICES_FILE, { notices: state.notices });
  }
  if (sslChanged) {
    writeJsonAtomic(SSL_FILE, { ssl: state.ssl });
  }
}

function getNodeLastNotifiedAt(nodeType, nodeName) {
  let maxTs = 0;
  for (const inc of state.incidents) {
    if (inc.nodeType === nodeType && inc.nodeName === nodeName && typeof inc.lastNotifiedAt === 'number') {
      if (inc.lastNotifiedAt > maxTs) {
        maxTs = inc.lastNotifiedAt;
      }
    }
  }
  return maxTs;
}

function getNodeLastRecoveryNotifiedAt(nodeType, nodeName) {
  let maxTs = 0;
  for (const inc of state.incidents) {
    if (inc.nodeType === nodeType && inc.nodeName === nodeName && typeof inc.resolvedNotifiedAt === 'number') {
      if (inc.resolvedNotifiedAt > maxTs) {
        maxTs = inc.resolvedNotifiedAt;
      }
    }
  }
  return maxTs;
}

function findOpenIncident(nodeType, nodeName, ruleKey) {
  return state.incidents.find(
    (i) =>
      i.status === 'open' &&
      i.nodeType === nodeType &&
      i.nodeName === nodeName &&
      i.ruleKey === ruleKey
  ) || null;
}

function findOpenIncidentsForNode(nodeType, nodeName) {
  return state.incidents.filter(
    (i) => i.status === 'open' && i.nodeType === nodeType && i.nodeName === nodeName
  );
}

function createIncident({ nodeType, nodeName, ruleKey, severity, value = null, desc = null, now = Date.now() }) {
  const inc = {
    id: 'i_' + crypto.randomBytes(5).toString('hex'),
    nodeType,
    nodeName,
    ruleKey,
    severity,
    status: 'open',
    openedAt: now,
    resolvedAt: null,
    resolvedReason: null,
    ackedAt: null,
    value,
    desc: desc && String(desc).trim() ? String(desc).trim() : null,
    lastNotifiedAt: null,
    notified: false,
    resolvedNotifiedAt: null,
  };
  state.incidents.unshift(inc);
  saveIncidents();
  return inc;
}

function createNotice({ status, isOk, desc = null, now = Date.now() }) {
  const notice = {
    id: 'n_' + crypto.randomBytes(5).toString('hex'),
    status: String(status || '').trim(),
    isOk: Boolean(isOk),
    desc: desc && String(desc).trim() ? String(desc).trim() : null,
    createdAt: now,
  };
  state.notices.unshift(notice);
  saveNotices();
  return notice;
}

function isNodeInMemory(nodeType, nodeName) {
  if (nodeType === 'vps') return state.vpsNodes.has(nodeName);
  if (nodeType === 'service') return state.serviceNodes.has(nodeName);
  if (nodeType === 'site') return state.sites.some((s) => s.id === nodeName);
  if (nodeType === 'ssl') return Boolean(state.ssl[nodeName]) || getActiveSiteHostsSet().has(String(nodeName || '').toLowerCase());
  return false;
}

function getSiteDisplayName(siteId) {
  const site = state.sites.find((s) => s.id === siteId);
  return site ? site.name : siteId;
}

module.exports = {
  state,
  loadInitialState,
  saveSites,
  saveSsl,
  saveIncidents,
  saveNotices,
  cleanupIncidents,
  cleanupNotices,
  reconcileOnStartup,
  getActiveSiteHostsSet,
  getNodeLastNotifiedAt,
  getNodeLastRecoveryNotifiedAt,
  findOpenIncident,
  findOpenIncidentsForNode,
  createIncident,
  createNotice,
  isNodeInMemory,
  getSiteDisplayName,
};
