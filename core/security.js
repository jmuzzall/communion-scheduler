// Security helpers: rate limits, the anti-forgery (CSRF) check, password rules and sign-in link hashing.
const crypto = require('crypto');

// ── Rate limits ───────────────────────────────────────────
// In memory: the app runs on one machine. Each limiter counts events per key in a sliding window; once
// over the limit the key is blocked until the window passes. Failed passwords also lock the account,
// for longer after each lockout.
function limiter({ max, windowMs }) {
  const hits = new Map(); // key -> [timestamps]
  return {
    hit(key) {
      const now = Date.now();
      const list = (hits.get(key) || []).filter(t => now - t < windowMs);
      list.push(now);
      hits.set(key, list);
      return list.length <= max;
    },
    blocked(key) {
      const now = Date.now();
      const list = (hits.get(key) || []).filter(t => now - t < windowMs);
      hits.set(key, list);
      return list.length >= max;
    },
    reset(key) { hits.delete(key); },
    _clear() { hits.clear(); },
  };
}

const MIN = 60 * 1000;
const limits = {
  passwordByIp: limiter({ max: 20, windowMs: 15 * MIN }),   // wrong passwords from one network address
  linkByIp: limiter({ max: 10, windowMs: 60 * MIN }),       // sign-in emails requested from one address
  linkByEmail: limiter({ max: 3, windowMs: 60 * MIN }),     // sign-in emails to one person
  setupByIp: limiter({ max: 10, windowMs: 60 * MIN }),
};

// Account lockout after repeated wrong passwords: 5 failures lock for 15 minutes, doubling each time (max 24 h).
const lockouts = new Map(); // email -> { fails, lockedUntil, level }
const LOCK_AFTER = 5;
function accountLocked(email) {
  const l = lockouts.get(email);
  return !!(l && l.lockedUntil && l.lockedUntil > Date.now());
}
function recordPasswordFailure(email) {
  const l = lockouts.get(email) || { fails: 0, lockedUntil: 0, level: 0 };
  l.fails++;
  if (l.fails >= LOCK_AFTER) {
    l.lockedUntil = Date.now() + Math.min(15 * MIN * 2 ** l.level, 24 * 60 * MIN);
    l.level++;
    l.fails = 0;
  }
  lockouts.set(email, l);
}
function recordPasswordSuccess(email) { lockouts.delete(email); }

function clientIp(req) {
  return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

// ── Anti-forgery (CSRF) ───────────────────────────────────
// Double-submit: a random token in an HttpOnly cookie must match the token in each form. Another site
// can't read or set the cookie, so it can't build a matching form. Multipart forms carry it in the URL.
const CSRF_COOKIE = 'mpc.csrf';
function csrf(req, res, next) {
  let token = req.cookies && req.cookies[CSRF_COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) {
    token = crypto.randomBytes(32).toString('hex');
    res.cookie(CSRF_COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: req.app.get('env') === 'production', path: '/' });
    if (req.cookies) req.cookies[CSRF_COOKIE] = token;
  }
  res.locals.csrfToken = token;
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const sent = (req.body && req.body._csrf) || (req.query && req.query._csrf) || req.get('x-csrf-token') || '';
  const a = Buffer.from(String(sent)), b = Buffer.from(token);
  if (a.length === b.length && crypto.timingSafeEqual(a, b)) return next();
  res.status(403).render('hub/error', { page: null, title: 'Please try again', message: 'That form had expired. Go back, refresh the page and try again.' });
}

// ── Passwords ────────────────────────────────────────────
const MIN_PASSWORD = 8;
// The most common passwords and keyboard patterns, refused outright.
const COMMON = new Set(`password password1 password12 password123 passw0rd p@ssword p@ssw0rd 12345678 123456789 1234567890
 87654321 11111111 00000000 12341234 qwertyui qwerty12 qwerty123 qwertyuiop asdfghjk asdfasdf zxcvbnm1 iloveyou
 iloveyou1 sunshine princess football baseball welcome welcome1 welcome123 letmein1 letmein123 trustno1 superman
 starwars dragon12 monkey12 abc12345 abcd1234 abcdefgh 1q2w3e4r 1qaz2wsx changeme changeme1 admin123 administrator
 jesus123 jesuschrist blessed1 blessing faithful hallelujah church123 presbyterian mcleanpres mclean123 mpcofficer
 jordan23 michael1 shadow12 master12 computer internet whatever freedom1 baseball1 football1 christmas easter123
 summer2024 summer2025 summer2026 winter2025 winter2026 spring2026 fall2026 autumn2026 password2025 password2026`
  .split(/\s+/).filter(Boolean));

function passwordProblem(password, confirm, person) {
  const pw = String(password || '');
  if (pw.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (confirm !== undefined && pw !== confirm) return "The two passwords don't match.";
  const lower = pw.toLowerCase();
  if (COMMON.has(lower) || /^(.)\1+$/.test(pw) || /^(0123456789|123456789|abcdefgh)/.test(lower)) {
    return 'That password is too common. Choose something harder to guess.';
  }
  if (person) {
    const local = String(person.email || '').toLowerCase().split('@')[0];
    const nameParts = String(person.name || '').toLowerCase().split(/\s+/).filter(n => n.length >= 3);
    if ((local && lower.includes(local)) || nameParts.some(n => lower === n || lower.replace(/[^a-z]/g, '') === n)) {
      return "Don't use your name or email address as your password.";
    }
  }
  return null;
}

// ── Sign-in links ────────────────────────────────────────
// Only a hash of each link's token is stored, so a copy of the database doesn't contain usable links.
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

module.exports = {
  limits, limiter, accountLocked, recordPasswordFailure, recordPasswordSuccess, clientIp,
  csrf, CSRF_COOKIE, MIN_PASSWORD, passwordProblem, hashToken,
  _reset() { Object.values(limits).forEach(l => l._clear()); lockouts.clear(); },
};
