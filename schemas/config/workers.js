'use strict';

const { record, duration } = require('../fields.js');

module.exports = record({ pool: duration, wait: duration, timeout: duration });
