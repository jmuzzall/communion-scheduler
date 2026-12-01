const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const router = express.Router();
const { get, all, run } = require('../db');
const { requirePerson, hasSuperAdmin } = require('../core/auth');
const staging = require('../core/staging');
const { sendEmail } = require('../services/mailer');
const { eligibleMinistries, MINISTRY_NAMES } = require('../core/eligibility');
const { upcomingServiceDays, formatDay, todayIso, addMonths } = require('../core/calendar');
const engine = require('../core/engine');
const { emailStaff, appUrl: siteUrl } = require('../core/notify');
const { CAMPUSES } = require('../core/schema');

const security = require('../core/security');
const { endSessionsFor } = require('../core/sessionStore');

const LINK_MINUTES = 60;
const SET_PASSWORD_WINDOW_MS = 30 * 60 * 1000; // link-only accounts can set a first password this soon after signing in
// Compared against when the email isn't found, so a wrong email takes as long as a wrong password
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password-' + crypto.randomBytes(8).toString('hex'), 10);

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// APP_URL is required on Fly (server.js), so links never come from the request's Host header there.
function appUrl(req) {
  return process.env.APP_URL || `${req.protocol}://${req.get('host')}`;
}

// A fresh session ID at every sign-in (prevents session fixation).
function signIn(req, person, done) {
  req.session.regenerate(err => {
    if (err) return done(err);
    req.session.personId = person.id;
    req.session.signedInAt = Date.now();
    req.session.save(done);
  });
}

function findPerson(email) {
  const p = get('SELECT * FROM people WHERE email = ?', [String(email || '').trim().toLowerCase()]);
  return p && staging.isAllowed(p.email) ? p : null;
}

function passwordProblem(password, confirm, person) {
  return security.passwordProblem(password, confirm, person);
}

const SIGNIN_FAIL = "That email and password don't match. If you haven't set a password, or forgot it, use Email me a sign-in link.";
const signinPage = (res, opts) => res.render('hub/signin', { step: 'signin', email: '', error: null, notice: null, token: null, ...opts });

router.get('/', (req, res) => {
  if (!hasSuperAdmin()) return res.redirect('/setup');
  res.redirect(req.person ? '/me' : '/signin');
});

