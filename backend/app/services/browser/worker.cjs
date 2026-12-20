'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { promisify } = require('util');

const SNAPSHOT_LIMIT = 50000;
const CONSOLE_ENTRIES = 100;
const CONSOLE_BYTES = 64 * 1024;
const CONSOLE_TEXT_LIMIT = 2000;
const ACTION_TIMEOUT_MS = 10000;
const BUTTON_BITS = { left: 1, right: 2, middle: 4 };
const SCREENCAST_QUALITY = 60;
// Playwright's screencast fps option only sizes Chromium's frames-in-flight window; frames come at the page's paint rate.
const FRAME_INTERVAL_MS = 1000 / 15;
// A user gesture gets every frame for a second; an untouched animating page keeps the cap.
const INPUT_BOOST_MS = 1000;
const GESTURE_SCALE = 0.5;
const GESTURE_GAP_MS = 150;
const GESTURE_QUIET_MS = 200;
const HISTORY = { back: 'goBack', forward: 'goForward', reload: 'reload' };
const FALLBACK_BUNDLE_ID = 'com.google.chrome.for.testing';
const DEFAULTS_TIMEOUT_MS = 3000;
const run = promisify(execFile);
// Chromium's frozen user-agent platform strings; headless differs only by "HeadlessChrome".
const USER_AGENT_SYSTEMS = { darwin: 'Macintosh; Intel Mac OS X 10_15_7', linux: 'X11; Linux x86_64' };
const CLIENT_HINT_PLATFORMS = { darwin: 'macOS', linux: 'Linux' };
// Chromium's GREASE brand inputs (components/embedder_support/user_agent_utils.cc).
const GREASE_CHARS = [' ', '(', ':', '-', '.', '/', ')', ';', '=', '?', '_'];
const GREASE_VERSIONS = ['8', '99', '24'];
const COOKIES_FAILED = 'The browser could not apply the cookies; the import may be partial.';
const CLEAR_FAILED = 'The browser could not clear cookies.';

function loadPlaywright() {
  for (const name of ['playwright-core', 'playwright']) {
    try {
      const module = require(name);
      const root = path.dirname(require.resolve(`${name}/package.json`));
      return { module, installer: path.join(root, 'cli.js'), chromiumVersion: chromiumVersion(root) };
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  return null;
}

// The version of the Chromium build this Playwright launches, known before launching it.
// Without it the browser starts with its own headless user agent.
function chromiumVersion(root) {
  try {
    const core = path.dirname(require.resolve('playwright-core/package.json', { paths: [root] }));
    const { browsers } = JSON.parse(fs.readFileSync(path.join(core, 'browsers.json'), 'utf8'));
    const version = browsers.find((browser) => browser.name === 'chromium').browserVersion;
    if (typeof version !== 'string') throw new Error(`no chromium browserVersion: ${version}`);
    return version;
  } catch (error) {
    process.stderr.write(`user agent: can't read the Chromium version: ${error.message}\n`);
    return null;
  }
}

function chromeUserAgent(version) {
  const system = USER_AGENT_SYSTEMS[process.platform];
  if (!version || !system) return null;
  return `Mozilla/5.0 (${system}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version.split('.')[0]}.0.0.0 Safari/537.36`;
}

// The brands Chromium itself reports, with full versions: the launch user agent leaves the list empty.
function fullVersionList(version) {
  const major = Number(version.split('.')[0]);
  const grease = {
    brand: `Not${GREASE_CHARS[major % GREASE_CHARS.length]}A${GREASE_CHARS[(major + 1) % GREASE_CHARS.length]}Brand`,
    version: `${GREASE_VERSIONS[major % GREASE_VERSIONS.length]}.0.0.0`,
  };
  const list = [];
  list[major % 2] = grease;
  list[(major + 1) % 2] = { brand: 'Chromium', version };
  return list;
}

// Chromium reports macOS as major.minor.patch and Linux as an empty string.
async function platformVersion() {
  if (process.platform !== 'darwin') return '';
  try {
    const { stdout } = await run('sw_vers', ['-productVersion'], { timeout: DEFAULTS_TIMEOUT_MS });
    return [...stdout.trim().split('.'), '0', '0'].slice(0, 3).join('.');
  } catch (error) {
    process.stderr.write(`user agent: can't read the macOS version: ${error.message}\n`);
    return '';
  }
}

// Playwright writes INSTALLATION_COMPLETE into the browser directory only once a download is fully extracted.
function chromiumInstalled(chromium) {
  const executable = chromium.executablePath();
  for (let dir = path.dirname(executable); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'INSTALLATION_COMPLETE'))) return fs.existsSync(executable);
  }
  return false;
}

