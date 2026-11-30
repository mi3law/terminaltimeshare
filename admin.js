// AI Terminal — teacher admin page. Contract: SPEC.md §13 (§13.2 the page, §13.8 the API).
// EXEC_URL comes from exec-url.js, loaded before this file. The page's code is public; the
// passcode in the Sheet's Config tab (adminPasscode) is what protects it.
'use strict';

const POLL_MS = 60000;
const POLL_JITTER_MS = 10000;
const SLOT_MINUTES = 15;
const TOKEN_KEY = 'tts.adminToken';
const DEFAULT_REASON = 'Class time';

const ERRORS = {
  wrong_passcode: 'Wrong passcode.',
  admin_off: "Set adminPasscode in the Sheet's Config tab.",
  auth: 'Signed out — sign in again.',
  busy: 'The booking system is busy — try again in a few seconds.',
  changed: 'That booking changed — refreshed.',
  not_movable: "That booking can't be moved (it was used or cancelled). Add a makeup booking instead.",
  already_booked_that_day: 'already has a booking that day. Add a makeup booking instead, or pick another day.',
  wrong_block: "isn't in that block's class.",
  blocked: 'That slot is blocked.',
  past: 'That slot has already started.',
  not_in_window: "That date isn't open for booking.",
  slot_taken: 'That slot was just taken.',
  not_on_roster: "That student isn't on the active roster.",
  not_booked: 'That booking is no longer "booked" — refreshed.',
  not_no_show: 'That booking is no longer a no-show — refreshed.',
  bad_request: 'Something was off with that request — reload the page and try again.',
  unreachable: "Can't reach the booking system — check your connection and try again.",
};
const WIDER = {
  day: "It's blocked for the whole day — unblock the day.",
  block: "It's blocked for the whole block — unblock the block.",
};

let token = '';
let view = null;              // last good admin view
let selDate = null;           // the day on screen
let moving = null;            // {bookingId, rosterId, displayName, status, from:{date,class,slot}, code, start, started, ended}
let lastGoodAt = null;
let lastError = false;
let inFlight = false;
let pollTimer = null;

const $ = (id) => document.getElementById(id);
const configured = () => /^https:\/\//.test(EXEC_URL);

// ---------------------------------------------------------------- helpers ---

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function btn(text, cls, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  if (onClick) b.addEventListener('click', onClick);
  return b;
}

function prettyTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

function toMin(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }

function prettyRange(a, b) {
  const hm = (x) => `${((Math.floor(x / 60) + 11) % 12) + 1}:${String(x % 60).padStart(2, '0')}`;
  const half = (x) => (x < 720 ? 'AM' : 'PM');
  return half(a) === half(b) ? `${hm(a)}–${hm(b)} ${half(b)}` : `${hm(a)} ${half(a)}–${hm(b)} ${half(b)}`;
}

function dateParts(dateStr, opts) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString(undefined, { timeZone: 'UTC', ...opts });
}
const prettyDate = (d) => dateParts(d, { weekday: 'short', month: 'short', day: 'numeric' });
const weekday = (d) => dateParts(d, { weekday: 'short' });

/** "B4 · 1:45 PM", with the date in front when it isn't `baseDate`. */
function slotText(r, baseDate) {
  return `${r.date !== baseDate ? prettyDate(r.date) + ' · ' : ''}${r.code} · ${prettyTime(r.start)}`;
}

function movedText(mf, date) {
  return `moved from ${mf.date !== date ? weekday(mf.date) + ' ' : ''}${prettyTime(mf.start)}`;
}

function showBanner(msg, kind) {
  const b = $('banner');
  b.textContent = msg;
  b.className = `banner ${kind || ''}`;
  b.hidden = !msg;
  if (msg) b.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function errorText(res, who) {
  if (res.error === 'locked') return `Too many tries — wait ${Math.max(1, Math.ceil((res.retryAfterSec || 60) / 60))} min.`;
  if (res.error === 'wider') return WIDER[res.level] || 'A wider block still covers it.';
  if (res.error === 'taken') return `That slot is ${res.displayName || 'someone'}'s.`;
  const base = ERRORS[res.error] || ERRORS.unreachable;
  const name = res.displayName || who;
  if (res.error === 'already_booked_that_day' || res.error === 'wrong_block') return `${name || 'That student'} ${base}`;
  if (res.error === 'past' && res.swap) return `Can't swap: ${name}'s new slot would be one that has already started.`;
  return base;
}

function emailNote(res) {
  return res.emailsFailed ? ` ${res.emailsFailed} email${res.emailsFailed === 1 ? '' : 's'} failed to send — tell them in person.` : '';
}

// ---------------------------------------------------------------- network ---

async function call(body) {
  try {
    const res = await fetch(EXEC_URL, {
      method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body),
    });
    const data = JSON.parse(await res.text());            // Google's HTML error pages land in the catch
    return data && typeof data === 'object' ? data : { ok: false, error: 'unreachable' };
  } catch (e) {
    return { ok: false, error: 'unreachable' };
  }
}

