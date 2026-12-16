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

## Broken files

Files in `schemas`, `lib`, `db`, `bus` and `domain` are code that the whole
application shares. One of them can install the guard or open the storage,
so a file that fails to load there stops the start with code 1 before any
start hook runs. So does a `start` hook that is not an async function or
that fails. Impress still loads the other files first and reports every
broken one. An application without a guard starts as usual.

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
or when the module stays removed for `lifecycle.watch`. In `bus`, files
named `start.js` and `stop.js` describe remote methods only.

Schemas are the files of the directory `schemas` itself. A directory in it is
ignored, at the start and when it changes.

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

## Threads

Every thread talks to the main thread over its own metacom link: a
`MetacomPeer` on a MessagePort, where packets travel as objects. The main
thread serves `thread` (start and test exit), `planner` (scheduler tasks),
and `pool` (`application.invoke`, routed to a pool worker and released when
the call settles); threads serve `thread/stop` and, with application code,
`pool/run`. A `thread/ready` event tells threads that all of them started.

A thread that only redirects or runs a protocol provider loads the packages of
Metarhia and none of the other dependencies of the application. A provider loads
its own.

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
