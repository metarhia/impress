# Changelog

## [Unreleased]

- Stop nested modules on shutdown and removal. Shutdown waits for stop
  hooks already running after a removal. Reloading a started module
  preserves the original stop method and its receiver.
- A signal stops the server even while it reads the configuration. It skips
  the wait for absent threads and cancels delayed restarts.
- Keep logging file changes and certificates after a thread restarts or
  when the first thread only redirects. Static files use the visitor
  address supplied by Metacom for both access and pipeline limit logs.
- Expose camel-case aliases for Node.js modules such as `node.workerThreads`.
- Breaking: use Metautil 6. Application code gets it as `metarhia.metautil`:
  `delay`, `timeout` and `timeoutify` take whole milliseconds only,
  `Semaphore` and `Pool` have changed methods, and an `Error` or `DomainError`
  has a `name` field of its own. It is the name of its class, stands in the log
  instead of `Error` and appears when the error is written as JSON. See the
  changelog of Metautil for the rest.
- Static files: answer a request for several ranges, for a unit other than
  `bytes` or with a malformed range with the whole file and 200. It got the
  first range before.
- Discovery names the arguments of a method without their default values. A
  method whose arguments can not be read, such as with a nested pattern, a
  rest element, a comment or an object with fields as a default, has none.
- Read these names and open the thread links with the Metautil and Metacom
  of Impress, also when the application has copies of its own. An older
  Metautil there brought the default values back, and an older Metacom ended
  the start with `MetacomPeer is not a constructor` and not with the reason.
- Log one warning at the start for a Metautil or Metacom that the application
  has beside that of Impress, with both versions, their places and the entry of
  `overrides` that leaves one copy.
- Describe up to 64 units in one call of `system/introspect` or
  `application.introspect`, each unit and version once. A longer list is
  answered 400.
- Breaking: `client` of `services.js` is 256 by default, also without the file.
  A visitor with more calls in flight gets 429. `client: 0` switches the
  limit off.
- Static files: answer `HEAD` with the headers of the whole file and without
  reading it, and methods other than `GET` and `HEAD` with 405. Take the
  length and the place of a file over `cache.maxFileSize` from the disk for
  each request. End the connection when such a file is cut during its
  download, and close the file when its connection or its HTTP/2 stream has
  ended in any way.
- Static files: end an HTTP/1 connection or an HTTP/2 stream that takes
  nothing of its replies for `timeouts.send` of the server group or of
  `network.js`, 30000 ms by default, and at the latest after the double. Zero
  switches it off. A reply that nobody read waited without a limit and kept
  its file open.
- Close an HTTP/1 connection that has more than `maxPipelined` requests for
  static files without a whole reply, 16 by default and at least 2, a field of
  a server group.
- Breaking: refuse to start when `cors.origin` of a server group is neither
  `'*'` nor one origin as a browser sends it, in lower case and without a path
  or a default port. An empty text admitted every page before.
- Refuse an origin with a character outside of visible ASCII in `origins`
  and `cors.origin`, and a `cors.origin` with an own scheme that is not in
  lower case. No API call over HTTP got a reply when `cors.origin` had such a
  character.
- Breaking: serve files of `static` with an unknown extension as
  `application/octet-stream` and not as `text/html`, and send
  `X-Content-Type-Options: nosniff` with every static reply. Add the types of
  `jpeg`, `ogg` and `webmanifest`.
- Breaking: answer 404 for files and directories of `static` with a name that
  begins with a dot, except `.well-known` and pages like `.404.html` and
  `.virtual.html`.
- Static files: answer a missing file with the `.404.html` of the nearest
  directory above it, as a hidden file is answered. It got the page of the
  root of `static`.
- Breaking: a thrown error keeps its message and numeric code for the client
  only if it is an `Error` or `DomainError` of Metautil, as in application
  code. Other exceptions with a numeric code, such as a `DOMException` or an
  error of a driver, are answered 500 like those without one. So are those
  with the code `ETIMEOUT` or `EPROTECTION` that Metacom has not made, such as
  a timeout of `node:dns`. A job of `application.invoke` that runs out of time
  is answered as a timeout, like a method.
- Breaking: answer a call over HTTP that runs out of time with the status 504.
  The status 408 let a browser send the request again by itself. The code in
  the body stays 408, and so does that over WebSocket.
- A call without arguments, or with `null` for them, gets an empty object, also
  in a registered service and in the guard.