/** One admin op. A bad or expired token (or the admin page switched off) returns to sign-in. */
async function admin(op, extra) {
  const res = await call({ action: 'admin', op, token, ...extra });
  if (res.error === 'auth' || res.error === 'admin_off') signOut(ERRORS[res.error]);
  return res;
}

async function refresh() {
  if (!token || inFlight) return;
  inFlight = true;
  const res = await admin('view');
  inFlight = false;
  if (!token) return;                                     // signed out meanwhile
  if (res.ok && Array.isArray(res.days)) {
    view = res;
    lastGoodAt = new Date();
    lastError = false;
    if (!selDate || !view.days.some((d) => d.date === selDate)) {
      selDate = view.days.some((d) => d.date === view.today) ? view.today : (view.window[0] || view.days[0].date);
    }
  } else {
    lastError = true;                                     // keep showing the last good view
  }
  render();
}

/** After a write: never settle for a fetch that started before it. */
async function refreshFresh() {
  while (inFlight) await new Promise((r) => setTimeout(r, 100));
  await refresh();
}

function scheduleNextPoll() {
  clearTimeout(pollTimer);
  const delay = POLL_MS + (Math.random() * 2 - 1) * POLL_JITTER_MS;
  pollTimer = setTimeout(async () => { await refresh(); scheduleNextPoll(); }, delay);
}

// ---------------------------------------------------------------- sign-in ---

function loadToken() {
  try { return sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
}

function storeToken(t, remember) {
  token = t;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
    if (t) (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, t);
  } catch (e) { /* private mode: signed in until the tab closes */ }
}

function showSignIn(msg) {
  $('app').hidden = true;
  $('signin').hidden = false;
  $('updated').textContent = '';
  const e = $('signin-error');
  e.textContent = msg || '';
  e.hidden = !msg;
  if ($('dlg').open) $('dlg').close();
}

function signOut(msg) {
  storeToken('', false);
  view = null; moving = null; selDate = null; lastGoodAt = null;
  clearTimeout(pollTimer);
  showBanner('');
  showSignIn(msg);
}

async function submitSignIn(ev) {
  ev.preventDefault();
  const passcode = $('pass').value;
  const remember = $('remember').checked;
  $('signin-submit').disabled = true;
  const res = await call({ action: 'adminLogin', passcode, remember });
  $('signin-submit').disabled = false;
  if (!res.ok) {
    let msg = errorText(res);
    if (res.error === 'wrong_passcode' && res.triesLeft != null && res.triesLeft <= 2) {
      msg += ` ${res.triesLeft} more wrong ${res.triesLeft === 1 ? 'try locks' : 'tries lock'} sign-in for 10 minutes.`;
    }
    return showSignIn(msg);
  }
  $('pass').value = '';
  storeToken(res.token, remember);
  enterApp();
}

function enterApp() {
  $('signin').hidden = true;
  $('app').hidden = false;
  render();
  refresh().then(scheduleNextPoll);
}

// ------------------------------------------------------------------ render ---

function render() {
  renderStamp();
  if (!view) { $('days').textContent = ''; $('day').textContent = ''; return; }
  renderMoveBar();
  renderDays();
  renderDay();
}

function renderStamp() {
  const u = $('updated');
  if (!token) { u.textContent = ''; return; }
  if (!lastGoodAt) {
    u.textContent = lastError ? 'Could not load — retrying…' : 'Loading…';
    u.className = lastError ? 'updated stale' : 'updated';
    return;
  }
  const t = lastGoodAt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  u.textContent = lastError ? `Last updated ${t} — can't reach the server, retrying` : `Last updated ${t}`;
  u.className = lastError ? 'updated stale' : 'updated';
}

function renderDays() {
  const nav = $('days');
  nav.textContent = '';
  for (const d of view.days) {
    const b = btn(d.date === view.today ? 'Today' : dateParts(d.date, { weekday: 'short', day: 'numeric' }), '', () => {
      selDate = d.date;
      render();
    });
    if (d.date === selDate) { b.classList.add('sel'); b.setAttribute('aria-current', 'date'); }
    if (d.date < view.today) b.classList.add('old');
    if (d.blocked) b.classList.add('off');
    b.title = prettyDate(d.date);
    nav.appendChild(b);
  }
  const sel = nav.querySelector('.sel');
  if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest', inline: 'center' });
}

