'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

const CONFIG_PATH = path.join(os.homedir(), '.monitor-agent', 'config.json');
const REQUEST_TIMEOUT_MS = 8000;
const DIR_MEASURE_INTERVAL_MS = 10 * 60 * 1000;
const DIR_DU_TIMEOUT_MS = 60 * 1000;
const DIR_STALE_SEC = 15 * 60;
const BUFFER_FILE = path.join(os.tmpdir(), 'monitor-agent-mac-buffer.jsonl');
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000];

const dirCache = new Map();
let measuringDirs = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout) => {
      if (err) return reject(err);
      resolve(String(stdout));
    });
  });
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`[mac-agent] 配置文件不存在: ${CONFIG_PATH}`);
    process.exit(1);
  }
  const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed.serverUrl || !parsed.name || !parsed.vps_key) {
    console.error('[mac-agent] 配置缺少必要字段: serverUrl / name / vps_key');
    process.exit(1);
  }
  return {
    serverUrl: String(parsed.serverUrl).trim().replace(/\/+$/, ''),
    name: String(parsed.name).trim(),
    vpsKey: String(parsed.vps_key).trim(),
    intervalSec: Number(parsed.intervalSec) > 0 ? Number(parsed.intervalSec) : 30,
    diskDirs: Array.isArray(parsed.diskDirs) ? parsed.diskDirs : [],
  };
}

function readOsCpuTimes() {
  return os.cpus().map((c) => {
    const t = c.times;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle: t.idle, total };
  });
}

async function collectCpu() {
  // Primary: top -l 2 -n 0 -stats cpu (take 2nd frame)
  let cpu = null;
  try {
    const out = await execFileAsync('top', ['-l', '2', '-n', '0', '-stats', 'cpu'], {
      timeout: 8000,
      maxBuffer: 1024 * 1024,
    });
    const matches = out.match(/CPU usage:\s*([\d.]+)%\s*user,\s*([\d.]+)%\s*sys,\s*([\d.]+)%\s*idle/g);
    if (matches && matches.length > 0) {
      const last = matches[matches.length - 1];
      const m = last.match(/CPU usage:\s*([\d.]+)%\s*user,\s*([\d.]+)%\s*sys,\s*([\d.]+)%\s*idle/);
      if (m) {
        const user = parseFloat(m[1]);
        const sys = parseFloat(m[2]);
        cpu = Math.round((user + sys) * 10) / 10;
      }
    }
  } catch (_) {
    cpu = null;
  }

  // Per-core delta (and fallback total CPU)
  const c1 = readOsCpuTimes();
  await sleep(500);
  const c2 = readOsCpuTimes();
  let sumTotal = 0;
  let sumIdle = 0;
  const cpuCores = c1.map((core1, idx) => {
    const core2 = c2[idx];
    if (!core2) return 0;
    const dt = core2.total - core1.total;
    const di = core2.idle - core1.idle;
    sumTotal += dt;
    sumIdle += di;
    return dt > 0 ? Math.round(((dt - di) / dt) * 1000) / 10 : 0;
  });

  if (cpu === null) {
    cpu = sumTotal > 0 ? Math.round(((sumTotal - sumIdle) / sumTotal) * 1000) / 10 : 0;
  }

  return {
    cpu: Math.max(0, Math.min(100, cpu)),
    cpuCores,
    load1: Math.round(os.loadavg()[0] * 100) / 100,
  };
}

