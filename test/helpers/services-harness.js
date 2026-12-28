'use strict';

const { Metacom } = require('metacom');
const app = require('./app.js');
const { readFixture, toSection } = require('./section.js');
const { reservePort, httpGroup, request, until } = app;

const START = readFixture('services/start.js');
const NETWORK = readFixture('services/config-network.js');
const SERVICES = readFixture('services/config-services.js');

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

// files: by their path in the app, lib/svc/start.js is the default
const withApp = async (check, files = {}, groups = httpGroup) => {
  const port = await reservePort();
  const dir = await app.writeApp({
    'config/server.js': toSection(groups(port)),
    'config/network.js': NETWORK,
    'config/services.js': SERVICES,
    'lib/svc/start.js': START,
    ...files,
  });
  await app.useApp(dir, (running) => check(port, running));
};

const connect = async (port, ...units) => {
  const metacom = await Metacom.connect(`ws://127.0.0.1:${port}/api`);
  if (units.length > 0) await metacom.load(...units);
  return metacom;
};

const withClient = async (connecting, check) => {
  const metacom = await connecting;
  try {
    await check(metacom);
  } finally {
    metacom.close();
  }
};

module.exports = { call, result, untilState, withApp, connect, withClient };
