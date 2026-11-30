'use strict';

const { spawn } = require('child_process');
const readline = require('readline');

const RUNTIME_DIR = '/opt/agentrove-browser';
const REQUESTS = [
  { op: 'start', profile_dir: '/tmp/smoke-profile', viewport: { width: 800, height: 600 }, chromium_sandbox: false },
  { op: 'navigate', url: 'data:text/html,<h1>smoke</h1>' },
  { op: 'screenshot' },
  { op: 'close' },
];

function fail(message) {
  console.error(`browser smoke failed: ${message}`);
  process.exit(1);
}

setTimeout(() => fail('timed out after 90 s'), 90000).unref();
const worker = spawn('node', ['/tmp/worker.cjs'], {
  env: { ...process.env, NODE_PATH: `${RUNTIME_DIR}/node_modules`, PLAYWRIGHT_BROWSERS_PATH: `${RUNTIME_DIR}/ms-playwright` },
  stdio: ['pipe', 'pipe', 'inherit'],
});
worker.on('exit', (code) => {
  if (next === REQUESTS.length && code === 0) process.exit(0);
  fail(`worker exited with ${code} after ${next} of ${REQUESTS.length} replies`);
});
let next = 0;

function send() {
  const request = REQUESTS[next];
  console.log(`== ${request.op}`);
  worker.stdin.write(`${JSON.stringify({ id: next, ...request })}\n`);
}

readline.createInterface({ input: worker.stdout }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.event === 'hello') {
    if (message.chromium_installed !== true) fail(`hello ${line}`);
    return send();
  }
  if (message.id !== next) return;
  if (!message.ok) fail(`${REQUESTS[next].op}: ${JSON.stringify(message.error)}`);
  if (REQUESTS[next].op === 'screenshot' && !message.result.jpeg_b64) fail('empty screenshot');
  if (++next < REQUESTS.length) send();
});
