'use strict';

const { CONSTANTS, ntfyConfig } = require('./config');
const { formatBJT, formatBJTDate, formatDurationMinutes } = require('./time');

function encodeHeaderUtf8(str) {
  const s = String(str || '');
  // Fetch Headers require ByteString (<= 0xFF); use RFC 2047 UTF-8 Base64 when non-ASCII
  if (/^[\x20-\x7E]*$/.test(s)) {
    return s;
  }
  return `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`;
}

async function sendNtfy({ title, body, priority = 3, tags = 'warning' }) {
  if (!ntfyConfig.enabled) {
    return false;
  }
  if (!ntfyConfig.baseUrl || !ntfyConfig.topic || !ntfyConfig.token) {
    return false;
  }

  const url = `${ntfyConfig.baseUrl}/${encodeURIComponent(ntfyConfig.topic)}`;
  let attempts = 0;
  const maxAttempts = 2;

  while (attempts < maxAttempts) {
    attempts += 1;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Title: encodeHeaderUtf8(title),
          Priority: String(priority),
          Tags: String(tags),
          Authorization: `Bearer ${ntfyConfig.token}`,
        },
        body: String(body || ''),
        signal: AbortSignal.timeout(CONSTANTS.NTFY_TIMEOUT_MS),
      });

      if (res.ok) {
        return true;
      }
      const text = await res.text().catch(() => '');
      console.error(`[ntfy] 推送失败 (${res.status}) attempt=${attempts}: ${text.slice(0, 200)}`);
    } catch (err) {
      console.error(`[ntfy] 推送异常 attempt=${attempts}: ${err.message}`);
    }
  }
  return false;
}

const VPS_METRIC_LABELS = {
  cpu: 'CPU 使用率',
  mem: '内存使用率',
  disk: '系统磁盘使用率',
};

function getVpsMetricLabel(ruleKey) {
  if (VPS_METRIC_LABELS[ruleKey]) {
    return VPS_METRIC_LABELS[ruleKey];
  }
  if (typeof ruleKey === 'string' && ruleKey.startsWith('dir:')) {
    return `目录「${ruleKey.slice(4)}」用量`;
  }
  return String(ruleKey || '指标');
}

function vpsMetricMessage(incident, node, thresholdPct = 90, consecutiveHits = 2) {
  const label = getVpsMetricLabel(incident.ruleKey);
  const valStr = typeof incident.value === 'number' ? `${Math.round(incident.value * 10) / 10}%` : `${incident.value}%`;
  const dirExtra = incident.desc ? `（${incident.desc}）` : '';
  return {
    title: `🟠 VPS ${label}过高 · ${node.name}`,
    body: `VPS 服务器「${node.name}」的 ${label}已连续 ${consecutiveHits} 次达到 ${thresholdPct}% 以上，当前值 ${valStr}${dirExtra}。`,
    priority: 3,
    tags: 'warning',
  };
}

function vpsOfflineMessage(incident, node) {
  const lastTime = formatBJT(node.lastSeenAt || node.lastReportAt);
  return {
    title: `🔴 VPS 离线 · ${node.name}`,
    body: `VPS 服务器「${node.name}」已离线超过 5 分钟，最后一次心跳时间 ${lastTime}，请检查网络与主机状态。`,
    priority: 4,
    tags: 'rotating_light,warning',
  };
}

function siteDownMessage(incident, site, runtime, failStreak) {
  const reason = (runtime && runtime.lastReason) || '连接异常';
  const statusCode = runtime && runtime.lastStatusCode !== null && runtime.lastStatusCode !== undefined
    ? String(runtime.lastStatusCode)
    : '—';
  const latency = runtime && runtime.lastLatencyMs !== null && runtime.lastLatencyMs !== undefined
    ? `${runtime.lastLatencyMs}ms`
    : '—';
  return {
    title: `🔴 网站连接失败 · ${site.name}`,
    body: `网站「${site.name}」（${site.url}）已连续 ${failStreak} 次访问失败，最近一次失败原因：${reason}，最近状态码：${statusCode}，最近延迟：${latency}，请检查服务状态。`,
    priority: 4,
    tags: 'rotating_light,warning',
  };
}

function sslExpiringMessage(incident, sslRecord, warnDays = 30) {
  const expireDate = formatBJTDate(sslRecord.validTo ? Date.parse(sslRecord.validTo) : null);
  const issuer = sslRecord.issuer || '未知';
  const cn = sslRecord.subject || sslRecord.host;
  return {
    title: `🟠 SSL 证书即将过期 · ${sslRecord.host}`,
    body: `主机 ${sslRecord.host} 的 SSL 证书将在 ${sslRecord.daysToExpire} 天后过期（到期时间 ${expireDate}），剩余时间已不足 ${warnDays} 天，请及时续签。签发者：${issuer}，CN：${cn}。`,
    priority: 3,
    tags: 'warning',
  };
}

