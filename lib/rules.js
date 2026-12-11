'use strict';

const { CONSTANTS, config } = require('./config');
const {
  state,
  saveIncidents,
  getNodeLastNotifiedAt,
  getNodeLastRecoveryNotifiedAt,
  findOpenIncident,
  createIncident,
  getSiteDisplayName,
} = require('./state');
const {
  sendNtfy,
  vpsMetricMessage,
  vpsOfflineMessage,
  siteDownMessage,
  sslExpiringMessage,
  sslExpiredMessage,
  sslErrorMessage,
  serviceStatusMessage,
  serviceOfflineMessage,
  recoveryMessage,
} = require('./ntfy');

function canSendAlert(nodeType, nodeName, now) {
  const lastAt = getNodeLastNotifiedAt(nodeType, nodeName);
  if (!lastAt) return true;
  return (now - lastAt) >= config.thresholds.alertCooldownSec * 1000;
}

function canSendRecovery(nodeType, nodeName, now) {
  const lastAt = getNodeLastRecoveryNotifiedAt(nodeType, nodeName);
  if (!lastAt) return true;
  return (now - lastAt) >= CONSTANTS.RECOVERY_COOLDOWN_SEC * 1000;
}

async function triggerIncident({ nodeType, nodeName, ruleKey, severity, value, desc = null, now = Date.now(), buildMessage }) {
  let inc = findOpenIncident(nodeType, nodeName, ruleKey);
  if (!inc) {
    inc = createIncident({ nodeType, nodeName, ruleKey, severity, value, desc, now });
  } else {
    inc.severity = severity;
    inc.value = value;
    if (desc !== null && desc !== undefined) {
      inc.desc = String(desc).trim() || inc.desc;
    }
    saveIncidents();
  }

  // Send alert if not yet notified OR 24h cooldown elapsed while still failing
  const cooldownOk = canSendAlert(nodeType, nodeName, now);
  const shouldNotify = cooldownOk && (!inc.notified || (inc.lastNotifiedAt && (now - inc.lastNotifiedAt) >= config.thresholds.alertCooldownSec * 1000));

  if (shouldNotify && typeof buildMessage === 'function') {
    const msg = buildMessage(inc);
    const sent = await sendNtfy(msg);
    if (sent) {
      inc.notified = true;
      inc.lastNotifiedAt = now;
      saveIncidents();
    }
  }
  return inc;
}

async function resolveIncident(inc, { reason = 'recovered', displayName = null, now = Date.now(), sendRecovery = true } = {}) {
  if (!inc || inc.status !== 'open') return;
  inc.status = 'resolved';
  inc.resolvedReason = reason;
  inc.resolvedAt = now;

  const canRecoverNotify =
    sendRecovery &&
    reason === 'recovered' &&
    inc.notified === true &&
    canSendRecovery(inc.nodeType, inc.nodeName, now);

  if (canRecoverNotify) {
    const name = displayName || (inc.nodeType === 'site' ? getSiteDisplayName(inc.nodeName) : inc.nodeName);
    const msg = recoveryMessage(inc, name, now);
    const sent = await sendNtfy(msg);
    if (sent) {
      inc.resolvedNotifiedAt = now;
    }
  }
  saveIncidents();
}

function getNumericMetricFromSample(sample, key) {
  if (!sample || sample.incomplete) return null;
  const m = sample.metrics;
  if (!m) return null;
  if (key === 'cpu' || key === 'mem' || key === 'disk') {
    return typeof m[key] === 'number' && Number.isFinite(m[key]) ? m[key] : null;
  }
  if (key.startsWith('dir:')) {
    const dirObj = m[key];
    if (!dirObj || typeof dirObj !== 'object') return null;
    if (dirObj.exists === false || dirObj.stale === true) return null;
    return typeof dirObj.pct === 'number' && Number.isFinite(dirObj.pct) ? dirObj.pct : null;
  }
  return null;
}

