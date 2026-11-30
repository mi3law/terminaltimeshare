// AI Terminal Booking — vanilla SPA. Contract: SPEC.md §4 (and §5 for the API).
// EXEC_URL (the backend's /exec URL) comes from exec-url.js, loaded before this file.
'use strict';

const POLL_MS = 60000;
const POLL_JITTER_MS = 10000;
const SLOT_MINUTES = 15;
// The backend sends each block's label (the teacher's class names, "Lunch") and slot codes;
// these fallbacks cover an older backend that doesn't.
const BLOCK_FALLBACK = { A: 'Block A', L: 'Lunch', B: 'Block B' };
// Ended slots (rev 1.12): the schedule's `outcome`, or — for a slot that ended between polls —
// what its last status implies (SPEC §4, §5).
const OUTCOME_LABEL = { used: 'Used', 'no-show': 'No-show', missed: 'Missed' };
const OUTCOME_OF_STATUS = { done: 'used', 'no-show': 'no-show', booked: 'missed' };
const LS_NAME = 'tts.myName';
const LS_CODE = 'tts.classCode';
// Teacher mode (rev 1.13, SPEC §4): the same sign-in token and storage key as admin.js. Both pages
// share an origin, so signing in on one signs in the other.
const TOKEN_KEY = 'tts.adminToken';
const LOST_REASON = 'Class time';

const BOOK_ERRORS = {
  slot_taken: 'That slot was just taken — pick another one.',
  already_booked_today: 'You already have a booking that day (1 per day).',
  bad_code: 'Wrong class code.',
  wrong_block: "That name isn't in this block's class.",
  not_on_roster: "That name isn't in this block's class.",
  busy: 'The booking system is busy — try again in a few seconds.',
  blocked: 'That slot is blocked.',
  past: 'That slot has already started.',
  not_in_window: "That date isn't open for booking yet.",
  bad_request: 'Something was off with that request — reload the page and try again.',
  unreachable: "Can't reach the booking system — show your teacher this message.",
};
const CANCEL_ERRORS = {
  invalid_token: "This cancel link isn't valid.",
  already_cancelled: 'This booking is already cancelled.',
  started: 'This slot has already started — a no-show releases it automatically. See your teacher if needed.',
  busy: 'The booking system is busy — try again in a few seconds.',
  unreachable: "Can't reach the booking system — show your teacher this message.",
};
const TEACHER_ERRORS = {
  wrong_passcode: 'Wrong passcode.',
  admin_off: "Set adminPasscode in the Sheet's Config tab.",
  auth: 'Signed out of teacher mode — sign in again.',
  busy: 'The booking system is busy — try again in a few seconds.',
  not_in_window: "That date isn't open.",
  bad_request: 'Something was off with that request — reload the page and try again.',
  unreachable: "Can't reach the booking system — check your connection and try again.",
};

let teacherToken = '';        // set while a teacher is signed in on this page
let toastTimer = null;
let schedule = null;          // last good schedule response
let fetchedAtPerf = 0;        // performance.now() when `schedule` arrived
let lastGoodAt = null;        // Date (device clock) of last good fetch, for the stamp
let lastError = false;
let pollTimer = null;
let inFlight = false;
let pending = null;           // {date, cls, slot, start, needCode} being booked

const $ = (id) => document.getElementById(id);
const configured = () => /^https:\/\//.test(EXEC_URL);
// Teacher's switch (Config.requireClassCode). A backend too old to send it still requires the code.
const codeRequired = () => !schedule || schedule.classCodeRequired !== false;

// ---------------------------------------------------------------- network ---

/** Calls the backend; resolves to parsed JSON, or {ok:false,error:'unreachable'} on any failure. */
async function api(method, body) {
  try {
    const opts = method === 'GET'
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body) };
    const url = method === 'GET' ? `${EXEC_URL}?action=schedule&_=${Date.now()}` : EXEC_URL;
    const res = await fetch(url, opts);
    const text = await res.text();
    const data = JSON.parse(text);              // Google's HTML error pages land in the catch
    return data && typeof data === 'object' ? data : { ok: false, error: 'unreachable' };
  } catch (e) {
    return { ok: false, error: 'unreachable' };
  }
}

