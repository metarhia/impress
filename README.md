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

Use Node.js 22 or later. While testing this branch, use Metacom
[xxii-unified](https://github.com/metarhia/metacom/pull/573) from commit
`6e70f6f` or later on both the server and the client. Impress loads the
application's copy first. Rebuild any bundled clients.

This branch pins MetaSchema `123b84f` for strict records, dictionary keys
and bounded integers. The published 2.2.2 lacks these declarations.
Once both Git revisions are available to your checkout, run
`npm ci --allow-git=root` with npm 12, followed by `npm test`.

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

The directory `api/math` is version 1 and `api/math.2` is version 2.
Unversioned calls, discovery and the internal methods of `api.math` use
the highest version that has methods. Removing its last method brings
back the previous version. When files return, the first method makes that
version available again.

## Broken files

Files in `schemas`, `lib`, `db`, `bus` and `domain` are code that the whole
application shares, such as the code that opens the storage. A file that
fails to load there stops the start with code 1 before any start hook runs.
So does a `start` hook that is not an async function or that fails. Impress
still loads the other files first and reports every broken one.

A broken file in `api` only makes its own methods unavailable. They answer
404, and an unversioned call does not fall back to an older version of the
unit while the file is broken. Files that can not be read in `static` and
`resources` are logged and skipped.

While the server runs, a changed file replaces the previous one only when
it has loaded. If it is broken, Impress logs the error and the last valid
version stays. A new version of an API file takes its old methods away in
the same step, including those it no longer has. Start hooks do not run
again after a change.

## Configuration

Put application settings in `application/config`. The required sections are
`log.js`, `network.js`, `lifecycle.js`, `scheduler.js`, `workers.js` and
`sessions.js`. See [sample settings](test/config). MetaSchema checks
each section before workers start. Omit optional fields or set them to
`undefined`. An explicit `null` or an unknown field fails validation with
its full path, such as `server.api.ports`. Impress also checks repeated
ports, available protocols and limits shared between sections.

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
group or redirect to HTTPS.

Optional `cache.js` controls the static file cache. `maxFileSize` limits the
size of a single cached file. Larger files in `static` are read from the disk
for each request. The static reader has no aggregate memory cap.

## Threads

Every thread talks to the main thread over its own metacom link: a
`MetacomPeer` on a MessagePort, where packets travel as objects. The main
thread serves `thread` (start and test exit), `planner` (scheduler tasks),
and `pool` (`application.invoke`, routed to a pool worker and released when
the call settles); threads serve `thread/stop` and, with application code,
`pool/run`. A `thread/ready` event tells threads that all of them started.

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
