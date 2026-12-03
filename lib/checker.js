'use strict';

const tls = require('node:tls');
const { performance } = require('node:perf_hooks');
const { CONSTANTS, config } = require('./config');
const { state, saveSsl, getActiveSiteHostsSet } = require('./state');
const { evaluateSiteCheckResult, evaluateSslCheckResult } = require('./rules');

let roundTimer = null;
let watchdogTimer = null;
let stopped = false;

function classifyFetchError(err) {
  const msg = String((err && err.message) || err || '');
  const code = String((err && (err.code || (err.cause && err.cause.code))) || '');
  const causeMsg = String((err && err.cause && err.cause.message) || '');
  const combined = `${code} ${msg} ${causeMsg}`.toUpperCase();

  if (err && (err.name === 'TimeoutError' || err.name === 'AbortError' || combined.includes('ETIMEDOUT') || combined.includes('TIMEOUT'))) {
    return { errorType: 'tcp_timeout', reason: '连接超时 (>10s)' };
  }
  if (combined.includes('ENOTFOUND') || combined.includes('EAI_AGAIN') || combined.includes('DNS')) {
    return { errorType: 'dns_error', reason: `DNS 解析失败 (${code || 'ENOTFOUND'})` };
  }
  if (
    combined.includes('CERT') ||
    combined.includes('TLS') ||
    combined.includes('SSL') ||
    combined.includes('UNABLE_TO_VERIFY') ||
    combined.includes('SELF_SIGNED')
  ) {
    return { errorType: 'tls_error', reason: `TLS 握手失败 (${code || 'TLS_ERROR'})` };
  }
  if (combined.includes('ERR_INVALID_URL')) {
    return { errorType: 'invalid_url', reason: 'URL 格式无效' };
  }
  return { errorType: 'http_error', reason: code ? `网络异常 (${code})` : (msg || '请求失败') };
}

async function probeSiteHttp(site) {
  const start = performance.now();
  let statusCode = null;
  let latencyMs = null;
  let ok = false;
  let errorType = null;
  let lastReason = '正常';

  try {
    const res = await fetch(site.url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(CONSTANTS.SITE_FETCH_TIMEOUT_MS),
      headers: {
        'User-Agent': 'OpsMonitor/1.0',
      },
    });
    latencyMs = Math.round(performance.now() - start);
    statusCode = res.status;
    // Drain body cleanly to avoid leaking sockets
    try {
      await res.arrayBuffer();
    } catch (_) {
      // ignore body read errors
    }

    if (statusCode === 200) {
      ok = true;
    } else {
      ok = false;
      errorType = 'http_error';
      lastReason = `HTTP ${statusCode}`;
    }
  } catch (err) {
    latencyMs = null;
    const classified = classifyFetchError(err);
    errorType = classified.errorType;
    lastReason = classified.reason;
  }

  const prev = state.siteRuntime.get(site.id) || {
    failStreak: 0,
    ok: null,
    lastStatusCode: null,
    lastLatencyMs: null,
    lastReason: null,
    errorType: null,
    lastCheckedAt: null,
  };

  const nextFailStreak = ok ? 0 : prev.failStreak + 1;
  const runtime = {
    ok,
    lastStatusCode: statusCode,
    lastLatencyMs: latencyMs,
    lastReason,
    errorType,
    failStreak: nextFailStreak,
    lastCheckedAt: Date.now(),
  };

  state.siteRuntime.set(site.id, runtime);
  await evaluateSiteCheckResult(site, runtime, runtime.lastCheckedAt);
}

function tlsConnectOnce(host, port, rejectUnauthorized) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized,
    });

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('TLS 握手超时'));
      }
    }, CONSTANTS.SITE_FETCH_TIMEOUT_MS);

    socket.once('secureConnect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        const cert = socket.getPeerCertificate(false);
        const authorized = socket.authorized;
        const authorizationError = socket.authorizationError || null;
        socket.end();
        resolve({ cert, authorized, authorizationError });
      } catch (err) {
        socket.destroy();
        reject(err);
      }
    });

    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    });
  });
}

async function probeHostSsl(host, port, siteIds) {
  const now = Date.now();
  let certInfo = null;
  let validChain = false;
  let verifyError = null;
  let lastError = null;

  try {
    const res = await tlsConnectOnce(host, port, false);
    certInfo = res.cert;
  } catch (err) {
    lastError = err.message || 'TLS 握手失败';
  }

  if (certInfo && certInfo.valid_to) {
    try {
      await tlsConnectOnce(host, port, true);
      validChain = true;
    } catch (err) {
      validChain = false;
      verifyError = err.message || '证书链校验失败';
    }
  }

  let record;
  if (!certInfo || !certInfo.valid_to) {
    record = {
      host,
      port,
      siteIds,
      issuer: null,
      subject: null,
      validFrom: null,
      validTo: null,
      daysToExpire: null,
      validChain: false,
      verifyError,
      status: 'error',
      lastCheckedAt: now,
      lastError: lastError || '未获取到有效证书',
    };
  } else {
    const validFromMs = Date.parse(certInfo.valid_from);
    const validToMs = Date.parse(certInfo.valid_to);
    const daysToExpire = Math.floor((validToMs - now) / 86400000);
    const issuer = (certInfo.issuer && (certInfo.issuer.O || certInfo.issuer.CN)) || '未知';
    const subjectCN = certInfo.subject && certInfo.subject.CN ? `CN=${certInfo.subject.CN}` : host;

    let status = 'ok';
    if (daysToExpire <= 0) {
      status = 'expired';
    } else if (daysToExpire <= config.thresholds.sslWarnDays) {
      status = 'expiring';
    }

    record = {
      host,
      port,
      siteIds,
      issuer,
      subject: subjectCN,
      validFrom: Number.isFinite(validFromMs) ? new Date(validFromMs).toISOString() : null,
      validTo: Number.isFinite(validToMs) ? new Date(validToMs).toISOString() : null,
      daysToExpire,
      validChain,
      verifyError,
      status,
      lastCheckedAt: now,
      lastError: null,
    };
  }

  state.ssl[host] = record;
  saveSsl();
  await evaluateSslCheckResult(record, now);
}

