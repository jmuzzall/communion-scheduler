// Removing people: delete someone who has left, or merge a duplicate into the record being kept.
// Deleting cascades (assignments, swaps, blackouts, roles); merging moves everything first.
const { get, all, run, transaction } = require('../db');
const cal = require('./calendar');
const { MINISTRY_NAMES } = require('./eligibility');

function upcomingAssignments(personId) {
  const engine = require('./engine');
  return all(`SELECT a.id, a.event_id, e.ministry, d.date, pos.service_time, pos.campus, pos.area
              FROM assignments a JOIN ministry_events e ON e.id = a.event_id JOIN service_days d ON d.id = e.service_day_id
              JOIN positions pos ON pos.id = a.position_id
              WHERE a.person_id = ? AND d.date >= ? ORDER BY d.date, pos.sort_order`, [personId, cal.todayIso()])
    .map(r => ({ ...r, label: `${MINISTRY_NAMES[r.ministry]}, ${cal.formatDay(r.date)}${r.ministry === 'duty' ? '' : ' · ' + engine.describePosition(r)}` }));
}

// What deleting would remove, plus anything that blocks it. Shown on the confirmation page.
function deletePlan(personId, actor) {
  const p = get('SELECT * FROM people WHERE id = ?', [personId]);
  if (!p) return null;
  const count = sql => get(sql, [personId]).c;
  const isSuper = !!get("SELECT 1 AS x FROM role_grants WHERE person_id = ? AND role = 'super'", [personId]);
  const superCount = get("SELECT COUNT(DISTINCT person_id) AS c FROM role_grants WHERE role = 'super'").c;
  let blocked = null;
  if (actor && actor.id === p.id) blocked = "You can't delete your own account. Ask another administrator.";
  else if (isSuper && superCount <= 1) blocked = "This is the only administrator. Make someone else an administrator first.";
  return {
    person: p,
    upcoming: upcomingAssignments(personId),
    pastCount: get(`SELECT COUNT(*) AS c FROM assignments a JOIN ministry_events e ON e.id = a.event_id JOIN service_days d ON d.id = e.service_day_id
                    WHERE a.person_id = ? AND d.date < ?`, [personId, cal.todayIso()]).c,
    pendingSwaps: get("SELECT COUNT(*) AS c FROM swaps WHERE status = 'pending' AND (requester_id = ? OR target_id = ?)", [personId, personId]).c,
    awayDays: count('SELECT COUNT(*) AS c FROM unavailability WHERE person_id = ?'),
    roles: all('SELECT role, ministry FROM role_grants WHERE person_id = ?', [personId]).map(r => r.ministry ? `${r.role} (${r.ministry})` : r.role),
    blocked,
  };
}

// Someone has left: remove them. Their upcoming slots open up and each Sunday's history notes why.
function deletePerson(actor, personId) {
  const plan = deletePlan(personId, actor);
  if (!plan) return { error: 'That person was not found.' };
  if (plan.blocked) return { error: plan.blocked };
  const p = plan.person;
  transaction(() => {
    for (const a of plan.upcoming) {
      run('INSERT INTO assignment_changes (event_id, assignment_id, changed_by, action, details) VALUES (?,?,?,?,?)',
        [a.event_id, a.id, actor.id, 'person_deleted', JSON.stringify({ person: p.name, position: a.label })]);
    }
    // Removed table by table: sql.js turns off foreign-key enforcement when it saves, so ON DELETE CASCADE can't be relied on.
    const mine = all('SELECT id FROM assignments WHERE person_id = ?', [p.id]).map(a => a.id);
    if (mine.length) {
      const marks = mine.map(() => '?').join(',');
      run(`UPDATE swaps SET status = 'cancelled', reason = 'Person removed', resolved_at = datetime('now')
           WHERE status = 'pending' AND (requester_assignment_id IN (${marks}) OR target_assignment_id IN (${marks}))`, [...mine, ...mine]);
    }
    run('DELETE FROM swaps WHERE requester_id = ? OR target_id = ?', [p.id, p.id]);
    for (const table of ['assignments', 'unavailability', 'availability_exceptions', 'ministry_prefs', 'season_submissions',
      'reminder_log', 'role_grants', 'person_login_tokens', 'sessions']) {
      run(`DELETE FROM ${table} WHERE person_id = ?`, [p.id]);
    }
    run('DELETE FROM people WHERE id = ?', [p.id]);
    run('INSERT INTO audit_log (actor_person_id, action, details) VALUES (?,?,?)', [actor.id, 'person_delete', JSON.stringify({
      id: p.id, name: p.name, email: p.email, office: p.office, upcoming: plan.upcoming.length, past: plan.pastCount, swapsCancelled: plan.pendingSwaps,
    })]);
  });
  return { ok: true, name: p.name, upcoming: plan.upcoming };
}