async function collectMem() {
  try {
    const out = await execFileAsync('vm_stat', [], { timeout: 5000 });
    const lines = out.split('\n');
    const pageMatch = (lines[0] || '').match(/page size of (\d+) bytes/i);
    const pageSize = pageMatch ? parseInt(pageMatch[1], 10) : 4096;

    const getPages = (label) => {
      const line = lines.find((l) => l.startsWith(label));
      if (!line) return null;
      const num = parseInt(line.replace(/[^0-9]/g, ''), 10);
      return Number.isFinite(num) ? num : null;
    };

    const active = getPages('Pages active');
    const wired = getPages('Pages wired down');
    const compressed = getPages('Pages occupied by compressor') || 0;
    const totalBytes = os.totalmem();

    if (active !== null && wired !== null && totalBytes > 0) {
      const usedBytes = (active + wired + compressed) * pageSize;
      const mem = Math.round((usedBytes / totalBytes) * 1000) / 10;
      return {
        mem: Math.max(0, Math.min(100, mem)),
        memTotalG: Math.round((totalBytes / 1073741824) * 10) / 10,
        memUsedG: Math.round((usedBytes / 1073741824) * 10) / 10,
      };
    }
  } catch (_) {}

  const total = os.totalmem();
  const free = os.freemem();
  const used = total - free;
  return {
    mem: Math.round((used / total) * 1000) / 10,
    memTotalG: Math.round((total / 1073741824) * 10) / 10,
    memUsedG: Math.round((used / 1073741824) * 10) / 10,
  };
}

function collectDisk() {
  const st = fs.statfsSync('/');
  const totalBytes = st.blocks * st.bsize;
  const usedBytes = (st.blocks - st.bfree) * st.bsize;
  const disk = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  return {
    disk: Math.max(0, Math.min(100, disk)),
    diskTotalG: Math.round((totalBytes / 1073741824) * 10) / 10,
    diskUsedG: Math.round((usedBytes / 1073741824) * 10) / 10,
  };
}

function sanitizeDirName(dirCfg) {
  if (dirCfg.name && String(dirCfg.name).trim()) {
    return String(dirCfg.name).trim();
  }
  return String(dirCfg.path).replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'dir';
}

