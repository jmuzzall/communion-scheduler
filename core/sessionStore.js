// Sessions kept in the app database instead of memory, so they survive restarts and can be ended for
// one person (after a password change or when they're removed).
const session = require('express-session');
const { get, run } = require('../db');

const TOUCH_EVERY_MS = 60 * 60 * 1000; // refresh a session's expiry at most hourly, to limit disk writes

class DbSessionStore extends session.Store {
  constructor() {
    super();
    this.cleanup = setInterval(() => { try { run('DELETE FROM sessions WHERE expires < ?', [Date.now()]); } catch (e) { /* db not ready */ } }, TOUCH_EVERY_MS);
    this.cleanup.unref();
  }

  get(sid, cb) {
    try {
      const row = get('SELECT sess, expires FROM sessions WHERE sid = ?', [sid]);
      if (!row) return cb(null, null);
      if (row.expires < Date.now()) { run('DELETE FROM sessions WHERE sid = ?', [sid]); return cb(null, null); }
      cb(null, JSON.parse(row.sess));
    } catch (e) { cb(e); }
  }

  set(sid, sess, cb) {
    try {
      const expires = expiryOf(sess);
      run('INSERT OR REPLACE INTO sessions (sid, person_id, sess, expires) VALUES (?,?,?,?)', [sid, sess.personId || null, JSON.stringify(sess), expires]);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }

  touch(sid, sess, cb) {
    try {
      const row = get('SELECT expires FROM sessions WHERE sid = ?', [sid]);
      const expires = expiryOf(sess);
      if (row && expires - row.expires > TOUCH_EVERY_MS) run('UPDATE sessions SET expires = ? WHERE sid = ?', [expires, sid]);
      cb && cb(null);
    } catch (e) { cb && cb(e); }
  }

  destroy(sid, cb) {
    try { run('DELETE FROM sessions WHERE sid = ?', [sid]); cb && cb(null); } catch (e) { cb && cb(e); }
  }
}

function expiryOf(sess) {
  const e = sess && sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires).getTime() : NaN;
  return Number.isFinite(e) ? e : Date.now() + 24 * 60 * 60 * 1000;
}

// Signs a person out everywhere, optionally keeping the current session.
function endSessionsFor(personId, exceptSid) {
  run('DELETE FROM sessions WHERE person_id = ? AND sid != ?', [personId, exceptSid || '']);
}

module.exports = { DbSessionStore, endSessionsFor };