function sslExpiredMessage(incident, sslRecord) {
  const expireDate = formatBJTDate(sslRecord.validTo ? Date.parse(sslRecord.validTo) : null);
  const expiredDays = Math.abs(Number(sslRecord.daysToExpire || 0));
  return {
    title: `🔴 SSL 证书已过期 · ${sslRecord.host}`,
    body: `主机 ${sslRecord.host} 的 SSL 证书已于 ${expireDate} 过期（已过期 ${expiredDays} 天），站点可能无法正常访问，请立即续签。`,
    priority: 4,
    tags: 'rotating_light,warning',
  };
}

function sslErrorMessage(incident, sslRecord) {
  return {
    title: `🟠 SSL 证书检查失败 · ${sslRecord.host}`,
    body: `主机 ${sslRecord.host} 的 SSL/TLS 握手失败，无法获取证书信息。最近错误：${sslRecord.lastError || '未知错误'}。`,
    priority: 3,
    tags: 'warning',
  };
}

function serviceStatusMessage(incident, node, successStatuses) {
  const allowed = (successStatuses || ['OK', 'Success', 'Done']).join(' / ');
  const reportedStatus = incident.value !== undefined && incident.value !== null ? String(incident.value) : (node.lastStatus || '未知');
  const desc = incident.desc && String(incident.desc).trim() ? String(incident.desc).trim() : '';
  const body = desc
    ? `服务「${node.name}」上报的状态为「${reportedStatus}」，不在允许的状态列表（${allowed}）内，判定为服务异常。说明：${desc} 请检查服务状态。`
    : `服务「${node.name}」上报的状态为「${reportedStatus}」，不在允许的状态列表（${allowed}）内，判定为服务异常，请检查服务状态。`;
  return {
    title: `🔴 服务状态异常 · ${node.name}`,
    body,
    priority: 4,
    tags: 'rotating_light,warning',
  };
}

function serviceOfflineMessage(incident, node) {
  return {
    title: `🔴 服务心跳丢失 · ${node.name}`,
    body: `后台服务「${node.name}」已 5 分钟未上报心跳，判定为失联，请检查服务进程是否存活。`,
    priority: 4,
    tags: 'rotating_light,warning',
  };
}

function getRecoveryScenarioName(incident) {
  if (incident.nodeType === 'vps') {
    if (incident.ruleKey === 'offline') return 'VPS 离线';
    return `VPS ${getVpsMetricLabel(incident.ruleKey)}过高`;
  }
  if (incident.nodeType === 'service') {
    if (incident.ruleKey === 'offline') return '服务心跳丢失';
    return '服务状态异常';
  }
  if (incident.nodeType === 'site') {
    return '网站连接失败';
  }
  if (incident.nodeType === 'ssl') {
    if (incident.ruleKey === 'ssl_expired') return 'SSL 证书已过期';
    if (incident.ruleKey === 'ssl_error') return 'SSL 证书检查失败';
    return 'SSL 证书即将过期';
  }
  return '监控异常';
}

function recoveryMessage(incident, displayName, resolvedAt) {
  const durationMin = formatDurationMinutes((resolvedAt || Date.now()) - (incident.openedAt || Date.now()));
  const scenario = getRecoveryScenarioName(incident);
  return {
    title: `🟢 已恢复 · ${displayName}`,
    body: `「${displayName}」已恢复正常，异常类型：${scenario}，持续时长约 ${durationMin} 分钟，告警已自动关闭。`,
    priority: 2,
    tags: 'white_check_mark',
  };
}

async function sendStartupNotification(siteCount) {
  const nowStr = formatBJT(Date.now());
  const nodeVer = process.versions.node ? `Node.js ${process.versions.node.split('.')[0]}` : 'Node.js';
  await sendNtfy({
    title: '🟢 监控服务启动成功',
    body: `监控服务端已于 ${nowStr} 启动成功。版本：${CONSTANTS.VERSION}；运行环境：${nodeVer}；已加载网站 ${siteCount} 个；VPS 与服务目标为运行时内存态，等待各节点上报。`,
    priority: 2,
    tags: 'white_check_mark',
  });
}

module.exports = {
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
  sendStartupNotification,
};
