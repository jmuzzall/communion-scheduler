require('dotenv').config();
const express = require('express');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const helmet = require('helmet');
const path = require('path');
const fs = require('fs');
const { getDb } = require('./db');
const { signupRouter } = require('./routes/signup');
const { adminScheduleRouter } = require('./routes/adminSchedule');
const security = require('./core/security');

const app = express();
const PORT = process.env.PORT || 3000;
const onFly = !!process.env.FLY_APP_NAME;
const production = app.get('env') === 'production';

if (onFly && !process.env.SESSION_SECRET) throw new Error('SESSION_SECRET must be set when running on Fly.');
// Sign-in links are built from APP_URL; without it they'd use the request's Host header, which an
// attacker controls (a forged link to their own site carrying a real token).
if (onFly && !process.env.APP_URL) throw new Error('APP_URL must be set when running on Fly.');
if (onFly && !production) console.warn('[Security] NODE_ENV is not "production": set it so errors are not shown in detail.');

// Runs as an ordinary user, not root: on Fly the data volume is mounted as root, so take ownership of it
// first, then give up root before opening the database or accepting requests.
function dropPrivileges() {
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  try {
    const { execSync } = require('child_process');
    const uid = Number(execSync('id -u node').toString().trim());
    const gid = Number(execSync('id -g node').toString().trim());
    const dataDir = path.join(__dirname, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const chownTree = p => {
      fs.chownSync(p, uid, gid);
      if (fs.statSync(p).isDirectory()) for (const f of fs.readdirSync(p)) if (f !== 'lost+found') chownTree(path.join(p, f));
    };
    chownTree(dataDir);
    process.setgroups([]);
    process.setgid(gid);
    process.setuid(uid);
    console.log(`[Security] Running as user "node" (uid ${process.getuid()})`);
  } catch (e) {
    console.error('[Security] Could not stop running as root:', e.message);
  }
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: true,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", 'https://cdn.jsdelivr.net'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net', 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'data:', 'https://cdn.jsdelivr.net', 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      upgradeInsecureRequests: production ? [] : null,
    },
  },
  strictTransportSecurity: production ? { maxAge: 31536000 } : false,
  crossOriginEmbedderPolicy: false,
}));

app.use(express.urlencoded({ extended: true, limit: '200kb' }));
app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  name: 'mpc.sid',
  secret: process.env.SESSION_SECRET || 'mpc-officer-service-dev-secret',
  store: new (require('./core/sessionStore').DbSessionStore)(),
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000, httpOnly: true, sameSite: 'lax', secure: production },
}));

app.use(security.csrf);
app.use(require('./core/auth').loadPerson);

app.use('/admin/people', require('./routes/people'));
app.use('/admin/import', require('./routes/import'));
app.use('/admin/board', require('./routes/board'));
app.use('/admin/communion', adminScheduleRouter('communion'));
app.use('/admin/prayer', adminScheduleRouter('prayer'));
app.use('/admin/duty', require('./routes/adminDuty'));
app.use('/admin/duty', adminScheduleRouter('duty'));
app.use('/communion', signupRouter('communion'));
app.use('/prayer', signupRouter('prayer'));
app.use('/duty/specials', signupRouter('duty', { base: '/duty/specials', special: true }));
app.use('/duty', require('./routes/duty'));
app.use('/swaps', require('./routes/swaps'));
app.use('/', require('./routes/hub'));

// Plain pages for unknown addresses and errors: never show error details or file paths.
app.use((req, res) => {
  res.status(404).render('hub/error', { page: null, title: 'Page not found', message: "That page doesn't exist. Check the address, or go back to My Sundays." });
});
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status || err.statusCode || 500;
  if (status >= 500) console.error('[Error]', req.method, req.originalUrl.split('?')[0], err.stack || err.message);
  if (res.headersSent) return;
  res.status(status).render('hub/error', {
    page: null,
    title: status < 500 ? 'Something was wrong with that request' : 'Something went wrong',
    message: status < 500 ? 'Check the address or go back and try again.' : 'The problem has been logged. Go back and try again in a moment.',
  }, (renderErr, html) => res.send(renderErr ? 'Something went wrong. Go back and try again.' : html));
});

async function start() {
  if (onFly) dropPrivileges();
  await getDb();
  require('./core/calendar').ensureSundays(15);
  require('./core/calendar').ensureCommunionEvents(15);
  require('./core/calendar').ensureWeeklyEvents('prayer', 15);
  require('./core/reminders').startReminders();

  app.listen(PORT, () => {
    const staging = require('./core/staging');
    console.log(`MPC Officer Service running on port ${PORT}${staging.isStaging() ? ' (staging: testers only)' : ''}`);
    console.log(`Sign in: http://localhost:${PORT}/signin`);
    console.log(`[Mailer] Sending email via ${require('./services/mailer').mailMethod()}`);
  });
}

start().catch(err => { console.error(err); process.exit(1); });