// A duplicate: move everything from `fromId` onto `intoId`, then remove the duplicate.
function mergePeople(actor, fromId, intoId) {
  const from = get('SELECT * FROM people WHERE id = ?', [fromId]);
  const into = get('SELECT * FROM people WHERE id = ?', [intoId]);
  if (!from || !into) return { error: 'Choose the person to keep.' };
  if (from.id === into.id) return { error: 'Choose a different person to keep.' };
  if (actor.id === from.id) return { error: "You can't merge away your own account. Merge the other record into yours instead." };
  const moved = { assignments: 0, duplicateSlots: 0, awayDays: 0, swaps: 0 };
  transaction(() => {
    // Assignments: move, unless the kept person already holds that same slot
    for (const a of all('SELECT * FROM assignments WHERE person_id = ?', [from.id])) {
      if (get('SELECT 1 AS x FROM assignments WHERE event_id = ? AND position_id = ? AND person_id = ?', [a.event_id, a.position_id, into.id])) {
        run('DELETE FROM swaps WHERE requester_assignment_id = ? OR target_assignment_id = ?', [a.id, a.id]);
        run('DELETE FROM assignments WHERE id = ?', [a.id]);
        moved.duplicateSlots++;
      } else {
        run('UPDATE assignments SET person_id = ? WHERE id = ?', [into.id, a.id]);
        run('INSERT INTO assignment_changes (event_id, assignment_id, changed_by, action, details) VALUES (?,?,?,?,?)',
          [a.event_id, a.id, actor.id, 'merged', JSON.stringify({ person: `${from.name} → ${into.name}` })]);
        moved.assignments++;
      }
    }
    // Swaps: re-point; a swap that would now be with themselves is cancelled
    moved.swaps = get('SELECT COUNT(*) AS c FROM swaps WHERE requester_id = ? OR target_id = ?', [from.id, from.id]).c;
    run('UPDATE swaps SET requester_id = ? WHERE requester_id = ?', [into.id, from.id]);
    run('UPDATE swaps SET target_id = ? WHERE target_id = ?', [into.id, from.id]);
    run("UPDATE swaps SET status = 'cancelled', reason = 'Duplicate records merged', resolved_at = datetime('now') WHERE status = 'pending' AND requester_id = target_id AND requester_id = ?", [into.id]);
    // Away days, opt-backs, duty settings, submissions, sent reminders: keep the kept person's where both exist
    moved.awayDays = get('SELECT COUNT(*) AS c FROM unavailability WHERE person_id = ?', [from.id]).c;
    for (const table of ['unavailability', 'availability_exceptions', 'ministry_prefs', 'season_submissions', 'reminder_log']) {
      run(`UPDATE OR IGNORE ${table} SET person_id = ? WHERE person_id = ?`, [into.id, from.id]);
      run(`DELETE FROM ${table} WHERE person_id = ?`, [from.id]);
    }
    // Roles: the kept person gains any access the duplicate had
    for (const r of all('SELECT role, ministry FROM role_grants WHERE person_id = ?', [from.id])) {
      const has = get('SELECT 1 AS x FROM role_grants WHERE person_id = ? AND role = ? AND ' + (r.ministry ? 'ministry = ?' : 'ministry IS NULL'),
        r.ministry ? [into.id, r.role, r.ministry] : [into.id, r.role]);
      if (!has) run('INSERT INTO role_grants (person_id, role, ministry) VALUES (?,?,?)', [into.id, r.role, r.ministry]);
    }
    // Fill in details the kept record is missing
    if (!into.phone && from.phone) run('UPDATE people SET phone = ? WHERE id = ?', [from.phone, into.id]);
    if (!into.password_hash && from.password_hash) run('UPDATE people SET password_hash = ? WHERE id = ?', [from.password_hash, into.id]);
    run("UPDATE assignment_changes SET changed_by = ? WHERE changed_by = ?", [into.id, from.id]);
    run('DELETE FROM role_grants WHERE person_id = ?', [from.id]);
    run('DELETE FROM person_login_tokens WHERE person_id = ?', [from.id]);
    run('DELETE FROM sessions WHERE person_id = ?', [from.id]); // signs the removed record out
    run('DELETE FROM people WHERE id = ?', [from.id]);
    run('INSERT INTO audit_log (actor_person_id, action, details) VALUES (?,?,?)', [actor.id, 'person_merge', JSON.stringify({
      from: { id: from.id, name: from.name, email: from.email }, into: { id: into.id, name: into.name, email: into.email }, ...moved,
    })]);
  });
  return { ok: true, from, into, moved };
}

module.exports = { deletePlan, deletePerson, mergePeople, upcomingAssignments };
