'use strict';

// A second reporter that holds the events of the run back for a second.
// The stream of events waits for the slowest reporter, so the reporter of
// Impress gets the results late.
module.exports = async function* slow(source) {
  let held = false;
  for await (const event of source) {
    if (!held && event.type === 'test:start') {
      held = true;
      await new Promise((resolve) => {
        setTimeout(resolve, 1000);
      });
    }
    yield '';
  }
};
