'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { ROOT_DIR, CONSTANTS, config, ntfyConfig } = require('./config');
const {
  state,
  saveSites,
  saveSsl,
  saveIncidents,
  cleanupNotices,
  getActiveSiteHostsSet,
  getNodeLastNotifiedAt,
  findOpenIncidentsForNode,
  createNotice,
  isNodeInMemory,
  getSiteDisplayName,
} = require('./state');
const { evaluateVpsReport, evaluateServiceReport, resolveIncident } = require('./rules');
const { triggerCheckNow } = require('./checker');

const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
};

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getBearerToken(req) {
  const auth = req.headers['authorization'];
  if (!auth || typeof auth !== 'string') return '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : '';
}

function verifyAdminToken(req) {
  const expected = config.server.adminToken;
  if (!expected) return true;
  const provided = getBearerToken(req);
  return Boolean(provided) && safeEqual(provided, expected);
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (_) {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function maskSecret(val) {
  if (!val || typeof val !== 'string') return '未配置';
  if (val.length <= 6) return '******';
  return `${val.slice(0, 4)}****${val.slice(-2)}`;
}

function enrichVpsNode(node, now) {
  const openIncidents = findOpenIncidentsForNode('vps', node.name);
  const lastReportAt = node.lastReportAt || 0;
  const silenceSec = Math.max(0, Math.floor((now - lastReportAt) / 1000));
  const offlineSec = node.onlineState === 'down' && node.downSince
    ? Math.max(0, Math.floor((now - node.downSince) / 1000))
    : 0;
  const m = node.latestMetrics || {};
  const diskDirs = [];
  for (const k of Object.keys(m)) {
    if (k.startsWith('dir:') && m[k] && typeof m[k] === 'object') {
      diskDirs.push({ key: k, name: k.slice(4), ...m[k] });
    }
  }
  const hasAlert = openIncidents.length > 0;
  const maxSeverity = openIncidents.some((i) => i.severity === 'critical')
    ? 'critical'
    : (hasAlert ? 'warning' : null);

  return {
    name: node.name,
    type: 'vps',
    onlineState: node.onlineState,
    status: node.onlineState === 'down' ? 'down' : (hasAlert ? 'alert' : 'up'),
    severity: maxSeverity,
    lastReportAt: node.lastReportAt,
    lastSeenAt: node.lastSeenAt,
    silenceSec,
    offlineSec,
    incomplete: Boolean(node.incomplete),
    message: node.message || null,
    metrics: m,
    diskDirs,
    openIncidentsCount: openIncidents.length,
    samples: node.samples.slice(-30).map((s) => ({
      ts: s.ts,
      cpu: s.metrics ? s.metrics.cpu : null,
      mem: s.metrics ? s.metrics.mem : null,
      disk: s.metrics ? s.metrics.disk : null,
    })),
  };
}

function enrichServiceNode(node, now) {
  const openIncidents = findOpenIncidentsForNode('service', node.name);
  const silenceSec = Math.max(0, Math.floor((now - (node.lastReportAt || 0)) / 1000));
  const offlineSec = node.onlineState === 'down' && node.downSince
    ? Math.max(0, Math.floor((now - node.downSince) / 1000))
    : 0;
  const hasStatusAlert = openIncidents.some((i) => i.ruleKey === 'status');
  const status = node.onlineState === 'down' ? 'down' : (hasStatusAlert ? 'alert' : 'up');

  return {
    name: node.name,
    type: 'service',
    isNotice: node.name === 'Notice',
    onlineState: node.onlineState,
    status,
    lastStatus: node.lastStatus,
    lastDesc: node.lastDesc || null,
    lastMessageStatus: node.lastMessageStatus || null,
    lastMessageDesc: node.lastMessageDesc || null,
    lastMessageOk: typeof node.lastMessageOk === 'boolean' ? node.lastMessageOk : null,
    lastMessageAt: node.lastMessageAt || null,
    lastErrorStatus: node.lastErrorStatus || null,
    lastErrorDesc: node.lastErrorDesc || null,
    lastErrorAt: node.lastErrorAt || null,
    lastReportAt: node.lastReportAt,
    lastSeenAt: node.lastSeenAt,
    silenceSec,
    offlineSec,
    openIncidentsCount: openIncidents.length,
  };
}

function enrichSite(site) {
  const runtime = state.siteRuntime.get(site.id) || {
    ok: null,
    lastStatusCode: null,
    lastLatencyMs: null,
    lastReason: '待检查',
    errorType: null,
    failStreak: 0,
    lastCheckedAt: null,
  };
  let host = '';
  let protocol = '';
  try {
    const u = new URL(site.url);
    host = u.hostname.toLowerCase();
    protocol = u.protocol;
  } catch (_) {
    // ignore
  }
  const sslRec = protocol === 'https:' && host ? state.ssl[host] || null : null;
  const openIncidents = findOpenIncidentsForNode('site', site.id);

  return {
    id: site.id,
    name: site.name,
    url: site.url,
    host,
    protocol,
    runtime,
    ssl: sslRec
      ? {
          daysToExpire: sslRec.daysToExpire,
          status: sslRec.status,
          validTo: sslRec.validTo,
          issuer: sslRec.issuer,
        }
      : null,
    hasOpenIncident: openIncidents.length > 0,
  };
}

function enrichIncident(inc, now) {
  const lastNotifiedAt = getNodeLastNotifiedAt(inc.nodeType, inc.nodeName);
  const cooldownMs = config.thresholds.alertCooldownSec * 1000;
  const cooldownRemainingSec = lastNotifiedAt && (now - lastNotifiedAt) < cooldownMs
    ? Math.ceil((cooldownMs - (now - lastNotifiedAt)) / 1000)
    : 0;

  return {
    ...inc,
    displayName: inc.nodeType === 'site' ? getSiteDisplayName(inc.nodeName) : inc.nodeName,
    nodeInMemory: isNodeInMemory(inc.nodeType, inc.nodeName),
    cooldownRemainingSec,
  };
}

async function handleApi(req, res, pathname, searchParams) {
  const method = req.method.toUpperCase();
  const now = Date.now();

  // 1. POST /api/v1/report
  if (method === 'POST' && pathname === '/api/v1/report') {
    const key = getBearerToken(req);
    let reportType = null;
    if (config.server.vps_key && safeEqual(key, config.server.vps_key)) {
      reportType = 'vps';
    } else if (config.server.service_key && safeEqual(key, config.server.service_key)) {
      reportType = 'service';
    }
    if (!reportType) {
      return sendJson(res, 401, { error: 'Invalid or missing API key' });
    }

    const body = await readJsonBody(req);
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return sendJson(res, 400, { error: 'Missing required field: name' });
    }

    if (reportType === 'vps') {
      if (!body.metrics || typeof body.metrics !== 'object') {
        return sendJson(res, 400, { error: 'Missing required field: metrics' });
      }
      const m = body.metrics;
      const incomplete =
        typeof m.cpu !== 'number' || !Number.isFinite(m.cpu) ||
        typeof m.mem !== 'number' || !Number.isFinite(m.mem) ||
        typeof m.disk !== 'number' || !Number.isFinite(m.disk);

      let node = state.vpsNodes.get(name);
      if (!node) {
        node = {
          name,
          type: 'vps',
          onlineState: 'up',
          downSince: null,
          lastReportAt: now,
          lastSeenAt: now,
          latestMetrics: m,
          incomplete,
          message: body.message || null,
          samples: [],
        };
        state.vpsNodes.set(name, node);
      }

      const sample = {
        ts: typeof body.ts === 'number' && Number.isFinite(body.ts) ? body.ts : now,
        incomplete,
        metrics: m,
      };
      node.samples.push(sample);
      if (node.samples.length > CONSTANTS.MAX_NODE_SAMPLES) {
        node.samples = node.samples.slice(-CONSTANTS.MAX_NODE_SAMPLES);
      }
      node.lastReportAt = now;
      node.lastSeenAt = now;
      node.onlineState = 'up';
      node.downSince = null;
      node.latestMetrics = m;
      node.incomplete = incomplete;
      node.message = typeof body.message === 'string' ? body.message : null;

      await evaluateVpsReport(node, sample, now);
      return sendJson(res, 200, { ok: true, type: 'vps', name });
    }

    // Service report
    const reportedStatus = typeof body.status === 'string' ? body.status.trim() : '';
    if (!reportedStatus) {
      return sendJson(res, 400, { error: 'Missing required field: status' });
    }
    const rawDesc = typeof body.desc === 'string' ? body.desc : (typeof body.description === 'string' ? body.description : '');
    const desc = rawDesc.trim() ? rawDesc.trim() : null;
    const isOkStatus = config.thresholds.successStatuses
      .map((s) => String(s).trim().toLowerCase())
      .includes(reportedStatus.toLowerCase());

    let node = state.serviceNodes.get(name);
    if (!node) {
      node = {
        name,
        type: 'service',
        onlineState: 'up',
        downSince: null,
        lastReportAt: now,
        lastSeenAt: now,
        lastStatus: reportedStatus,
        lastDesc: desc,
        lastMessageStatus: null,
        lastMessageDesc: null,
        lastMessageOk: null,
        lastMessageAt: null,
        lastErrorStatus: null,
        lastErrorDesc: null,
        lastErrorAt: null,
        samples: [],
      };
      state.serviceNodes.set(name, node);
    }

    node.lastReportAt = now;
    node.lastSeenAt = now;
    node.onlineState = 'up';
    node.downSince = null;
    node.lastStatus = reportedStatus;
    node.lastDesc = desc;
    if (desc) {
      node.lastMessageStatus = reportedStatus;
      node.lastMessageDesc = desc;
      node.lastMessageOk = isOkStatus;
      node.lastMessageAt = now;
    }
    node.samples.push({
      ts: typeof body.ts === 'number' && Number.isFinite(body.ts) ? body.ts : now,
      status: reportedStatus,
      desc,
    });
    if (node.samples.length > CONSTANTS.MAX_NODE_SAMPLES) {
      node.samples = node.samples.slice(-CONSTANTS.MAX_NODE_SAMPLES);
    }

    if (name === 'Notice') {
      createNotice({ status: reportedStatus, isOk: isOkStatus, desc, now });
    }

    await evaluateServiceReport(node, reportedStatus, desc, now);
    return sendJson(res, 200, { ok: true, type: 'service', name });
  }

  // 2. POST /api/v1/nodes (admin write)
  if (method === 'POST' && pathname === '/api/v1/nodes') {
    if (!verifyAdminToken(req)) {
      return sendJson(res, 401, { error: '需要有效管理员令牌 (adminToken)' });
    }
    const body = await readJsonBody(req);
    const type = body.type === 'service' ? 'service' : 'vps';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) {
      return sendJson(res, 400, { error: 'Missing name' });
    }
    if (type === 'vps') {
      if (!state.vpsNodes.has(name)) {
        state.vpsNodes.set(name, {
          name,
          type: 'vps',
          onlineState: 'up',
          downSince: null,
          lastReportAt: now,
          lastSeenAt: now,
          latestMetrics: {},
          incomplete: true,
          message: '已预置，等待首次上报',
          samples: [],
        });
      }
      return sendJson(res, 201, enrichVpsNode(state.vpsNodes.get(name), now));
    }
    if (!state.serviceNodes.has(name)) {
      state.serviceNodes.set(name, {
        name,
        type: 'service',
        onlineState: 'up',
        downSince: null,
        lastReportAt: now,
        lastSeenAt: now,
        lastStatus: 'Pending',
        lastDesc: '已预置，等待首次上报',
        lastMessageStatus: null,
        lastMessageDesc: null,
        lastMessageOk: null,
        lastMessageAt: null,
        lastErrorStatus: null,
        lastErrorDesc: null,
        lastErrorAt: null,
        samples: [],
      });
    }
    return sendJson(res, 201, enrichServiceNode(state.serviceNodes.get(name), now));
  }

  // 3. GET /api/v1/nodes
  if (method === 'GET' && pathname === '/api/v1/nodes') {
    const vps = Array.from(state.vpsNodes.values())
      .map((n) => enrichVpsNode(n, now))
      .sort((a, b) => {
        // Offline nodes pinned to top
        if (a.onlineState === 'down' && b.onlineState !== 'down') return -1;
        if (a.onlineState !== 'down' && b.onlineState === 'down') return 1;
        return a.name.localeCompare(b.name);
      });

    const services = Array.from(state.serviceNodes.values())
      .map((n) => enrichServiceNode(n, now))
      .sort((a, b) => {
        if (a.name === 'Notice' && b.name !== 'Notice') return -1;
        if (a.name !== 'Notice' && b.name === 'Notice') return 1;
        if (a.status === 'down' && b.status !== 'down') return -1;
        if (a.status !== 'down' && b.status === 'down') return 1;
        if (a.status === 'alert' && b.status !== 'alert') return -1;
        if (a.status !== 'alert' && b.status === 'alert') return 1;
        return a.name.localeCompare(b.name);
      });

    return sendJson(res, 200, { vps, services });
  }

  // 4. GET /api/v1/nodes/:name/agent-config
  const agentCfgMatch = pathname.match(/^\/api\/v1\/nodes\/([^/]+)\/agent-config$/);
  if (method === 'GET' && agentCfgMatch) {
    const name = decodeURIComponent(agentCfgMatch[1]);
    const hostHeader = req.headers.host || `127.0.0.1:${config.server.port}`;
    const proto = req.headers['x-forwarded-proto'] || 'http';
    const node = state.vpsNodes.get(name);
    const diskDirs = [];
    if (node && node.latestMetrics) {
      for (const k of Object.keys(node.latestMetrics)) {
        if (k.startsWith('dir:') && node.latestMetrics[k]) {
          diskDirs.push({
            path: node.latestMetrics[k].path || '/var/lib/example',
            thresholdG: node.latestMetrics[k].thresholdG || 20,
            name: k.slice(4),
          });
        }
      }
    }
    return sendJson(res, 200, {
      serverUrl: `${proto}://${hostHeader}`,
      name,
      vps_key: '',
      intervalSec: 30,
      diskDirs,
    });
  }

  // 5. GET / DELETE /api/v1/nodes/:name
  const nodeMatch = pathname.match(/^\/api\/v1\/nodes\/([^/]+)$/);
  if (nodeMatch) {
    const name = decodeURIComponent(nodeMatch[1]);
    const requestedType = searchParams.get('type');

    if (method === 'GET') {
      const vps = (!requestedType || requestedType === 'vps') ? state.vpsNodes.get(name) : null;
      const svc = (!requestedType || requestedType === 'service') ? state.serviceNodes.get(name) : null;
      const target = vps || svc;
      if (!target) {
        return sendJson(res, 404, { error: 'Node not found' });
      }
      const nodeType = vps ? 'vps' : 'service';
      const detail = vps ? enrichVpsNode(vps, now) : enrichServiceNode(svc, now);
      detail.allSamples = target.samples;
      detail.incidents = state.incidents
        .filter((i) => i.nodeType === nodeType && i.nodeName === name)
        .map((i) => enrichIncident(i, now));
      detail.thresholds = config.thresholds;
      return sendJson(res, 200, detail);
    }

    if (method === 'DELETE') {
      if (!verifyAdminToken(req)) {
        return sendJson(res, 401, { error: '需要有效管理员令牌 (adminToken)' });
      }
      let deleted = false;
      if ((!requestedType || requestedType === 'vps') && state.vpsNodes.has(name)) {
        state.vpsNodes.delete(name);
        deleted = true;
      }
      if ((!requestedType || requestedType === 'service') && state.serviceNodes.has(name)) {
        state.serviceNodes.delete(name);
        deleted = true;
      }
      if (!deleted) {
        return sendJson(res, 404, { error: 'Node not found' });
      }
      return sendJson(res, 200, { deleted: true, name });
    }
  }

  // 6. GET /api/v1/sites
  if (method === 'GET' && pathname === '/api/v1/sites') {
    return sendJson(res, 200, {
      sites: state.sites.map(enrichSite),
      checker: state.siteCheck,
    });
  }

  // 7. POST /api/v1/sites
  if (method === 'POST' && pathname === '/api/v1/sites') {
    if (!verifyAdminToken(req)) {
      return sendJson(res, 401, { error: '需要有效管理员令牌 (adminToken)' });
    }
    const body = await readJsonBody(req);
    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    if (!rawUrl) {
      return sendJson(res, 400, { error: '请填写网站 URL' });
    }
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (_) {
      return sendJson(res, 400, { error: 'URL 格式无效，请输入完整 http:// 或 https:// 地址' });
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return sendJson(res, 400, { error: '仅支持 http 或 https 协议' });
    }

    const normalizedUrl = parsed.toString();
    const duplicate = state.sites.some((s) => {
      try {
        return new URL(s.url).toString() === normalizedUrl || s.url === rawUrl;
      } catch (_) {
        return s.url === rawUrl;
      }
    });
    if (duplicate) {
      return sendJson(res, 409, { error: '该网站 URL 已存在于监控清单中' });
    }

    const host = parsed.hostname.toLowerCase();
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : host;
    const id = 's_' + crypto.randomBytes(2).toString('hex') + crypto.randomBytes(1).toString('hex');
    const site = { id, name, url: rawUrl };

    state.sites.push(site);
    await saveSites(true);

    // Trigger immediate check without waiting 3 minutes
    triggerCheckNow();
    return sendJson(res, 201, enrichSite(site));
  }

  // 8. POST /api/v1/sites/check-now
  if (method === 'POST' && pathname === '/api/v1/sites/check-now') {
    if (!verifyAdminToken(req)) {
      return sendJson(res, 401, { error: '需要有效管理员令牌 (adminToken)' });
    }
    const result = triggerCheckNow();
    return sendJson(res, 202, result);
  }

  // 9. GET / DELETE /api/v1/sites/:id
  const siteMatch = pathname.match(/^\/api\/v1\/sites\/([^/]+)$/);
  if (siteMatch) {
    const id = decodeURIComponent(siteMatch[1]);
    const siteIdx = state.sites.findIndex((s) => s.id === id);
    if (siteIdx === -1) {
      return sendJson(res, 404, { error: 'Site not found' });
    }
    const site = state.sites[siteIdx];

    if (method === 'GET') {
      const detail = enrichSite(site);
      let host = '';
      try {
        host = new URL(site.url).hostname.toLowerCase();
      } catch (_) {}
      detail.sslFull = host ? state.ssl[host] || null : null;
      detail.incidents = state.incidents
        .filter((i) => (i.nodeType === 'site' && i.nodeName === id) || (i.nodeType === 'ssl' && host && i.nodeName === host))
        .map((i) => enrichIncident(i, now));
      return sendJson(res, 200, detail);
    }

    if (method === 'DELETE') {
      if (!verifyAdminToken(req)) {
        return sendJson(res, 401, { error: '需要有效管理员令牌 (adminToken)' });
      }
      let removedHost = '';
      try {
        const u = new URL(site.url);
        if (u.protocol === 'https:') removedHost = u.hostname.toLowerCase();
      } catch (_) {}

      state.sites.splice(siteIdx, 1);
      await saveSites(true);
      state.siteRuntime.delete(id);

      // Resolve open site incidents silently
      for (const inc of findOpenIncidentsForNode('site', id)) {
        await resolveIncident(inc, { reason: 'site_deleted', now, sendRecovery: false });
      }

      // If host no longer referenced by any remaining site, delete SSL record & resolve SSL incidents
      const activeHosts = getActiveSiteHostsSet();
      if (removedHost && !activeHosts.has(removedHost)) {
        if (state.ssl[removedHost]) {
          delete state.ssl[removedHost];
          await saveSsl(true);
        }
        for (const inc of findOpenIncidentsForNode('ssl', removedHost)) {
          await resolveIncident(inc, { reason: 'site_deleted', now, sendRecovery: false });
        }
      } else if (removedHost && state.ssl[removedHost]) {
        state.ssl[removedHost].siteIds = state.sites
          .filter((s) => {
            try { return new URL(s.url).hostname.toLowerCase() === removedHost; } catch (_) { return false; }
          })
          .map((s) => s.id);
        await saveSsl(true);
      }

      return sendJson(res, 200, { deleted: true, id });
    }
  }

  // 10. GET /api/v1/ssl
  if (method === 'GET' && pathname === '/api/v1/ssl') {
    const siteNameMap = new Map(state.sites.map((s) => [s.id, s.name]));
    const list = Object.values(state.ssl)
      .map((rec) => {
        const ids = Array.isArray(rec.siteIds) ? rec.siteIds : [];
        return {
          ...rec,
          siteNames: ids.map((id) => siteNameMap.get(id) || id),
        };
      })
      .sort((a, b) => {
        const rank = { expired: 0, error: 1, expiring: 2, ok: 3 };
        const ra = rank[a.status] ?? 4;
        const rb = rank[b.status] ?? 4;
        if (ra !== rb) return ra - rb;
        const da = typeof a.daysToExpire === 'number' ? a.daysToExpire : 9999;
        const db = typeof b.daysToExpire === 'number' ? b.daysToExpire : 9999;
        return da - db;
      });
    return sendJson(res, 200, { ssl: list, checker: state.siteCheck });
  }

  // 11. GET /api/v1/incidents
  if (method === 'GET' && pathname === '/api/v1/incidents') {
    const statusFilter = searchParams.get('status') || 'all';
    const nodeTypeFilter = searchParams.get('nodeType') || 'all';
    const filtered = state.incidents
      .filter((i) => {
        if (statusFilter !== 'all' && i.status !== statusFilter) return false;
        if (nodeTypeFilter !== 'all' && i.nodeType !== nodeTypeFilter) return false;
        return true;
      })
      .map((i) => enrichIncident(i, now));
    return sendJson(res, 200, { incidents: filtered });
  }

  // 12. POST /api/v1/incidents/:id/ack
  const ackMatch = pathname.match(/^\/api\/v1\/incidents\/([^/]+)\/ack$/);
  if (method === 'POST' && ackMatch) {
    if (!verifyAdminToken(req)) {
      return sendJson(res, 401, { error: '需要有效管理员令牌 (adminToken)' });
    }
    const id = decodeURIComponent(ackMatch[1]);
    const inc = state.incidents.find((i) => i.id === id);
    if (!inc) {
      return sendJson(res, 404, { error: 'Incident not found' });
    }
    inc.ackedAt = now;
    await saveIncidents(true);
    return sendJson(res, 200, enrichIncident(inc, now));
  }

  // 12.5 GET /api/v1/notices
  if (method === 'GET' && pathname === '/api/v1/notices') {
    cleanupNotices(now);
    const statusFilter = searchParams.get('status') || 'all';
    const filtered = state.notices.filter((n) => {
      if (statusFilter === 'ok') return Boolean(n.isOk);
      if (statusFilter === 'error') return !n.isOk;
      return true;
    });
    return sendJson(res, 200, { notices: filtered });
  }

  // 13. GET /api/v1/overview
  if (method === 'GET' && pathname === '/api/v1/overview') {
    cleanupNotices(now);
    const vpsList = Array.from(state.vpsNodes.values()).map((n) => enrichVpsNode(n, now));
    const svcList = Array.from(state.serviceNodes.values()).map((n) => enrichServiceNode(n, now));
    const siteList = state.sites.map(enrichSite);
    const sslList = Object.values(state.ssl);

    const openIncidents = state.incidents.filter((i) => i.status === 'open').map((i) => enrichIncident(i, now));
    const cutoff24h = now - CONSTANTS.INCIDENT_WINDOW_MS;
    const incidents24h = state.incidents.filter((i) => (i.openedAt || 0) >= cutoff24h);

    // 24h hourly buckets (oldest -> newest) for SVG bar chart
    const hourlyBuckets = new Array(24).fill(0);
    for (const inc of incidents24h) {
      const ageHours = Math.floor((now - inc.openedAt) / 3600000);
      if (ageHours >= 0 && ageHours < 24) {
        hourlyBuckets[23 - ageHours] += 1;
      }
    }

    return sendJson(res, 200, {
      vps: {
        total: vpsList.length,
        up: vpsList.filter((v) => v.status === 'up').length,
        alert: vpsList.filter((v) => v.status === 'alert').length,
        down: vpsList.filter((v) => v.status === 'down').length,
      },
      sites: {
        total: siteList.length,
        ok: siteList.filter((s) => s.runtime.ok === true).length,
        down: siteList.filter((s) => s.runtime.ok === false).length,
        pending: siteList.filter((s) => s.runtime.ok === null).length,
      },
      ssl: {
        total: sslList.length,
        ok: sslList.filter((s) => s.status === 'ok').length,
        expiring: sslList.filter((s) => s.status === 'expiring').length,
        expired: sslList.filter((s) => s.status === 'expired').length,
        error: sslList.filter((s) => s.status === 'error').length,
      },
      services: {
        total: svcList.length,
        up: svcList.filter((s) => s.status === 'up').length,
        alert: svcList.filter((s) => s.status === 'alert').length,
        down: svcList.filter((s) => s.status === 'down').length,
      },
      incidents: {
        openCount: openIncidents.length,
        total24hCount: incidents24h.length,
        recentOpen: openIncidents.slice(0, 10),
        recentAll: state.incidents.slice(0, 12).map((i) => enrichIncident(i, now)),
        hourlyBuckets,
      },
      notices: {
        totalCount: state.notices.length,
        recent: state.notices.slice(0, 3),
      },
      checker: state.siteCheck,
    });
  }

  // 14. GET /api/v1/config (read-only, masked)
  if (method === 'GET' && pathname === '/api/v1/config') {
    return sendJson(res, 200, {
      server: {
        host: config.server.host,
        port: config.server.port,
        dataDir: config.server.dataDir,
        adminTokenConfigured: Boolean(config.server.adminToken),
        adminTokenMasked: maskSecret(config.server.adminToken),
        vpsKeyConfigured: Boolean(config.server.vps_key),
        vpsKeyMasked: maskSecret(config.server.vps_key),
        serviceKeyConfigured: Boolean(config.server.service_key),
        serviceKeyMasked: maskSecret(config.server.service_key),
        apiKeysCount: (config.server.vps_key ? 1 : 0) + (config.server.service_key ? 1 : 0),
      },
      thresholds: config.thresholds,
      ntfy: {
        enabled: ntfyConfig.enabled,
        baseUrl: ntfyConfig.baseUrl,
        topic: ntfyConfig.topic,
        tokenConfigured: Boolean(ntfyConfig.token),
        tokenMasked: maskSecret(ntfyConfig.token),
      },
      constants: {
        version: CONSTANTS.VERSION,
        scanIntervalSec: CONSTANTS.SCAN_INTERVAL_MS / 1000,
        heartbeatTimeoutSec: CONSTANTS.HEARTBEAT_TIMEOUT_MS / 1000,
        offlineAlertDelaySec: CONSTANTS.OFFLINE_ALERT_DELAY_MS / 1000,
        siteRoundDelaySec: CONSTANTS.SITE_ROUND_DELAY_MS / 1000,
        siteFetchTimeoutSec: CONSTANTS.SITE_FETCH_TIMEOUT_MS / 1000,
        recoveryCooldownSec: CONSTANTS.RECOVERY_COOLDOWN_SEC,
        maxNodeSamples: CONSTANTS.MAX_NODE_SAMPLES,
        incidentMaxCount: CONSTANTS.INCIDENT_MAX_COUNT,
        incidentDescProtectCount: CONSTANTS.INCIDENT_DESC_PROTECT_COUNT,
      },
    });
  }

  return sendJson(res, 404, { error: 'API endpoint not found' });
}

function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }

  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, '.' + cleanPath);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  let targetFile = resolved;
  if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
    // SPA history.pushState fallback
    targetFile = path.join(PUBLIC_DIR, 'index.html');
  }

  if (!fs.existsSync(targetFile)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const ext = path.extname(targetFile).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(targetFile).pipe(res);
}

async function routeRequest(req, res) {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  } catch (_) {
    return sendJson(res, 400, { error: 'Malformed URL' });
  }

  const pathname = parsedUrl.pathname;
  if (pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, pathname, parsedUrl.searchParams);
    } catch (err) {
      const status = err.statusCode || 500;
      if (status >= 500) {
        console.error(`[http] ${req.method} ${pathname} error:`, err);
      }
      if (!res.headersSent) {
        sendJson(res, status, { error: err.message || 'Internal Server Error' });
      }
    }
    return;
  }

  serveStatic(req, res, pathname);
}

module.exports = {
  routeRequest,
};
