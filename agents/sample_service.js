'use strict';

const { report } = require('./util.js');

const SERVICE_NAME = 'Email Service';
let tick = 0;

console.log('[sample_service] 启动示例业务服务，每 15 秒上报一次状态...');

// Initial report
report(SERVICE_NAME, 'OK');

const timer = setInterval(() => {
  tick += 1;
  if (tick === 2) {
    // Demonstrate warning status with desc
    console.log('[sample_service] 模拟发送异常: Warning - Fail to send to user.');
    report(SERVICE_NAME, 'Warning', 'Fail to send to user.');
    return;
  }
  console.log('[sample_service] 正常业务心跳: OK');
  report(SERVICE_NAME, 'OK');
}, 15000);

function shutdown(signal) {
  console.log(`[sample_service] 收到 ${signal}，停止上报定时器并退出`);
  clearInterval(timer);
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
