'use strict';

const http = require('node:http');
const { config } = require('./lib/config');
const { ensureDataDir, flushAllSync } = require('./lib/storage');
const { loadInitialState, state } = require('./lib/state');
const { startNodeScanner, stopNodeScanner } = require('./lib/rules');
const { startSiteChecker, stopSiteChecker } = require('./lib/checker');
const { sendStartupNotification } = require('./lib/ntfy');
const { routeRequest } = require('./lib/router');

async function main() {
  ensureDataDir();
  loadInitialState();

  const server = http.createServer((req, res) => {
    routeRequest(req, res);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.server.port, config.server.host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  console.log(
    `[server] 监控服务已启动: http://${config.server.host === '0.0.0.0' ? '127.0.0.1' : config.server.host}:${config.server.port}`
  );
  console.log(`[server] 已加载网站 ${state.sites.length} 个，历史告警 ${state.incidents.length} 条`);

  startNodeScanner();
  startSiteChecker();

  // Send startup notification without blocking server startup
  sendStartupNotification(state.sites.length).catch((err) => {
    console.error(`[server] 启动通知发送异常: ${err.message}`);
  });

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[server] 收到 ${signal}，正在保存数据并优雅退出...`);
    stopNodeScanner();
    stopSiteChecker();
    flushAllSync();
    server.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[server] 启动失败:', err);
  process.exit(1);
});