function appBundlePath(executable) {
  const match = executable.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/);
  return match ? match[1] : null;
}

function bundleIdFromPlist(xml) {
  const match = xml.match(/<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/);
  return match ? match[1].trim() : null;
}

async function readBundleId(executable) {
  const bundle = appBundlePath(executable);
  if (!bundle) return null;
  const plist = path.join(bundle, 'Contents', 'Info.plist');
  const data = fs.readFileSync(plist);
  if (data.subarray(0, 6).toString() !== 'bplist') return bundleIdFromPlist(data.toString('utf8'));
  const { stdout } = await run('plutil', ['-convert', 'xml1', '-o', '-', plist], { timeout: DEFAULTS_TIMEOUT_MS });
  return bundleIdFromPlist(stdout);
}

// macOS App Nap throttles the windowless browser, so every pointer move waits on a late remote frame.
async function disableAppNap(executable) {
  let bundleId = FALLBACK_BUNDLE_ID;
  try {
    bundleId = (await readBundleId(executable)) || FALLBACK_BUNDLE_ID;
  } catch (error) {
    process.stderr.write(`app nap: can't read the bundle id of ${executable}: ${error.message}\n`);
  }
  try {
    const { stdout } = await run('defaults', ['read', bundleId, 'NSAppSleepDisabled'], { timeout: DEFAULTS_TIMEOUT_MS }).catch((error) => {
      // An unset key exits non-zero by design; only a timeout or a failed spawn is worth a line.
      if (error.killed || typeof error.code === 'string') {
        const reason = error.killed ? `timed out after ${DEFAULTS_TIMEOUT_MS} ms` : error.message;
        process.stderr.write(`app nap: can't read the setting for ${bundleId}: ${reason}\n`);
      }
      return { stdout: '' };
    });
    if (stdout.trim() === '1') return;
    await run('defaults', ['write', bundleId, 'NSAppSleepDisabled', '-bool', 'YES'], { timeout: DEFAULTS_TIMEOUT_MS });
  } catch (error) {
    process.stderr.write(`app nap: can't disable it for ${bundleId}: ${error.message}\n`);
  }
}

let pendingFrame = null;
let blocked = false;
let frameTimer = null;
let lastFrameAt = -Infinity;
let boostUntil = -Infinity;

function writeLine(message) {
  if (!process.stdout.write(JSON.stringify(message) + '\n')) blocked = true;
}

process.stdout.on('drain', () => {
  blocked = false;
  flushFrame();
});

function flushFrame() {
  if (!pendingFrame || blocked || frameTimer) return;
  const interval = performance.now() < boostUntil ? 0 : FRAME_INTERVAL_MS;
  const wait = lastFrameAt + interval - performance.now();
  if (wait > 0) {
    frameTimer = setTimeout(() => {
      frameTimer = null;
      flushFrame();
    }, wait);
    return;
  }
  const frame = pendingFrame;
  pendingFrame = null;
  lastFrameAt = performance.now();
  writeLine({ event: 'frame', data: frame.data.toString('base64'), ...(frame.scaled ? { scaled: true } : {}) });
}

function sendFrame(data, scaled) {
  pendingFrame = { data, scaled };
  flushFrame();
}

function boostFrames() {
  boostUntil = performance.now() + INPUT_BOOST_MS;
  if (frameTimer) {
    clearTimeout(frameTimer);
    frameTimer = null;
    flushFrame();
  }
}

