'use strict';

const { inspect } = require('node:util');
const application = require('./application.js');

// Tests share the console with the application and may replace its
// methods, while the report of an earlier test is still on its way
const { console } = application;
const debug = console.debug.bind(console);
const error = console.error.bind(console);

// The thrown value of any realm with its stack and causes. A parent
// fails with the number of failed subtests as text.
const describe = (failure) => {
  const thrown = failure?.code === 'ERR_TEST_FAILURE' ? failure.cause : failure;
  return typeof thrown === 'string' ? thrown : inspect(thrown);
};

const reporter = async function* (source) {
  const names = [];
  for await (const event of source) {
    const { type, data } = event;
    if (type === 'test:start') {
      names.length = data.nesting;
      names.push(data.name);
    } else if (type === 'test:pass' || type === 'test:fail') {
      const path = [...names.slice(0, data.nesting), data.name].join(' > ');
      const duration = data.details['duration_ms'] ?? 0;
      if (type === 'test:pass') {
        application.test.passed++;
        debug(`✅ Passed: ${path} (${duration}ms)`);
      } else {
        application.test.failed++;
        const text = describe(data.details.error);
        error(`❌ Failed: ${path} (${duration}ms)\n${text}`);
      }
      if (data.nesting === 0) {
        application.test.reported++;
        application.emit('reported');
      }
    }
    yield '';
  }
};

module.exports = reporter;