async function evaluateVpsReport(node, latestSample, now = Date.now()) {
  // Resolve offline incident if node just reported back
  const offlineInc = findOpenIncident('vps', node.name, 'offline');
  if (offlineInc) {
    await resolveIncident(offlineInc, { reason: 'recovered', displayName: node.name, now, sendRecovery: true });
  }

  if (!latestSample || latestSample.incomplete) {
    return;
  }

  const threshold = config.thresholds.usagePct;
  const requiredHits = config.thresholds.consecutiveHits;

  // Collect all metric keys present in latest sample
  const metricKeys = ['cpu', 'mem', 'disk'];
  const m = latestSample.metrics || {};
  for (const k of Object.keys(m)) {
    if (k.startsWith('dir:')) {
      metricKeys.push(k);
    }
  }

  // Also check any open dir:* incidents whose key might still need resolving if now below threshold
  for (const inc of state.incidents) {
    if (inc.status === 'open' && inc.nodeType === 'vps' && inc.nodeName === node.name && inc.ruleKey.startsWith('dir:')) {
      if (!metricKeys.includes(inc.ruleKey)) {
        metricKeys.push(inc.ruleKey);
      }
    }
  }

  for (const key of metricKeys) {
    const currentVal = getNumericMetricFromSample(latestSample, key);
    if (currentVal === null) {
      // Stale dir or null metric: skip evaluation for this metric without altering others
      continue;
    }

    if (currentVal < threshold) {
      const openInc = findOpenIncident('vps', node.name, key);
      if (openInc) {
        await resolveIncident(openInc, { reason: 'recovered', displayName: node.name, now, sendRecovery: true });
      }
      continue;
    }

    // Check latest `requiredHits` samples (ignoring stale/null? §7.5: "「连续两次」指相邻两次采样；中间若有一次低于阈值则重新计数。指标缺失（null）不参与连续计数。")
    let hits = 0;
    for (let idx = node.samples.length - 1; idx >= 0 && hits < requiredHits; idx -= 1) {
      const val = getNumericMetricFromSample(node.samples[idx], key);
      if (val === null) {
        // Missing/stale sample does not participate; look at adjacent valid or stop?
        // If latest is valid and previous was null/incomplete, skip null sample cleanly
        continue;
      }
      if (val >= threshold) {
        hits += 1;
      } else {
        break;
      }
    }

    if (hits >= requiredHits) {
      let desc = null;
      if (key.startsWith('dir:') && m[key]) {
        const d = m[key];
        desc = `目录 ${d.path} 已用 ${d.dirSizeG}G / 阈值 ${d.thresholdG}G（${d.mode === 'mount' ? '独立挂载' : '目录统计'}）`;
      }
      await triggerIncident({
        nodeType: 'vps',
        nodeName: node.name,
        ruleKey: key,
        severity: 'warning',
        value: Math.round(currentVal * 10) / 10,
        desc,
        now,
        buildMessage: (inc) => vpsMetricMessage(inc, node, threshold, requiredHits),
      });
    }
  }
}

async function evaluateServiceReport(node, reportedStatus, desc, now = Date.now()) {
  if (node && node.name === 'Notice') {
    return;
  }

  // Resolve offline incident on report
  const offlineInc = findOpenIncident('service', node.name, 'offline');
  if (offlineInc) {
    await resolveIncident(offlineInc, { reason: 'recovered', displayName: node.name, now, sendRecovery: true });
  }

  const normalized = String(reportedStatus || '').trim().toLowerCase();
  const whitelist = config.thresholds.successStatuses.map((s) => String(s).trim().toLowerCase());
  const isOk = whitelist.includes(normalized);

  if (isOk) {
    const statusInc = findOpenIncident('service', node.name, 'status');
    if (statusInc) {
      await resolveIncident(statusInc, { reason: 'recovered', displayName: node.name, now, sendRecovery: true });
    }
    return;
  }

  node.lastErrorStatus = reportedStatus;
  node.lastErrorDesc = desc || null;
  node.lastErrorAt = now;

  await triggerIncident({
    nodeType: 'service',
    nodeName: node.name,
    ruleKey: 'status',
    severity: 'critical',
    value: reportedStatus,
    desc: desc || null,
    now,
    buildMessage: (inc) => serviceStatusMessage(inc, node, config.thresholds.successStatuses),
  });
}

async function evaluateSiteCheckResult(site, runtime, now = Date.now()) {
  if (runtime.ok) {
    const openInc = findOpenIncident('site', site.id, 'connectivity');
    if (openInc) {
      await resolveIncident(openInc, { reason: 'recovered', displayName: site.name, now, sendRecovery: true });
    }
    return;
  }

  if (runtime.failStreak >= config.thresholds.siteFailStreak) {
    await triggerIncident({
      nodeType: 'site',
      nodeName: site.id,
      ruleKey: 'connectivity',
      severity: 'critical',
      value: runtime.lastReason || '连接失败',
      desc: `${site.url} (${runtime.lastReason || '异常'})`,
      now,
      buildMessage: (inc) => siteDownMessage(inc, site, runtime, runtime.failStreak),
    });
  }
}

