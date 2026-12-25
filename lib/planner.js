'use strict';

const { randomUUID } = require('node:crypto');
const fsp = require('node:fs').promises;
const path = require('node:path');
const metautil = require('metautil');
const { MAX_TIMER_MS } = require('../schemas/fields.js');
const { errorText, logText } = require('./log.js');
const { queueOptions } = require('./queue.js');
const { NoThreadError, runOnPool } = require('./pool.js');

const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = 1000;
// As add makes it
const TASK_ID = /^\d{4}-\d{2}-\d{2}-id-\d+$/;

// Dates count in UTC, as in nextEvent of Metautil
const untilMidnight = () => DAY_MS - (Date.now() % DAY_MS);

// nextEvent gives 0 for another day and for the current minute. Without
// the time and with an interval the event is ahead only on its own day
const isToday = (every) => {
  const day = { ...every, hh: -1, mm: -1, ms: 1 };
  return metautil.nextEvent(day) > 0;
};

class Planner {
  constructor(dir, config, { applications, console }) {
    this.path = dir;
    this.applications = applications;
    this.console = console;
    this.tasks = new Map();
    this.nextId = 0;
    this.now = metautil.nowDate();
    // Tasks of one name share its slots
    const options = queueOptions({ concurrency: 1, ...config });
    this.topics = new metautil.KeyedSemaphore(options);
    this.running = false;
    return this.init();
  }

  // Tasks wait for their applications, the server opens the planner
  // when they have started
  open() {
    if (this.running) return;
    this.running = true;
    for (const id of Array.from(this.tasks.keys())) this.start(id);
  }

  // Shutdown stops the timers, the files stay for the next start
  close() {
    this.running = false;
    const pending = [];
    for (const task of this.tasks.values()) {
      clearTimeout(task.timer);
      task.timer = null;
      if (task.executing && !task.lastStart) this.keepDue(task);
      if (task.saving) pending.push(task.saving);
    }
    return Promise.all(pending);
  }

  async init() {
    await metautil.ensureDirectory(this.path);
    const options = { withFileTypes: true };
    const logError = (error) => void this.console.error(error.stack);
    const files = await fsp.readdir(this.path, options).catch(logError);
    const names = [];
    for (const file of files ?? []) {
      const { name } = file;
      if (file.isDirectory() || !name.endsWith('.json')) continue;
      names.push(name);
      const [date, id] = metautil.split(name, '-id-');
      if (date !== this.now) continue;
      const nextId = parseInt(id, 10) + 1;
      if (nextId > this.nextId) this.nextId = nextId;
    }
    for (const name of names) {
      try {
        const data = await fsp.readFile(path.join(this.path, name), 'utf8');
        this.restore(JSON.parse(data));
      } catch (error) {
        this.console.error(`${name}: ${errorText(error)}`);
      }
    }
    return this;
  }

  restore(data) {
    const { id, app, name, every, args, run } = data;
    // The id names the file of the task, so it never holds a path
    const isName = typeof id === 'string' && id && path.basename(id) === id;
    if (!isName) throw new Error('Wrong id of a task');
    if (this.tasks.has(id)) return;
    const task = {
      id,
      app,
      name,
      record: data,
      saving: null,
      every: metautil.parseEvery(every),
      success: undefined,
      result: null,
      error: null,
      lastStart: 0,
      lastEnd: 0,
      executing: false,
      runCount: 0,
      timer: null,
      args,
      run,
    };
    this.tasks.set(id, task);
    this.start(id);
  }

  async add(taskRecord) {
    const now = metautil.nowDate();
    if (this.now !== now) {
      this.nextId = 0;
      this.now = now;
    }
    const id = `${now}-id-${this.nextId}`;
    if (this.tasks.has(id)) {
      this.console.error(new Error(`Task ${id} already exists`));
      return '';
    }
    const task = { ...taskRecord, id, due: undefined };
    const every = metautil.parseEvery(task.every);
    const next = metautil.nextEvent(every);
    if (next === -1) {
      const error = new Error(`Can't schedule a task ${id} in the past`);
      this.console.error(error);
      return '';
    }
    this.nextId++;
    // Stored first: a task due now can finish and remove its file at once
    const filePath = path.join(this.path, `${id}.json`);
    try {
      const data = JSON.stringify(task);
      await fsp.writeFile(filePath, data, { flag: 'wx' });
    } catch (error) {
      this.console.error(error.stack);
      return '';
    }
    this.restore(task);
    return id;
  }

