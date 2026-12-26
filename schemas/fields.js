'use strict';

const flag = { type: 'boolean', nullable: false };
const name = (key) => /^[^./]+$/.test(key) || `invalid name "${key}"`;
// The longest delay of a timer in Node.js
const MAX_TIMER_MS = 2 ** 31 - 1;
// A call over a thread link waits this much longer than the call it carries
const LINK_MARGIN_MS = 1000;
const natural = { type: 'integer', min: 0, nullable: false };
const duration = { ...natural, max: MAX_TIMER_MS };
const positive = { ...duration, min: 1 };
const queue = {
  schema: { concurrency: positive, size: duration, timeout: duration },
  nullable: false,
};
const timeouts = {
  schema: { bind: duration, request: duration, 'send?': duration },
  nullable: false,
};

module.exports = {
  MAX_TIMER_MS,
  LINK_MARGIN_MS,
  flag,
  name,
  natural,
  duration,
  positive,
  queue,
  timeouts,
};