async function refresh() {
  if (!configured() || inFlight) return;
  inFlight = true;
  const data = await api('GET');
  inFlight = false;
  if (data.ok && Array.isArray(data.days)) {
    schedule = data;
    fetchedAtPerf = performance.now();
    lastGoodAt = new Date();
    lastError = false;
  } else {
    lastError = true;                            // keep rendering the last good grid
  }
  render();
}

/** After a teacher's write: never settle for a fetch that started before it. */
async function refreshFresh() {
  while (inFlight) await new Promise((r) => setTimeout(r, 100));
  await refresh();
}

function scheduleNextPoll() {
  clearTimeout(pollTimer);
  const delay = POLL_MS + (Math.random() * 2 - 1) * POLL_JITTER_MS;
  pollTimer = setTimeout(async () => { await refresh(); scheduleNextPoll(); }, delay);
}

// ------------------------------------------------------------- school time ---

/** School-local "now" as {date, sec}: the server's wall clock plus time elapsed since the fetch. */
function schoolNow() {
  const st = schedule.serverTime;                       // e.g. 2026-11-09T08:05:12+03:00
  const [h, m, s] = st.substr(11, 8).split(':').map(Number);
  let sec = h * 3600 + m * 60 + s + (performance.now() - fetchedAtPerf) / 1000;
  let date = st.substr(0, 10);
  if (sec >= 86400) { date = addDays(date, Math.floor(sec / 86400)); sec %= 86400; }
  return { date, sec };
}

function addDays(dateStr, n) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d + n));
  return t.toISOString().slice(0, 10);
}

function toMin(hhmm) { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; }