- Tell an error that a method or the guard returns from data by its type. An
  object with the fields of an error is a result and is checked by `returns`.
  The class of an error can have any name.
- `scheduler.remove` ignores an id that is neither that of a stored task nor
  of the form that `scheduler.add` returns. A task file whose id holds a path
  is logged and left in place.
- Breaking: a job of `application.invoke` or the scheduler names a function in
  `lib`, `domain`, `db`, `bus` or `api` that is an own property of its module,
  and its `args` are an object. Other names, such as `node.os.hostname`, are
  not found.
- Breaking: `sessions.js` needs a `length` of at least 36, at least 16
  different `characters` and a `secret` that is not empty. The built-in
  provider throws when the settings give no token.
- Balance and redirect groups answer 400 to a `Host` that is not a name or an
  address, and 421 to one that `domains` does not list, for every request of a
  connection.
- Name the first ten mismatches in the answer to wrong arguments and the
  number of the others.
- Give clients at most half of the time that is left in `lifecycle.stop` to
  take their replies, so the `stop` hooks run in the rest.
- Log an uncaught error of a class with any name and a thrown value that is no
  error. They were logged as `Unknown`.
- Escape control characters in the log and cut texts at 1000 characters: the
  messages of failed jobs, tasks and uncaught errors, the URL of requests for
  static files and the names of fields that did not match. The method of such a
  request is cut at 200 characters.
- Log all errors in this form, with their stack and causes, except those of
  loading the code of the application, which show lines of its source: also of
  `start` and `stop` hooks, steps of the shutdown, certificates and files of
  tasks. The cause of a failed hook was missing, and a failed `start` hook was
  logged twice.
- Name the applications that have not started when `lifecycle.start` is over.
  The log had `Initialization timeout: Error: Unknown`.
- Check the session of a call again after it has waited in a queue or for
  the guard. A call whose session was deleted, has expired or was replaced
  on its connection gets 403, and a newer session of the connection stays.
  Public methods run without a session then.
- Keep sessions and accounts of the built-in provider apart for each
  provider instance. An application's own provider can end the sessions of
  open connections with one optional method, `useSession(session)`, which
  counts a use and returns whether the session is still valid. It replaces
  `isSessionExpired` and `touchSession`, which no release had.
- Free the queues and client counts of a service once no call uses them.
  Units registered and removed again left their queues in memory.
- Breaking: refuse to start when a file of `schemas`, `lib`, `db`, `bus` or
  `domain` fails to load or its `start` hook is not an async function. The
  application started without them before, and so without a guard that such
  a file would have set. All broken files are reported at once. A broken
  file in `api` still leaves the rest of the application working.
- Replace all methods of a changed API file in one step. Methods that the
  new version does not have are gone, methods of other files stay, and a
  broken version leaves the last valid one. Overlapping reads of a file and
  reads that end after its deletion no longer bring old code back.
- Do not fall back to an older version of an API unit while a file of the
  newer one is broken. Report unknown plugins, empty API files and wrong
  values of `timeout` and `queue` in API files as errors.
- Start an exclusive job only when the shared jobs of its worker have ended,
  and no other job beside it. A shared job that outlives its timeout also
  holds its worker.
- Breaking: serve a link in `static` only if it leads to a file inside of
  `static`. `resources` can still have links to other places.
- Refuse `sessions.expire` unless it is zero or a positive integer, and
  `workers.wait` and `workers.timeout` that overflow a timer together.
- Close the listener, the hooks, providers and the logger also when one of
  them fails during shutdown.
- Reserve task ids from filenames. Log damaged files by name and load
  the others. `scheduler.add` never overwrites a file and returns an
  empty string if the write fails.
- Keep a one-time task due across restarts while it waits for a queue
  slot or a worker. Retry after one second if the queue or pool refuses
  it. Shutdown and `remove(id)` prevent waiting tasks from starting.
  If no worker is available, interval tasks skip that run and
  `application.invoke` rejects with `ENOTHREAD`.
- Apply the startup timeout to all applications. Once an application is
  ready, its workers restart on failure while others are still starting.
- Stop the threads that run when the start of an application fails, as after
  a signal, before the server ends with code 1. Their `stop` hooks did not
  run, and they served until the end of `lifecycle.stop`. A signal during the
  start no longer ends the process before all threads have stopped.
- Log only the reason when the configuration of an application can not be
  read. A `TypeError` of the start followed it in the log.
- Write the last lines of the main thread and of the threads before the
  exit also when the reader of stdout or stderr is slow, as long as the
  `lifecycle.stop` of the shutdown allows. Lines past the buffer of a pipe
  were lost before.
