'use strict';

const fsp = require('node:fs').promises;
const path = require('node:path');
const metautil = require('metautil');
const { Queue } = require('./queue.js');
const { runOnPool } = require('./pool.js');

const MAX_TIMER_MS = 2 ** 31 - 1;
const DAY_MS = 24 * 60 * 60 * 1000;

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
    this.config = { concurrency: 1, ...config };
    this.applications = applications;
    this.console = console;
    this.tasks = new Map();
    this.nextId = 0;
    this.now = metautil.nowDate();
    this.topics = new Map();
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
    for (const task of this.tasks.values()) {
      clearTimeout(task.timer);
      task.timer = null;
    }
  }

  async init() {
    await metautil.ensureDirectory(this.path);
    try {
      const files = await fsp.readdir(this.path, { withFileTypes: true });
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (file.isDirectory()) continue;
        const { name } = file;
        if (!name.endsWith('.json')) continue;
        const base = path.basename(name, '.json');
        const parts = metautil.split(base, '-id-');
        const date = parts[0];
        const id = parts[1];
        if (date === this.now) {
          const nextId = parseInt(id, 10) + 1;
          if (nextId > this.nextId) this.nextId = nextId;
        }
        const data = await fsp.readFile(path.join(this.path, name), 'utf8');
        this.restore(JSON.parse(data));
      }
    } catch (error) {
      this.console.error(error.stack);
    }
    return this;
  }

  restore(data) {
    const { id, app, name, every, args, run } = data;
    if (this.tasks.has(id)) return;
    const task = {
      id,
      app,
      name,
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
    const task = { ...taskRecord, id };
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
      await fsp.writeFile(filePath, data);
    } catch (error) {
      this.console.error(error.stack);
    }
    this.restore(task);
    return id;
  }

  async remove(id) {
    const task = this.tasks.get(id);
    if (task) {
      this.tasks.delete(id);
      clearTimeout(task.timer);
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
    const next = metautil.nextEvent(task.every);
    if (next === -1) {
      this.fail(task, 'The time has passed');
      return void this.remove(id);
    }
    const run = () => this.execute(task);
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

  // A task without an interval runs once and is removed
  async execute(task) {
    if (task.executing) {
      return void this.fail(task, 'Already started task');
    }
    task.lastStart = Date.now();
    task.executing = true;
    task.error = null;
    task.result = null;
    const { name } = task;
    let queue = this.topics.get(name);
    if (!queue) {
      queue = new Queue(this.config);
      this.topics.set(name, queue);
    }
    let acquired = false;
    try {
      const wait = queue.take();
      if (wait) await wait;
      acquired = true;
      task.result = await this.invoke(task);
    } catch (error) {
      task.error = error;
      if (acquired) this.console.error(error.stack);
      else this.fail(task, error.message);
    } finally {
      if (acquired) queue.leave();
      if (queue.empty) this.topics.delete(name);
    }
    task.success = !task.error;
    task.lastEnd = Date.now();
    task.executing = false;
    task.runCount++;
    const once = task.every.ms === -1;
    if (once) await this.remove(task.id);
    else this.start(task.id);
  }

  async invoke(task) {
    const app = this.applications.get(task.app);
    if (!app) {
      const taskJson = JSON.stringify(task);
      throw new Error(`No application for task: ${taskJson}`);
    }
    const request = { method: task.run, args: task.args };
    return runOnPool(app, request);
  }

  fail(task, reason) {
    const { id, name, run, args } = task;
    const argsJson = JSON.stringify(args);
    const target = `${name} (${id}) ${run}(${argsJson})`;
    const msg = `${reason}, can't execute: ${target}`;
    this.console.error(msg);
  }
}

module.exports = { Planner };
