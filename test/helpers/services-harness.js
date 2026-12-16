'use strict';

const { request } = require('./app.js');

const call = (port, method, args = {}) => {
  const headers = { 'Content-Type': 'application/json' };
  const options = { path: `/api/${method}`, method: 'POST', headers };
  return request(port, options, JSON.stringify(args));
};

module.exports = { call };