function prettyTime(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

/** Minutes after midnight → "7:30–9:00 AM" / "10:40–11:10 AM" / "11:45 AM–12:15 PM". */
function prettyRange(a, b) {
  const hm = (x) => `${((Math.floor(x / 60) + 11) % 12) + 1}:${String(x % 60).padStart(2, '0')}`;
  const half = (x) => (x < 720 ? 'AM' : 'PM');
  return half(a) === half(b) ? `${hm(a)}–${hm(b)} ${half(b)}` : `${hm(a)} ${half(a)}–${hm(b)} ${half(b)}`;
}

const blockLabel = (blk) => blk.label || BLOCK_FALLBACK[blk.class] || `Block ${blk.class}`;
const slotCode = (blk, slot) => slot.code || `${blk.class}${slot.i}`;

function blockHeading(blk) {
  if (!blk.slots.length) return blockLabel(blk);
  const first = toMin(blk.slots[0].start);
  const end = toMin(blk.slots[blk.slots.length - 1].start) + SLOT_MINUTES;
  return `${blockLabel(blk)} · ${prettyRange(first, end)}`;
}

function prettyDateParts(dateStr, opts) {
  const [y, mo, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString(undefined, { ...opts, timeZone: 'UTC' });
}

const prettyDate = (dateStr) => prettyDateParts(dateStr, { weekday: 'short', month: 'short', day: 'numeric' });

/** Compares a slot on dateStr starting at startMin to now: 'future' | 'current' | 'ended'. */
function phase(dateStr, startMin, now) {
  if (dateStr > now.date) return 'future';
  if (dateStr < now.date) return 'ended';
  if (now.sec < startMin * 60) return 'future';
  if (now.sec < (startMin + SLOT_MINUTES) * 60) return 'current';
  return 'ended';
}

// ------------------------------------------------------------------ render ---

function render() {
  renderStamp();
  renderTeacherBar();
  if (!schedule) {
    $('grid').innerHTML = '';
    if (lastError) showBanner(BOOK_ERRORS.unreachable, 'error');
    return;
  }
  const myName = safeGet(LS_NAME);
  const now = schoolNow();
  const grid = $('grid');
  grid.textContent = '';

  for (const day of schedule.days) {
    const card = el('article', 'day');
    card.appendChild(el('h2', '', prettyDate(day.date)));
    if (day.blocked) {
      card.classList.add('blocked');
      card.appendChild(el('p', 'note', 'Blocked — no AI terminal today'));
      if (teacherToken) {
        const b = el('button', 'secondary small', 'Unblock day');
        b.type = 'button';
        b.addEventListener('click', () => teacherUnblock({ date: day.date }, prettyDate(day.date), null, b));
        card.appendChild(b);
      }
      grid.appendChild(card);
      continue;
    }
    for (const blk of day.classes) {
      const block = el('section', 'block');
      block.appendChild(el('h3', '', blockHeading(blk)));
      const list = el('ol');
      for (const slot of blk.slots) {
        const li = list.appendChild(el('li'));
        li.appendChild(slotCell(day.date, blk, slot, now, myName));
        if (teacherToken) {                              // teacher mode: a Block / Unblock toggle beside the slot
          li.className = 'row';
          li.appendChild(teacherToggle(day.date, blk, slot, now) || el('span', 'toggle-gap'));
        }
      }
      block.appendChild(list);
      card.appendChild(block);
    }
    grid.appendChild(card);
  }
}

function slotCell(date, blk, slot, now, myName) {
  const when = phase(date, toMin(slot.start), now);
  let label, kind;
  if (slot.status === 'blocked') { label = 'Blocked'; kind = 'blocked'; }
  else if (slot.status === 'past' || when === 'ended') {
    // Rev 1.12: who it was and what happened. A slot that ended since the last poll takes its
    // outcome from the status it had; an older backend sends no name, so it just reads Past.
    const outcome = OUTCOME_LABEL[slot.outcome || OUTCOME_OF_STATUS[slot.status]];
    label = slot.displayName && outcome ? `Past — ${slot.displayName} · ${outcome}` : 'Past';
    kind = 'past';
  }
  else if (slot.status === 'done' && when === 'current') {   // done = the session started (SPEC §5)
    label = `In use — ${slot.displayName || ''}`; kind = 'booked';
  }
  else if (slot.status === 'done' || slot.status === 'no-show') { label = 'Released'; kind = 'released'; }
  else if (slot.status === 'booked') {
    const mine = myName && slot.displayName === myName;
    label = mine ? `Mine — ${slot.displayName}` : `Booked — ${slot.displayName || ''}`;
    kind = mine ? 'mine' : 'booked';
  } else if (when === 'current') { label = 'Now — walk-up at the machine'; kind = 'now'; }
  else { label = 'Open'; kind = 'open'; }

  const code = slotCode(blk, slot);
  const cell = el(kind === 'open' ? 'button' : 'div', `slot ${kind}`);
  cell.title = `${code} · ${prettyTime(slot.start)} — ${label}`;
  cell.appendChild(el('span', 't', `${code} · ${prettyTime(slot.start)}`));
  const status = cell.appendChild(el('span', 's', label));
  const moved = movedFromText(slot.movedFrom, date);
  if (moved && slot.displayName) {                       // a teacher moved this booking (SPEC §13)
    status.appendChild(el('small', '', moved));
    cell.title += ` (${moved})`;
  }
  if (kind === 'open') {
    cell.type = 'button';
    cell.setAttribute('aria-label', `Book ${code}, ${prettyDate(date)} ${prettyTime(slot.start)}`);
    cell.addEventListener('click', () => openBooking(date, blk, slot));
  }
  return cell;
}

/** "moved from 1:45 PM", or "moved from Sun 1:45 PM" when the original slot was on another date. */
function movedFromText(mf, date) {
  if (!mf || !mf.start) return '';
  const day = mf.date && mf.date !== date
    ? prettyDateParts(mf.date, { weekday: 'short' }) + ' ' : '';
  return `moved from ${day}${prettyTime(mf.start)}`;
}

function renderStamp() {
  const u = $('updated');
  if (!configured()) { u.textContent = 'Not set up yet: EXEC_URL in exec-url.js is still the placeholder.'; u.className = 'updated stale'; return; }
  if (!lastGoodAt) { u.textContent = lastError ? 'Could not load the schedule — retrying…' : 'Loading…'; u.className = lastError ? 'updated stale' : 'updated'; return; }
  const t = lastGoodAt.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  u.textContent = lastError ? `Last updated ${t} — can't reach the server, retrying` : `Last updated ${t}`;
  u.className = lastError ? 'updated stale' : 'updated';
}

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function showBanner(msg, kind) {
  const b = $('banner');
  b.textContent = msg;
  b.className = `banner ${kind || ''}`;
  b.hidden = false;
  b.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function safeGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } }

// ---------------------------------------------------------------- booking ---

function openBooking(date, blk, slot) {
  const code = slotCode(blk, slot);
  pending = { date, cls: blk.class, slot: slot.i, start: slot.start, code, needCode: codeRequired() };
  $('book-title').textContent = `Book ${code} · ${prettyDate(date)} · ${prettyTime(slot.start)}`;
  const sel = $('book-name');
  sel.textContent = '';
  const people = (schedule.roster || []).filter((s) => blk.open || s.class === blk.class)   // Lunch: everyone
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
  sel.appendChild(new Option('Choose your name…', ''));
  const myName = safeGet(LS_NAME);
  for (const p of people) sel.appendChild(new Option(p.displayName, p.rosterId, false, p.displayName === myName));
  showCodeField(pending.needCode);
  $('book-code').value = safeGet(LS_CODE);
  setBookError('');
  $('book-submit').disabled = false;
  $('book-dialog').showModal();
}

function showCodeField(show) {
  $('book-code-field').hidden = !show;
  $('book-code').required = show;
}

function setBookError(msg) {
  const e = $('book-error');
  e.textContent = msg;
  e.hidden = !msg;
}

async function submitBooking(ev) {
  ev.preventDefault();
  const rosterId = $('book-name').value;
  const classCode = pending.needCode ? $('book-code').value.trim() : '';
  if (!rosterId) return setBookError('Pick your name.');
  if (pending.needCode && !classCode) return setBookError('Enter the class code posted in the room.');
  $('book-submit').disabled = true;
  setBookError('');
  const res = await api('POST', { action: 'book', rosterId, date: pending.date, class: pending.cls, slot: pending.slot, classCode });
  $('book-submit').disabled = false;
  if (!res.ok) {
    if (res.error === 'bad_code' && !pending.needCode) {   // teacher switched the code on while this was open
      pending.needCode = true;
      showCodeField(true);
      return setBookError('Enter the class code posted in the room.');
    }
    setBookError(BOOK_ERRORS[res.error] || BOOK_ERRORS.unreachable);
    if (res.error === 'slot_taken' || res.error === 'blocked' || res.error === 'past') refresh();
    return;
  }
  if (pending.needCode) safeSet(LS_CODE, classCode);
  safeSet(LS_NAME, res.displayName || $('book-name').selectedOptions[0].textContent);
  $('book-dialog').close();
  const what = `${pending.code} · ${prettyDate(pending.date)} · ${prettyTime(pending.start)}`;
  if (res.emailSent === false) {
    showBanner(`Booked ${what}, but the email didn't send — ask your teacher if you need to cancel.`, 'warn');
  } else {
    showBanner(`Booked ${what}. Check your email for the confirmation (it has your cancel link).`, '');
  }
  refresh();
}

// ----------------------------------------------------------------- cancel ---

async function startCancelFlow(token) {
  const panel = $('cancel-panel');
  panel.hidden = false;
  panel.className = 'panel';
  panel.textContent = 'Looking up your booking…';
  const res = await api('POST', { action: 'cancel', token, confirm: false });
  if (!res.ok) return showCancelError(res);
  const b = res.booking;
  panel.textContent = '';
  panel.appendChild(el('p', '', `Cancel ${b.displayName}'s booking: ${b.code || `${b.class}${b.slot}`} · ${prettyDate(b.date)} · ${prettyTime(b.start)}?`));
  const actions = el('div', 'actions');
  const keep = el('button', 'secondary', 'Keep it');
  const go = el('button', '', 'Confirm cancel');
  keep.type = go.type = 'button';
  keep.addEventListener('click', () => { panel.hidden = true; clearCancelParam(); });
  go.addEventListener('click', async () => {
    go.disabled = keep.disabled = true;
    const r = await api('POST', { action: 'cancel', token, confirm: true });
    if (!r.ok) return showCancelError(r);
    panel.className = 'panel';
    panel.textContent = 'Cancelled — the slot is open again.' + (r.emailSent === false ? '' : ' A confirmation email is on its way.');
    clearCancelParam();
    refresh();
  });
  actions.append(keep, go);
  panel.appendChild(actions);
}

function showCancelError(res) {
  const panel = $('cancel-panel');
  panel.className = 'panel error';
  panel.textContent = CANCEL_ERRORS[res.error] || CANCEL_ERRORS.unreachable;
  if (res.error === 'busy' || res.error === 'unreachable') {
    const retry = el('button', 'secondary', 'Try again');
    retry.type = 'button';
    retry.style.marginLeft = '8px';
    retry.addEventListener('click', () => startCancelFlow(new URLSearchParams(location.search).get('cancel')));
    panel.appendChild(retry);
  }
}

function clearCancelParam() {
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
}

// ------------------------------------------------------------ teacher mode ---
// Rev 1.13 (SPEC §4): a teacher signs in here with the admin passcode (the Teacher link at the
// bottom) and every slot gets a Block / Unblock toggle. Everything else stays on admin.html.

function loadTeacherToken() {
  let t = '';
  try { t = sessionStorage.getItem(TOKEN_KEY) || localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; }
  return Number(t.split('.')[0]) * 1000 > Date.now() ? t : '';   // token = <expiresEpochSec>.<sig> (SPEC §13.1)
}

function storeTeacherToken(t, remember) {
  teacherToken = t;
  try {
    sessionStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(TOKEN_KEY);
    if (t) (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, t);
  } catch (e) { /* private mode: signed in until the tab closes */ }
}

function teacherError(res) {
  if (res.error === 'locked') return `Too many tries — wait ${Math.max(1, Math.ceil((res.retryAfterSec || 60) / 60))} min.`;
  return TEACHER_ERRORS[res.error] || TEACHER_ERRORS.unreachable;
}

/** One admin op (SPEC §13.8). A bad or expired token, or the admin passcode removed, ends teacher mode. */
async function teacher(op, extra) {
  const res = await api('POST', { action: 'admin', op, token: teacherToken, ...extra });
  if (res.error === 'auth' || res.error === 'admin_off') {
    storeTeacherToken('', false);
    tClose();
    render();
    toast(TEACHER_ERRORS[res.error], 'error');
  }
  return res;
}

/** A message that doesn't move the page (a teacher taps toggles all down the grid). */
function toast(msg, kind) {
  const t = $('toast');
  clearTimeout(toastTimer);
  t.textContent = msg;
  t.className = `banner toast ${kind || ''}`;
  t.hidden = !msg;
  if (msg) toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'error' ? 9000 : 5000);
}

