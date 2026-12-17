'use strict';

const { once } = require('node:events');
const { test } = require('node:test');

const { peer } = require('./link.js');

const ERR_TEST = 'Application tests failed';

const terminate = (code) => {
  const sent = peer.call('thread', 'terminate', { code });
  return sent.catch(() => undefined);
};

// Tests may replace methods of the console, the lines of the run use
// those of its start, as the reporter does. A result counts once the
// reporter has it: the reporter emits reported for each top-level test.
const runTests = async (application) => {
  const { test: results, tests, config, console } = application;
  const debug = console.debug.bind(console);
  const error = console.error.bind(console);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    error('🔴 Test execution timed out');
    terminate(1);
  }, config.lifecycle.test);
  await once(application, 'ready');
  const cases = tests.map((item) => test(item.name, item.run));
  await application.parallel(cases, ERR_TEST);
  while (results.reported < cases.length) await once(application, 'reported');
  clearTimeout(timer);
  if (timedOut) return;
  const { passed, failed } = results;
  const msg = `Passed ${passed}, Failed: ${failed}`;
  if (failed > 0) error(`🔴 ${msg}`);
  else debug(`🟢 ${msg}`);
  terminate(failed === 0 ? 0 : 1);
};

module.exports = { runTests };
