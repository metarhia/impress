<div align="center">

[![impress logo](https://raw.githubusercontent.com/metarhia/Metarhia/master/Logos/impress-header.png)](https://github.com/metarhia/impress)
[![ci Status](https://github.com/metarhia/impress/workflows/Testing%20CI/badge.svg)](https://github.com/metarhia/impress/actions?query=workflow%3A%22Testing+CI%22+branch%3Amaster)
[![snyk](https://snyk.io/test/github/metarhia/impress/badge.svg)](https://snyk.io/test/github/metarhia/impress)
[![npm downloads/month](https://img.shields.io/npm/dm/impress.svg)](https://www.npmjs.com/package/impress)
[![npm downloads](https://img.shields.io/npm/dt/impress.svg)](https://www.npmjs.com/package/impress)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/metarhia/impress/blob/master/LICENSE)

</div>

**Enterprise** application server for **[Node.js](http://nodejs.org)**: secure,
lightweight, interactive, and scalable.

## Description

**First** Node.js server scaled with **multithreading** and extra thin workload
**isolation**. Optimized for **high-intensive** data exchange, rapid development,
and **clean architecture**. Provides everything you need out of the box for
**reliable** and **efficient backend**, network communication with web and mobile
clients, protocol-agnostic **API**, run-time type validation, real-time and
in-memory data processing, and **reliable stateful** services.

**Weak sides**: not a good choice for content publishing including blogs and
online stores, server-side rendering, serving static content and stateless
services.

**Strong sides**: security and architecture for enterprise-level applications,
long-lived connections over websocket to minimize overhead for cryptographic
handshake, no third-party dependencies.

## Quick start

- See project template: [metarhia/Example](https://github.com/metarhia/Example)
- Start server with `node server.js`
- See [documentation and specifications](https://github.com/metarhia/Contracts)

API endpoint example: `application/api/example.1/citiesByCountry.js`

```js
async ({ countryId }) => {
  const fields = ['cityId', 'name'];
  const where = { countryId };
  const data = await db.select('City', fields, where);
  return { result: 'success', data };
};
```

You can call it from client-side:

```js
const res = await metacom.api.example.citiesByCountry({ countryId: 3 });
```

## Metarhia and impress application server way

- Applied code needs to be simple and secure, so we use sandboxing with v8
  isolated contexts, worker threads and javascript closures;
- Domain code should be separated from system code; so we use DDD, layered
  (onion) architecture, DI, SOLID and GRASP principles, contract-based approach;
- Impress supports stateful applications with RPC and client-session sticky to
  servers; microservices, centralized or distributed architecture;
- No I/O is faster even than async I/O, so we hold state in memory, share it
  among multiple threads and use lazy I/O for persistent storage;
- We use just internal trusted dependencies, no third-party npm packages;
  total Metarhia technology stack size is less than 2mb.

## Features

- **API auto-routing** calls to `endpoint` for rapid API development (no need to add routes manually)
- **API concurrency**: request execution timeout and execution queue with both timeout and size limitations
- **Schemas** for API contract, data structures validation, and domain models
- **Application server** supports different API styles: RPC over AJAX and over Websocket, REST, and web hooks
- **Multiple protocols** support: HTTP, HTTPS, WS, WSS
- **Auto loader** with `start` hooks, namespace generation for code and dependencies
- **Live reload** of code through filesystem watch
- **Graceful shutdown** with `stop` hooks
- **Minimal dependencies** and reduced code size
- **Layered architecture**: api, domain logic, data access layer, and system code layer (hidden)
- **Code sandboxing** for enhanced security and execution context isolation
- **Code protection**: reference pollution prevention, prototype pollution prevention
- **Multi-threading** for CPU utilization and execution isolation
- **Load balancing** for simple scaling with redirection to multiple ports
- **Caching**: in-memory caching for APIs and static files
- **Configuration**: environment-specific application settings
- **Database access** layer compatible with PostgreSQL with SQL-injection protection
- **Persistent sessions** with authentication, groups, and anonymous sessions
- **Buffered logging** (lazy write) with log rotation (keep logs N days) and console interface
- **Testing**: integrated node.js native test runner and table-test support
- **Inter-process** communication and shared memory used for state management
- **File utilities**: upload, download, support for partial content and streaming
- **Task Management**: scheduled task execution at specific intervals or certain times

## Configuration

Application settings are files in `application/config`: `network.js`,
`lifecycle.js`, `scheduler.js`, `workers.js`, and `server.js`, and the
optional `services.js` described under Services.

`server.js` holds server groups. Each `ports` entry is one thread, and an
entry may be an array of ports. `protocols` are ALPN ids. `http/1.1` and `h2`
come from metacom. Other protocols come from a dependency `metarhia.protocols`
field. `balance` and `redirect` are group fields.

A group may set `owner: true` to designate the one server thread that owns
the application's storage root. At most one group is the owner. It must be an
application group (no `balance`, no `redirect`) and plan exactly one thread:
a single `ports` entry, which may be an array of ports served by that thread.
The sandbox reads it as `application.worker.owner`, which is `false` on every
other server thread, on pool workers, and when no group is marked. It is
never derived from a port number. Code that opens a root checks
`application.worker.owner` first and registers its storage service only
there, so a storage call that reaches another thread answers 404.

The invariant is one server thread per deployment opening a root: the owner
group's thread. Impress plans exactly one and starts a replacement for a
crashed owner only after the old thread has exited, so they never overlap.
Nothing guards against a second process, application or program using the
same directory, and a storage library's duplicate-open check covers one
isolate only. There is no routing to the owner, no lock file and no
multi-worker access to a root.

## Services

Application code, including a start hook, registers a service directly:

```js
const unregister = application.register('unit', { method }, { access });
```

`methods` is the exposure list: only the listed functions are callable, each
as `method(args, context)`. `access` is `'public'` by default and follows
Metacom: any other value needs a session. `register` returns
`unregister()`, which removes only what this call registered, so a newer
registration of the same name survives the removal of an older one. Registered methods shadow API
files with the same unit and method name, are listed by
`application.introspect`, and pass through the same application queue as API
files. `register` throws on threads without an application server (pool
workers, balancers) and once the application is shutting down. The sandbox
tells them apart: `application.worker.server` is `true` exactly on the threads
that serve the application, where `register` works, and `false` elsewhere.

`context.signal` is an `AbortSignal` in every service method and API file. It
aborts when the caller cancels, when the connection closes, when the call
times out (reason `{ code: 'ETIMEOUT' }`, answered with 408), and when the
application shuts down after its grace period (reason `{ code: 503 }`).
Cancellation is cooperative: a handler that ignores the signal keeps running,
and shutdown waits for it without a deadline.

Optional `config/services.js` sets limits for registered services:

```js
({
  timeout: 5000, // ms, default network.timeouts.request, 0 means no timer
  grace: 2500, // ms, default Math.floor(lifecycle.stop / 2)
  queue: { concurrency: 100, size: 1000, timeout: 3000 }, // default per unit
  client: 64, // calls one client may have in flight, optional
  units: {
    globalstorage: {
      timeout: 5000,
      client: 32,
      queue: { concurrency: 64, size: 256, timeout: 3000 },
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

A call takes a slot in the application queue, then the unit queue, then the
method queue when configured. The timeout comes from the method, the unit,
the section, then `network.timeouts.request`. `timeout: 0` is accepted only
where a unit or method queue (or `queue` at the section level) bounds the
concurrency, so a long stream is limited by its queue, the caller's signal,
connection close and shutdown, never by the ordinary timer. `grace` must be
less than `lifecycle.stop`. Unit and method names must not be empty or
contain `.` or `/`.

A method queue is taken inside the unit queue, so a method's `concurrency`
plus `size` should stay below its unit's `concurrency`. Otherwise the calls
waiting for a busy method hold unit slots and block the other methods of the
unit (head-of-line blocking). `queue.timeout` is how long a call may wait for
a slot; `0` means fail at once when no slot is free, not wait forever.

`client` is an integer from 1 to 2147483647 at the section, unit and method
level. It is the most calls one client, meaning one Metacom connection, may
have active or queued at that scope at once: at the section for all registered
service calls, at a unit for that unit, at a method for that method. The three
limits are independent counters, checked in that order, and every one that is
set must pass. A call over a limit is refused at once with 429 ("Too many
requests") before it takes any queue slot, and leaves no count behind. A
method's `client` does not override its unit's or the section's. The count is
released when the call leaves, the same point that frees its queue slots: on
success, error, cancel and shutdown abort, and on a timeout (408), even when a
handler that ignores its signal keeps running. Calls without a client, such as
an internal `application.invoke`, are not limited, and services that set no
`client` are not counted at all. This keeps one client from filling a queue
that other clients share.

On shutdown the application first answers new calls with 503 and waits for
active ones for `grace` ms. It then aborts the remaining calls with a 503
reason and waits until they settle, so a write in progress is never
abandoned. Only then does it stop listening, close client connections, and
stop `domain`, `db` and `lib`. A call that waited in a queue while shutdown
began does not start. The main thread's `lifecycle.stop` hard exit stays the
outer bound.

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

- Node.js v18.15 (up to v24.x)
- Linux (tested on Fedora v36-42, Ubuntu v20-25, CentOS v8-9, RHEL v8-10)
- PostgreSQL v12-17 (recommended v15+)
- OpenSSL v3.0+ (optional, for https & wss)
- [certbot](https://github.com/certbot/certbot) (recommended but optional)

## License & Contributors

Copyright (c) 2012-2025 Metarhia contributors.
See github for full [contributors list](https://github.com/metarhia/impress/graphs/contributors).
Impress Application Server is [MIT licensed](./LICENSE).
Project coordinator: &lt;timur.shemsedinov@gmail.com&gt;
