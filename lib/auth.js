'use strict';

const { metarhia } = require('./deps.js');

// The built-in provider keeps its state in memory, each one its own. A
// session expires when it is not used for `expire` ms, zero means never.
module.exports = ({ characters, secret, length, expire = 0 }) => {
  const accounts = new Map();
  // Records by token in the order of their last use, the oldest first
  const sessions = new Map();
  // Records of the sessions that Metacom keeps on open connections. One
  // without session data was never stored here, the application keeps it.
  const attached = new WeakMap();

  const isOutdated = (record) =>
    expire > 0 && Date.now() - record.lastUsed >= expire;

  const removeOutdated = () => {
    for (const record of sessions.values()) {
      if (!isOutdated(record)) return;
      sessions.delete(record.token);
    }
  };

  // Finds a stored session that is still valid and counts it as used
  const use = (token) => {
    removeOutdated();
    const record = sessions.get(token);
    // The clock can be set back, then the order does not tell the age
    if (!record || isOutdated(record)) return null;
    const now = Date.now();
    if (record.lastUsed === now) return record;
    record.lastUsed = now;
    sessions.delete(token);
    sessions.set(token, record);
    return record;
  };

  return {
    generateToken() {
      const { generateToken } = metarhia.metautil;
      const token = generateToken(secret, characters, length);
      if (!token) throw new Error('No token with the settings in sessions.js');
      return token;
    },

    async saveSession(token, data) {
      const record = use(token);
      if (record) record.session.data = data;
    },

    async createSession(token, data, fields = {}) {
      const session = { token, data, ...fields };
      sessions.delete(token);
      sessions.set(token, { token, session, lastUsed: Date.now() });
    },

    async readSession(token) {
      return use(token)?.session ?? null;
    },

    async deleteSession(token) {
      sessions.delete(token);
    },

    // Takes the session of an open connection, counts its use and tells
    // whether it is still valid: neither deleted nor expired
    useSession(session) {
      const { token } = session;
      const stored = use(token);
      const known = attached.get(session);
      if (stored) {
        if (known !== stored) attached.set(session, stored);
        return true;
      }
      if (!known) {
        attached.set(session, { token, session: null, lastUsed: Date.now() });
        return true;
      }
      if (known.session || isOutdated(known)) return false;
      known.lastUsed = Date.now();
      return true;
    },

    async registerUser(login, password) {
      accounts.set(login, { login, password });
    },

    async getUser(login) {
      return accounts.get(login);
    },
  };
};