function renderMoveBar() {
  const bar = $('movebar');
  bar.textContent = '';
  bar.hidden = !moving;
  if (!moving) return;
  bar.appendChild(el('span', '', `Moving ${moving.displayName} from ${slotText(moving, selDate)}. Tap the new slot (any day).`));
  bar.appendChild(btn('Stop', 'secondary small', () => { moving = null; render(); }));
}

function renderDay() {
  const box = $('day');
  box.textContent = '';
  const day = view.days.find((d) => d.date === selDate);
  if (!day) return;
  const inWindow = view.window.includes(day.date);

  const card = el('article', 'day');
  const head = el('div', 'bar');
  head.appendChild(el('h2', '', prettyDate(day.date) + (day.date === view.today ? ' · today' : '')));
  if (day.blockedInfo) head.appendChild(btn('Unblock day', 'secondary small', () => unblock({ date: day.date }, prettyDate(day.date))));
  else if (day.date >= view.today) head.appendChild(btn('Block day', 'secondary small', () => blockDialog(day, null)));
  card.appendChild(head);
  if (day.blockedInfo) card.appendChild(el('p', 'tag', `Blocked all day${day.blockedInfo.reason ? ' — ' + day.blockedInfo.reason : ''}`));
  if (!inWindow) card.appendChild(el('p', 'hint', 'A past day: you can still block slots that class time took (their bookings move to today or later), move, cancel or forgive.'));

  for (const blk of day.classes) {
    const sec = el('section', 'block');
    const bh = el('div', 'bar');
    const first = toMin(blk.slots[0].start);
    const end = toMin(blk.slots[blk.slots.length - 1].start) + SLOT_MINUTES;
    bh.appendChild(el('h3', '', `${blk.label} · ${prettyRange(first, end)}`));
    const tools = el('div', 'tools');
    tools.appendChild(btn('Block slots…', 'secondary small', () => loseDialog(day, blk)));   // SPEC §13.3 "Lose slots"
    const info = blk.blockedInfo;
    if (info && info.level === 'block') {
      tools.appendChild(btn('Unblock', 'secondary small', () => unblock({ date: day.date, class: blk.class }, `${blk.label}, ${prettyDate(day.date)}`)));
    } else if (!info && day.date >= view.today) {
      tools.appendChild(btn('Block this block', 'secondary small', () => blockDialog(day, blk)));
    }
    bh.appendChild(tools);
    sec.appendChild(bh);
    if (info && info.level === 'block') sec.appendChild(el('p', 'tag', `Blocked${info.reason ? ' — ' + info.reason : ''}`));
    const list = el('ol');
    for (const slot of blk.slots) {
      const li = list.appendChild(el('li', 'row'));
      li.appendChild(slotCell(day, blk, slot));
      if (!moving) li.appendChild(slotToggle(day, blk, slot) || el('span', 'toggle-gap'));
    }
    sec.appendChild(list);
    card.appendChild(sec);
  }
  box.appendChild(card);
}

/** Every non-cancelled booking in a slot: normally one; two after a hand edit (shown with ⚠). */
function bookingsIn(slot) {
  if (!slot.bookingId) return [];
  const main = { bookingId: slot.bookingId, rosterId: slot.rosterId, displayName: slot.displayName, status: slot.status };
  return [main].concat(slot.conflict || []);
}

function stateWord(slot) {
  if (slot.ended) return { used: 'Used', 'no-show': 'No-show', missed: 'Missed' }[slot.outcome] || 'Past';
  if (slot.status === 'done') return slot.started ? 'In use' : 'Used';
  if (slot.status === 'no-show') return 'No-show';
  return slot.started ? 'Booked — now' : 'Booked';
}