function tDialog(title) {
  const d = $('t-dialog');
  d.textContent = '';
  d.appendChild(el('h2', '', title));
  const body = d.appendChild(el('div', 'dbody'));
  if (!d.open) d.showModal();
  return body;
}

function tClose() { if ($('t-dialog').open) $('t-dialog').close(); }

function tButton(text, cls, onClick) {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function renderTeacherBar() {
  const bar = $('teacherbar');
  bar.hidden = !teacherToken;
  $('teacher-link').hidden = !!teacherToken;
  // The link to the admin page exists only while a teacher is signed in: the page a student
  // loads never points at it (SPEC §13.2).
  const tools = bar.querySelector('.tools');
  let link = tools.querySelector('a');
  if (teacherToken && !link) {
    link = el('a', '', 'Admin page');
    link.href = 'admin.html';
    tools.prepend(link);
  } else if (!teacherToken && link) {
    link.remove();
  }
}

function teacherSignIn() {
  const body = tDialog('Teacher sign-in');
  const form = body.appendChild(el('form'));
  const label = form.appendChild(el('label', '', 'Admin passcode'));
  label.htmlFor = 't-pass';
  const pass = form.appendChild(el('input'));
  Object.assign(pass, { id: 't-pass', type: 'password', autocomplete: 'current-password', required: true, spellcheck: false });
  pass.setAttribute('autocapitalize', 'off');
  const check = form.appendChild(el('label', 'check'));
  const remember = check.appendChild(el('input'));
  remember.type = 'checkbox';
  check.append(' Remember this device');
  form.appendChild(el('p', 'hint', 'Leave this unticked on the kiosk laptop.'));
  const err = form.appendChild(el('p', 'error'));
  err.hidden = true;
  const actions = form.appendChild(el('div', 'actions'));
  actions.appendChild(tButton('Back', 'secondary', tClose));
  const go = actions.appendChild(el('button', '', 'Sign in'));
  go.type = 'submit';
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    go.disabled = true;
    const res = await api('POST', { action: 'adminLogin', passcode: pass.value, remember: remember.checked });
    go.disabled = false;
    if (!res.ok) {
      let msg = teacherError(res);
      if (res.error === 'wrong_passcode' && res.triesLeft != null && res.triesLeft <= 2) {
        msg += ` ${res.triesLeft} more wrong ${res.triesLeft === 1 ? 'try locks' : 'tries lock'} sign-in for 10 minutes.`;
      }
      err.textContent = msg;
      err.hidden = false;
      return;
    }
    storeTeacherToken(res.token, remember.checked);
    tClose();
    render();
  });
  pass.focus();
}

