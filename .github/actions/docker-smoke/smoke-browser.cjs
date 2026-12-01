'use strict';

const { spawn } = require('child_process');
const http = require('http');
const readline = require('readline');

const RUNTIME_DIR = '/opt/agentrove-browser';
const WORKER = '/tmp/worker.cjs';
const SENTINEL = 'SMOKE-SENTINEL-1';
const COOKIE = { value: 'v', domain: 'app.localhost', path: '/', httpOnly: false, secure: false };
// Indices 5 and 6 must be dropped: Chromium rejects the first and silently skips the second.
const COOKIES = [
  { ...COOKIE, name: 'host' },
  { ...COOKIE, name: 'domain', domain: '.app.localhost', expires: Date.now() / 1000 + 3600 },
  { ...COOKIE, name: 'http_only', httpOnly: true },
  { ...COOKIE, name: 'secure', secure: true },
  { ...COOKIE, name: '__Host-h', secure: true },
  { ...COOKIE, name: '__Secure-x' },
  { ...COOKIE, name: 'same_site_none', sameSite: 'None' },
];
const APP_COOKIES = 'host,domain,http_only,secure,__Host-h';

function fail(message) {
  console.error(`browser smoke failed: ${message}`);
  process.exit(1);
}

function expect(actual, expected, what) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (a !== e) fail(`${what}: got ${a}, expected ${e}`);
}

async function checkCookieOpsInProcess() {
  const { Browser } = require(WORKER);
  const browser = new Browser(null, null);
  const calls = [];
  let release;
  browser.context = {
    addCookies: async (cookies) => {
      calls.push(cookies);
      if (calls.length === 1) await new Promise((resolve) => (release = resolve));
    },
    cookies: async () => [],
  };
  const controller = new AbortController();
  const held = browser.handle({ op: 'cookies_add', cookies: COOKIES.slice(0, 2) }, controller.signal).catch((error) => error);
  await new Promise(setImmediate);
  controller.abort();
  release();
  expect((await held).code, 'cancelled', 'aborted cookies_add');
  expect(calls.length, 1, 'addCookies calls after the abort');

  browser.context = {
    addCookies: async () => {},
    cookies: async () => {
      throw new Error(SENTINEL);
    },
  };
  const failed = await browser.handle({ op: 'cookies_add', cookies: COOKIES.slice(0, 1) }, new AbortController().signal).catch((error) => error);
  expect(failed.code, 'cookies_failed', 'failed cookies_add');
  if (failed.message.includes(SENTINEL)) fail('cookies_add forwarded the raw error');
}

function startServer() {
  const requests = [];
  const server = http.createServer((request, response) => {
    if (request.url === '/') requests.push({ host: request.headers.host.split(':')[0], cookie: request.headers.cookie ?? '' });
    response.setHeader('content-type', 'text/html');
    response.end('<script>document.title = document.cookie</script>');
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests })));
}

function cookieNames(header) {
  return header ? header.split('; ').map((pair) => pair.split('=')[0]).join(',') : '';
}

async function main() {
  await checkCookieOpsInProcess();
  const { server, requests } = await startServer();
  const port = server.address().port;
  const worker = spawn('node', [WORKER], {
    env: {
      ...process.env,
      NODE_PATH: process.env.NODE_PATH ?? `${RUNTIME_DIR}/node_modules`,
      PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? `${RUNTIME_DIR}/ms-playwright`,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  worker.stderr.on('data', (chunk) => {
    stderr += chunk;
    process.stderr.write(chunk);
  });
  let finished = false;
  worker.on('close', (code) => {
    if (!finished || code !== 0) fail(`worker exited with ${code}`);
    if (stderr.includes(SENTINEL)) fail('the worker logged request-line content');
    if (!stderr.includes('bad request line (')) fail('the worker never read the malformed line');
    process.exit(0);
  });

  const replies = new Map();
  let hello;
  const helloed = new Promise((resolve) => (hello = resolve));
  readline.createInterface({ input: worker.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    if (message.event === 'hello') return hello(message);
    replies.get(message.id)?.(message);
  });
  let nextId = 0;
  async function call(request) {
    const id = nextId++;
    console.log(`== ${request.op}`);
    const reply = new Promise((resolve) => replies.set(id, resolve));
    worker.stdin.write(`${JSON.stringify({ id, ...request })}\n`);
    const message = await reply;
    if (!message.ok) fail(`${request.op}: ${JSON.stringify(message.error)}`);
    return message.result;
  }
  async function visit(host) {
    requests.length = 0;
    await call({ op: 'navigate', url: `http://${host}:${port}/` });
    await call({ op: 'wait_load', timeout_ms: 10000 });
    const { title } = await call({ op: 'snapshot' });
    expect(requests.map((request) => request.host), [host], `requests to ${host}`);
    return { sent: cookieNames(requests[0].cookie), title: cookieNames(title) };
  }

  const { chromium_installed } = await helloed;
  if (chromium_installed !== true) fail('Chromium is not installed');
  await call({ op: 'start', profile_dir: '/tmp/smoke-profile', viewport: { width: 800, height: 600 }, chromium_sandbox: false });
  await call({ op: 'navigate', url: 'data:text/html,<h1>smoke</h1>' });
  const { jpeg_b64 } = await call({ op: 'screenshot' });
  if (!jpeg_b64) fail('empty screenshot');

  expect(await call({ op: 'cookies_add', cookies: COOKIES }), { stored: 5, dropped: [5, 6] }, 'cookies_add result');
  expect(await visit('app.localhost'), { sent: APP_COOKIES, title: 'host,domain,secure,__Host-h' }, 'app.localhost');
  expect((await visit('sub.app.localhost')).sent, 'domain', 'sub.app.localhost cookies');
  expect(await call({ op: 'cookies_clear' }), {}, 'cookies_clear result');
  expect((await visit('app.localhost')).sent, '', 'app.localhost cookies after clear');

  worker.stdin.write(`{"op":"cookies_add","cookies":[{"value":"${SENTINEL}"\n`);
  finished = true;
  await call({ op: 'close' });
}

setTimeout(() => fail('timed out after 90 s'), 90000);
main().catch((error) => fail(error.stack));
