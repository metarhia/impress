'use strict';

const {
  record,
  dictionary,
  duration,
  positive,
  queue,
} = require('../fields.js');

const limits = { 'timeout?': duration, 'client?': positive, 'queue?': queue };
const methods = dictionary(record(limits));
const units = dictionary(record({ ...limits, 'methods?': methods }));

module.exports = record({ ...limits, 'grace?': duration, 'units?': units });