async function evaluateSslCheckResult(sslRecord, now = Date.now()) {
  const host = sslRecord.host;
  const ruleKeys = ['ssl_expiring', 'ssl_expired', 'ssl_error'];

  if (sslRecord.status === 'ok') {
    for (const rk of ruleKeys) {
      const openInc = findOpenIncident('ssl', host, rk);
      if (openInc) {
        await resolveIncident(openInc, { reason: 'recovered', displayName: host, now, sendRecovery: true });
      }
    }
    return;
  }

  let activeRuleKey = 'ssl_error';
  let severity = 'warning';
  let value = sslRecord.lastError || '握手失败';
  let builder = (inc) => sslErrorMessage(inc, sslRecord);

  if (sslRecord.status === 'expired') {
    activeRuleKey = 'ssl_expired';
    severity = 'critical';
    value = sslRecord.daysToExpire;
    builder = (inc) => sslExpiredMessage(inc, sslRecord);
  } else if (sslRecord.status === 'expiring') {
    activeRuleKey = 'ssl_expiring';
    severity = 'warning';
    value = sslRecord.daysToExpire;
    builder = (inc) => sslExpiringMessage(inc, sslRecord, config.thresholds.sslWarnDays);
  }

  // Close other SSL ruleKeys for this host if condition transitioned (e.g., expiring -> expired)
  for (const rk of ruleKeys) {
    if (rk !== activeRuleKey) {
      const otherInc = findOpenIncident('ssl', host, rk);
      if (otherInc) {
        await resolveIncident(otherInc, { reason: 'recovered', displayName: host, now, sendRecovery: false });
      }
    }
  }

  await triggerIncident({
    nodeType: 'ssl',
    nodeName: host,
    ruleKey: activeRuleKey,
    severity,
    value,
    now,
    buildMessage: builder,
  });
}

/**
 * 10s scan tick for VPS & Service heartbeat timeout (>120s) and offline alert (>=300s)
 */
async function runNodeScanTick() {
  const now = Date.now();

  for (const node of state.vpsNodes.values()) {
    const silenceMs = now - (node.lastReportAt || 0);
    if (silenceMs > CONSTANTS.HEARTBEAT_TIMEOUT_MS) {
      if (node.onlineState !== 'down') {
        node.onlineState = 'down';
        node.downSince = now;
      }
      const offlineMs = now - (node.downSince || now);
      if (offlineMs >= CONSTANTS.OFFLINE_ALERT_DELAY_MS) {
        await triggerIncident({
          nodeType: 'vps',
          nodeName: node.name,
          ruleKey: 'offline',
          severity: 'critical',
          value: `${Math.round(offlineMs / 1000)}s`,
          now,
          buildMessage: (inc) => vpsOfflineMessage(inc, node),
        });
      }
    } else {
      node.onlineState = 'up';
      node.downSince = null;
    }
  }

  for (const node of state.serviceNodes.values()) {
    if (node.name === 'Notice') {
      node.onlineState = 'up';
      node.downSince = null;
      continue;
    }
    const silenceMs = now - (node.lastReportAt || 0);
    if (silenceMs > CONSTANTS.HEARTBEAT_TIMEOUT_MS) {
      if (node.onlineState !== 'down') {
        node.onlineState = 'down';
        node.downSince = now;
      }
      const offlineMs = now - (node.downSince || now);
      if (offlineMs >= CONSTANTS.OFFLINE_ALERT_DELAY_MS) {
        await triggerIncident({
          nodeType: 'service',
          nodeName: node.name,
          ruleKey: 'offline',
          severity: 'critical',
          value: `${Math.round(offlineMs / 1000)}s`,
          now,
          buildMessage: (inc) => serviceOfflineMessage(inc, node),
        });
      }
    } else {
      node.onlineState = 'up';
      node.downSince = null;
    }
  }
}

let scanTimer = null;

function startNodeScanner() {
  if (scanTimer) return;
  scanTimer = setInterval(() => {
    runNodeScanTick().catch((err) => {
      console.error(`[rules] 节点定时扫描异常: ${err.message}`);
    });
  }, CONSTANTS.SCAN_INTERVAL_MS);
  if (typeof scanTimer.unref === 'function') {
    scanTimer.unref();
  }
}

function stopNodeScanner() {
  if (scanTimer) {
    clearInterval(scanTimer);
    scanTimer = null;
  }
}

module.exports = {
  evaluateVpsReport,
  evaluateServiceReport,
  evaluateSiteCheckResult,
  evaluateSslCheckResult,
  runNodeScanTick,
  startNodeScanner,
  stopNodeScanner,
  resolveIncident,
};