function teacherSignOut() {
  storeTeacherToken('', false);
  teacherBusy.clear();
  render();
  toast('Signed out of teacher mode.');
}

const teacherBusy = new Set();                           // "date|class|slot" keys with a request in flight
const slotKey = (date, blk, slot) => `${date}|${blk.class}|${slot.i}`;

/** A booking the Block toggle would move (SPEC §13.3 step 2): booked or no-show, ended or not. */
function slotMayMove(slot) {
  return slot.status === 'booked' || slot.status === 'no-show' ||
    (slot.status === 'past' && (slot.outcome === 'missed' || slot.outcome === 'no-show'));
}

/** The toggle beside a slot, or null for an ended slot with nothing in it to move (blocking it does nothing). */
function teacherToggle(date, blk, slot, now) {
  const blocked = slot.status === 'blocked';
  const ended = slot.status === 'past' || phase(date, toMin(slot.start), now) === 'ended';
  if (ended && !blocked && !slotMayMove(slot)) return null;
  const busy = teacherBusy.has(slotKey(date, blk, slot));
  const b = tButton(busy ? '…' : blocked ? 'Unblock' : 'Block', `toggle${blocked ? ' on' : ''}`, () => {
    const where = `${slotCode(blk, slot)} · ${prettyDate(date)} · ${prettyTime(slot.start)}`;
    if (blocked) teacherUnblock({ date, class: blk.class, slot: slot.i }, where, blk);
    else teacherBlock(date, blk, slot, where);
  });
  b.disabled = busy;
  b.setAttribute('aria-pressed', String(blocked));
  b.setAttribute('aria-label', `${blocked ? 'Unblock' : 'Block'} ${slotCode(blk, slot)}, ${prettyDate(date)} ${prettyTime(slot.start)}`);
  return b;
}

