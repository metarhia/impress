'use strict';

const { spawn } = require('node:child_process');
const { randomInt } = require('node:crypto');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { text } = require('node:stream/consumers');

const metautil = require('metautil');
const { makeDir, writeFiles, removeDir } = require('./files.js');
const { toSection } = require('./section.js');

const IMPRESS = path.join(__dirname, '..', '..', 'impress.js');
const CONFIG = path.join(__dirname, '..', 'config');
const SHARED = ['network', 'lifecycle', 'scheduler', 'sessions'];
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

const PORT_ATTEMPTS = 100;

const WORKERS = { pool: 0, wait: 2000, timeout: 3000 };

const plain = (output) => output.replace(ANSI, '');

// Resolves with the first truthy answer of the probe, null when time is up
const until = async (probe, limitMs, interval = 50) => {
  try {
    return await metautil.until(probe, limitMs, { interval });
  } catch (error) {
    if (error.code === 'ETIMEOUT') return null;
    throw error;
  }
};

// Resolves with the free port it has taken
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
};

// The system gives out ports from 32768 or higher by itself, to listeners and
// connections of other tests too. A port below stays free until the app takes
// it. A busy or forbidden one is skipped.
let lastPort = randomInt(10000, 30000);

const reservePort = async () => {
  for (let i = 0; i < PORT_ATTEMPTS; i++) {
    const port = ++lastPort;
    const server = net.createServer();
    server.listen(port, '127.0.0.1');
    try {
      await once(server, 'listening');
    } catch {
      continue;
    }
    server.close();
    await once(server, 'close');
    return port;
  }
  throw new Error('No free port for a test');
};

// The section of a server with one group
const httpGroup = (port, settings = {}) => {
  const protocols = ['http/1.1'];
  return { api: { host: '127.0.0.1', ports: [port], protocols, ...settings } };
};

// files: by their path in the app, config holds defaults for the rest
const writeApp = async (files, pkg = {}) => {
  const dir = await makeDir();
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
  await writeFiles(dir, app);
  return dir;
};

// Another application in the directory, with one thread of the pool only
const addPoolApp = async (dir, name) => {
  const config = path.join(dir, name, 'config');
  await fsp.cp(path.join(dir, 'config'), config, { recursive: true });
  await writeFiles(config, {
    'server.js': toSection({}),
    'workers.js': toSection({ ...WORKERS, pool: 1 }),
  });
};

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

// Runs the app of a directory while the check lasts, then stops it and
// removes the directory. prepare: what else it needs before the start
const useApp = async (dir, check, { limitMs, signal, prepare } = {}) => {
  let running = null;
  try {
    if (prepare) await prepare(dir);
    running = spawnApp(dir);
    await started(running, limitMs);
    await check(running);
  } finally {
    if (running) await stopApp(running, signal);
    await removeDir(dir);
  }
};

// Runs an app that ends by itself and removes its directory
const runToExit = async (dir, limitMs, mode, flags) => {
  try {
    const running = spawnApp(dir, mode, flags);
    const code = await exited(running, limitMs);
    return { code, output: plain(running.state.output) };
  } finally {
    await removeDir(dir);
  }
};

const request = (port, options, body = '') =>
  new Promise((resolve, reject) => {
    const target = { hostname: '127.0.0.1', port, timeout: 10000, ...options };
    const client = options.protocol === 'https:' ? https : http;
    const req = client.request(target, (res) => {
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
  listen,
  reservePort,
  httpGroup,
  writeApp,
  addPoolApp,
  spawnApp,
  requestStop,
  exited,
  stopApp,
  useApp,
  runToExit,
  request,
};
