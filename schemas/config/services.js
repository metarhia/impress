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

// Zero switches the default limit of a client off
const section = { ...limits, 'client?': duration };

module.exports = { ...section, 'grace?': duration, 'units?': units };
