<div align="center">

[![impress logo](https://raw.githubusercontent.com/metarhia/Metarhia/master/Logos/impress-header.png)](https://github.com/metarhia/impress)
[![ci Status](https://github.com/metarhia/impress/workflows/Testing%20CI/badge.svg)](https://github.com/metarhia/impress/actions?query=workflow%3A%22Testing+CI%22+branch%3Amaster)
[![snyk](https://snyk.io/test/github/metarhia/impress/badge.svg)](https://snyk.io/test/github/metarhia/impress)
[![npm downloads/month](https://img.shields.io/npm/dm/impress.svg)](https://www.npmjs.com/package/impress)
[![npm downloads](https://img.shields.io/npm/dt/impress.svg)](https://www.npmjs.com/package/impress)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/metarhia/impress/blob/master/LICENSE)

</div>

Impress is a Node.js application server for stateful services. It loads
application code in worker threads, exposes methods through Metacom over
HTTP and WebSocket, and validates API data and configuration with MetaSchema.

## Quick start

Use Node.js 22 or later. Use the same Metacom on the server and the client
and rebuild any bundled clients after an update. Impress loads the
application's copy first.

Until their next releases Impress takes Metacom, MetaSchema and Metautil from
GitHub. The published MetaSchema 2.2.2 lacks strict records, dictionary keys
and bounded integers. `package-lock.json` holds the tested revisions.
All packages here share one Metautil 6 through `overrides` of
`package.json`. An application needs the same dependency and `overrides` in
its own `package.json`, since npm reads them only there. When the application
has a Metautil or Metacom of its own beside that of Impress, the server works
with both and logs a warning at the start. It names the package, both versions
and their places.
In a checkout run `npm ci --allow-git=root` with npm 12, followed by
`npm test`.

In an Impress project, put this method in `application/api/math/add.js`.

```js
({
  access: 'public',
  parameters: { a: 'number', b: 'number' },
  returns: 'number',
  method: async ({ a, b }) => a + b,
});
```

Start the application with `node server.js`. With the server group below,
a Node.js client can discover and call the method directly.

```js
const { Metacom } = require('metacom');

const main = async () => {
  const client = await Metacom.connect('ws://127.0.0.1:8000/api');
  try {
    await client.load('math');
    console.log(await client.api.math.add({ a: 2, b: 3 })); // 5
  } finally {
    client.close();
  }
};

main().catch(console.error);
```

Use API files for methods with declarative parameters and return values.
Use [registered services](#services) to expose an existing library or a
handler that closes over state created at startup.

The directory `api/math` is version 1 and `api/math.2` is version 2.
Unversioned calls, discovery and the internal methods of `api.math` use
the highest version that has methods. Removing its last method brings
back the previous version. When files return, the first method makes that
version available again.

A call without arguments, or with `null` for them, counts as one with an empty
object, for API files, registered services and the guard alike.

## Broken files

Files in `schemas`, `lib`, `db`, `bus` and `domain` are code that the whole
application shares. One of them can install the guard or open the storage,
so a file that fails to load there stops the start with code 1 before any
start hook runs. So does a `start` hook that is not an async function or
that fails. Impress still loads the other files first and reports every
broken one. If the initial scan and the file watcher read the same file
before the hooks run, only its last installed version starts. An application
without a guard starts as usual.

A broken file in `api` only makes its own methods unavailable. They answer
404, and an unversioned call does not fall back to an older version of the
unit while the file is broken. Files that can not be read in `static` and
`resources` are logged and skipped.

While the server runs, a changed file replaces the previous one only when
it has loaded. If it is broken, Impress logs the error and the last valid
version stays. A new version of an API file takes its old methods away in
the same step, including those it no longer has. Start hooks do not run
again after a change. A module in `lib`, `db` or `domain` can have
`start` and `stop` methods at any depth. A directory can also supply
`start.js` and `stop.js`. When a module starts, its paired stop method
stays with that instance across reloads. Impress runs it once on shutdown
or when the module stays removed for `lifecycle.watch`. Shutdown waits for
any stop hooks already running after a removal, within `lifecycle.stop`.
In `bus`, files named `start.js` and `stop.js` describe remote methods only.

Schemas are the files of the directory `schemas` itself. A directory in it is
ignored, at the start and when it changes.

## Errors

A method reports an expected failure by returning an error or a
`DomainError`, or by throwing an `Error` with a numeric code. The client
gets its message and code. Any other exception thrown by a method, its
`validate` or a registered service is answered with code 500 and the text
`Internal Server Error`. Its message and stack go to the server log. That
includes exceptions with a code of their own that are not made with the
`Error` of the application (the one of Metautil), such as a `DOMException`, a
timeout of `node:dns`, an error of a database driver, or one that
`application.invoke` or another server has answered. Catch such an error and
return or throw your own to tell the client about it. Only a job that runs out
of `workers.timeout` is answered as a timeout without that, like a method.

When a method or a job runs out of time, the client gets an error with the code
`408`. Over HTTP the status of the reply is 504 and only the body has the code
`408`, since that status would let a browser send the request again by itself.
The work can still go on after this answer. For work that must not be done
twice, take a key from the client and keep it with the result.

```js
({
  access: 'public',
  method: async ({ id }) => {
    const account = await domain.accounts.find(id);
    if (!account) return new Error('No such account', { code: 404 });
    if (account.locked) throw new Error('Account is locked', { code: 403 });
    return account.profile;
  },
});
```

Arguments that do not match `parameters` are answered with code 400 and
the first ten mismatches. A result that does not match `returns` is a fault
of the server and is answered 500. A timeout keeps the code 408 and its message,
and a call refused for missing protection keeps `EPROTECTION`.

Impress writes the message of an error to the log on one line of at most 1000
characters, followed by the frames of its stack and by its causes. Line breaks
and other control characters, which a client can send in its arguments, are
escaped as `\u{a}`, also in URLs and in the names of fields that did not match.
The answer to the client keeps these names as they are. Errors of loading a file
of the application keep the lines of source that they show. What the application
itself writes with `console` stays as it is.

## Configuration

Put application settings in `application/config`. The required sections are
`log.js`, `network.js`, `lifecycle.js`, `scheduler.js`, `workers.js` and
`sessions.js`. See [sample settings](test/config). MetaSchema checks
each section before workers start. Omit optional fields or set them to
`undefined`. An explicit `null` or an unknown field fails validation with
its full path, such as `services.units.chat.methods.send.timeout`. Impress
also checks port ownership, available protocols and limits shared between
sections.

For an HTTP and WebSocket server, add `application/config/server.js`.

```js
({
  api: { host: '127.0.0.1', ports: [8000], protocols: ['http/1.1'] },
});
```

Each key names a group. Each `ports` entry creates one thread. Use
`[8000, 8001]` for two threads or `[[8000, 8001]]` for a single thread
listening on both ports. Metacom handles `http/1.1` and `h2`. Dependencies
advertise other protocols through `metarhia.protocols` in their package
manifests. A group can override the network defaults, balance another
group or redirect to HTTPS. A redirect leads to the first port of the first
group with `tls`, or to 443 without one. Balance and redirect groups listen
like the others, so `tls` and `domains` apply to them too. They take only
`http/1.1` and `h2`, another protocol stops the start. They redirect to
the host that the request names, so list your `domains` when a shared cache
stands in front of them. Another host is then answered 421, and one that is
not a name or an address 400.
`timeouts.request` of the group limits the execution of its methods. A
method that runs out of time is answered with the code 408.

Impress reads `key.pem` and `cert.pem` from each folder under `cert`.
It handles changes in order within each folder. If either file is removed,
Impress stops serving that certificate. If the files do not match during
renewal, Impress keeps serving the previous certificate.

Behind an HTTP proxy such as nginx, list its addresses in `trustedProxies`
of the group, so that `context.client.source` is the visitor's address
taken from `X-Forwarded-For` instead of the proxy's:

```js
({
  api: {
    host: '127.0.0.1',
    ports: [8000],
    protocols: ['http/1.1'],
    trustedProxies: ['127.0.0.1', '10.0.0.0/8'],
  },
});
```

Entries are IPv4 or IPv6 addresses or subnets in CIDR notation, without
ports. A wrong entry stops the start with its path, such as
`server.api.trustedProxies[1]`. The list is empty by default and the
header is then ignored. Metacom applies it to HTTP requests and WebSocket
connections and reads the header only from a listed address. The static
file log uses the same visitor address supplied by Metacom. See
"Behind an HTTP proxy" in Metacom for the rules.

A group can also limit what a client sends. Absent fields leave the defaults
of Metacom:

- `maxBodySize`: bytes of an HTTP body, 4 MiB by default, a longer one is
  answered 413, and `maxInitialBodySize` the same for a request without the
  cookie of a session that Metacom keeps in the memory of the process, 256 KiB.
  An application whose clients send more over HTTP before that raises it.
- `maxMessageSize`: bytes of any WebSocket message, 16 MiB by default.
- `maxTextSize`: bytes of a WebSocket text message, 4 MiB by default, and
  `maxInitialTextSize` the same before the client has a session, 256 KiB.
- `maxInitialBinarySize`: bytes of a binary WebSocket message before the
  client has a session, 1 MiB by default.
- `maxInitialUnclaimedBytes`: bytes of uploads that no method has taken yet from
  a client without a session, 4 MiB by default.
- `messageTimeout`: milliseconds in which a WebSocket message that has begun,
  in one frame or in many, ends or brings 64 KiB more, 30000 by default.
  Events and replies, those over HTTP too, that wait for a slow client have to
  move by 1 MiB, or all of them, in each 16 of these times.
- `maxCalls`: calls in flight of one connection, one more is answered 429.
  `client` of `services.js` counts those of a visitor over all connections.
- `maxMalformedPackets`: packets that break the protocol, the next one closes
  the connection.
- `maxConcurrentStreams`: requests of one HTTP/2 connection without a whole
  reply, 100 by default. The client is told the number and lets the next ones
  wait. It holds for balance and redirect groups too.
- `maxConnections`: open TCP connections of one thread of the group on all its
  ports, whatever their protocol. One more is closed at once. There is no limit
  by default. It does not tell visitors apart, so leave a limit for each address
  to the proxy in front, such as `limit_conn` of nginx.

Past a limit of a WebSocket message the connection is closed. A connection
without any traffic is pinged and closed when it does not answer, one that
still sends or takes data is not.

`maxPipelined` of the group is a limit of Impress itself: how many requests
for static files one HTTP/1 connection may have without a whole reply, 16 by
default and at least 2. One more closes the connection. Browsers and proxies
send the next request after the reply, only a client that sends several ahead
can meet it.

`timeouts.send` of the group, or of `network.js` for all groups, ends an
HTTP/1 connection or an HTTP/2 stream that takes nothing of its replies with
static files for so many milliseconds, at the latest after the double. It is
30000 by default, and 0 switches it off. A slow reader that goes on is not
ended. A browser asks for the rest of a download that was paused for longer
with a range. A method called ahead on the same HTTP/1 connection as a file
has to answer within this time too.

`cors.origin` names the origin whose pages may read HTTP replies. When it is
set and not `'*'`, only pages of that origin may open a WebSocket too. Pages
that Impress serves itself are then refused with 403, unless `cors.origin` is
their own origin. Pages of any site can still call methods over HTTP, without
seeing the reply. List in `origins` every origin that may do either, the own
one included. Others are answered 403:

```js
({
  api: {
    ports: [8000],
    protocols: ['http/1.1'],
    cors: { origin: 'https://chat.example.com' },
    origins: ['https://chat.example.com', 'https://example.com'],
  },
});
```

An origin has a scheme, a host and a port if it is not the default one, but
no path and no `*`. Its scheme is that of the page, `https` and not `wss`,
or the own one of an installed application. It holds visible ASCII characters
only, as a browser sends it. Another entry stops the start, and so does
another `cors.origin`, which is `'*'` or one origin in lower case. `['*']`
accepts every page. Only it, or no restriction at all, admits a sandboxed
frame, whose origin is `null`, and a page opened from a local file, which has
no origin that can be listed. A client that sends no `Origin`, as programs
other than browsers do, is accepted.

The limits of a client and of connections and the check of origins need a
Metacom that knows them. An older one ignores them and has other defaults.

The built-in provider in `api.auth.provider` makes tokens of `length` from
`characters` in `sessions.js`, the last four being a checksum with `secret`.
The start stops unless `length` is at least 36, there are at least 16
different `characters` and `secret` is not empty. Sessions stay in memory
and expire when unused for `expire` milliseconds from `sessions.js`. Each call
made in a session counts as its use. After that a `session` method returns
403 on an open connection too, while public methods can start a new session.
Zero keeps sessions until they are deleted. Deleting a session signs it out
on every open connection that uses it. A call that waits in a queue checks
its session again before it runs, and answers 403 if the session has ended
or the connection has started another one.

Set `owner: true` on one application group with a single thread if it should
own a storage root. Guard storage startup with `application.worker.owner`.
Calls to a service registered only there return 404 on other threads.
Impress waits for the old owner to exit before starting a replacement.
The application must route requests to that thread and ensure that no other
process opens the same directory.

Optional `cache.js` controls the static file cache. `maxFileSize` limits the
size of a single cached file. Larger files in `static` are read from the disk
for each request. Files in `resources` are always loaded whole, since
application code reads them from memory. The static reader has no aggregate
memory cap. Static files answer one byte range whether cached or not. A
request for several ranges gets the whole file. They answer `GET` and
`HEAD`, any other method gets 405. Request paths are decoded once, and a
broken encoding is answered with 400. Links in `static` work as long as they
lead to a file inside of `static`, which may be a link itself. Others are
logged and answered with 404. Links in `resources` can lead anywhere, since
only the application reads them.

A file of `static` whose extension Impress does not know goes out as
`application/octet-stream`, and every reply has
`X-Content-Type-Options: nosniff`. Files and directories with a name that
begins with a dot are not served and answered with 404. The exceptions are
the directory `.well-known` and the pages that Impress answers with:
`.virtual.html` for the paths of a directory without a file, and pages of a
status, such as `.404.html`, of the nearest directory above the path that
has one. These are served by their own name too. A link shows what it leads to
inside of `static`, names that begin with a dot included.

## Services

For example, `application/lib/counter/start.js` can expose a counter local to
one server thread.

```js
async () => {
  if (!application.worker.server) return;
  let count = 0;
  application.register('counter', {
    next: async () => ++count,
    current: async () => count,
  });
};
```

`application.register(unit, methods, options)` exposes the listed functions
as `method(args, context)`. Supply an object with at least one method.
Unit and method names must be nonempty and exclude `.` and `/`. Registration
requires a thread serving the application and ends when shutdown starts.

Impress reads the handlers and options once and validates the entire group
before installing it. If registration fails, the previous methods remain
available. The returned function removes only registrations that still
belong to this call. A later replacement survives.

Registered methods take priority over API files of the same name. Removing
a registration reveals the file again. The built-in `system/introspect`
combines both sources for `client.load('unit', 'unit.2')`. An explicit
`system/introspect` method can override discovery. One call describes up to
64 names of units and answers 400 to a longer list, also when a method of
the application calls `application.introspect`. Names that differ only after
the version are described once.

Registered methods default to `access: 'public'`. Choose `access: 'session'`
to require an application session. API files default to session access.
The independent `protect: true` option requires a sealed network call.
See [protection of connections](#protection-of-connections).

### Limits and shutdown

Optional `application/config/services.js` sets limits for registered
services. Its `client` limits API files too, is 256 without a setting or
without the file, and `0` switches it off. Durations are in milliseconds.

```js
({
  timeout: 5000,
  grace: 2500,
  queue: { concurrency: 100, size: 1000, timeout: 3000 },
  client: 256,
  units: {
    globalstorage: {
      client: 32,
      methods: {
        readRanges: {
          timeout: 0,
          client: 8,
          queue: { concurrency: 16, size: 64, timeout: 3000 },
        },
      },
    },
  },
});
```

1. Each configured `client` limit counts queued and running calls of one
   visitor. All three scopes apply together. Exceeding any limit returns
   429 before admission. The section's `client` also covers API files and
   discovery. By default Impress counts calls by IPv4 address or IPv6
   `/64` network, using `context.client.source` (see `trustedProxies`).
   Visitors behind a proxy that is not listed there share one count.
   IPv4-mapped IPv6 addresses share the count of the IPv4 address.
   The application can name another key, such as a signed-in account.

   ```js
   application.setLimitKey((context) => accounts.get(context.client));
   ```

   The function runs before admission for every call that a limit covers.
   Impress uses a non-empty string as given. Return `undefined` or `''` for
   the default. Keys and addresses share one space, so prefix account IDs
   if they can look like an address or subnet. An exception in the function
   refuses the call with 503 and the status text, and its stack goes to the
   server log.

   An application can also decide whether a call may run at all, such as
   by the state of the account, in one place for every method:

   ```js
   application.setGuard(async (context, { unit }) => {
     if (unit === 'auth') return null;
     const blocked = await isBlocked(context);
     return blocked ? new Error('Account is blocked', { code: 403 }) : null;
   });
   ```

   The guard runs for every call of a client: API files, plugins,
   registered services and the built-in `system/introspect`. It runs after
   admission and within the timeout, before the arguments are checked and
   before `validate`. `unit` has no version. Returning nothing lets the call
   run. A returned error is the answer with its text and code. A thrown one
   is answered like a thrown error of a method. Calls between threads, from
   `application.invoke` or the scheduler, do not pass it. Only one guard can
   be set.

2. Acquire the method queue, then the unit queue, then the application
   queue. A busy method leaves shared capacity available to other methods.
   A unit queue replaces the section's default unit queue. A method queue
   adds a separate limit. `size` bounds waiting calls and `queue.timeout`
   bounds each wait. Zero means fail immediately if all slots are busy.
3. The execution timer starts after admission. The first defined timeout
   wins in this order — method, unit, services, `timeouts.request` of the
   server group, `network.timeouts.request`. An API file sets its own
   with `timeout`, and its own queue with `queue`. A value that no timer or
   queue can use makes the file broken.
   A service timeout of zero disables the timer and requires a configured
   queue at that scope or above it.
4. Cancellation, disconnect, timeout and shutdown reach `context.signal`.
   A queued cancellation immediately frees its place. A timeout aborts the
   signal with `ETIMEOUT` and answers with the code 408. Running handlers
   retain their queue slots and client counts until they settle. Pass the
   signal to cancellable operations and finish any pending cleanup before
   returning.

Shutdown rejects new and queued calls with 503. Active handlers get `grace`
milliseconds to finish, then receive an abort with code 503. The default
grace is half of `lifecycle.stop` rounded down and must be shorter than
that outer deadline. Impress waits for handlers before closing listeners,
connections, domain modules, storage and libraries. A handler that ignores
its signal can delay shutdown until the main process forces exit.

Before closing the listener, Impress gives Metacom half of the remaining time
in `lifecycle.stop` to seal pending replies and finish local writes, and then
half of what is left to close the connections. The rest is for the `stop`
hooks, storage and libraries, so a client that does not read its reply can not
keep them from running. If a wait expires, Impress logs a warning and
continues shutdown. The client can still disconnect before receiving a reply.
Check the stored result before retrying a write whose outcome is unknown.

## Protection of connections

Impress serves ordinary traffic over TLS or plain HTTP as configured. Selected
methods can additionally be sealed in an endpoint session that authenticates
the client by its own key, whatever terminates TLS in front of the
application. The mechanism is Metacom's (see its "Protection of a connection"
and "Sealed traffic" sections); Impress supplies the policy of the application
server from configuration and from start hooks. By default nothing is
selected, no session is offered and traffic is unchanged.

Optional `config/protection.js` sets the responder side of the session and the
selection:

```js
({
  session: 'auto', // 'off', 'auto' (default) or 'required'
  requireKey: true, // the client must present a key that trusted or verify accept
  names: ['wss://node.example.com'], // audiences answered, any when empty
  protect: ['globalstorage', 'chat/send'], // units or unit/method names
  timeout: 10000, // handshake ms, default 10000
});
```

Every field is optional; an unknown key, a `null`, a value of the wrong type,
a `protect` entry that is not `unit` or `unit/method` (`'*'` and versions are
not accepted) and a `timeout` outside 1 to 2147483647 fail start.
`session: 'required'` needs an `identity` and `requireKey` needs `trusted` or
`verify`, given as below; start fails without them.

Keys and callbacks are given by code, in a start hook:

```js
application.setProtection({
  identity: { publicKey, privateKey, credential },
  trusted: ['sha-256:5d41...'], // accepted client keys, optional
  verify: async (peer) => isKnownDevice(peer), // judges a client key, optional
});
```

- `identity` is the server key: `{ publicKey, privateKey }` or
  `{ publicKey, sign }` with an optional JSON `credential`, Ed25519 or ECDSA
  P-256, or a function that returns one. Without an identity the server
  answers a client's hello with `unsupported`, so protected methods can not be
  called over the network. `trusted` and `verify` judge client keys, as in
  Metacom.
- It works only in a start hook, before the application server exists. It
  throws when called again, once the server exists (for example from a
  `started` handler or a call), while the application shuts down, and on
  threads that have no application server, such as pool workers. Start hooks
  run on pool workers too, so a hook that runs on every thread guards the call
  with `application.worker.server`, which is `true` exactly on the threads
  that serve the application. Do not guard it with `application.worker.owner`:
  every application server thread builds its own Server and needs its own
  identity, and a thread without one answers a client's hello with
  `unsupported`, so its protected methods are unreachable. Storage
  registration stays behind `application.worker.owner`, but the identity must
  be available on every server thread, so it can not live only in the owner's
  storage.
- Metacom checks the key pair before the listener opens a port. A mismatched
  pair or a public key that cannot be exported fails startup. Metacom calls
  an identity factory once at startup and again for each handshake. A custom
  `sign` hook signs only real handshake transcripts. Metacom verifies each
  signature against the current public key.

A method is protected when `config/protection.js` lists its unit or
`unit/method`, or when it is registered with `protect`:

```js
application.register('unit', { method }, { access, protect: true });
```

`protect` must be a boolean, and `register` still rejects any other unknown
option. Config entries apply to API files and to registered methods of the
unit, and `protect: true` to the methods of that registration. The server
selection is their union, read live: an unregistered method is no longer
protected, nor exposed, and a newer registration of the name decides for
itself. The selection also covers the names of events, listed by unit or
`unit/event` in the config.

- A protected method never runs for an unsealed call over a network link: the
  caller gets `EPROTECTION` over WebSocket, and 403 with `EPROTECTION` over
  HTTP, which carries no session. A local link, which is not a network, runs
  it.
- The selection function is synchronous and Metacom asks it for every name,
  `system/introspect` included. Impress answers `false` for what is not
  selected, so introspection stays open unless `system` or
  `system/introspect` is listed. Introspection lists protected methods too.
- A sealed call runs with `context.sealed === true` and the session in
  `context.protection`, in API files and in registered methods alike;
  `application.server.protocol` stays `'http'` or `'https'`. Authorize by
  `context.protection.endpoint.peer` only calls with `context.sealed`:
  `peer` names the key that completed the handshake, and whoever terminates
  TLS or relays an unencrypted hop can write unsealed packets on the same
  connection.

```js
async ({ text }, context) => {
  const { peer } = context.protection.endpoint;
  if (!context.sealed || !peer) {
    throw new Error('Sealed calls by key only', { code: 403 });
  }
  return chat.post(peer.fingerprint, text);
};
```

### Binding application data to the session

A handler can derive bytes that only the two ends of the connection's endpoint
session can compute, to bind application data, such as a sign-in proof, to
that session. A proof signed over these bytes is useless in any other
session, even when a relay forwards it:

```js
async ({ challenge }, context) => {
  const label = 'chat.example/signin';
  const expected = await context.exportBinding(label, challenge);
  // context.client.exportBinding(label, challenge) is the same
  return verifyProof(expected);
};
```

- `context.exportBinding(label, context)` and
  `context.client.exportBinding(label, context)` are Metacom's, in API files
  and in registered methods alike: 32 bytes, equal to what the client gets
  from `metacom.exportBinding` with the same `label` and `context`. Metacom's
  "Binding application data to the session" gives the derivation and the
  limits: a `label` of 1 to 64 visible ASCII characters, a `context` of at
  most 1024 bytes. A `Uint8Array` created in an API file or a hook is
  accepted as `context`.
- It is not part of `context.protection`, which describes the session and
  never carries a secret. The session's secret stays inside Metacom, and
  Impress builds, logs and reports nothing that holds the bytes.
- It rejects with `EPROTECTION` without an established session: the server
  has `session: 'off'`, the client did not offer one or was refused, the
  session is pending, failed or ended, or the call came over HTTP, which
  carries none. The call itself need not be sealed, but the session must
  exist, and a client starts it with its first sealed call.
- An internal `application.invoke` context has no client and so no binding.
- Name labels after the application, such as `chat.example/signin`, so that
  bytes made for one purpose are never accepted for another. The `metacom/`
  prefix is reserved for Metacom and is refused.
- Treat the bytes as secret if you use them as a key.

## Scheduled tasks

`application.scheduler.add({ name, every, args, run })` stores a task in
`application/tasks` and calls the function named by `run` on a pool worker.
It returns the task id on success or an empty string if scheduling or
writing the file fails. Impress logs the error. At startup it logs a
damaged file by name, leaves it in place and loads the other tasks.

`every` follows `parseEvery` of Metautil and counts in UTC. A task with an
interval, such as `'30d'`, repeats. A task without one, such as `'10:30'`,
`'Thu 10:30'` or `'17th 10:00'`, runs once, at the next moment that
matches, and is then removed. The current minute counts as due. A task
whose moment has passed is refused, and one that passed while the server
was down is removed at start with a log entry. Stored tasks start when all
applications have started, and shutdown stops their timers.

If the queue is full, the wait times out or the pool has no worker for a
one-time task, Impress keeps the task due in its file and tries again
after one second. If shutdown interrupts the wait or a retry, the task
runs when the planner opens, even after its scheduled minute.
`application.scheduler.remove(id)` also cancels a task waiting for a
queue slot or a worker. It ignores an id that names no task. Ids are easy
to guess, so check that a task belongs to the client before removing it by
an id the client has sent. An interval task that gets no worker waits for
its next interval. Once Impress sends a job to a worker, a failure or
lost reply counts as a run.

## Threads

Every thread talks to the main thread over its own metacom link: a
`MetacomPeer` on a MessagePort, where packets travel as objects. The main
thread serves `thread` (start and test exit), `planner` (scheduler tasks),
`pool` (`application.invoke`, routed to a pool worker and released when the
call settles) and `provider` (`application.callProviders`); threads serve
`thread/stop`, with application code `pool/run` and `pool/idle`, and with a
protocol provider `provider/call`. A job that ignores its signal outlives its
reply, so it holds its worker until `pool/idle` tells that it has ended, or
the worker has been replaced. A `thread/ready` event tells threads that all
of them started, and application code gets it as the `ready` event of
`application`. A thread started again after a failure gets it once it has
started.

A worker runs any number of shared jobs at once, or one job with
`exclusive: true` alone. An exclusive job claims the worker with the fewest
jobs, which takes no new ones from then on, and starts when those have
ended. `workers.wait` limits this wait too. A job that waits for the result
of an exclusive job occupies its own worker, so it needs a second one.

If the pool cannot supply a worker in time, `application.invoke` rejects
with `ENOTHREAD`. A job of `application.invoke` or of the scheduler is
called as `handler(args, context)`. Its name, such as `lib.reports.daily`,
leads through own properties to a function in `lib`, `domain`, `db`, `bus` or
`api`, and `args` is an object. `context.signal` aborts with `ETIMEOUT`
after `workers.timeout` and with code 503 when shutdown has given it the `grace`
of `services.js`. Shutdown refuses new jobs and waits for running ones like
for method calls. A module's `stop` hook can return a plain value or a
promise. If it throws or the promise rejects, Impress logs the error and
continues with the other hooks, storage and the logger. The same goes for
a listener or a protocol provider that fails to close.

The first application's `lifecycle.start` limits the time for all
applications in `.applications` to start. A timeout or a thread failure
before its application is ready ends startup with code 1. The threads that
run by then stop as after a signal: their `stop` hooks run and
`lifecycle.stop` limits the time. Once its own application is ready, a
thread that ends is started again with a line in the log, whatever its exit
code and even while other applications are starting. So `process.exit()` in the
code of an application replaces its thread and does not stop the server. If the
thread ran for less than a second, Impress waits one second before restarting
it. Shutdown cancels pending restarts. An application without a server
group or pool workers logs that no threads are configured.

A thread that only redirects or runs a protocol provider loads the packages of
Metarhia and none of the other dependencies of the application. A provider loads
its own.

### Calls to protocol providers

A protocol provider, such as a TURN server, runs in the threads of the groups
that list its protocol. Any thread with application code can call a method of
its handler, the object that `start` of the provider has returned:

```js
await application.callProviders({
  name: 'metaice', // the package, a dependency with `metarhia.protocols`
  method: 'revoke',
  args: revocations,
});
```

- The method gets `args` as its only argument in every thread that runs the
  provider. The call resolves when all of them have run it, a promise that it
  returns included. What it returns is dropped.
- The main thread keeps the last `args` for each application, provider and
  method, and a thread that starts or restarts gets them before it opens its
  ports. So always pass the whole state, such as the full list, and not only
  what has changed. Nothing is kept after the application has stopped, and the
  application gives the state again after a start.
- A call goes to all threads at once, so a slow or blocked thread does not delay
  the others. Each thread runs the calls to one provider one after another, in
  the order in which they reached the main thread, and an older value never ends
  up over a newer one, also when the method is asynchronous.
- `args` are data that `v8.serialize` takes, at most 32 MiB of it. A list of
  100000 entries with a name of 64 characters and a time has 9 MB.
- It rejects with the code `EPROVIDER` when `package.json` lists no such
  provider, when its handler has no own function of this name, when `args` are
  too large and when a handler throws, with its message. `connection`,
  `datagram` and `stop` can not be called.
- A value that a thread has refused is not kept. The other threads that took it
  hold it until the next call, and a thread that starts gets the value before.
  So make a call with a good value after a refusal.
- It rejects with `ETIMEOUT` when a thread has not answered in 10 seconds. The
  value is kept then, as nobody has refused it, and the thread still runs the
  call when it can. A method that never ends holds back all later calls in its
  thread, and each of them ends with `ETIMEOUT`. A thread that ends during the
  call does not fail it.
- The call resolves when no thread of the provider runs, and nobody has checked
  its `args` then. The next thread that starts keeps its ports closed until its
  handler has run them. If the handler refuses them, the thread ends like one
  that fails to start: with the server at its start, later again and again, with
  a pause of a second, until a call brings `args` that the handler takes.
- An older version of a provider can lack the method. Each call rejects with
  `EPROVIDER` then, nothing is kept and the provider goes on without it, so
  treat this as an error of the application. The methods are known from the
  first start of the provider on, also while none of its threads runs. A call
  before that resolves unchecked, and the thread that lacks the method ends with
  the reason in the log, which stops the start of the server.

## TODO list

Those features will be implemented in nearest future (3-6 months):

- Server health monitoring
- Database migrations
- State synchronization mechanism with transactions and subscription
- Multi-tenancy support

## Requirements

- Node.js v22 or newer
- Linux (tested on Fedora v36-42, Ubuntu v20-25, CentOS v8-9, RHEL v8-10)
- PostgreSQL v12-17 (recommended v15+)
- OpenSSL v3.0+ (optional, for https & wss)
- [certbot](https://github.com/certbot/certbot) (recommended but optional)

## License & Contributors

Copyright (c) 2012-2025 Metarhia contributors.
See github for full [contributors list](https://github.com/metarhia/impress/graphs/contributors).
Impress Application Server is [MIT licensed](./LICENSE).
Project coordinator: &lt;timur.shemsedinov@gmail.com&gt;
