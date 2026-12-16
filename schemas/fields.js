'use strict';

const flag = { type: 'boolean', nullable: false };
const name = (key) => /^[^./]+$/.test(key) || `invalid name "${key}"`;
const duration = { type: 'integer', min: 0, max: 2147483647, nullable: false };
const positive = { ...duration, min: 1 };
const queue = {
  schema: { concurrency: positive, size: duration, timeout: duration },
  nullable: false,
};
const timeouts = {
  schema: { bind: duration, request: duration },
  nullable: false,
};

module.exports = { flag, name, duration, positive, queue, timeouts };