function slotCell(day, blk, slot) {
  const people = bookingsIn(slot);
  let label, kind;
  if (people.length > 1) {
    label = `⚠ ${people.map((p) => p.displayName).join(' + ')} share this slot`;
    kind = 'conflict';
  } else if (people.length) {
    label = `${slot.displayName} — ${stateWord(slot)}`;
    kind = slot.ended ? 'past' : slot.status === 'booked' ? 'booked' : 'released';
  } else {
    label = slot.ended ? 'Past' : slot.started ? 'Open — now' : 'Open';
    kind = slot.ended ? 'past' : 'open';
  }
  if (slot.blocked) {
    label = `Blocked${slot.blocked.reason ? ' (' + slot.blocked.reason + ')' : ''}${people.length ? ' · ' + label : ''}`;
    kind = 'blocked';
  }

  const target = moving ? moveTarget(day, blk, slot) : null;
  const canTap = moving ? !!target : slotHasActions(day, slot);
  const cell = el(canTap ? 'button' : 'div', `slot ${kind}`);
  if (canTap) { cell.type = 'button'; cell.classList.add('tap'); }
  if (moving) cell.classList.add(target ? 'target' : 'dim');
  cell.appendChild(el('span', 't', `${slot.code} · ${prettyTime(slot.start)}`));
  const s = el('span', 's', label);
  if (slot.movedFrom) s.appendChild(el('small', '', movedText(slot.movedFrom, day.date)));
  cell.appendChild(s);
  if (canTap) cell.addEventListener('click', () => (moving ? confirmMove(day, blk, slot, target) : slotMenu(day, blk, slot)));
  return cell;
}

function slotHasActions(day, slot) {
  if (slot.bookingId) return true;
  if (slot.blocked) return false;                                  // blocking and unblocking are on the toggle
  return !slot.started && view.window.includes(day.date);          // an open slot: makeup booking
}

const busy = new Set();       // "date|class|slot" toggles with a request in flight
const slotKey = (day, blk, slot) => `${day.date}|${blk.class}|${slot.i}`;

/** A booking the Block toggle would move (SPEC §13.3 step 2). */
const slotMayMove = (slot) => bookingsIn(slot).some((p) => p.status === 'booked' || p.status === 'no-show');

/** The Block / Unblock toggle beside a slot (rev 1.13): one tap, no menu. None where a wider block (the
 *  whole block or day) covers the slot — unblock that from its header — or for an ended slot with nothing
 *  in it to move (blocking it would do nothing). */
function slotToggle(day, blk, slot) {
  if (slot.blocked && slot.blocked.level !== 'slot') return null;
  const on = !!slot.blocked;
  if (slot.ended && !on && !slotMayMove(slot)) return null;
  const working = busy.has(slotKey(day, blk, slot));
  const where = `${slot.code} · ${prettyDate(day.date)} · ${prettyTime(slot.start)}`;
  const b = btn(working ? '…' : on ? 'Unblock' : 'Block', `toggle${on ? ' on' : ''}`,
    () => (on ? unblockOneSlot(day, blk, slot, where) : blockOneSlot(day, blk, slot, where)));
  b.disabled = working;
  b.setAttribute('aria-pressed', String(on));
  b.setAttribute('aria-label', `${on ? 'Unblock' : 'Block'} ${where}`);
  return b;
}

// -------------------------------------------------------------- dialogs ----

function openDialog(title) {
  const d = $('dlg');
  d.textContent = '';
  d.appendChild(el('h2', '', title));
  const body = el('div', 'dbody');
  d.appendChild(body);
  if (!d.open) d.showModal();
  return body;
}

function closeDialog() { if ($('dlg').open) $('dlg').close(); }

/** A yes/no dialog. lines: strings, or {warn: text}. Resolves true on OK. */
function confirmDialog(title, lines, okLabel) {
  return new Promise((resolve) => {
    const body = openDialog(title);
    for (const l of lines) body.appendChild(typeof l === 'string' ? el('p', '', l) : el('p', 'warnline', l.warn));
    const actions = el('div', 'actions');
    actions.appendChild(btn('Back', 'secondary', () => { closeDialog(); resolve(false); }));
    actions.appendChild(btn(okLabel, '', () => { closeDialog(); resolve(true); }));
    body.appendChild(actions);
    $('dlg').addEventListener('cancel', () => resolve(false), { once: true });   // Esc / back gesture
  });
}

/** Runs one write, shows the outcome in the banner, and refreshes. Returns the response. */
async function run(op, extra, okText, who) {
  showBanner('Working…', 'warn');
  const res = await admin(op, extra);
  if (res.ok) showBanner(okText(res) + emailNote(res), res.emailsFailed ? 'warn' : '');
  else if (token) showBanner(errorText(res, who), 'error');
  if (token) refreshFresh();
  return res;
}

