# Metacom integration in Impress

[Metacom #573](https://github.com/metarhia/metacom/pull/573) provides the
server lifecycle used by Impress. Upgrade the client and server together.

## Prepare a server behind a listener

Impress validates the protection settings, snapshots the options and calls
`await server.prepare()` before binding the listener. Metacom owns key
validation. The server and listener share one preparation, so an identity
factory runs once at startup and again for each handshake. A custom signer
only receives handshake transcripts.

## Expose host discovery

Impress resolves explicit methods first and supplies its own `Procedure`
for `system/introspect`. This gives discovery the same queue, deadline and
shutdown behavior as other API calls. The procedure reads the existing API
and service registries. Use the RPC envelope at `POST /api` to preserve
the array of requested units.

## Finish sending a reply before shutdown

After stopping admission and settling handlers, Impress calls
`server.drain(remainingMs)` before closing the listener. The remaining time
comes from `lifecycle.stop`. Metacom waits for local writes, including
encrypted replies. A disconnected caller releases the wait. On timeout
or transport failure, Impress logs the problem and continues cleanup.