- Application tests: report every failed test and subtest with the names
  of its parents, the message, the stack and the cause, also a thrown value
  that is not an error. A test that replaces methods of `console` hides no
  report, summary or time-out. A result counts once the reporter has it,
  so a failure reported late no longer ends the run with code 0.
- Answer an exception thrown by a method, its `validate` or a registered
  service with 500 and the status text unless it has a numeric code. The
  message and stack stay in the server log. Returned errors, timeouts and
  `EPROTECTION` keep their text. Arguments that do not match `parameters`
  are answered 400, and a result that does not match `returns` gets 500.
  To show a thrown message to the client, give the error a numeric code or
  return it.
- Add optional `trustedProxies` to server groups and pass it to Metacom, so
  that `context.client.source` is the visitor's address behind an HTTP
  proxy. A wrong entry stops the start with the path of the setting.
- Add optional `maxBodySize`, `maxMessageSize`, `maxTextSize`,
  `maxInitialTextSize` and `messageTimeout` to server groups and pass them
  to Metacom.
- Add optional `maxCalls`, `maxMalformedPackets` and `origins` to server
  groups. Without `origins` a single `cors.origin` also decides which pages
  may open a WebSocket. With it pages of other origins can not call methods
  over HTTP either.
- Add optional `maxInitialBodySize`, `maxInitialBinarySize`,
  `maxInitialUnclaimedBytes`, `maxConcurrentStreams` and `maxConnections` to
  server groups and pass them to Metacom. An HTTP body has at most 256 KiB
  unless the request belongs to a session in memory or the group raises
  `maxInitialBodySize`.
- Breaking: `client` limits of `services.js` count calls per visitor across
  HTTP requests and WebSocket connections. `application.setLimitKey(fn)`
  can name the visitor, for example by account. The default is the IPv4
  address or IPv6 `/64` of `context.client.source`. IPv4-mapped addresses
  count as IPv4. If the key function throws, the call gets 503.
  The section's `client` also covers API files and discovery.
- Add `application.setGuard((context, { unit, method }, args) => error)`,
  one check of the application for every call of a client, after
  admission and before the arguments are checked. A returned error is the
  answer, nothing lets the call run.
- Breaking: remove the settings that nothing read: `sid`, `regenerate`,
  `persistent` and `limits` of `sessions.js`, `size` and `avoid` of
  `cache.js` and the section `scale.js`, which is now ignored. A config
  that still sets the fields fails validation.
- Restart a thread that exits with an error also when its restart failed,
  after a pause of one second if it ran for less. A thread that fails to
  start exits with code 1. Shutdown no longer restarts threads.
- Breaking: start a thread again that ends with code 0 outside of a shutdown,
  like a failed one, and log each end of a thread with its code. Its ports
  refused connections until the server was restarted, and the server ended with
  `Initialization timeout` when another application was still starting. So
  `process.exit()` in application code no longer stops the server.
- Run jobs of `application.invoke` and the scheduler under the rules of
  calls: `handler(args, context)` gets `context.signal`, shutdown refuses
  new jobs and gives running ones the `grace`, and synchronous functions
  work. Run synchronous and asynchronous `stop` hooks. Log failures and
  continue shutdown through the remaining hooks, storage and the logger.
- Sign out every open connection of a session deleted from the built-in
  provider.
- Bus: send a body only for methods with `body`, so GET methods work.
  Encode each path argument as one segment and refuse empty values, `.` and
  `..`. A value with `/`, such as `Europe/Kyiv`, stays one segment. Send
  query parameters with `0` and `false`.
- Scheduler: run tasks for a weekday or a later date. A task without an
  interval runs once and is removed, the current minute is due. Log a task
  that is removed at start because its moment has passed.
- Breaking: read schemas from the directory `schemas` itself only. A file in a
  directory below it was ignored at the start, but came into the model after a
  change and stayed there when the directory was removed.
- Remove `metarhia.config` from the types. Application code never had it.
- Remove the dependency `js-yaml`, which Impress did not use. An application
  that uses it lists it in its own `package.json`.
- Load the other files of a directory when one file of `api`, `lib`, `db`,
  `bus` or `domain` fails to load. Run the `stop` hook of a removed module.
- Ignore files named `.eslint*` and all files of directories with such a name
  also when they change while the server runs. `api` ran such a file as a unit
  and logged it as broken, `resources` loaded it.