  // A one-time task that has to wait is still due after a restart
  keepDue(task) {
    if (task.every.ms !== -1 || task.record.due || task.saving) return;
    task.saving = this.markDue(task);
  }

  async markDue(task) {
    const file = path.join(this.path, `${task.id}.json`);
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      const data = JSON.stringify({ ...task.record, due: true });
      await fsp.writeFile(temp, data, { flag: 'wx' });
      await fsp.rename(temp, file);
      task.record.due = true;
    } catch (error) {
      this.console.error(error.stack);
      if (error.code !== 'EEXIST') await fsp.unlink(temp).catch(() => {});
    }
  }

  // An id can come from a client. An unknown one of another form names no
  // file here
  async remove(id) {
    const task = this.tasks.get(id);
    if (!task && !TASK_ID.test(id)) return;
    if (task) {
      this.tasks.delete(id);
      clearTimeout(task.timer);
      if (task.saving) await task.saving;
    }
    const filePath = path.join(this.path, `${id}.json`);
    try {
      await fsp.unlink(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.console.error(error.stack);
      }
    }
  }

  async stop(name = '') {
    const ids = [];
    for (const task of this.tasks.values()) {
      if (name === '' || name === task.name) ids.push(task.id);
    }
    await Promise.all(ids.map((id) => this.remove(id)));
  }

  // A task for another day asks again at the next midnight
  start(id) {
    const task = this.tasks.get(id);
    if (!task || task.timer || !this.running) return;
    const run = () => this.execute(task);
    if (task.every.ms === -1 && task.record.due === true) return void run();
    const next = metautil.nextEvent(task.every);
    if (next === -1) {
      this.fail(task, 'The time has passed');
      return void this.remove(id);
    }
    if (next > 0) return void this.wait(task, next, run);
    if (isToday(task.every)) return void run();
    this.wait(task, untilMidnight(), () => this.start(id));
  }

  // A longer delay would make setTimeout fire at once
  wait(task, remaining, done) {
    const delay = Math.min(remaining, MAX_TIMER_MS);
    task.timer = setTimeout(() => {
      const left = remaining - delay;
      if (left > 0) return void this.wait(task, left, done);
      task.timer = null;
      done();
    }, delay);
  }

  active(task) {
    return this.running && this.tasks.get(task.id) === task;
  }

  // A task without an interval runs once and is removed. If it could not
  // start, it stays due and tries again soon.
  async execute(task) {
    if (task.executing) {
      return void this.fail(task, 'Already started task');
    }
    const once = task.every.ms === -1;
    task.executing = true;
    const hasRun = await this.attempt(task);
    if (task.saving) await task.saving;
    task.saving = null;
    task.executing = false;
    task.success = !task.error;
    if (hasRun) {
      task.lastEnd = Date.now();
      task.runCount++;
      if (once) {
        await this.remove(task.id);
        return;
      }
    }
    if (!this.active(task)) return;
    if (once) this.wait(task, RETRY_MS, () => this.execute(task));
    else this.start(task.id);
  }

  // Returns whether a worker got the job, then the task counts as run
  async attempt(task) {
    const { topics } = this;
    const { name } = task;
    task.error = null;
    task.result = null;
    if (topics.get(name)?.counter === 0) this.keepDue(task);
    let hasWaited = false;
    try {
      const wait = topics.take(name);
      if (wait) {
        await wait;
        hasWaited = true;
      }
    } catch (error) {
      task.error = error;
      this.fail(task, error.message);
      return false;
    }
    try {
      // The task can be removed while it waits
      if (hasWaited && !this.active(task)) return false;
      task.result = await this.invoke(task);
      return true;
    } catch (error) {
      task.error = error;
      if (error instanceof NoThreadError) {
        if (!this.active(task)) return false;
        this.keepDue(task);
        this.fail(task, error.message);
        return false;
      }
      this.console.error(errorText(error));
      return true;
    } finally {
      topics.leave(name);
    }
  }

  async invoke(task) {
    const app = this.applications.get(task.app);
    if (!app) {
      const taskJson = JSON.stringify(task);
      throw new Error(`No application for task: ${taskJson}`);
    }
    const request = { method: task.run, args: task.args };
    const canStart = () => {
      if (!this.active(task)) return false;
      task.lastStart = Date.now();
      return true;
    };
    return runOnPool(app, request, canStart);
  }

  fail(task, reason) {
    const { id, name, run, args } = task;
    const argsJson = JSON.stringify(args);
    const target = `${name} (${id}) ${run}(${argsJson})`;
    const msg = `${reason}, can't execute: ${target}`;
    this.console.error(logText(msg));
  }
}

module.exports = { Planner };