class OpError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class Browser {
  constructor(chromium, chromiumVersion) {
    this.chromium = chromium;
    this.chromiumVersion = chromiumVersion;
    this.identity = null;
    this.context = null;
    this.tabs = new Map();
    this.tabIds = new WeakMap();
    this.nextTab = 0;
    this.active = null;
    this.selected = new Map();
    this.viewport = { width: 1280, height: 800 };
    this.screencast = { on: false, run: null };
    this.gesture = { mode: null, lastAt: -Infinity, timer: null };
    this.screencastQueue = Promise.resolve();
    this.controllers = new Map();
    this.stateQueued = false;
    this.opening = null;
    this.closing = false;
    this.onClose = () => {};
  }

  page() {
    const page = this.tabs.get(this.active);
    if (!page) throw new OpError('no_tab', 'No tab is open.');
    return page;
  }

  // Synchronous up to newPage, so a read's claim is made when the op is dispatched.
  async ownPage(request) {
    if ('tab' in request) {
      const page = this.tabs.get(request.tab);
      if (!page) throw new OpError('no_tab', `Tab ${request.tab} closed during this call.`);
      return page;
    }
    const owner = request.owner;
    if (!owner) return this.page();
    const selected = this.selected.get(owner);
    if (selected !== undefined) {
      const page = this.tabs.get(selected);
      if (page) return page;
      if (request.op !== 'navigate') {
        throw new OpError('no_tab', `Your tab ${selected} was closed. Call browser_navigate or browser_tabs to continue.`);
      }
    }
    const shown = this.tabs.get(this.active);
    if (shown && shown.agentrove.owner === null) {
      this.claim(shown, owner);
      return shown;
    }
    if (request.op !== 'navigate') {
      throw new OpError('no_tab', 'Another chat is using the shown tab. Call browser_navigate or browser_tabs new to open your own.');
    }
    const page = await this.context.newPage();
    this.claim(page, owner);
    await page.agentrove.presented;
    return page;
  }

  // A dialog-blocked page never settles an action, so ops fail before touching it.
  async pageWithoutDialog(request) {
    const page = await this.ownPage(request);
    if (page.agentrove.dialog) throw dialogOpen(page);
    return page;
  }

  claim(page, owner) {
    const previous = this.selected.get(owner);
    page.agentrove.owner = owner;
    this.selected.set(owner, this.tabIds.get(page));
    return previous;
  }

  // A chat without a live tab of its own takes an unowned display, as its first navigate does.
  takesDisplay(previous) {
    return this.active === previous || (!this.tabs.has(previous) && !this.tabs.get(this.active)?.agentrove.owner);
  }

  async start({ profile_dir, viewport, chromium_sandbox = true, sound = false }) {
    this.viewport = clampViewport(viewport || this.viewport);
    if (process.platform === 'darwin') await disableAppNap(this.chromium.executablePath());
    // The user's own browser: sites block HeadlessChrome and navigator.webdriver as bots.
    const userAgent = chromeUserAgent(this.chromiumVersion);
    this.identity = userAgent && {
      userAgent,
      userAgentMetadata: {
        fullVersionList: fullVersionList(this.chromiumVersion),
        platform: CLIENT_HINT_PLATFORMS[process.platform],
        platformVersion: await platformVersion(),
        architecture: process.arch.startsWith('arm') ? 'arm' : 'x86',
        bitness: '64',
        model: '',
        mobile: false,
        wow64: false,
      },
    };
    this.context = await this.chromium.launchPersistentContext(profile_dir, {
      headless: true,
      channel: 'chromium',
      chromiumSandbox: chromium_sandbox,
      ...(sound ? { ignoreDefaultArgs: ['--mute-audio'] } : {}),
      viewport: this.viewport,
      // A page's override never reaches shared or service workers, so the browser itself names Chrome.
      args: ['--disable-blink-features=AutomationControlled', ...(userAgent ? [`--user-agent=${userAgent}`] : [])],
    });
    this.context.on('close', () => this.onClose());
    this.context.on('page', (page) => {
      this.register(page);
      this.queueState();
    });
    for (const page of this.context.pages()) this.register(page);
    if (this.tabs.size === 0) await this.context.newPage();
    this.activate([...this.tabs.keys()][0]);
    await Promise.all([...this.tabs.values()].map((page) => page.agentrove.presented));
    return {};
  }