function collectSslTargets(sitesSnapshot) {
  const map = new Map();
  for (const site of sitesSnapshot) {
    try {
      const u = new URL(site.url);
      if (u.protocol !== 'https:') continue;
      const host = u.hostname.toLowerCase();
      const port = u.port ? Number(u.port) : 443;
      const key = `${host}:${port}`;
      if (!map.has(key)) {
        map.set(key, { host, port, siteIds: [] });
      }
      map.get(key).siteIds.push(site.id);
    } catch (_) {
      // ignore invalid
    }
  }
  return Array.from(map.values());
}

function clearTimers() {
  if (roundTimer) {
    clearTimeout(roundTimer);
    roundTimer = null;
  }
  if (watchdogTimer) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

function scheduleNextRound() {
  if (stopped) return;
  if (roundTimer) clearTimeout(roundTimer);
  const nextAt = Date.now() + CONSTANTS.SITE_ROUND_DELAY_MS;
  state.siteCheck.nextRoundAt = nextAt;
  roundTimer = setTimeout(() => {
    roundTimer = null;
    if (state.siteCheck.status === 'running') {
      return;
    }
    runSiteRound().catch((err) => {
      console.error(`[checker] 网站巡检异常: ${err.message}`);
    });
  }, CONSTANTS.SITE_ROUND_DELAY_MS);
  if (typeof roundTimer.unref === 'function') {
    roundTimer.unref();
  }
}

async function runSiteRound() {
  if (stopped) return;
  if (state.siteCheck.status === 'running') {
    return;
  }

  if (roundTimer) {
    clearTimeout(roundTimer);
    roundTimer = null;
  }

  state.siteCheck.status = 'running';
  state.siteCheck.startedAt = Date.now();
  state.siteCheck.nextRoundAt = null;

  // 10 min watchdog lock release
  if (watchdogTimer) clearTimeout(watchdogTimer);
  watchdogTimer = setTimeout(() => {
    if (state.siteCheck.status === 'running') {
      console.error('[checker] ⚠️ 网站巡检超时（10 分钟看门狗触发），强制释放锁并准备下一轮');
      state.siteCheck.status = 'idle';
      state.siteCheck.pending = false;
      scheduleNextRound();
    }
  }, CONSTANTS.SITE_WATCHDOG_MS);
  if (typeof watchdogTimer.unref === 'function') {
    watchdogTimer.unref();
  }

  try {
    const sitesSnapshot = [...state.sites];
    for (const site of sitesSnapshot) {
      if (stopped) break;
      // Only check if still in sites list
      if (!state.sites.some((s) => s.id === site.id)) continue;
      await probeSiteHttp(site);
    }

    // Probe SSL for all unique HTTPS hosts from current sites list
    const sslTargets = collectSslTargets([...state.sites]);
    for (const target of sslTargets) {
      if (stopped) break;
      await probeHostSsl(target.host, target.port, target.siteIds);
    }

    // Prune any SSL hosts no longer referenced
    const activeHosts = getActiveSiteHostsSet();
    let pruned = false;
    for (const host of Object.keys(state.ssl)) {
      if (!activeHosts.has(host.toLowerCase())) {
        delete state.ssl[host];
        pruned = true;
      }
    }
    if (pruned) {
      saveSsl();
    }
  } finally {
    if (watchdogTimer) {
      clearTimeout(watchdogTimer);
      watchdogTimer = null;
    }
    const finishedAt = Date.now();
    state.siteCheck.lastRoundAt = finishedAt;
    state.siteCheck.lastRoundDurationMs = state.siteCheck.startedAt ? finishedAt - state.siteCheck.startedAt : 0;
    state.siteCheck.status = 'idle';

    if (!stopped) {
      if (state.siteCheck.pending) {
        state.siteCheck.pending = false;
        setImmediate(() => {
          runSiteRound().catch((err) => {
            console.error(`[checker] 补做网站巡检异常: ${err.message}`);
          });
        });
      } else {
        scheduleNextRound();
      }
    }
  }
}

function triggerCheckNow() {
  if (state.siteCheck.status === 'running') {
    state.siteCheck.pending = true;
    return { started: false, queued: true };
  }
  setImmediate(() => {
    runSiteRound().catch((err) => {
      console.error(`[checker] 立即巡检异常: ${err.message}`);
    });
  });
  return { started: true, queued: false };
}

function startSiteChecker() {
  stopped = false;
  // Run initial check soon after startup if sites exist, otherwise schedule
  if (state.sites.length > 0) {
    setImmediate(() => {
      runSiteRound().catch((err) => {
        console.error(`[checker] 启动首轮巡检异常: ${err.message}`);
      });
    });
  } else {
    scheduleNextRound();
  }
}

function stopSiteChecker() {
  stopped = true;
  clearTimers();
}

module.exports = {
  startSiteChecker,
  stopSiteChecker,
  triggerCheckNow,
  runSiteRound,
};
