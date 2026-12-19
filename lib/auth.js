'use strict';

const { metarhia } = require('./deps.js');

const accounts = new Map();
// Stored sessions in the order of their last use, the oldest first
const sessions = new Map();
// Last use of sessions attached to connections, stored here or not
const attached = new WeakMap();
// Attached sessions found in the store once: gone means deleted or expired
const owned = new WeakSet();

// A session expires when it is not used for `expire` ms, zero means never
module.exports = ({ characters, secret, length, expire = 0 }) => {
  const isOutdated = (lastUsed) =>
    expire > 0 && Date.now() - lastUsed >= expire;

  const store = (token, session) => {
    sessions.delete(token);
    sessions.set(token, { token, session, lastUsed: Date.now() });
  };

  const use = (token) => {
    for (const entry of sessions.values()) {
      if (!isOutdated(entry.lastUsed)) break;
      sessions.delete(entry.token);
    }
    const found = sessions.get(token);
    // The clock can be set back, then the order does not tell the age
    if (!found || isOutdated(found.lastUsed)) return null;
    store(token, found.session);
    return found.session;
  };

  return {
    generateToken() {
      return metarhia.metautil.generateToken(secret, characters, length);
    },

    async saveSession(token, data) {
      const session = use(token);
      if (session) session.data = data;
    },

    async createSession(token, data, fields = {}) {
      store(token, { token, data, ...fields });
    },

    async readSession(token) {
      return use(token);
    },

    async deleteSession(token) {
      sessions.delete(token);
    },

    // These two get the session that Metacom keeps on an open connection
    touchSession(session) {
      if (use(session.token)) owned.add(session);
      attached.set(session, Date.now());
    },

    isSessionExpired(session) {
      if (use(session.token)) return false;
      if (owned.has(session)) return true;
      const lastUsed = attached.get(session);
      return lastUsed !== undefined && isOutdated(lastUsed);
    },

    async registerUser(login, password) {
      accounts.set(login, { login, password });
    },

    async getUser(login) {
      return accounts.get(login);
    },
  };
};