  register(page) {
    if (this.tabIds.has(page)) return;
    const id = `t${++this.nextTab}`;
    this.tabIds.set(page, id);
    this.tabs.set(id, page);
    const cdp = this.context.newCDPSession(page);
    // A popup's first document commits before this lands and keeps empty high-entropy client hints.
    const identified = this.identity
      ? cdp.then((session) => session.send('Emulation.setUserAgentOverride', this.identity)).catch((error) => process.stderr.write(`user agent: ${error}\n`))
      : Promise.resolve();
    // New pages get the context's launch size, not the pane's current one.
    const presented = identified.then(() => {
      if (this.wrongSize(page)) return page.setViewportSize(this.viewport);
    }).catch((error) => process.stderr.write(`viewport: ${error}\n`));
    page.agentrove = { console: [], consoleBytes: 0, dialog: null, loading: false, cdp, presented, title: '', owner: null };
    page.on('popup', (popup) => {
      this.register(popup);
      popup.agentrove.owner = page.agentrove.owner;
      if (this.active === id && page.agentrove.owner === null) this.activate(this.tabIds.get(popup));
    });
    this.watchLoading(page).catch((error) => process.stderr.write(`loading: ${error}\n`));
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) this.queueState();
    });
    page.on('load', () => this.queueState());
    page.on('close', () => {
      this.tabs.delete(id);
      const remaining = [...this.tabs.keys()];
      if (this.active === id && remaining.length) {
        this.activate(remaining[remaining.length - 1]);
        return;
      }
      if (this.active === id) this.active = null;
      this.sendState();
      if (!remaining.length && !this.closing) {
        this.opening = this.context.newPage().then(
          (page) => this.activate(this.tabIds.get(page)),
          (error) => process.stderr.write(`replacement tab: ${error}\n`),
        );
      }
    });
    page.on('crash', () => page.close().catch((error) => process.stderr.write(`crashed tab: ${error}\n`)));
    // Registered before any op's untilDialog listener, so the state is written before that op's reply.
    page.on('dialog', (dialog) => {
      page.agentrove.dialog = dialog;
      this.sendState();
    });
    page.on('console', (message) => {
      const location = message.location();
      this.record(page, { level: message.type(), text: message.text(), url: location.url, line: location.lineNumber });
    });
    page.on('pageerror', (error) => {
      this.record(page, { level: 'error', text: String(error), url: page.url(), line: 0 });
    });
  }

  // Playwright's framenavigated also fires for same-document navigations, which never load.
  async watchLoading(page) {
    const session = await page.agentrove.cdp;
    const { frameTree } = await session.send('Page.getFrameTree');
    const onLoading = (loading) => ({ frameId }) => {
      if (frameId !== frameTree.frame.id) return;
      page.agentrove.loading = loading;
      this.queueState();
    };
    session.on('Page.frameStartedLoading', onLoading(true));
    session.on('Page.frameStoppedLoading', onLoading(false));
    await session.send('Page.enable');
  }

  record(page, entry) {
    const item = { ...entry, text: entry.text.slice(0, CONSOLE_TEXT_LIMIT), ts: Date.now() };
    const buffer = page.agentrove;
    buffer.console.push(item);
    buffer.consoleBytes += item.text.length;
    while (buffer.console.length > CONSOLE_ENTRIES || buffer.consoleBytes > CONSOLE_BYTES) {
      buffer.consoleBytes -= buffer.console.shift().text.length;
    }
  }

  activate(id) {
    if (!this.tabs.has(id)) throw new OpError('no_tab', `No tab ${id}.`);
    this.active = id;
    this.tabs.get(id).bringToFront().catch(() => {});
    this.restartScreencast().catch((error) => process.stderr.write(`screencast: ${error}\n`));
    this.sendState();
  }

  queueState() {
    if (this.stateQueued) return;
    this.stateQueued = true;
    setImmediate(() => {
      this.stateQueued = false;
      this.sendState();
      this.refreshTitles();
    });
  }

  // title() evaluates in the page and stalls while it runs script, so state uses the last title seen.
  refreshTitles() {
    for (const page of this.tabs.values()) {
      page.title().then((title) => {
        if (title === page.agentrove.title) return;
        page.agentrove.title = title;
        this.queueState();
      }, () => {});
    }
  }

  // Built from cached titles, so it never evaluates in a page that a dialog blocks.
  pageState(page, owner) {
    const dialog = page?.agentrove.dialog;
    const active = owner ? this.selected.get(owner) : this.active;
    const tabs = [...this.tabs].filter(([, tab]) => !owner || tab.agentrove.owner === null || tab.agentrove.owner === owner);
    return {
      tab: page ? this.tabIds.get(page) : null,
      url: page ? page.url() : '',
      title: page ? page.agentrove.title : '',
      tabs: tabs.map(([id, tab]) => ({ id, url: tab.url(), title: tab.agentrove.title, active: id === active })),
      dialog: dialog ? { kind: dialog.type(), message: dialog.message(), default: dialog.defaultValue() } : null,
    };
  }

  sendState() {
    const active = this.tabs.get(this.active);
    writeLine({
      event: 'state',
      ...this.pageState(active),
      loading: active ? active.agentrove.loading : false,
      viewport: this.viewport,
    });
  }

  // One chain for every start and stop, so overlapping calls never leave a second screencast running.
  restartScreencast(resized = []) {
    const run = this.screencastQueue.then(() => this.syncScreencast(resized));
    this.screencastQueue = run.catch(() => {});
    return run;
  }

  async syncScreencast(resized) {
    const current = this.screencast.run;
    if (
      current &&
      (!this.screencast.on ||
        current.page !== this.tabs.get(this.active) ||
        resized.includes(current.page) ||
        // A dialog-blocked page never settles a restart; dialog() restores full size once it is answered.
        (current.scale !== this.wantedScale() && !current.page.agentrove.dialog))
    ) {
      this.screencast.run = null;
      pendingFrame = null;
      await current.page.screencast.stop().catch(() => {});
    }
    const page = this.tabs.get(this.active);
    if (!this.screencast.on || !page || this.screencast.run?.page === page) return;
    // Two runs can share a page, so a late frame from the old scale is dropped by its run, not its page.
    const run = (this.screencast.run = { page, scale: this.wantedScale() });
    await page.screencast.start({
      onFrame: ({ data }) => {
        if (this.screencast.run === run) sendFrame(data, run.scale < 1);
      },
      size: { width: Math.round(this.viewport.width * run.scale), height: Math.round(this.viewport.height * run.scale) },
      quality: SCREENCAST_QUALITY,
    });
  }

  wantedScale() {
    return this.gesture.mode === 'compact' ? GESTURE_SCALE : 1;
  }

  continueGesture(request) {
    const gesture = this.gesture;
    if (isContinuous(request)) {
      const now = performance.now();
      if (gesture.mode === null && now - gesture.lastAt <= GESTURE_GAP_MS) {
        gesture.mode = request.compact === true ? 'compact' : 'full';
        if (gesture.mode === 'compact') this.restartScreencast().catch((error) => process.stderr.write(`screencast: ${error}\n`));
      }
      gesture.lastAt = now;
    }
    if (gesture.mode === null) return;
    clearTimeout(gesture.timer);
    gesture.timer = setTimeout(() => this.endGesture(), GESTURE_QUIET_MS);
  }

  endGesture() {
    const compact = this.gesture.mode === 'compact';
    this.gesture.mode = null;
    this.gesture.timer = null;
    if (compact) this.restartScreencast().catch((error) => process.stderr.write(`screencast: ${error}\n`));
  }

  // A page blocked by a dialog never settles a resize or a screencast restart, so it is
  // skipped here and resized by dialog() once the dialog is answered.
  async applyViewport() {
    const pages = [...this.tabs.values()].filter((page) => !page.agentrove.dialog && this.wrongSize(page));
    await Promise.all(pages.map((page) => page.setViewportSize(this.viewport)));
    await this.restartScreencast(pages);
  }

  wrongSize(page) {
    const size = page.viewportSize();
    return size?.width !== this.viewport.width || size?.height !== this.viewport.height;
  }

  async handle(request, signal) {
    // Set synchronously by the last tab's close, so an op sent after that close's reply runs on the new tab.
    await this.opening;
    switch (request.op) {
      case 'start':
        return this.start(request);
      case 'screencast':
        this.screencast.on = request.on;
        await this.restartScreencast();
        return {};
      case 'viewport':
        this.viewport = clampViewport(request);
        await this.applyViewport();
        this.queueState();
        return {};
      case 'navigate': {
        const page = await this.pageWithoutDialog(request);
        await untilDialog(page, () => page.goto(request.url, { waitUntil: 'commit', signal }));
        return { tab: this.tabIds.get(page) };
      }
      case 'back':
      case 'forward':
      case 'reload': {
        const page = await this.pageWithoutDialog(request);
        await untilDialog(page, () => page[HISTORY[request.op]]({ waitUntil: 'commit', signal }));
        return { tab: this.tabIds.get(page) };
      }
      case 'act': {
        const page = await this.pageWithoutDialog(request);
        await untilDialog(page, () => this.act(page, request, signal));
        return { tab: this.tabIds.get(page) };
      }
      case 'input':
        // Pointer moves keep coming while a dialog is open; an error per move would flood the pane.
        if (this.page().agentrove.dialog) return {};
        if (!isHover(request)) {
          boostFrames();
          this.continueGesture(request);
        }
        return untilDialog(this.page(), () => this.input(request));
      case 'tab':
        return this.tab(request, signal);
      case 'dialog':
        return this.dialog(request);
      case 'wait_load': {
        const page = await this.ownPage(request);
        if (page.agentrove.dialog) return { timed_out: false };
        try {
          await page.waitForLoadState('domcontentloaded', { timeout: Math.min(request.timeout_ms, 15000) });
          return { timed_out: false };
        } catch (error) {
          if (error.name === 'TimeoutError') return { timed_out: true };
          throw error;
        }
      }
      case 'wait_for':
        return this.waitFor(request);
      case 'snapshot':
        return this.snapshot(request);
      case 'screenshot': {
        const page = await this.pageWithoutDialog(request);
        const data = await page.screenshot({ type: 'jpeg', quality: 70, timeout: ACTION_TIMEOUT_MS });
        return { ...this.pageState(page, request.owner), jpeg_b64: data.toString('base64'), width: this.viewport.width, height: this.viewport.height };
      }
      case 'console': {
        const buffer = (await this.ownPage(request)).agentrove;
        const entries = buffer.console.slice();
        if (request.clear) {
          buffer.console = [];
          buffer.consoleBytes = 0;
        }
        return { entries };
      }
      case 'cookies_add':
        try {
          return await this.addCookies(request.cookies, signal);
        } catch (error) {
          throw asOpError(error, 'cookies_failed', COOKIES_FAILED);
        }
      case 'cookies_clear':
        try {
          await this.context.clearCookies();
          return {};
        } catch (error) {
          throw asOpError(error, 'clear_failed', CLEAR_FAILED);
        }
      case 'cancel': {
        const controller = this.controllers.get(request.target);
        if (controller) controller.abort();
        return { cancelled: Boolean(controller) };
      }
      case 'release': {
        const owned = [...this.tabs.values()].filter((page) => page.agentrove.owner === request.owner);
        this.selected.delete(request.owner);
        await Promise.all(owned.map((page) => page.close()));
        const owners = [...this.tabs.values()].map((page) => page.agentrove.owner);
        return { others: owners.some((owner) => owner !== null && owner !== request.owner) };
      }
      case 'close':
        return {};
    }
  }

  async act(page, request, signal) {
    const kind = request.kind;
    if (kind === 'press_key') {
      await page.keyboard.press(request.key);
      return {};
    }
    if (kind === 'scroll') {
      await page.mouse.wheel(0, request.dy);
      return {};
    }
    const locator = page.getByRef(request.ref);
    if ((await locator.count()) === 0) {
      throw new OpError('stale_ref', `Element ref ${request.ref} is not on the current page. Take a new browser_snapshot.`);
    }
    throwIfAborted(signal);
    const options = { signal, timeout: ACTION_TIMEOUT_MS };
    if (kind === 'click') {
      if (request.double) await locator.dblclick(options);
      else await locator.click(options);
    } else if (kind === 'type') {
      await locator.fill(request.text, options);
      throwIfAborted(signal);
      if (request.submit) await locator.press('Enter', options);
    } else {
      await locator.selectOption(request.values, options);
    }
    return {};
  }

  async input(request) {
    const session = await this.page().agentrove.cdp;
    const modifiers = request.modifiers || 0;
    switch (request.kind) {
      case 'mouse':
        await session.send('Input.dispatchMouseEvent', {
          type: { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' }[request.action],
          x: request.x,
          y: request.y,
          button: request.button || 'none',
          buttons: request.action === 'up' ? 0 : BUTTON_BITS[request.button] || 0,
          clickCount: request.clickCount || 0,
          modifiers,
        });
        return {};
      case 'wheel':
        await session.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: request.x, y: request.y, deltaX: request.dx, deltaY: request.dy, modifiers,
        });
        return {};
      case 'key': {
        const down = request.action === 'down';
        await session.send('Input.dispatchKeyEvent', {
          type: down ? (request.text ? 'keyDown' : 'rawKeyDown') : 'keyUp',
          key: request.key,
          code: request.code,
          text: down ? request.text : undefined,
          windowsVirtualKeyCode: request.keyCode,
          modifiers,
        });
        return {};
      }
      case 'text':
        await session.send('Input.insertText', { text: request.text });
        return {};
    }
  }

  async tab(request, signal) {
    const owner = request.owner;
    if (request.action === 'new') {
      const page = await this.context.newPage();
      const id = this.tabIds.get(page);
      const previous = owner ? this.claim(page, owner) : this.active;
      if (this.takesDisplay(previous)) this.activate(id);
      await page.agentrove.presented;
      if (request.url) await page.goto(request.url, { waitUntil: 'commit', signal });
      return { tab: id };
    }
    const page = this.tabs.get(request.tab);
    if (!page || (owner && page.agentrove.owner !== null && page.agentrove.owner !== owner)) {
      throw new OpError('no_tab', `No tab ${request.tab}.`);
    }
    if (request.action === 'select') {
      const previous = owner ? this.claim(page, owner) : this.active;
      if (this.takesDisplay(previous)) this.activate(request.tab);
      return { tab: request.tab };
    }
    await page.close();
    const selected = owner ? this.selected.get(owner) : this.active;
    return { tab: this.tabs.has(selected) ? selected : null };
  }

  async dialog(request) {
    const page = await this.ownPage(request);
    const dialog = page.agentrove.dialog;
    if (!dialog) throw new OpError('no_dialog', 'No page dialog is open.');
    page.agentrove.dialog = null;
    this.sendState();
    if (request.accept) await dialog.accept(request.text ?? undefined);
    else await dialog.dismiss();
    this.queueState();
    await this.applyViewport();
    return { tab: this.tabIds.get(page) };
  }

  async waitFor(request) {
    const timeout = Math.min(request.timeout_ms, 30000);
    if (!request.text) {
      const page = await this.ownPage(request);
      await page.waitForTimeout(timeout);
      return { tab: this.tabIds.get(page) };
    }
    const page = await this.pageWithoutDialog(request);
    try {
      await page.getByText(request.text).first().waitFor({ timeout });
    } catch (error) {
      if (error.name === 'TimeoutError') {
        throw new OpError('timeout', `"${request.text}" did not appear within ${timeout / 1000} s.`);
      }
      throw error;
    }
    return { tab: this.tabIds.get(page) };
  }

  // One cookie per call: Chromium rejects a whole batch for one invalid cookie, and
  // silently skips some it accepts (SameSite=None without Secure), hence the read-back.
  async addCookies(cookies, signal) {
    const now = Date.now() / 1000;
    const added = new Set();
    for (const [index, cookie] of cookies.entries()) {
      throwIfAborted(signal);
      if (cookie.expires !== undefined && cookie.expires <= now) continue;
      await this.context.addCookies([cookie]).then(() => added.add(index), () => {});
    }
    throwIfAborted(signal);
    const present = new Set((await this.context.cookies()).map(cookieKey));
    const dropped = [];
    cookies.forEach((cookie, index) => {
      if (!added.has(index) || !present.has(cookieKey(cookie))) dropped.push(index);
    });
    return { stored: cookies.length - dropped.length, dropped };
  }

  async snapshot(request) {
    if (request.tab === null) return { ...this.pageState(null, request.owner), snapshot: null };
    const page = await this.ownPage(request);
    if (page.agentrove.dialog) return { ...this.pageState(page, request.owner), snapshot: null };
    const title = await page.title().catch(() => '');
    let snapshot = await page.ariaSnapshot({ mode: 'ai', timeout: ACTION_TIMEOUT_MS });
    if (snapshot.length > SNAPSHOT_LIMIT) {
      snapshot = `${snapshot.slice(0, SNAPSHOT_LIMIT)}\n[snapshot cut at ${SNAPSHOT_LIMIT} characters]`;
    }
    return { ...this.pageState(page, request.owner), title, snapshot };
  }
}

