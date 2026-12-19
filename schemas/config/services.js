'use strict';

const { name, duration, positive, queue } = require('../fields.js');

const limits = { 'timeout?': duration, 'client?': positive, 'queue?': queue };
const methods = { type: 'object', key: name, value: limits, nullable: false };
const units = {
  type: 'object',
  key: name,
  value: { ...limits, 'methods?': methods },
  nullable: false,
};

module.exports = { ...limits, 'grace?': duration, 'units?': units };
