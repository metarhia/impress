'use strict';

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { text } = require('node:stream/consumers');

const { delay } = require('metautil');
const { toSection } = require('./section.js');

const IMPRESS = path.join(__dirname, '..', '..', 'impress.js');
const CONFIG = path.join(__dirname, '..', 'config');
const SHARED = ['scale', 'network', 'lifecycle', 'scheduler', 'sessions'];
const WIN = process.platform === 'win32';
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

const LOG = {
  keepDays: 1,
  writeInterval: 3000,
  writeBuffer: 65536,
  toStdout: ['error', 'warn', 'info'],
  toFile: [],
};

const WORKERS = { pool: 0, wait: 2000, timeout: 3000 };

const plain = (output) => output.replace(ANSI, '');

// Resolves with the first truthy answer of the probe, null when time is up
const until = async (probe, limitMs, stepMs = 50) => {
  const limit = Date.now() + limitMs;
  while (Date.now() < limit) {
    const found = await probe();
    if (found) return found;
    await delay(stepMs);
  }
  return null;
};

const reservePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

// files: by their path in the app, config holds defaults for the rest
const writeApp = async (files, pkg = {}) => {
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'impress-test-'));
  const dir = await fsp.realpath(temp);
  await fsp.mkdir(path.join(dir, 'config'));
  for (const name of SHARED) {
    const file = `${name}.js`;
    await fsp.copyFile(path.join(CONFIG, file), path.join(dir, 'config', file));
  }
  const app = {
    'package.json': JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      ...pkg,
    }),
    '.applications': '.\n',
    'config/log.js': toSection(LOG),
    'config/workers.js': toSection(WORKERS),
    ...files,
  };
  for (const name of Object.keys(app)) {
    const file = path.join(dir, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, app[name]);
  }
  return dir;
};

const removeApp = (dir) => fsp.rm(dir, { recursive: true, force: true });

// flags: options of Node.js, the threads inherit them
const spawnApp = (dir, mode = 'prod', flags = []) => {
  const env = { ...process.env, MODE: mode, NODE_TEST_CONTEXT: undefined };
  const stdio = ['ignore', 'pipe', 'pipe'];
  if (WIN) stdio.push('ipc');
  const args = [...flags, IMPRESS];
  const child = spawn(process.execPath, args, { cwd: dir, env, stdio });
  const state = { output: '', exit: null, exited: null };
  const onData = (chunk) => {
    state.output += chunk.toString();
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  state.exited = new Promise((resolve) => {
    child.once('close', (code) => {
      state.exit = code;
      resolve(code);
    });
  });
  return { child, state };
};

const started = async ({ state }, limitMs = 30000) => {
  const isDone = () =>
    state.exit !== null || state.output.includes('App started');
  await until(isDone, limitMs);
  if (state.output.includes('App started')) return;
  throw new Error(`App did not start\n${state.output}`);
};

const requestStop = (child, signal = 'SIGTERM') => {
  if (typeof child.send !== 'function') return void child.kill(signal);
  const sent = child.send('shutdown', (error) => {
    if (error) child.kill(signal);
  });
  if (!sent) child.kill(signal);
};

// Waits for the exit, kills the process when it takes too long
const exited = async ({ child, state }, limitMs) => {
  const timer = setTimeout(() => child.kill('SIGKILL'), limitMs);
  const code = await state.exited;
  clearTimeout(timer);
  return code;
};

const stopApp = async (app, signal) => {
  if (app.child.exitCode !== null || app.child.signalCode !== null) return;
  requestStop(app.child, signal);
  await exited(app, 8000);
};

const request = (port, options, body = '') =>
  new Promise((resolve, reject) => {
    const target = { hostname: '127.0.0.1', port, timeout: 10000, ...options };
    const req = http.request(target, (res) => {
      const { statusCode: status, headers } = res;
      const location = headers.location ?? '';
      text(res).then(
        (data) => resolve({ status, headers, location, text: data }),
        reject,
      );
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`timeout ${port}`)));
    req.end(body);
  });

module.exports = {
  LOG,
  WORKERS,
  plain,
  until,
  reservePort,
  writeApp,
  removeApp,
  spawnApp,
  started,
  requestStop,
  exited,
  stopApp,
  request,
};
