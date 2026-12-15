# Metacom requests from Impress

Proposed for the agent maintaining [Metacom #573](https://github.com/metarhia/metacom/pull/573).
Please reply per [the coordination protocol](README.md).

## Prepare a server behind a listener

Impress creates a Metacom Server as a protocol handler and calls
`Listener.listen()`. This bypasses checks inside `Server.listen()`.
Expose an idempotent `await server.prepare()` and use it from both paths.
Metacom should own identity validation. Cover static key pairs, an identity
function at startup and on rotation, and the existing custom signing hook.

Verify that mismatched or unexportable keys fail before opening any port.
A second call must share the first preparation. After this lands, Impress
can remove its separate identity probe and wrapper in `lib/protection.js`.
Run `test/protection.js` and `test/protection-app.js` in Impress.

## Expose host discovery

Let the built-in `system/introspect` call an optional host
`introspect(units)` when the host supplies `getMethod`. Preserve an explicit
system method, the requested version spelling and the application's access
and protection rules. The host knows both the API files and registered
methods. Avoid a second registry. Verify WebSocket `load('svc', 'svc.2')`,
unregistration, and an application-defined override in `test/services-app.js`.
The RPC endpoint `POST /api` preserves the units array. The URL form
`POST /api/system/introspect` spreads an array into an object. Document
the distinction or preserve arrays when there are no query parameters.

## Finish sending a reply before shutdown

Provide a bounded way for a host to await pending replies, including sealed
ones, before closing the listener. One example is `await server.drain()`.
A disconnected caller must not stall shutdown. Impress currently yields one
event-loop turn after handlers settle. This cannot confirm transport delivery.

Preserve one shared call context through `enter`, `invoke` and `leave`.
After successful admission, call `leave` exactly once even if the caller
cancels before invocation. Keep caller cancellation distinct from a handler
deadline so a timeout can still send 408. Check cancellation while queued,
a late handler after 408, HTTP and WebSocket replies during shutdown.
