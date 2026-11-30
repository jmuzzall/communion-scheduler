// The test copy holds real roster data, so only listed testers may sign in and email goes only to them.
// It counts as staging when STAGING_ALLOWED_EMAILS is set (comma-separated) OR the Fly app's name
// contains "staging". The second rule makes it fail closed: if the tester list is ever removed from the
// staging app, nobody can sign in and no email is sent, instead of everyone on the roster being emailed.
function allowedEmails() {
  return (process.env.STAGING_ALLOWED_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
}

function isStagingApp() {
  return /staging/i.test(process.env.FLY_APP_NAME || '');
}

function isStaging() {
  return allowedEmails().length > 0 || isStagingApp();
}

function isAllowed(email) {
  if (!isStaging()) return true;
  return allowedEmails().includes(String(email || '').trim().toLowerCase());
}

function filterRecipients(to) {
  const list = Array.isArray(to) ? to : String(to || '').split(',');
  return list.map(e => e.trim()).filter(Boolean).filter(isAllowed);
}

module.exports = { isStaging, isStagingApp, isAllowed, filterRecipients, allowedEmails };