function slotMenu(day, blk, slot) {
  const where = `${slot.code} · ${prettyDate(day.date)} · ${prettyTime(slot.start)}`;
  const body = openDialog(where);
  const menu = el('div', 'menu');
  const people = bookingsIn(slot);
  if (people.length > 1) body.appendChild(el('p', 'warnline', 'Two bookings share this slot (a hand edit in the Sheet). Move or cancel one of them.'));

  for (const p of people) {
    const word = people.length > 1 || !slot.ended ? { booked: 'Booked', done: 'Used', 'no-show': 'No-show' }[p.status] : stateWord(slot);
    menu.appendChild(el('p', 'who', `${p.displayName} — ${word}`));
    if (p.status === 'booked' || p.status === 'no-show') {
      menu.appendChild(btn('Move…', '', () => {
        closeDialog();
        moving = { ...p, from: { date: day.date, class: blk.class, slot: slot.i }, date: day.date, code: slot.code,
                   start: slot.start, started: slot.started, ended: slot.ended };
        showBanner('');
        render();
      }));
    }
    if (p.status === 'booked') menu.appendChild(btn('Cancel + email', 'secondary', () => cancelOne(p, slot, where)));
    if (p.status === 'no-show') {
      menu.appendChild(btn('Forgive → mark done', 'secondary', () => forgive(p, 'done')));
      menu.appendChild(btn('Forgive → cancel (frees their day)', 'secondary', () => forgive(p, 'cancelled')));
    }
    if (p.status === 'done') menu.appendChild(el('p', 'hint', "Used: it can't be moved. If class time cut it short, add a makeup booking in an open slot."));
  }
  if (!people.length && !slot.blocked && !slot.started && view.window.includes(day.date)) {
    menu.appendChild(btn('Add makeup booking…', '', () => makeupDialog(day, blk, slot, where)));
  }
  if (slot.blocked && slot.blocked.level !== 'slot') menu.appendChild(el('p', 'hint', WIDER[slot.blocked.level]));
  body.appendChild(menu);
  const actions = el('div', 'actions');
  actions.appendChild(btn('Close', 'secondary', closeDialog));
  body.appendChild(actions);
}

async function cancelOne(p, slot, where) {
  const ok = await confirmDialog(`Cancel ${p.displayName}'s booking?`, [
    where,
    slot.started ? 'No email goes out: this slot has already started.' : `${p.displayName} gets a "cancelled by your teacher" email.`,
  ], 'Cancel booking');
  if (!ok) return;
  run('cancel', { bookingId: p.bookingId }, (r) => `Cancelled ${p.displayName}'s booking.${r.emailSent ? ' Email sent.' : slot.started ? '' : ' No email was sent.'}`);
}

function forgive(p, status) {
  closeDialog();
  run('forgive', { bookingId: p.bookingId, status }, () => (status === 'done'
    ? `${p.displayName}'s no-show is cleared (marked done).`
    : `${p.displayName}'s no-show is cancelled — they can book again that day.`));
}

function makeupDialog(day, blk, slot, where) {
  const body = openDialog(`Makeup booking · ${where}`);
  body.appendChild(el('p', 'hint', "For a student who is owed time. It doesn't count against their 1 booking per day."));
  const label = el('label', '', 'Student');
  label.htmlFor = 'mk-student';
  const sel = el('select');
  sel.id = 'mk-student';
  sel.appendChild(new Option('Choose a student…', ''));
  view.roster.filter((s) => blk.open || s.class === blk.class)
    .sort((a, b) => a.displayName.localeCompare(b.displayName))
    .forEach((s) => sel.appendChild(new Option(s.displayName, s.rosterId)));
  body.append(label, sel);
  const err = el('p', 'error');
  err.hidden = true;
  body.appendChild(err);
  const actions = el('div', 'actions');
  actions.appendChild(btn('Back', 'secondary', closeDialog));
  actions.appendChild(btn('Add + email', '', () => {
    if (!sel.value) { err.textContent = 'Pick a student.'; err.hidden = false; return; }
    const name = sel.selectedOptions[0].textContent;
    closeDialog();
    run('makeup', { rosterId: sel.value, date: day.date, class: blk.class, slot: slot.i },
      (r) => `Added a makeup booking for ${name}: ${where}.${r.emailSent ? ' Email sent.' : " The email didn't send — tell them in person."}`, name);
  }));
  body.appendChild(actions);
}

// ------------------------------------------------------------------ move ----

function studentHasBookingOn(day, rosterId, exceptId) {
  return day.classes.some((c) => c.slots.some((s) => bookingsIn(s).some((p) => p.rosterId === rosterId && p.bookingId !== exceptId)));
}

/** null if `moving` can't go to this slot, else {swapWith?} (SPEC §13.4; the backend re-checks). */
function moveTarget(day, blk, slot) {
  const m = moving;
  if (day.date === m.from.date && blk.class === m.from.class && slot.i === m.from.slot) return null;
  if (!view.window.includes(day.date) || slot.started || slot.blocked) return null;
  const student = view.roster.find((s) => s.rosterId === m.rosterId);
  if (!blk.open && (student ? student.class : m.from.class) !== blk.class) return null;
  const people = bookingsIn(slot).filter((p) => p.bookingId !== m.bookingId);
  if (people.length > 1 || (people.length && (people[0].status !== 'booked' || m.started))) return null;
  if (day.date !== m.from.date && studentHasBookingOn(day, m.rosterId, people.length ? people[0].bookingId : m.bookingId)) return null;
  return people.length ? { swapWith: people[0] } : {};
}