async function execMacDuBytes(dirPath) {
  const out = await execFileAsync('du', ['-sk', dirPath], {
    timeout: DIR_DU_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const kb = parseInt(out.trim().split(/\s+/)[0], 10);
  if (!Number.isFinite(kb)) throw new Error('无法解析 du 输出');
  return kb * 1024;
}

async function measureDiskDirs(diskDirs) {
  if (!diskDirs.length || measuringDirs) return;
  measuringDirs = true;
  try {
    for (const d of diskDirs) {
      if (!d || !d.path) continue;
      const dirKey = `dir:${sanitizeDirName(d)}`;
      const thresholdG = Number(d.thresholdG) > 0 ? Number(d.thresholdG) : 20;
      try {
        const dirStat = fs.statSync(d.path);
        const parentPath = path.dirname(d.path);
        let isMount = false;
        try {
          const parentStat = fs.statSync(parentPath);
          isMount = dirStat.dev !== parentStat.dev;
        } catch (_) {
          isMount = false;
        }

        let usedBytes = 0;
        let mode = 'du';
        if (isMount) {
          mode = 'mount';
          const st = fs.statfsSync(d.path);
          usedBytes = (st.blocks - st.bfree) * st.bsize;
        } else {
          usedBytes = await execMacDuBytes(d.path);
        }

        const dirSizeG = Math.round((usedBytes / 1073741824) * 100) / 100;
        const pct = Math.round((dirSizeG / thresholdG) * 1000) / 10;
        dirCache.set(dirKey, {
          path: d.path,
          mode,
          dirSizeG,
          thresholdG,
          pct,
          alertAtG: Math.round(thresholdG * 0.9 * 100) / 100,
          measuredAt: Date.now(),
          exists: true,
        });
      } catch (err) {
        dirCache.set(dirKey, {
          path: d.path,
          mode: 'du',
          dirSizeG: null,
          thresholdG,
          pct: null,
          alertAtG: Math.round(thresholdG * 0.9 * 100) / 100,
          measuredAt: Date.now(),
          exists: false,
          error: err.code === 'ENOENT' ? '目录不存在' : (err.message || '读取目录失败'),
        });
      }
    }
  } finally {
    measuringDirs = false;
  }
}

async function collectAllMetrics(cfg) {
  const errors = [];
  const metrics = {
    cpu: null,
    cpuCores: null,
    load1: null,
    mem: null,
    memTotalG: null,
    memUsedG: null,
    disk: null,
    diskTotalG: null,
    diskUsedG: null,
    uptime: Math.floor(os.uptime()),
    hostname: os.hostname(),
    platform: 'darwin',
  };

  try {
    Object.assign(metrics, await collectCpu());
  } catch (err) {
    errors.push(`CPU采集失败: ${err.message}`);
  }
  try {
    Object.assign(metrics, await collectMem());
  } catch (err) {
    errors.push(`内存采集失败: ${err.message}`);
  }
  try {
    Object.assign(metrics, collectDisk());
  } catch (err) {
    errors.push(`磁盘采集失败: ${err.message}`);
  }

  const now = Date.now();
  for (const d of cfg.diskDirs) {
    if (!d || !d.path) continue;
    const dirKey = `dir:${sanitizeDirName(d)}`;
    const cached = dirCache.get(dirKey);
    if (cached) {
      const measureAgeSec = Math.max(0, Math.floor((now - cached.measuredAt) / 1000));
      metrics[dirKey] = {
        ...cached,
        measureAgeSec,
        stale: measureAgeSec > DIR_STALE_SEC,
      };
    }
  }

  return {
    name: cfg.name,
    ts: now,
    ok: true,
    message: errors.length ? errors.join('; ') : undefined,
    metrics,
  };
}

async function postReportOnce(cfg, payload) {
  const res = await fetch(`${cfg.serverUrl}/api/v1/report`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.vpsKey}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
}

async function postWithRetry(cfg, payload) {
  let lastErr = null;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
    try {
      await postReportOnce(cfg, payload);
      return true;
    } catch (err) {
      lastErr = err;
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
  }
  console.error(`[mac-agent] 上报失败 (已重试5次): ${lastErr ? lastErr.message : 'unknown'}`);
  return false;
}

function appendBuffer(payload) {
  try {
    fs.appendFileSync(BUFFER_FILE, JSON.stringify(payload) + '\n', 'utf8');
  } catch (_) {}
}

async function flushBuffer(cfg) {
  if (!fs.existsSync(BUFFER_FILE)) return;
  let lines = [];
  try {
    lines = fs.readFileSync(BUFFER_FILE, 'utf8').split('\n').filter(Boolean);
  } catch (_) {
    return;
  }
  if (!lines.length) return;
  const remaining = [];
  for (let i = 0; i < lines.length; i += 1) {
    try {
      await postReportOnce(cfg, JSON.parse(lines[i]));
    } catch (_) {
      remaining.push(...lines.slice(i));
      break;
    }
  }
  try {
    if (remaining.length) {
      fs.writeFileSync(BUFFER_FILE, remaining.join('\n') + '\n', 'utf8');
    } else {
      fs.unlinkSync(BUFFER_FILE);
    }
  } catch (_) {}
}

async function main() {
  const cfg = loadConfig();
  console.log(`[mac-agent] 启动节点「${cfg.name}」，周期 ${cfg.intervalSec}s -> ${cfg.serverUrl}`);

  if (cfg.diskDirs.length > 0) {
    await measureDiskDirs(cfg.diskDirs);
    const dirTimer = setInterval(() => {
      measureDiskDirs(cfg.diskDirs).catch(() => {});
    }, DIR_MEASURE_INTERVAL_MS);
    if (typeof dirTimer.unref === 'function') dirTimer.unref();
  }

  let running = false;
  async function tick() {
    if (running) return;
    running = true;
    try {
      const payload = await collectAllMetrics(cfg);
      const ok = await postWithRetry(cfg, payload);
      if (ok) {
        await flushBuffer(cfg);
      } else {
        appendBuffer(payload);
      }
    } finally {
      running = false;
    }
  }

  await tick();
  const reportTimer = setInterval(() => {
    tick().catch(() => {});
  }, cfg.intervalSec * 1000);
  if (typeof reportTimer.unref === 'function') reportTimer.unref();

  let exiting = false;
  async function shutdown(sig) {
    if (exiting) return;
    exiting = true;
    clearInterval(reportTimer);
    console.log(`[mac-agent] 收到 ${sig}，正在刷新缓冲队列并退出...`);
    await flushBuffer(cfg).catch(() => {});
    process.exit(0);
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[mac-agent] 致命错误:', err);
  process.exit(1);
});
