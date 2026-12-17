'use strict';

const { delay } = require('metautil');
const app = require('./app.js');
const { readFixture, toSection } = require('./section.js');
const { reservePort, requestStop, request, until } = app;

const START = readFixture('services/start.js');
const NETWORK = readFixture('services/config-network.js');
const SERVICES = readFixture('services/config-services.js');

const singleGroup = (port) => ({
  api: { host: '127.0.0.1', ports: [port], protocols: ['http/1.1'] },
});

const call = (port, method, args = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  const options = { path: `/api/${method}`, method: 'POST', headers };
  return request(port, options, JSON.stringify(args));
};

const result = async (port, method, args) => {
  const reply = await call(port, method, args);
  const parsed = JSON.parse(reply.text);
  return { status: reply.status, result: parsed.result };
};

const untilState = async (port, check) => {
  const probe = async () => {
    const state = (await result(port, 'svc/state')).result;
    return check(state) ? state : null;
  };
  const state = await until(probe, 3000, 25);
  if (!state) throw new Error('Timed out waiting for service state');
  return state;
};

// extra: files of config/, files: any other files by their path in the app,
// lib/svc/start.js is the default
const withApp = async (check, extra = {}, groups = singleGroup, files = {}) => {
  const port = await reservePort();
  const config = {};
  for (const name of Object.keys(extra)) config[`config/${name}`] = extra[name];
  const dir = await app.writeApp({
    'config/server.js': toSection((groups ?? singleGroup)(port)),
    'config/network.js': NETWORK,
    'config/services.js': SERVICES,
    'lib/svc/start.js': START,
    ...config,
    ...files,
  });
  const running = app.spawnApp(dir);
  try {
    await app.started(running);
    await check(port, running);
  } finally {
    await app.stopApp(running);
    await app.removeApp(dir);
  }
};

const withClient = async (connecting, check) => {
  const metacom = await connecting;
  try {
    await check(metacom);
  } finally {
    metacom.close();
  }
};

module.exports = {
  sleep: delay,
  reservePort,
  requestStop,
  call,
  result,
  untilState,
  withApp,
  withClient,
};