/** Marks a slot's toggle as working (or done) and redraws; the grid is rebuilt on every poll. */
function setBusy(key, on) {
  if (on) teacherBusy.add(key); else teacherBusy.delete(key);
  render();
}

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

/** Block one slot. Nobody booked in it → blocked at once; otherwise the plan (who moves where) first. */
async function teacherBlock(date, blk, slot, where) {
  const key = slotKey(date, blk, slot);
  const req = { date, class: blk.class, from: slot.i, to: slot.i };
  setBusy(key, true);
  if (slotMayMove(slot)) {
    const plan = await teacher('losePreview', req);
    setBusy(key, false);
    if (!teacherToken) return;
    if (!plan.ok) return toast(teacherError(plan), 'error');
    return teacherPlanDialog(where, req, plan, false);
  }
  await teacherApply(where, req, await emptyPlanId(req), true);
  teacherBusy.delete(key);
  render();
}

/** Applies a plan. auto: nothing in it needs the teacher's eye, so a stale planId is simply retried. */
async function teacherApply(where, req, planId, auto) {
  let res = await teacher('loseApply', { ...req, reason: LOST_REASON, planId });
  if (!teacherToken) return;
  if (res.error === 'plan_changed' && auto && !res.plan.moves.length && !res.plan.unplaced.length) {
    if (!res.plan.toBlock.length) return refreshFresh();   // already blocked: just show it
    res = await teacher('loseApply', { ...req, reason: LOST_REASON, planId: res.plan.planId });
    if (!teacherToken) return;
  }
  if (res.error === 'plan_changed') return teacherPlanDialog(where, req, res.plan, true);
  tClose();
  if (!res.ok) { toast(teacherError(res), 'error'); return refreshFresh(); }
  const n = res.moves.length, left = res.unplaced.length, failed = res.emailsFailed || 0;
  if (n || left || failed) {
    toast(`Blocked ${where}.${n ? ` ${n} moved.` : ''}${left ? ` ${left} could not be placed — see the admin page.` : ''}` +
      `${failed ? ` ${failed} email${failed === 1 ? '' : 's'} failed to send.` : ''}`, left || failed ? 'warn' : '');
  }
  await refreshFresh();
}