// An action that opens a dialog doesn't settle until the dialog is answered.
async function untilDialog(page, action) {
  let onDialog;
  const opened = new Promise((resolve) => {
    onDialog = resolve;
    page.on('dialog', onDialog);
  });
  const run = action();
  run.catch(() => {});
  try {
    await Promise.race([run, opened]);
    return {};
  } finally {
    page.off('dialog', onDialog);
  }
}

function dialogOpen(page) {
  return new OpError('dialog_open', `A page dialog is open: '${page.agentrove.dialog.message()}'. Answer it with browser_dialog.`);
}

function clampViewport({ width, height }) {
  return {
    width: Math.round(Math.min(Math.max(width, 320), 3840)),
    height: Math.round(Math.min(Math.max(height, 240), 2160)),
  };
}

function isHover({ kind, action, button }) {
  return kind === 'mouse' && action === 'move' && (!button || button === 'none');
}

function isContinuous({ kind, action, button }) {
  return kind === 'wheel' || (kind === 'mouse' && action === 'move' && Boolean(button) && button !== 'none');
}

function throwIfAborted(signal) {
  if (signal.aborted) throw new OpError('cancelled', 'The action was cancelled.');
}

function cookieKey({ name, domain, path, value }) {
  return JSON.stringify([name, domain, path, value]);
}