async function confirmMove(day, blk, slot, target) {
  const m = moving;
  const to = { date: day.date, class: blk.class, slot: slot.i, code: slot.code, start: slot.start };
  const fromText = slotText(m, null), toText = slotText(to, null);
  const lines = [`From  ${fromText}`, `To  ${toText}`];
  const other = target.swapWith;
  if (other) lines.push(`That slot is ${other.displayName}'s, so they swap: ${other.displayName} takes ${slotText(m, to.date)}.`);
  lines.push(other ? `${m.displayName} and ${other.displayName} each get an email with their new time.`
    : `${m.displayName} gets an email with the new time.`);
  if (m.status === 'no-show') lines.push('Their no-show is excused.');
  if (m.status === 'booked' && m.started && !m.ended) {
    lines.push({ warn: 'This slot is happening now. If this student is at the machine, end the session in teacher mode first.' });
  }
  const ok = await confirmDialog(other ? `Swap ${m.displayName} and ${other.displayName}?` : `Move ${m.displayName}?`, lines,
    other ? 'Swap + email both' : 'Move + email');
  if (!ok) return;
  moving = null;
  render();
  const send = (swap) => run('move', { bookingId: m.bookingId, from: m.from, to: { date: to.date, class: to.class, slot: to.slot }, swap },
    (r) => (r.swappedWith ? `Swap done: ${m.displayName} ↔ ${r.swappedWith.displayName}` : `Moved ${m.displayName} to ${toText}.`), m.displayName);
  const res = await send(!!other);
  if (res.error === 'taken' && res.swappable) {           // someone booked it since the last refresh
    const swap = await confirmDialog(`${toText} was just taken`, [`It's ${res.displayName}'s now. Swap them? Both get an email.`], 'Swap + email both');
    if (swap) send(true);
  }
}

// ------------------------------------------------------------ lose slots ----

/** The planId of "block this slot, nobody moves" (SPEC §13.3 step 9), computed here so a plain block is
 *  one request. The backend still recomputes the plan: a wrong guess answers plan_changed and writes nothing. */
async function emptyPlanId(req) {
  try {
    const text = JSON.stringify([req.date, req.class, req.from, req.to, [req.from], [], []]);
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf)).map((x) => x.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    return '';
  }
}

/** The toggle, off → on. Nobody to move → blocked at once (the toggle undoes it); a booking in the slot →
 *  the plan is shown first, as for a range, because a student gets moved and emailed. */
async function blockOneSlot(day, blk, slot, where) {
  const key = slotKey(day, blk, slot);
  const req = { date: day.date, class: blk.class, from: slot.i, to: slot.i };
  const title = `Block ${where}`;
  busy.add(key);
  render();
  if (slotMayMove(slot)) {
    const plan = await admin('losePreview', req);
    busy.delete(key);
    render();
    if (!token) return;
    if (!plan.ok) return showBanner(errorText(plan), 'error');
    return losePlanDialog(title, day, blk, req, DEFAULT_REASON, plan, false);
  }
  await applyLose(title, day, blk, req, DEFAULT_REASON, await emptyPlanId(req), true);
  busy.delete(key);
  render();
}

/** The toggle, on → off: clears this slot's own block. */
async function unblockOneSlot(day, blk, slot, where) {
  const key = slotKey(day, blk, slot);
  busy.add(key);
  render();
  const res = await admin('unblock', { date: day.date, class: blk.class, slot: slot.i });
  if (token) {
    if (!res.ok) showBanner(errorText(res), 'error');
    else if (res.stillBlocked) showBanner(`Unblocked ${where}. ${WIDER[res.stillBlocked]}`, 'warn');
    else showBanner('');
    await refreshFresh();
  }
  busy.delete(key);
  render();
}