/** Who moves where, and who gets an email, before the teacher confirms (SPEC §13.3). */
function teacherPlanDialog(where, req, plan, changed) {
  const body = tDialog(`Block ${where}`);
  const at = (r) => `${r.date !== req.date ? prettyDate(r.date) + ' · ' : ''}${r.code} · ${prettyTime(r.start)}`;
  if (changed) body.appendChild(el('p', 'warnline', 'The schedule changed. Here is the new plan:'));
  const nothing = !plan.moves.length && !plan.toBlock.length;
  if (nothing) body.appendChild(el('p', '', 'Nothing to do: this slot is already blocked and nobody in it needs to move.'));
  if (plan.moves.length) {
    body.appendChild(el('p', 'who', `${plan.moves.length === 1 ? 'This student moves and gets' : 'These students move and each get'} an email:`));
    const ul = body.appendChild(el('ul', 'plan'));
    plan.moves.forEach((m) => ul.appendChild(el('li', '', `${m.displayName}: ${at(m.from)} → ${at(m.to)}${m.excused ? ' (no-show excused)' : ''}`)));
  }
  if (plan.unplaced.length) {
    body.appendChild(el('p', 'warnline', 'No room in the booking window for these. They stay as they are, with no email; sort them out on the admin page:'));
    const ul = body.appendChild(el('ul', 'plan'));
    plan.unplaced.forEach((u) => ul.appendChild(el('li', '', `${u.displayName}: ${at(u.from)}`)));
  }
  const actions = body.appendChild(el('div', 'actions'));
  actions.appendChild(tButton('Back', 'secondary', tClose));
  if (!nothing) {
    const n = plan.moves.length;
    const go = actions.appendChild(tButton(n ? `Block + email ${n}` : 'Block', '', () => {
      go.disabled = true;
      teacherApply(where, req, plan.planId, false);
    }));
  }
}

/** Unblock a slot (or, with no class/slot in req, a day). If a wider block still covers it, offers to lift that. */
async function teacherUnblock(req, where, blk, button) {
  const key = req.slot ? `${req.date}|${req.class}|${req.slot}` : '';
  if (key) setBusy(key, true); else if (button) button.disabled = true;
  const res = await teacher('unblock', req);
  if (teacherToken) {
    const wider = res.ok ? res.stillBlocked : res.error === 'wider' ? res.level : '';
    if (!res.ok && !wider) toast(teacherError(res), 'error');
    await refreshFresh();
    if (wider && wider !== 'slot') teacherWiderDialog(req, wider, blk);
  }
  if (key) setBusy(key, false);
}

function teacherWiderDialog(req, level, blk) {
  const day = prettyDate(req.date);
  const what = level === 'day' ? `all of ${day}` : `all of ${blk ? blockLabel(blk) : 'that block'} on ${day}`;
  const body = tDialog('Still blocked');
  body.appendChild(el('p', '', `This slot is blocked because ${what} is blocked.`));
  body.appendChild(el('p', 'hint', 'Unblocking it lets students book there again. Nobody who was moved is moved back.'));
  const actions = body.appendChild(el('div', 'actions'));
  actions.appendChild(tButton('Leave it', 'secondary', tClose));
  actions.appendChild(tButton(level === 'day' ? 'Unblock the day' : 'Unblock the block', '', () => {
    tClose();
    teacherUnblock(level === 'day' ? { date: req.date } : { date: req.date, class: req.class }, what, blk);
  }));
}

// ------------------------------------------------------------------- boot ---

function boot() {
  $('book-form').addEventListener('submit', submitBooking);
  $('book-cancel').addEventListener('click', () => $('book-dialog').close());
  $('teacher-link').addEventListener('click', teacherSignIn);
  $('teacher-signout').addEventListener('click', teacherSignOut);
  teacherToken = loadTeacherToken();
  if (!configured()) { render(); return; }

  const token = new URLSearchParams(location.search).get('cancel');
  if (token) startCancelFlow(token);

  refresh().then(scheduleNextPoll);                    // one fetch on load (includes the roster)
  let lastFocusFetch = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastFocusFetch < 5000) return;
    lastFocusFetch = Date.now();
    refresh().then(scheduleNextPoll);
  });
  setInterval(() => { if (schedule && !$('book-dialog').open) render(); }, 30000);  // roll Open→Now→Past
}

boot();
