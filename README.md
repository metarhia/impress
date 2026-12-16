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

`server.js` holds server groups. Each `ports` entry is one thread, and an
entry may be an array of ports. `protocols` are ALPN ids. `http/1.1` and `h2`
come from metacom. Other protocols come from a dependency `metarhia.protocols`
field. `balance` and `redirect` are group fields.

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
