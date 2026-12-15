'use strict';

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const { readFixture, toSection } = require('./section.js');

const ROOT = path.join(__dirname, '..', '..');
const IMPRESS = path.join(ROOT, 'impress.js');
const SHARED = ['scale', 'lifecycle', 'scheduler', 'sessions'];
const WIN = process.platform === 'win32';
const START = readFixture('services/start.js');
const NETWORK = readFixture('services/config-network.js');
const SERVICES = readFixture('services/config-services.js');
const RUN_LIMIT_MS = 30000;

const LOG = {
  keepDays: 1,
  writeInterval: 3000,
  writeBuffer: 65536,
  toStdout: ['error', 'warn', 'info'],
  toFile: [],
};

const WORKERS = { pool: 0, wait: 2000, timeout: 3000 };

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const reservePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const requestStop = (child) => {
  if (typeof child.send !== 'function') return void child.kill('SIGTERM');
  const sent = child.send('shutdown', (error) => {
    if (error) child.kill('SIGTERM');
  });
  if (!sent) child.kill('SIGTERM');
};

const singleGroup = (port) => ({
  api: { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] },
});

// extra: files of config/, files: any other files by their path in the app,
// lib/svc/start.js is the default
const writeApp = async (extra = {}, groups = null, files = {}) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'impress-svc-'));
  const configDir = path.join(dir, 'config');
  await fsp.mkdir(configDir);
  const pkg = { name: 'fixture', version: '1.0.0' };
  await fsp.writeFile(path.join(dir, 'package.json'), JSON.stringify(pkg));
  await fsp.writeFile(path.join(dir, '.applications'), '.\n');
  const from = path.join(__dirname, '..', 'config');
  for (const name of SHARED) {
    const file = `${name}.js`;
    await fsp.copyFile(path.join(from, file), path.join(configDir, file));
  }
  const port = await reservePort();
  const server = groups ? groups(port) : singleGroup(port);
  const sections = {
    'log.js': toSection(LOG),
    'workers.js': toSection(WORKERS),
    'server.js': toSection(server),
    'network.js': NETWORK,
    'services.js': SERVICES,
    ...extra,
  };
  for (const name of Object.keys(sections)) {
    await fsp.writeFile(path.join(configDir, name), sections[name]);
  }
  const app = {
    'lib/svc/start.js': START,
    ...files,
  };
  for (const name of Object.keys(app)) {
    const file = path.join(dir, name);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await fsp.writeFile(file, app[name]);
  }
  return { dir, port };
};

const startApp = async (dir) => {
  const env = { ...process.env, MODE: 'prod', NODE_TEST_CONTEXT: undefined };
  const stdio = ['ignore', 'pipe', 'pipe'];
  if (WIN) stdio.push('ipc');
  const child = spawn(process.execPath, [IMPRESS], { cwd: dir, env, stdio });
  const state = { output: '', exit: null };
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
  const limit = Date.now() + RUN_LIMIT_MS;
  while (!state.output.includes('App started')) {
    if (state.exit !== null || Date.now() > limit) {
      throw new Error(`App did not start\n${state.output}`);
    }
    await sleep(50);
  }
  return { child, state };
};

const call = (port, method, args = {}) =>
  new Promise((resolve, reject) => {
    const body = JSON.stringify(args);
    const headers = { 'Content-Type': 'application/json' };
    const options = {
      hostname: '127.0.0.1',
      port,
      path: `/api/${method}`,
      method: 'POST',
      headers,
      timeout: 10000,
    };
    const req = http.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, text });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('call timeout')));
    req.end(body);
  });

const result = async (port, method, args) => {
  const reply = await call(port, method, args);
  const parsed = JSON.parse(reply.text);
  return { status: reply.status, result: parsed.result };
};

const untilState = async (port, check) => {
  const limit = Date.now() + 3000;
  while (Date.now() < limit) {
    const state = (await result(port, 'svc/state')).result;
    if (check(state)) return state;
    await sleep(25);
  }
  throw new Error('Timed out waiting for service state');
};

const withApp = async (check, extra, groups = null, files = {}) => {
  const { dir, port } = await writeApp(extra, groups, files);
  let app = null;
  try {
    app = await startApp(dir);
    await check(port, app);
  } finally {
    if (app && app.state.exit === null) {
      requestStop(app.child);
      const timer = setTimeout(() => app.child.kill('SIGKILL'), 8000);
      await app.state.exited;
      clearTimeout(timer);
    }
    await fsp.rm(dir, { recursive: true, force: true });
  }
};

module.exports = {
  sleep,
  reservePort,
  requestStop,
  call,
  result,
  untilState,
  withApp,
};