function asOpError(error, code, message) {
  return error instanceof OpError ? error : new OpError(code, message);
}

function toError(error, signal) {
  if (error instanceof OpError) return { code: error.code, message: error.message };
  if (signal.aborted) return { code: 'cancelled', message: 'The action was cancelled.' };
  if (error && error.name === 'TimeoutError') return { code: 'timeout', message: String(error.message).split('\n')[0] };
  return { code: 'action_failed', message: String((error && error.message) || error).split('\n')[0] };
}

function main() {
  const playwright = loadPlaywright();
  if (!playwright) {
    writeLine({ event: 'hello', error: 'playwright_missing' });
    process.stdout.end(() => process.exit(0));
    return;
  }
  writeLine({
    event: 'hello',
    chromium_installed: chromiumInstalled(playwright.module.chromium),
    installer: playwright.installer,
  });
  const browser = new Browser(playwright.module.chromium, playwright.chromiumVersion);
  browser.onClose = () => shutdown(1);

  async function shutdown(code) {
    if (browser.closing) return;
    browser.closing = true;
    setTimeout(() => process.exit(code), 5000).unref();
    if (browser.context) await browser.context.close().catch(() => {});
    process.exit(code);
  }

  async function run(request) {
    const controller = new AbortController();
    browser.controllers.set(request.id, controller);
    try {
      const result = await browser.handle(request, controller.signal);
      writeLine({ id: request.id, ok: true, result });
    } catch (error) {
      writeLine({ id: request.id, ok: false, error: toError(error, controller.signal) });
    } finally {
      browser.controllers.delete(request.id);
    }
    if (request.op === 'close') shutdown(0);
  }

  const lines = readline.createInterface({ input: process.stdin });
  lines.on('line', (line) => {
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      process.stderr.write(`bad request line (${line.length} chars)\n`);
      return;
    }
    run(request);
  });
  process.stdin.on('end', () => shutdown(1));
  process.stdin.on('close', () => shutdown(1));
}

module.exports = { appBundlePath, bundleIdFromPlist, Browser };

if (require.main === module) main();