function loseDialog(day, blk) {
  const title = `Block slots · ${blk.label} · ${prettyDate(day.date)}`;
  const body = openDialog(title);
  body.appendChild(el('p', 'hint', 'For slots that class time took (or will take). Nobody can book them, and anyone already booked in them moves later in the same order and gets an email.'));
  const mk = (id, text) => {
    const l = el('label', '', text);
    l.htmlFor = id;
    const s = el('select');
    s.id = id;
    blk.slots.forEach((x) => s.appendChild(new Option(`${x.code} · ${prettyTime(x.start)}`, x.i)));
    body.append(l, s);
    return s;
  };
  const first = mk('lose-from', 'First slot to block');
  const last = mk('lose-to', 'Last slot to block');
  const current = blk.slots.find((x) => x.started && !x.ended);
  if (current) first.value = last.value = current.i;
  first.addEventListener('change', () => { if (Number(last.value) < Number(first.value)) last.value = first.value; });
  const rl = el('label', '', 'Reason (students see it in the email)');
  rl.htmlFor = 'lose-reason';
  const reason = el('input');
  reason.id = 'lose-reason';
  reason.type = 'text';
  reason.value = DEFAULT_REASON;
  reason.maxLength = 80;
  body.append(rl, reason);
  const err = el('p', 'error');
  err.hidden = true;
  body.appendChild(err);
  const actions = el('div', 'actions');
  actions.appendChild(btn('Back', 'secondary', closeDialog));
  const go = btn('Preview', '', async () => {
    const req = { date: day.date, class: blk.class, from: Number(first.value), to: Number(last.value) };
    if (req.from > req.to) { err.textContent = 'The last slot is before the first.'; err.hidden = false; return; }
    go.disabled = true;
    const plan = await admin('losePreview', req);
    go.disabled = false;
    if (!token) return;
    if (!plan.ok) { err.textContent = errorText(plan); err.hidden = false; return; }
    losePlanDialog(title, day, blk, req, reason.value.trim() || DEFAULT_REASON, plan, false);
  });
  actions.appendChild(go);
  body.appendChild(actions);
}

/** The plan, listing who moves where and who gets an email, before the teacher confirms. */
function losePlanDialog(title, day, blk, req, reason, plan, changed) {
  const body = openDialog(title);
  if (changed) body.appendChild(el('p', 'warnline', 'The schedule changed since the preview. Here is the new plan:'));
  const code = (i) => blk.slots[i - 1].code;
  const nothing = !plan.moves.length && !plan.toBlock.length;
  if (nothing) {
    body.appendChild(el('p', '', 'Nothing to do: those slots are already blocked and nobody in them needs to move.'));
  } else {
    body.appendChild(el('p', '', plan.toBlock.length
      ? `Blocked (${reason}): ${plan.toBlock.map(code).join(', ')}.`
      : 'Those slots are already blocked.'));
    if (plan.moves.length) {
      body.appendChild(el('p', 'who', `${plan.moves.length === 1 ? 'This student moves and gets' : 'These students move and each get'} an email:`));
      const ul = el('ul', 'plan');
      plan.moves.forEach((m) => ul.appendChild(el('li', '',
        `${m.displayName}: ${slotText(m.from, day.date)} → ${slotText(m.to, day.date)}${m.excused ? ' (no-show excused)' : ''}`)));
      body.appendChild(ul);
    } else {
      body.appendChild(el('p', '', 'Nobody needs to move.'));
    }
  }
  if (plan.unplaced.length) {
    body.appendChild(el('p', 'warnline', 'No room in the booking window for these — they stay as they are, with no email. Move, cancel or forgive them yourself:'));
    const ul = el('ul', 'plan');
    plan.unplaced.forEach((u) => ul.appendChild(el('li', '', `${u.displayName}: ${slotText(u.from, day.date)} (${u.status})`)));
    body.appendChild(ul);
  }
  const actions = el('div', 'actions');
  actions.appendChild(btn('Back', 'secondary', closeDialog));
  if (!nothing) {
    const n = plan.moves.length;
    const go = btn(n ? `Block + email ${n}` : 'Block', '', () => {
      go.disabled = true;
      applyLose(title, day, blk, req, reason, plan.planId);
    });
    actions.appendChild(go);
  }
  body.appendChild(actions);
}

/** Applies a plan. If the schedule changed meanwhile, shows the new plan instead (SPEC §13.3 step 9).
 *  auto (the one-tap toggle): nothing in the plan needs the teacher's eye, so a stale planId is just retried. */
