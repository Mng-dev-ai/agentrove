import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const TIMEOUT_MS = 60_000;
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 0,
  method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  },
};
const [launcher, ...args] = process.argv.slice(2);
const command = [launcher, ...args].join(' ');

const agent = spawn(launcher, args, { stdio: ['pipe', 'pipe', 'inherit'], detached: true });

function fail(message) {
  console.error(`${command}: ${message}`);
  process.exit(1);
}

// Detached: the launcher's process group also holds any CLI the adapter started.
function stopAgent() {
  agent.removeAllListeners('exit');
  process.kill(-agent.pid, 'SIGKILL');
}

agent.on('error', (error) => fail(error.message));
agent.on('exit', (code, signal) => fail(`exited (${signal ?? code}) before answering initialize`));
setTimeout(() => {
  stopAgent();
  fail(`no initialize response within ${TIMEOUT_MS} ms`);
}, TIMEOUT_MS);
createInterface({ input: agent.stdout }).on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id !== INITIALIZE.id) return;
  stopAgent();
  if (message.result?.protocolVersion !== INITIALIZE.params.protocolVersion) fail(line);
  console.log(`${command}: ${line}`);
  process.exit(0);
});
agent.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