- Use the highest API version with methods for unversioned calls,
  discovery and internal names as watched files disappear and return.
  Remove empty versions, signatures and units.
- Keep a working certificate while its files can not be used, such as a key
  renewed before its certificate. Remove it when `key.pem` or `cert.pem` is
  gone. Process changes in order within each folder so a late read cannot
  bring back a removed certificate. Certificates and `resources` ignore
  `cache.maxFileSize`.
- Static files: answer byte ranges of cached files, send `Content-Length`
  and `Accept-Ranges` for files read from the disk, decode request paths
  and answer 400 for a broken encoding. Remove the unused compression.
- Open balance and redirect groups with the `Listener` of Metacom, so `tls`
  and `domains` apply to them.
- Redirect to the first port of the first group with `tls`, or to 443
  without one, instead of the port of the plain group. Keep IPv6 hosts such
  as `[::1]` in redirects.
- Keep an exclusive pool worker until a job that outlived its timeout has
  ended or the worker was replaced.
- Scheduler: start stored tasks when all applications have started, so a
  task due in the minute of the start runs, and stop the timers when
  shutdown begins.
- Emit `ready` on `application` of the application code when all threads
  have started, as the declarations promised. A thread started again after
  a failure gets it once it has started.
- Add `application.register(unit, methods, { access, protect })` and return a
  cleanup function. Registered services and file methods share discovery,
  execution, cancellation and shutdown. Explicit system methods take priority
  over built-in discovery.
- Validate server groups, queues, services, cache settings and protection
  using MetaSchema. Check provider availability, owner uniqueness and
  cross-section limits before startup.
- Count only the groups that start a protocol provider in `thread.index`
  and `thread.count` of its context. A redirect group that lists the protocol
  was counted, like a member that never starts.
- Breaking: refuse to start when a balance or redirect group lists a
  protocol other than `http/1.1` and `h2`. Nothing served it there.
- Add `application.callProviders({ name, method, args })`, which calls a method
  of a protocol provider in all threads that run it. The last `args` of each
  method are kept, and a thread that starts gets them before it opens its ports.
- Load only the packages of Metarhia in threads that redirect or run a
  protocol provider. Name a package that can not be loaded once.
- Add `application.worker.server` and `application.worker.owner`. A single
  application thread can own storage.
- Add optional `config/services.js`. Check per-client limits before admission,
  then acquire method, unit and application slots in that order. Return 429
  on client overflow. Cancel queued calls immediately. A timeout aborts
  `context.signal` and the handler keeps its slots until it settles.
- Reject new and queued calls on shutdown. Give active handlers a grace
  period, abort remaining work and wait for cleanup before stopping storage.
- Fix scheduler capacity after a rejected task and clear the previous
  result and error before retrying.
- Add `config/protection.js` and `application.setProtection`. Check server key
  pairs before listening. Refuse unsealed network calls to selected methods.
  Handlers can use Metacom's `context.sealed`, `context.protection` and
  `context.exportBinding()`. Use Metacom `xxii-unified` pending release.
- Threads talk to the main thread over metacom links (`MetacomPeer` on a
  MessagePort per thread) instead of private `parentPort` messages:
  lifecycle, scheduler, and `application.invoke`; errors keep their `code`
- Failed application tests exit with code 1; SIGINT and SIGTERM exit with
  code 0. On Windows, send `shutdown` over an IPC channel to take that
  path; those signals terminate the process without running handlers
- Index IP addresses from a certificate, and apply certificate folders in
  sorted order so one name keeps a stable certificate
- Close the file when a client aborts a download. Load each certificate
  folder once. Pool workers no longer load `static` and `cert`
- Security: `GET /../static-private/file` no longer reaches directories whose
  name starts with `static`. On Windows the check covers backslashes too
- Serve static files whose path only starts with `/api`, e.g. `/apidocs.html`.
  Support suffix and single byte ranges, limit a range to the file size and
  keep the content type in partial replies. Answer `.404.html`,
  `.virtual.html` and `index.html` files larger than `cache.maxFileSize`
- Replace a crashed pool worker in the pool. Return the worker after a shared
  call that had to wait for it. `workers.timeout: 0` sets no time limit
- Run scheduled tasks with intervals over 24 days on time, e.g. `30d`.
  They ran without a pause
- Run application tests when the first group is a redirect with
  `application: true`. The run passed without any tests
- Give application code the loaded `schemas` instead of `null`. Keep the model
  when a directory is added to `schemas`