async function applyLose(title, day, blk, req, reason, planId, auto) {
  const code = (i) => blk.slots[i - 1].code;
  let res = await admin('loseApply', { ...req, reason, planId });
  if (!token) return;
  if (res.error === 'plan_changed' && auto && !res.plan.moves.length && !res.plan.unplaced.length) {
    if (!res.plan.toBlock.length) return refreshFresh();            // already blocked: just show it
    res = await admin('loseApply', { ...req, reason, planId: res.plan.planId });
    if (!token) return;
  }
  if (res.error === 'plan_changed') { showBanner(''); return losePlanDialog(title, day, blk, req, reason, res.plan, true); }
  if (!auto) closeDialog();
  if (!res.ok) {
    showBanner(errorText(res), 'error');
  } else if (auto && !res.moves.length && !res.unplaced.length && !res.emailsFailed) {
    showBanner('');                                                 // the row turning to Blocked says it
  } else {
    const moved = res.moves.length ? ` ${res.moves.length} moved.` : '';
    const left = res.unplaced.length ? ` ${res.unplaced.length} could not be placed — see the list on the day.` : '';
    showBanner(`Blocked ${code(req.from)}${req.to > req.from ? '–' + code(req.to) : ''}.${moved}${left}${emailNote(res)}`,
      res.emailsFailed || res.unplaced.length ? 'warn' : '');
  }
  await refreshFresh();
}

// --------------------------------------------------------- block, unblock ---

function blockDialog(day, blk) {
  const what = blk ? `${blk.label}, ${prettyDate(day.date)}` : `all of ${prettyDate(day.date)}`;
  const body = openDialog(`Block ${what}`);
  body.appendChild(el('p', 'hint', blk
    ? 'Nobody can book this block, and the kiosk stays asleep for it. To keep students\' places instead, use Block slots… on all its slots.'
    : 'Nobody can book this day, and the kiosk stays asleep all day.'));
  const l = el('label', '', 'Reason (optional)');
  l.htmlFor = 'block-reason';
  const reason = el('input');
  reason.id = 'block-reason';
  reason.type = 'text';
  reason.maxLength = 80;
  body.append(l, reason);
  const actions = el('div', 'actions');
  actions.appendChild(btn('Back', 'secondary', closeDialog));
  const go = btn('Block', '', async () => {
    go.disabled = true;
    const res = await admin('block', { date: day.date, class: blk ? blk.class : '', reason: reason.value.trim() });
    if (!token) return;
    closeDialog();
    refresh();
    if (!res.ok) return showBanner(errorText(res), 'error');
    if (!res.affected.length) return showBanner(`Blocked ${what}. No bookings were affected.`);
    affectedDialog(what, res.affected, day.date);
  });
  actions.appendChild(go);
  body.appendChild(actions);
}

/** After a block: the bookings it covers, and the choice to cancel + email them or leave them. */
function affectedDialog(what, affected, date) {
  const body = openDialog(`Blocked ${what}`);
  body.appendChild(el('p', '', `${affected.length === 1 ? 'This booking is' : 'These bookings are'} still active:`));
  const ul = el('ul', 'plan');
  affected.forEach((a) => ul.appendChild(el('li', '', `${a.displayName}: ${slotText(a, date)}`)));
  body.appendChild(ul);
  const mailable = affected.filter((a) => !a.started).length;
  body.appendChild(el('p', 'hint', mailable === affected.length
    ? 'Cancelling emails each of them.'
    : `Cancelling emails ${mailable} of them (no email for a slot that already started).`));
  const actions = el('div', 'actions');
  actions.appendChild(btn('Leave them', 'secondary', () => {
    closeDialog();
    showBanner(`Blocked ${what}. The bookings were left as they are; they show as Blocked.`);
  }));
  actions.appendChild(btn('Cancel them and email', '', () => {
    closeDialog();
    run('cancel', { bookingIds: affected.map((a) => a.bookingId) }, (r) => `Blocked ${what} and cancelled ${r.cancelled} booking${r.cancelled === 1 ? '' : 's'}.`);
  }));
  body.appendChild(actions);
}

async function unblock(req, what) {
  const ok = await confirmDialog(`Unblock ${what}?`, ['Students can book it again. Nobody who was moved is moved back.'], 'Unblock');
  if (!ok) return;
  run('unblock', req, (r) => (r.cleared
    ? `Unblocked ${what}.${r.stillBlocked ? ' ' + WIDER[r.stillBlocked] : ''}`
    : `${what} wasn't blocked at that level — nothing changed.`));
}

// ------------------------------------------------------------------- boot ---

function boot() {
  $('signin-form').addEventListener('submit', submitSignIn);
  $('signout').addEventListener('click', () => signOut(''));
  if (!configured()) return showSignIn('Not set up yet: EXEC_URL in exec-url.js is still the placeholder.');
  token = loadToken();
  if (token) enterApp(); else showSignIn('');

  let lastFocusFetch = 0;
  document.addEventListener('visibilitychange', () => {
    if (!token || document.visibilityState !== 'visible' || Date.now() - lastFocusFetch < 5000) return;
    lastFocusFetch = Date.now();
    refresh().then(scheduleNextPoll);
  });
}

boot();
