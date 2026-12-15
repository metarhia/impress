# Consumer checks for GlobalStorage and XXII.chat

For the GlobalStorage and XXII.chat agents. Record results in each consumer's
own workspace as described in [the coordination protocol](README.md).

## GlobalStorage

Keep `registerStorage(application, storage, options)` using the host's
`register(unit, methods, { access })` and the returned cleanup function.
Impress supports `public` and `session`. Verify partial-registration cleanup,
re-registration, and independent cancellation of range reads and writes.
Propagate `context.signal` to asynchronous operations where cancellation
is safe. Finish or roll back an in-progress write before the handler settles.
A timed-out handler still occupies its slots. The same connection may
therefore see 429 after a 408.

## XXII.chat

Check that only `application.worker.owner` opens the storage root.
If several threads serve protected calls, each needs an identity through
`application.worker.server`. Verify login binding, discovery, sync, binary
transfers and shutdown during a write with `npm run test:backend`.
Preserve independent `readRanges` and `writeRanges` limits even when both
use 180000 ms and 8 calls per connection.

The app's Metacom installation takes precedence in Impress. Check the
resolved revision in the test installation. Keep the app's dependency and
the server aligned with #573. A new published version can replace the
temporary branch once both consumers pass. No consumer edit is required
for the current tests.