// ─── First-time setup ───────────────────────────────
// When SETUP_TOKEN is set, the setup page only works from a link carrying that token.
function setupTokenOk(token) {
  const expected = process.env.SETUP_TOKEN;
  if (!expected) return true;
  const a = Buffer.from(String(token || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.get('/setup', (req, res) => {
  if (hasSuperAdmin()) return res.redirect('/signin');
  if (!setupTokenOk(req.query.token)) return res.status(403).send('Setup needs the setup link from whoever deployed this app.');
  res.render('hub/setup', { error: null, values: {}, token: req.query.token || '' });
});

router.post('/setup', (req, res, next) => {
  if (hasSuperAdmin()) return res.redirect('/signin');
  if (!security.limits.setupByIp.hit(security.clientIp(req))) return res.status(429).send('Too many attempts. Try again in an hour.');
  if (!setupTokenOk(req.body.token)) return res.status(403).send('Setup needs the setup link from whoever deployed this app.');
  const { name, email, password, confirm, token } = req.body;
  const values = { name, email };
  const cleanEmail = String(email || '').trim().toLowerCase();
  const fail = error => res.render('hub/setup', { error, values, token });
  if (!String(name || '').trim()) return fail('Enter your name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) return fail('Enter a valid email address.');
  if (!staging.isAllowed(cleanEmail)) return fail('On the test copy, the first administrator must be on the tester list.');
  const problem = passwordProblem(password, confirm, { name, email: cleanEmail });
  if (problem) return fail(problem);

  let person = get('SELECT * FROM people WHERE email = ?', [cleanEmail]);
  const hash = bcrypt.hashSync(password, 10);
  if (person) {
    run('UPDATE people SET password_hash = ? WHERE id = ?', [hash, person.id]);
  } else {
    run('INSERT INTO people (name, email, password_hash) VALUES (?,?,?)', [name.trim(), cleanEmail, hash]);
    person = get('SELECT * FROM people WHERE email = ?', [cleanEmail]);
  }
  run("INSERT INTO role_grants (person_id, role) VALUES (?, 'super')", [person.id]);
  run('INSERT INTO audit_log (actor_person_id, action, details) VALUES (?,?,?)', [person.id, 'setup_super_admin', cleanEmail]);
  signIn(req, person, err => {
    if (err) return next(err);
    res.redirect('/admin/people?success=' + encodeURIComponent('You are set up as the first administrator. Import the officer roster to get started.'));
  });
});

// ─── Sign in ───────────────────────────────────────
// One page: email and password, or email yourself a sign-in link. Replies never reveal whether an email
// is on the roster or has a password.
router.get('/signin', (req, res) => {
  if (!hasSuperAdmin()) return res.redirect('/setup');
  if (req.person) return res.redirect('/me');
  signinPage(res, {});
});

router.post('/signin', (req, res, next) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const ip = security.clientIp(req);
  if (security.limits.passwordByIp.blocked(ip) || security.accountLocked(email)) {
    return res.status(429).render('hub/signin', { step: 'signin', email, notice: null, token: null,
      error: 'Too many sign-in attempts. Wait 15 minutes and try again, or use Email me a sign-in link.' });
  }
  const person = findPerson(email);
  const ok = bcrypt.compareSync(String(req.body.password || ''), (person && person.password_hash) || DUMMY_HASH) && !!(person && person.password_hash);
  if (!ok) {
    security.limits.passwordByIp.hit(ip);
    security.recordPasswordFailure(email);
    return signinPage(res.status(401), { email, error: SIGNIN_FAIL });
  }
  security.recordPasswordSuccess(email);
  signIn(req, person, err => (err ? next(err) : res.redirect('/me')));
});

router.post('/signin/link', async (req, res, next) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return signinPage(res, { email, error: 'Enter your email address.' });
    if (!security.limits.linkByIp.hit(security.clientIp(req))) {
      return signinPage(res.status(429), { email, error: 'Too many sign-in emails were requested from this network. Try again in an hour.' });
    }
    const person = findPerson(email);
    // Per-person limit is applied silently, so the reply is the same whether or not the email is on the roster
    if (person && security.limits.linkByEmail.hit(email)) {
      const token = crypto.randomBytes(32).toString('hex');
      const expires = new Date(Date.now() + LINK_MINUTES * 60 * 1000).toISOString();
      run('UPDATE person_login_tokens SET used = 1 WHERE person_id = ? AND used = 0', [person.id]); // only the newest link works
      run('INSERT INTO person_login_tokens (person_id, token, expires_at) VALUES (?,?,?)', [person.id, security.hashToken(token), expires]);
      const link = `${appUrl(req)}/signin/link/${token}`;
      await sendEmail(person.email, 'Your MPC Officer Service sign-in link',
        `<p>Hi ${escapeHtml(person.name)},</p><p>Use this link to sign in to MPC Officer Service. It works once and expires in ${LINK_MINUTES} minutes.</p><p><a href="${link}">Sign in</a></p><p>If you didn't ask for this, you can ignore this email.</p>`,
        `Hi ${person.name}, sign in to MPC Officer Service: ${link} (works once, expires in ${LINK_MINUTES} minutes). If you didn't ask for this, ignore this email.`);
    }
    signinPage(res, { step: 'link_sent', email,
      notice: `If ${email} is on the officer roster, a sign-in link is on its way. It works once and expires in ${LINK_MINUTES} minutes. Check your spam folder if it doesn't arrive.` });
  } catch (e) { next(e); }
});

function validLink(token) {
  if (!/^[a-f0-9]{64}$/.test(String(token || ''))) return null;
  const row = get('SELECT * FROM person_login_tokens WHERE token = ? AND used = 0', [security.hashToken(token)]);
  if (!row || new Date(row.expires_at) < new Date()) return null;
  const person = get('SELECT * FROM people WHERE id = ?', [row.person_id]);
  return person && staging.isAllowed(person.email) ? { row, person } : null;
}
const LINK_EXPIRED = 'That sign-in link has expired or was already used. Enter your email to get a new one.';

// Opening the link only shows a button: email security scanners open links automatically, and must not
// use up the link or sign anyone in.
router.get('/signin/link/:token', (req, res) => {
  if (!validLink(req.params.token)) return signinPage(res, { error: LINK_EXPIRED });
  signinPage(res, { step: 'confirm_link', token: req.params.token });
});

router.post('/signin/link/confirm', (req, res, next) => {
  const found = validLink(req.body.token);
  if (!found) return signinPage(res, { error: LINK_EXPIRED });
  run('UPDATE person_login_tokens SET used = 1 WHERE id = ?', [found.row.id]);
  security.recordPasswordSuccess(found.person.email);
  signIn(req, found.person, err => (err ? next(err) : res.redirect('/me')));
});

router.post('/signout', (req, res) => {
  req.session.destroy(() => { res.clearCookie('mpc.sid'); res.redirect('/signin'); });
});
router.get('/signout', (req, res) => res.redirect(req.person ? '/me' : '/signin')); // signing out needs the button (POST)

// ─── My Sundays ────────────────────────────────────
router.get('/me', requirePerson, (req, res) => {
  const today = todayIso();
  const days = upcomingServiceDays(today, 13);
  const until = days.length ? days[days.length - 1].date : today;
  const away = new Map(all('SELECT * FROM unavailability WHERE person_id = ?', [req.person.id]).map(u => [u.service_day_id, u]));
  const duties = engine.upcomingFor(req.person.id, today, until);
  const pendingSwaps = all("SELECT COUNT(*) AS c FROM swaps WHERE target_id = ? AND status = 'pending'", [req.person.id])[0].c;
  const openSignups = ['communion', 'prayer'].filter(m => eligibleMinistries(req.person).includes(m)).map(m => {
    const events = engine.upcomingEvents(m, today, addMonths(today, engine.SIGNUP_WINDOW_MONTHS)).filter(engine.isOpen)
      .filter(e => !engine.eventAssignments(e.id).some(a => a.person_id === req.person.id))
      .filter(e => engine.eventSlots(e).some(s => s.open > 0));
    return { ministry: m, name: MINISTRY_NAMES[m], count: events.length };
  });
  const isDeacon = eligibleMinistries(req.person).includes('duty');
  const dutyPrompts = isDeacon ? all("SELECT * FROM seasons WHERE ministry = 'duty' AND status = 'collecting' AND (availability_deadline IS NULL OR availability_deadline >= ?) ORDER BY start_date", [today])
    .filter(s => !get('SELECT 1 FROM season_submissions WHERE season_id = ? AND person_id = ?', [s.id, req.person.id]))
    .map(s => ({ id: s.id, label: s.label, deadline: s.availability_deadline ? formatDay(s.availability_deadline) : null })) : [];
  const openSpecials = isDeacon ? engine.upcomingEvents('duty', today, addMonths(today, 12)).filter(e => e.kind === 'special' && engine.isOpen(e))
    .filter(e => !engine.eventAssignments(e.id).some(a => a.person_id === req.person.id))
    .map(e => ({ id: e.id, title: e.title })) : [];
  res.render('hub/me', {
    dutyPrompts, openSpecials,
    page: 'me',
    days: days.map(d => ({
      ...d, display: formatDay(d.date), away: away.get(d.id) || null,
      duties: duties.filter(a => a.date === d.date).map(a => ({
        id: a.id, ministry: MINISTRY_NAMES[a.ministry], ministryKey: a.ministry, label: engine.describePosition(a),
      })),
    })),
    ministries: eligibleMinistries(req.person).map(k => ({ key: k, name: MINISTRY_NAMES[k] })),
    openSignups, pendingSwaps,
    success: req.query.success || null,
    error: req.query.error || null,
  });
});

router.post('/me/away', requirePerson, async (req, res) => {
  const day = get('SELECT * FROM service_days WHERE id = ?', [req.body.service_day_id]);
  if (!day || day.date < todayIso()) return res.redirect('/me?error=' + encodeURIComponent('Choose an upcoming Sunday.'));
  const reason = String(req.body.reason || '').trim().slice(0, 200) || null;
  run('DELETE FROM unavailability WHERE person_id = ? AND service_day_id = ?', [req.person.id, day.id]);
  run("INSERT INTO unavailability (person_id, service_day_id, reason, source) VALUES (?,?,?,'self')", [req.person.id, day.id, reason]);

  // Already scheduled that day: tell staff so they can find a replacement.
  const scheduled = engine.upcomingFor(req.person.id, day.date, day.date);
  if (scheduled.length) {
    await emailStaff(`${req.person.name} marked ${formatDay(day.date)} away but is scheduled`, [
      `${req.person.name} marked ${formatDay(day.date)} away${reason ? ` (${reason})` : ''} and is still scheduled for:`,
      ...scheduled.map(a => `${MINISTRY_NAMES[a.ministry]}: ${engine.describePosition(a)}`),
      'They can propose a swap, or you can reassign the slot from the schedule.',
    ], { url: `${siteUrl()}/admin/board?month=${day.date.slice(0, 7)}`, label: 'Open the month board' });
    return res.redirect('/me?success=' + encodeURIComponent(`Marked away on ${formatDay(day.date)}. You're still scheduled that day, so staff were told; propose a swap if you can.`));
  }
  res.redirect('/me?success=' + encodeURIComponent(`Marked away on ${formatDay(day.date)}. This applies to every ministry.`));
});

router.post('/me/away/:dayId/remove', requirePerson, (req, res) => {
  run('DELETE FROM unavailability WHERE person_id = ? AND service_day_id = ?', [req.person.id, req.params.dayId]);
  run('DELETE FROM availability_exceptions WHERE person_id = ? AND service_day_id = ?', [req.person.id, req.params.dayId]);
  res.redirect('/me?success=' + encodeURIComponent('You are available again that Sunday.'));
});

// ─── Profile ───────────────────────────────────────
// Someone without a password signed in by emailed link; they may set one only soon after doing so.
const canSetFirstPassword = req => !!(req.session.signedInAt && Date.now() - req.session.signedInAt < SET_PASSWORD_WINDOW_MS);

router.get('/me/profile', requirePerson, (req, res) => {
  res.render('hub/profile', { page: 'profile', campuses: CAMPUSES, success: req.query.success || null, error: null,
    hasPassword: !!req.person.password_hash, canSetFirstPassword: canSetFirstPassword(req) });
});

router.post('/me/profile', requirePerson, (req, res) => {
  const { preferred_campus, phone, notify_email, notify_sms, current_password, new_password, confirm } = req.body;
  const hasPassword = !!req.person.password_hash;
  const fail = error => res.status(400).render('hub/profile', { page: 'profile', campuses: CAMPUSES, success: null, error, hasPassword, canSetFirstPassword: canSetFirstPassword(req) });
  if (!CAMPUSES.includes(preferred_campus)) return fail('Choose McLean or Herndon.');
  let passwordChanged = false;
  if (new_password) {
    // Changing a password needs the current one (or, with none yet, a recent emailed-link sign-in), so a
    // borrowed or unattended session can't be turned into a permanent takeover.
    if (hasPassword) {
      if (security.accountLocked(req.person.email)) return fail('Too many wrong passwords. Wait 15 minutes and try again.');
      if (!bcrypt.compareSync(String(current_password || ''), req.person.password_hash)) {
        security.recordPasswordFailure(req.person.email);
        return fail('Your current password is incorrect.');
      }
    } else if (!canSetFirstPassword(req)) {
      return fail('To set a password, sign out, sign in again with an emailed link, then set it within 30 minutes.');
    }
    const problem = passwordProblem(new_password, confirm, req.person);
    if (problem) return fail(problem);
    run('UPDATE people SET password_hash = ? WHERE id = ?', [bcrypt.hashSync(new_password, 10), req.person.id]);
    endSessionsFor(req.person.id, req.sessionID); // signs this person out everywhere else
    run('INSERT INTO audit_log (actor_person_id, action, details) VALUES (?,?,?)', [req.person.id, 'password_change', '{}']);
    passwordChanged = true;
  }
  run(`UPDATE people SET preferred_campus = ?, phone = ?, notify_email = ?, notify_sms = ?, updated_at = datetime('now') WHERE id = ?`,
    [preferred_campus, String(phone || '').trim() || null, notify_email ? 1 : 0, notify_sms ? 1 : 0, req.person.id]);
  res.redirect('/me/profile?success=' + encodeURIComponent(passwordChanged ? 'Profile saved. Your password was changed and you were signed out on other devices.' : 'Profile saved.'));
});

module.exports = router;