- Stop serving certificate names after their removal or renewal, and cached
  files of a directory moved out of `static`
- Expire sessions of the built-in provider after `sessions.expire` ms without
  use, on open connections too. Apply `timeouts.request` of a server group to
  its API and service methods, which used only the value from `network.js`
- Breaking: server.js host, ports, protocol, balancer, nagle, timeouts,
  queue, scheduler, workers, and cors moved to the new files and to groups

## [3.1.2][] - 2025-09-29

- Fix worker: invoke handler for scheduler

## [3.1.1][] - 2025-09-21

- Fix TypeError: domain.enter is not a function
- Remove node:repl from autoloaded dependencies
- Remove node:sea from autoloaded dependencies

## [3.1.0][] - 2025-09-20

- Migrate from metatests to Node.js native test runner
- Remove metatests dependency
- Node.js engines now: >= 18.15
- Add custom URL params (queries) support for bus
- Implement custom headers support for bus
- Load schemas before db and libs (fixes #1983)
- Update all dependencies to latest versions
- Update AUTHORS file with all contributors
- Update README requirements with current versions

## [3.0.18][] - 2025-06-06

- Remove deprecated and invalid internal modules from loader
- Update dependencies

## [3.0.17][] - 2025-05-25

- Add node.js 24 to CI
- Update dependencies

## [3.0.16][] - 2024-09-01

- Update eslint to 9.x and prettier with configs
- Add node.js 22 to CI

## [3.0.15][] - 2024-04-27

- Update dependencies to fix metacom compatibility

## [3.0.14][] - 2024-02-12

- Fixed API endpoints local queue settings applying
- Worker task execution global timeout implementation
- Reimplement global timeouts.request usage during a Procedure invocation
- Fix worker exit error: catch and restart (e.g. memoy leaks)
- Refactor procedure timeout
- Rewrite `invoke` without ports, including timeouts and thread pool
- Fix timers namespace: due to changes in `node:timers/promises`

## [3.0.13][] - 2023-10-22

- Fix serve static not in cache (e.g. certbot challenge)
- Fix `application.invoke` availability on `start` hook
- Support node.js 21.x

## [3.0.12][] - 2023-10-22

- Update metacom and metautil with important error.code and timeout fixes
- Update metalog with fixed buffering

## [3.0.11][] - 2023-10-12

- Fix reporter path: add `file://` to support windows
- Optimize cross-worker invocation

## [3.0.10][] - 2023-10-10

- Run tests on `ready` (all workers started)
- Support units without version: `api/example` instead of `api/example.1`

## [3.0.9][] - 2023-10-09

- Fixed outupt stack traces and test duration

## [3.0.8][] - 2023-10-09

- Integration with custom test reporter
- Implement test timeout
- Metacom fix: do not serve API over http and ws on balancing port

## [3.0.7][] - 2023-10-06

- Fixed imtegration with node.js native test runner for windows

## [3.0.6][] - 2023-10-06

- Fixed static server for windows
- Fixed restart on EADDRINUSE
- Fixed unicode content length in JSON serialization
- Drop node.js 16 and 19, update dependencies

## [3.0.5][] - 2023-09-13

- Implemented virtual paths with page templates
- Implemented custom erro pages 404, 500...
- Fixed integration with native node.js test runner
- Fixed process exit code

## [3.0.4][] - 2023-09-09

- Fix bug serving empty folders
- Fix for node.js 20: writing headers after they are sent to the client
- Move semaphore from metacom to `Application`
- Integrate native node.js tests into metarhia

## [3.0.3][] - 2023-08-14

- Fix `MessagePort` leak
- Support submodules in autoloader
- Update metacom with latest bugfixes

## [3.0.2][] - 2023-07-31

- Require dependencies from application, not from impress
- Support new globals: fetch, AbortController, Event, EventTarget,
  MessageChannel, MessageEvent, MessagePort
- Create `application/tasks` directory if not exists
- Refactor `Place` class and all child classes

## [3.0.1][] - 2023-07-23

- Fix noncritical bugs, restructure, rename and reorganize modules
- Update dependencies, improve code style, apply eslint: consistent-return
- Add more tests for application server, move some code to metautil

## [3.0.0][] - 2023-06-30

- Worker-based multitenancy implementation
- Support metacom bi-directional streams
- Support HTTP 206 and 416, Partial content (Range)
- Move `serveStatic` from metacom
- Support miltiple domains and multiple SSL certificates with SNI
- Support large files streaming from disk without memory cache
- Now impress works with certbot and supports `--webroot` mode
- Add `node:` prefix in require for built-in modules
- Drop node.js 14 support, add node.js 20
- Convert package_lock.json to lockfileVersion 2
- Initial integration bus implementation (new place `application/bus`)
- Fix shutdown while initialization
- Server config `cors.origin` is now optional
- Update metalog and allow 'json' parameter
- Use native AbortController
- Remove deprecated node:url
- Update dependencies

## [2.6.10][] - 2022-05-09

- Do not call stop() on directories during shutdown
- Use config for logger initialization in thread 0
- Fix application init order
- Do not shotdown if not started

## [2.6.9][] - 2022-04-01

## [2.6.8][] - 2022-03-19

- Add error handler for logger in master and worker threads

## [2.6.7][] - 2022-03-18

- Add cors to server config
- Update metatests dependency
- Allow `async` procedure `validate` function
- Emit application init events on user application
- Try to coerce dependency names under `node`, `npm`, `metarhia` keys.
  dependencies with '/', '@', '-' will also be available by removing those
  symbols and converting name to camelCase format.
  e.g `@metahia/common` -> `metarhiaCommon`, `date-fns` -> `dateFns`.
- Improve application/worker error logs
- Update dependencies

## [2.6.6][] - 2021-10-12

- Move `node.process` object to a sandbox context
- Make `scheduler` field optional in `config/server.js`
- Update dependencies to fix security and metacom

## [2.6.5][] - 2021-09-30

- Fix: do not release thread if invoke is not exclusive
- Fix: write `task.id` to serialized task `.json` file

## [2.6.4][] - 2021-09-23

- Dependency loader fixed, `metasql` is optional now
- Update `metacom` and `metautil` with bugfixes

## [2.6.3][] - 2021-09-22

- Implement exclusive thread capture to execute `application.invoke`
- Wait for exclusive thread capture timeout

## [2.6.2][] - 2021-09-12

- Update metacom to prevent instalations with critical bug

## [2.6.1][] - 2021-09-10

- Quick (not optimal) implementation of `application.invoke`
- Refactor impress internal dependencies loading
- Remove access to `worker_threads` from application
- Execute tasks in thread pool

## [2.6.0][] - 2021-09-08

- Allow third party plugins (not only metarhia npm modules)
- Scheduler: return task id from `Scheduler.add(task: Task): Promise<string>`
- Log error and exit process if can't load dependencies
- Fix process exit if thread terminated at the initialization phase

## [2.5.3][] - 2021-08-19

- Don't load sql from `application/schemas`
- Support custom key method in `Procedure` (pass `name` to constructor)
- Pass `context` to plugins and hooks

## [2.5.2][] - 2021-08-06

- Update dependencies for network layer (metacom and ws)

## [2.5.1][] - 2021-07-30

- Separate queue for each task name (topics)
- Add place `db` for data access layer

## [2.5.0][] - 2021-07-22

- Rework scheduler, use `every` syntax
- Run scheduler in separate thread
- Use `Semaphore` to organize task queue in scheduler thread

## [2.4.3][] - 2021-07-10

- Drop private fields support for modules
- Update metacom to 1.8.1 (bug fixes)

## [2.4.2][] - 2021-07-07

- Remove duplicated config validation
- Support custom api routers

## [2.4.1][] - 2021-07-01

- Implement basic API plugin system
- Update dependencies including metacom and metaschema

## [2.4.0][] - 2021-06-26

- Use references to schemas in API definition
- Allow optional balancer in config

## [2.3.2][] - 2021-06-06

- Move @types/ws to dev dependencies to reduce prod module size

## [2.3.1][] - 2021-06-03

- Auto load and reload schemas
- Update dependencies (security reasons)

## [2.3.0][] - 2021-05-24

- Use metaconfiguration (renamed @metarhia/config)
- Сorrectly handle the absence of method in api
- Fix error handling on load
- Improve Procedure class, (remove mixin, add exports field)
- Load custom interfaces in `api`
- Import auth from application
- Implement default auth stub module

## [2.2.0][] - 2021-04-15

- Add tipings for Metarhia libraries
- Add typings for global namespaces

## [2.1.2][] - 2021-04-07

- Stop module only if module folder removed, not just `stop.js` file
- Update metawatch to fix bug: load created directory after delete

## [2.1.1][] - 2021-03-30

- Use metawatch instead of internal watcher
- Remove resources from memory on metawatch 'delete'
- Decompose class Application into Cache, Modules, Interfaces, Resources
- Fix domain and lib live reload bugs

## [2.1.0][] - 2021-03-15

- Improve server start and stop
- Implmenent port re-bind
- Unify logging output (before log init)
- Disable Nagle's algorithm if configured
- Improve config schemas

## [2.0.14][] - 2021-03-13

- Use metaschema for config validation

## [2.0.13][] - 2021-03-05

- Remove Schema and use metaschema instead
- Add .d.ts typing

## [2.0.12][] - 2021-03-02

- Schema field shorthand
- Rewrite README.md

## [2.0.11][] - 2021-02-28

- Schema for collections: array, object, set, map
- Change queue configuration: https://github.com/metarhia/impress/issues/1484

## [2.0.10][] - 2021-02-24

- Fix bug in Procedure locking with semaphore
- Procedure execution timeout
- Schema custom validation method
- Support nested schemas
- Added config schemas

## [2.0.9][] - 2021-02-19

- Extract Procedure class from Application
- Update metautil to 3.3.0 and metacom to 1.5.1

## [2.0.8][] - 2021-02-17

- Use schema validation in `application.invoke`
- Optimize module loader and signature cache
- Reworked application api in-memory structure
- Precompile api validation schemas

## [2.0.7][] - 2021-02-13

- Update metarhia/config to 2.1.0
- Add access to the environment variables from configs via `process.env`
- Handle startup exceptions: can't read config

## [2.0.6][] - 2021-02-09

- Revert to lock-file version 1
- Use metacom 1.3.1 to revert its lock-file version 1
- Publish fixed memory leak in metacom 1.3.1

## [2.0.5][] - 2021-02-07

- Removed Channel injection to metacom.Server
- Fixed bugs amd memory leaks in metacom, update to 1.3.0
- Changed Server.constructor signature from
  `(config, { Channel, application })` to `(config, application)`
  so should be published with new version of metacom, see:
  https://github.com/metarhia/metacom/issues/127

## [2.0.4][] - 2021-02-04

- Load TLS certificates only if we need HTTPS or WSS
- Move hashPassword and validatePassword to metautil
- Move cookies operations to metacom

## [2.0.3][] - 2021-01-29

- Fixed exception handling in module loader
- Added relative path in logged stack traces
- Fixed application initializtion flag
- Catch exceptions in application initialization

## [2.0.2][] - 2021-01-26

- Move utils to metautil
- Implement schemas for structures and scalars
- Fixed path separators to support windows

## [2.0.1][] - 2021-01-09

- Use metautil instead of metarhia/common for core utilities
- Fixed spelling in function name: nkdirp -> mkdirp

## [2.0.0][] - 2020-12-21

- Single application with code live reload and auto API routing
- Graceful shutdown and application state recovery after reload
- Minimum code size and dependencies
- Scale with threads with code sandboxing, DI and context isolation
- Inter-process communication and shared memory used for state management
- Support protocols: HTTP, HTTPS, WS, WSS, Metacom with REST and RPC
- Support logging, configuration, task scheduling
- Database access layer for PostgreSQL with migrations and query builder
- Persistent sessions support with authentication, groups and anonymous
- Request queue with timeout and size, execution timeout and error handling

## [1.0.9][] - 2019-01-18

First generation of application server with following features

- Support multiple applications and sites with sandboxing and auto-reload
- Serve multiple domains, ports, network interfaces, hosts and protocols
- Scale with processes with IPC
- Support protocols: JSTP, TCP, UDP, WS, WSS, HTTP, HTTPS with REST or RPC
- Built-in auth subsystem with sessions
- Support logging, configuration, file upload and download, reverse-proxy
- Connection drivers for database engines: MongoDB, PgSQL, Oracle, MySQL
- Support GeoIP, health monitoring, task scheduling, server-side templating

[3.1.2]: https://github.com/metarhia/impress/compare/v3.1.1...v3.1.2
[3.1.1]: https://github.com/metarhia/impress/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/metarhia/impress/compare/v3.0.18...v3.1.0
[3.0.18]: https://github.com/metarhia/impress/compare/v3.0.17...v3.0.18
[3.0.17]: https://github.com/metarhia/impress/compare/v3.0.16...v3.0.17
[3.0.16]: https://github.com/metarhia/impress/compare/v3.0.15...v3.0.16
[3.0.15]: https://github.com/metarhia/impress/compare/v3.0.14...v3.0.15
[3.0.14]: https://github.com/metarhia/impress/compare/v3.0.13...v3.0.14
[3.0.13]: https://github.com/metarhia/impress/compare/v3.0.12...v3.0.13
[3.0.12]: https://github.com/metarhia/impress/compare/v3.0.11...v3.0.12
[3.0.11]: https://github.com/metarhia/impress/compare/v3.0.10...v3.0.11
[3.0.10]: https://github.com/metarhia/impress/compare/v3.0.9...v3.0.10
[3.0.9]: https://github.com/metarhia/impress/compare/v3.0.8...v3.0.9
[3.0.8]: https://github.com/metarhia/impress/compare/v3.0.7...v3.0.8
[3.0.7]: https://github.com/metarhia/impress/compare/v3.0.6...v3.0.7
[3.0.6]: https://github.com/metarhia/impress/compare/v3.0.5...v3.0.6
[3.0.5]: https://github.com/metarhia/impress/compare/v3.0.4...v3.0.5
[3.0.4]: https://github.com/metarhia/impress/compare/v3.0.3...v3.0.4
[3.0.3]: https://github.com/metarhia/impress/compare/v3.0.2...v3.0.3
[3.0.2]: https://github.com/metarhia/impress/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/metarhia/impress/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/metarhia/impress/compare/v2.6.10...v3.0.0
[2.6.10]: https://github.com/metarhia/impress/compare/v2.6.9...v2.6.10
[2.6.9]: https://github.com/metarhia/impress/compare/v2.6.8...v2.6.9
[2.6.8]: https://github.com/metarhia/impress/compare/v2.6.7...v2.6.8
[2.6.7]: https://github.com/metarhia/impress/compare/v2.6.6...v2.6.7
[2.6.6]: https://github.com/metarhia/impress/compare/v2.6.5...v2.6.6
[2.6.5]: https://github.com/metarhia/impress/compare/v2.6.4...v2.6.5
[2.6.4]: https://github.com/metarhia/impress/compare/v2.6.3...v2.6.4
[2.6.3]: https://github.com/metarhia/impress/compare/v2.6.2...v2.6.3
[2.6.2]: https://github.com/metarhia/impress/compare/v2.6.1...v2.6.2
[2.6.1]: https://github.com/metarhia/impress/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/metarhia/impress/compare/v2.5.3...v2.6.0
[2.5.3]: https://github.com/metarhia/impress/compare/v2.5.2...v2.5.3
[2.5.2]: https://github.com/metarhia/impress/compare/v2.5.1...v2.5.2
[2.5.1]: https://github.com/metarhia/impress/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/metarhia/impress/compare/v2.4.3...v2.5.0
[2.4.3]: https://github.com/metarhia/impress/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/metarhia/impress/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/metarhia/impress/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/metarhia/impress/compare/v2.3.2...v2.4.0
[2.3.2]: https://github.com/metarhia/impress/compare/v2.3.1...v2.3.2
[2.3.1]: https://github.com/metarhia/impress/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/metarhia/impress/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/metarhia/impress/compare/v2.1.2...v2.2.0
[2.1.2]: https://github.com/metarhia/impress/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/metarhia/impress/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/metarhia/impress/compare/v2.0.14...v2.1.0
[2.0.14]: https://github.com/metarhia/impress/compare/v2.0.13...v2.0.14
[2.0.13]: https://github.com/metarhia/impress/compare/v2.0.12...v2.0.13
[2.0.12]: https://github.com/metarhia/impress/compare/v2.0.11...v2.0.12
[2.0.11]: https://github.com/metarhia/impress/compare/v2.0.10...v2.0.11
[2.0.10]: https://github.com/metarhia/impress/compare/v2.0.9...v2.0.10
[2.0.9]: https://github.com/metarhia/impress/compare/v2.0.8...v2.0.9
[2.0.8]: https://github.com/metarhia/impress/compare/v2.0.7...v2.0.8
[2.0.7]: https://github.com/metarhia/impress/compare/v2.0.6...v2.0.7
[2.0.6]: https://github.com/metarhia/impress/compare/v2.0.5...v2.0.6
[2.0.5]: https://github.com/metarhia/impress/compare/v2.0.4...v2.0.5
[2.0.4]: https://github.com/metarhia/impress/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/metarhia/impress/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/metarhia/impress/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/metarhia/impress/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/metarhia/impress/compare/v1.0.9...v2.0.0
[1.0.9]: https://github.com/metarhia/impress/releases/tag/v1.0.9
