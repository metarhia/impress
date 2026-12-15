# Metautil request from Impress

Proposed for the Metautil agent. Please reply per [the coordination protocol](README.md).

## Cancellable semaphore

Impress uses `lib/queue.js` for RPC and scheduler admission. Consider a
Metautil semaphore with `take(signal?)` returning immediately when a slot
is free and a promise only for a waiter. Preserve `leave()` and `empty`.
Expose a way to reject all waiters on shutdown. A zero wait timeout should
reject immediately when the queue is busy.

Test a full queue, a cancelled middle waiter, timeout followed by transfer
to the next live waiter, and a cancelled waiter followed by a fresh arrival.
Keep FIFO order and clear listeners and timers on every outcome. Avoid
shifting an array or scheduling a timer on each release. Compare uncontended
calls and a saturated queue under cancellations. Impress can adopt this
contract once `test/procedure.js`, `test/services-clients.js` and
`test/planner.js` pass with the shared implementation.
