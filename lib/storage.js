'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { config } = require('./config');

const DATA_DIR = config.server.resolvedDataDir;

let writeQueue = Promise.resolve();
const pendingTimers = new Map();
const pendingDataGetters = new Map();

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function resolveDataPath(filename) {
  ensureDataDir();
  return path.isAbsolute(filename) ? filename : path.join(DATA_DIR, filename);
}

function cloneFallback(fallback) {
  return JSON.parse(JSON.stringify(fallback));
}

function writeJsonAtomicSync(filePath, data) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.tmp`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function readJson(filename, fallback) {
  const filePath = resolveDataPath(filename);
  if (!fs.existsSync(filePath)) {
    const initial = cloneFallback(fallback);
    try {
      writeJsonAtomicSync(filePath, initial);
    } catch (err) {
      console.error(`[storage] 初始化文件失败 ${filePath}: ${err.message}`);
    }
    return initial;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) {
      return cloneFallback(fallback);
    }
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[storage] 解析 JSON 失败 ${filePath}: ${err.message}`);
    return cloneFallback(fallback);
  }
}

function writeJsonAtomic(filename, data) {
  const filePath = resolveDataPath(filename);
  const snapshot = JSON.parse(JSON.stringify(data));
  writeQueue = writeQueue
    .then(() => {
      writeJsonAtomicSync(filePath, snapshot);
    })
    .catch((err) => {
      console.error(`[storage] 原子写入失败 ${filePath}: ${err.message}`);
    });
  return writeQueue;
}

/**
 * Memory-first + 50ms debounce batch flush
 */
function scheduleWrite(filename, getDataFn) {
  pendingDataGetters.set(filename, getDataFn);
  if (pendingTimers.has(filename)) {
    clearTimeout(pendingTimers.get(filename));
  }
  const timer = setTimeout(() => {
    pendingTimers.delete(filename);
    const getter = pendingDataGetters.get(filename);
    pendingDataGetters.delete(filename);
    if (getter) {
      writeJsonAtomic(filename, getter());
    }
  }, 50);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  pendingTimers.set(filename, timer);
}

function flushAllSync() {
  for (const [filename, timer] of pendingTimers.entries()) {
    clearTimeout(timer);
    pendingTimers.delete(filename);
  }
  for (const [filename, getter] of pendingDataGetters.entries()) {
    pendingDataGetters.delete(filename);
    if (getter) {
      try {
        const filePath = resolveDataPath(filename);
        writeJsonAtomicSync(filePath, getter());
      } catch (err) {
        console.error(`[storage] 退出前落盘失败 ${filename}: ${err.message}`);
      }
    }
  }
}

module.exports = {
  DATA_DIR,
  ensureDataDir,
  readJson,
  writeJsonAtomic,
  writeJsonAtomicSync,
  scheduleWrite,
  flushAllSync,
};
