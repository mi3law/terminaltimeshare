// Offline logic test for backend/Code.gs against an in-memory fake of the Sheets/Apps Script APIs.
// Developer convenience only — the authoritative checks are the live curl tests in README.md.
// Rev 1.12 (SPEC §11 step 5.1) has one check per bullet in the second half of this file.
// Run:  node backend/test/mock_test.js
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const crypto = require('crypto');

const TZ = 'Asia/Riyadh';
let fakeNowMs = Date.parse('2026-11-09T08:05:00+03:00');   // Monday 08:05 school time

class FakeDate extends Date {
  constructor(...args) { if (args.length === 0) super(fakeNowMs); else super(...args); }
  static now() { return fakeNowMs; }
}

// ---- tiny formatter for the Utilities.formatDate patterns Code.gs uses ----
function parts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', weekday: 'short', month2: undefined });
  const o = {};
  f.formatToParts(date).forEach(p => { o[p.type] = p.value; });
  const mon = new Intl.DateTimeFormat('en-US', { timeZone: tz, month: 'short' }).format(date);
  return { ...o, mon };
}
function offset(date, tz) {
  const p = parts(date, tz);
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  const mins = Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
  const sign = mins >= 0 ? '+' : '-', a = Math.abs(mins);
  return sign + String(Math.floor(a / 60)).padStart(2, '0') + ':' + String(a % 60).padStart(2, '0');
}
function formatDate(date, tz, pat) {
  const p = parts(date, tz);
  const map = {
    'yyyy-MM-dd': `${p.year}-${p.month}-${p.day}`,
    "yyyy-MM-dd'T'HH:mm:ss": `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`,
    "yyyy-MM-dd'T'HH:mm:ssXXX": `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offset(date, tz)}`,
    'EEE MMM d': `${p.weekday} ${p.mon} ${+p.day}`,
  };
  if (!(pat in map)) throw new Error('unsupported pattern ' + pat);
  return map[pat];
}

// ---- fake Sheets ----
class Range {
  constructor(sh, r, c, nr, nc) { Object.assign(this, { sh, r, c, nr, nc }); }
  getValues() {
    const out = [];
    for (let i = 0; i < this.nr; i++) {
      const row = [];
      for (let j = 0; j < this.nc; j++) row.push(this.sh.get(this.r + i, this.c + j));
      out.push(row);
    }
    return out;
  }
  getValue() { return this.sh.get(this.r, this.c); }
  setValues(v) {
    v.forEach((row, i) => row.forEach((x, j) => this.sh.set(this.r + i, this.c + j, x)));
    return this;
  }
  setValue(x) { this.sh.set(this.r, this.c, x); return this; }
  setNumberFormat(f) {
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh.fmt[`${this.r + i},${this.c + j}`] = f;
    return this;
  }
  setFontWeight() { return this; }
  insertCheckboxes() {   // like Sheets: every cell becomes an unticked checkbox (value false)
    for (let i = 0; i < this.nr; i++) for (let j = 0; j < this.nc; j++) this.sh.set(this.r + i, this.c + j, false);
    return this;
  }
  getRow() { return this.r; }
}
class Sheet {
  constructor(name) { this.name = name; this.cells = {}; this.fmt = {}; this.maxRows = 1000; }
  getName() { return this.name; }
  get(r, c) { const v = this.cells[`${r},${c}`]; return v === undefined ? '' : v; }
  set(r, c, x) {
    if (r > this.maxRows) throw new Error('out of bounds row ' + r);
    // Emulate Sheets auto-coercion of typed date strings unless the cell is Plain text.
    if (typeof x === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x) && this.fmt[`${r},${c}`] !== '@') {
      x = new FakeDate(Date.parse(x + 'T00:00:00+03:00'));
    }
    // ...and of typed digits into a number (0123 → 123) unless the cell is Plain text.
    if (typeof x === 'string' && /^\d+$/.test(x) && this.fmt[`${r},${c}`] !== '@') x = Number(x);
    this.cells[`${r},${c}`] = x;
  }
  getRange(r, c, nr = 1, nc = 1) { return new Range(this, r, c, nr, nc); }
  getLastRow() {
    let m = 0;
    Object.keys(this.cells).forEach(k => { const r = +k.split(',')[0]; if (this.cells[k] !== '' && r > m) m = r; });
    return m;
  }
  getMaxRows() { return this.maxRows; }
  insertRowsAfter(_, n) { this.maxRows += n; }
  setFrozenRows() {}
}
class Spreadsheet {
  constructor() { this.sheets = [new Sheet('Sheet1')]; this.tz = 'Etc/UTC'; }
  getName() { return 'Timeshare (test)'; }
  getSheetByName(n) { return this.sheets.find(s => s.name === n) || null; }
  insertSheet(n) { const s = new Sheet(n); this.sheets.push(s); return s; }
  getSheets() { return this.sheets; }
  deleteSheet(s) { this.sheets = this.sheets.filter(x => x !== s); }
  getSpreadsheetTimeZone() { return this.tz; }
  setSpreadsheetTimeZone(tz) { this.tz = tz; }
}

const ss = new Spreadsheet();
const signed = buf => Array.from(buf).map(b => (b > 127 ? b - 256 : b));
const scriptProps = {};
const scriptCache = {                       // CacheService: string values that expire (on the fake clock)
  m: {},
  get(k) { const e = this.m[k]; return e && e.until > fakeNowMs ? e.v : null; },
  put(k, v, ttlSec) { this.m[k] = { v: String(v), until: fakeNowMs + ttlSec * 1000 }; },
  remove(k) { delete this.m[k]; },
};
const sent = [];
let lockFree = true;
const ctx = {
  Date: FakeDate, Math, JSON, String, Number, Object, Array, isNaN, encodeURIComponent, console,
  SpreadsheetApp: { getActiveSpreadsheet: () => ss, flush: () => {}, getUi: () => { throw new Error('no ui'); } },
  LockService: { getScriptLock: () => ({
    waitLock: () => { if (!lockFree) throw new Error('timeout'); },
    releaseLock: () => {},
  }) },
  Utilities: {
    formatDate, getUuid: () => crypto.randomUUID(),
    // Apps Script hands back signed bytes (-128..127), so the fakes do too.
    computeHmacSha256Signature: (value, key) => signed(crypto.createHmac('sha256', key).update(value, 'utf8').digest()),
    computeDigest: (alg, value) => { assert.strictEqual(alg, 'SHA_256'); return signed(crypto.createHash('sha256').update(value, 'utf8').digest()); },
    base64EncodeWebSafe: bytes => Buffer.from(bytes.map(b => (b + 256) % 256)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
    DigestAlgorithm: { SHA_256: 'SHA_256' }, Charset: { UTF_8: 'UTF_8' },
  },
  CacheService: { getScriptCache: () => scriptCache },
  PropertiesService: { getScriptProperties: () => ({
    getProperty: k => (k in scriptProps ? scriptProps[k] : null),
    setProperty: (k, v) => { scriptProps[k] = String(v); },
  }) },
  MailApp: { sendEmail: m => { if (m.to === 'broken@example.com') throw new Error('mail down'); sent.push(m); } },
  Session: { getScriptTimeZone: () => TZ, getEffectiveUser: () => ({ getEmail: () => 'teacher@example.com' }) },
  ContentService: { createTextOutput: s => ({ s, setMimeType() { return this; } }), MimeType: { JSON: 'json' } },
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'), ctx);

const post = body => JSON.parse(ctx.doPost({ postData: { contents: JSON.stringify(body) } }).s);
const get = () => JSON.parse(ctx.doGet({ parameter: { action: 'schedule' } }).s);
const slotOf = (sch, date, cls, i) => sch.days.find(d => d.date === date).classes.find(c => c.class === cls).slots[i - 1];
let pass = 0;
function check(name, fn) { fn(); pass++; console.log('ok  -', name); }

// ---- setup + fixtures (fake names only) ----
ctx.setup();
const roster = ss.getSheetByName('Roster');
[['rT1', 'Test Alpha', 'Test Alpha', 'alpha@example.com', 'A', true],
 ['rT2', 'Test Bravo', 'Test Bravo', 'bravo@example.com', 'A', true],
 ['rT3', 'Test Charlie', 'Test Charlie', 'broken@example.com', 'B', true],
 ['rT4', 'Test Delta', 'Test Delta', 'delta@example.com', 'A', false]]
  .forEach((r, i) => roster.getRange(i + 2, 1, 1, 6).setValues([r]));
const CODE = ss.getSheetByName('Config').getRange(2, 1).getValue();
const KEY = ss.getSheetByName('Config').getRange(2, 2).getValue();
const book = (rosterId, date, cls, slot, classCode = CODE) => post({ action: 'book', rosterId, date, class: cls, slot, classCode });

check('setup creates exact headers and timezone', () => {
  assert.deepStrictEqual(ss.getSheetByName('Bookings').getRange(1, 1, 1, 10).getValues()[0],
    ['id', 'date', 'class', 'slot', 'rosterId', 'displayName', 'status', 'cancelToken', 'createdAt', 'movedFrom']);
  assert.strictEqual(ss.getSheetByName('Log').getRange(1, 9).getValue(), 'detail');
  assert.strictEqual(ss.getSheetByName('Config').getRange(1, 6).getValue(), 'adminPasscode');
  assert.strictEqual(ss.getSheetByName('Config').fmt['2,6'], '@', 'adminPasscode cell is Plain text');
  assert.strictEqual(ss.getSheetByName('Bookings').fmt['2,10'], '@');
  assert.strictEqual(ss.tz, TZ);
  assert.ok(!ss.getSheetByName('Sheet1'));
  assert.ok(CODE && KEY);
  assert.deepStrictEqual(ss.getSheetByName('Config').getRange(1, 1, 1, 3).getValues()[0],
    ['classCode', 'agentKey', 'requireClassCode']);
  assert.strictEqual(ss.getSheetByName('Config').getRange(2, 3).getValue(), false, 'class code off by default');
  assert.strictEqual(get().classCodeRequired, false);
});

const setRequireCode = v => ss.getSheetByName('Config').getRange(2, 3).setValue(v);
setRequireCode(true);   // the checks below run with the class code required; the off switch is tested at the end

check('schedule window = next 5 Sun–Thu school days from Monday', () => {
  const s = get();
  assert.deepStrictEqual(s.days.map(d => d.date), ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-15']);
  assert.strictEqual(s.roster.length, 3, 'inactive student hidden');
  assert.ok(!JSON.stringify(s).includes('@'), 'no emails in public schedule');
  assert.strictEqual(s.serverTime, '2026-11-09T08:05:00+03:00');
});

check('window skips the Fri–Sat weekend', () => {
  const saved = fakeNowMs;
  fakeNowMs = Date.parse('2026-11-12T10:00:00+03:00');   // Thursday
  assert.deepStrictEqual(get().days.map(d => d.date), ['2026-11-12', '2026-11-15', '2026-11-16', '2026-11-17', '2026-11-18']);
  fakeNowMs = Date.parse('2026-11-13T10:00:00+03:00');   // Friday: today excluded
  assert.strictEqual(get().days[0].date, '2026-11-15');
  fakeNowMs = Date.parse('2026-11-14T10:00:00+03:00');   // Saturday: today excluded
  assert.strictEqual(get().days[0].date, '2026-11-15');
  fakeNowMs = saved;
});

let tokenT1;
check('booked date round-trips as the identical YYYY-MM-DD string', () => {
  const r = book('rT1', '2026-11-10', 'A', 6);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(r.emailSent, true);
  const cell = ss.getSheetByName('Bookings').getRange(2, 2).getValue();
  assert.strictEqual(cell, '2026-11-10', 'stored as plain text, not a Date');
  const s = slotOf(get(), '2026-11-10', 'A', 6);
  assert.deepStrictEqual([s.status, s.displayName], ['booked', 'Test Alpha']);
  tokenT1 = ss.getSheetByName('Bookings').getRange(2, 8).getValue();
  assert.ok(sent[0].body.includes('?cancel=' + tokenT1));
  assert.ok(sent[0].body.includes('Arrive within 5 minutes'));
});

check('a Date-object date cell (hand-typed) still normalizes on read', () => {
  const b = ss.getSheetByName('Bookings');
  b.fmt['3,2'] = 'auto';
  b.getRange(3, 1, 1, 9).setValues([['b-hand', '2026-11-11', 'A', 1, 'rT2', 'Test Bravo', 'booked', 'tok-hand', '']]);
  assert.ok(b.getRange(3, 2).getValue() instanceof Date, 'fake sheet coerced it');
  assert.strictEqual(slotOf(get(), '2026-11-11', 'A', 1).displayName, 'Test Bravo');
});

check('garbage date rows are skipped, not thrown on', () => {
  const b = ss.getSheetByName('Bookings');
  b.getRange(4, 1, 1, 9).setValues([['b-bad', 'next tuesday', 'A', 2, 'rT2', 'Test Bravo', 'booked', 'tok-bad', '']]);
  assert.strictEqual(get().ok, true);
});

check('slot just taken / one booking per day / class code / block / roster / window', () => {
  assert.strictEqual(book('rT2', '2026-11-10', 'A', 6).error, 'slot_taken');
  assert.strictEqual(book('rT1', '2026-11-10', 'A', 5).error, 'already_booked_today');
  assert.strictEqual(book('rT2', '2026-11-10', 'A', 5, 'nope').error, 'bad_code');
  assert.strictEqual(book('rT2', '2026-11-10', 'B', 5).error, 'wrong_block');
  assert.strictEqual(book('rT4', '2026-11-10', 'A', 5).error, 'not_on_roster');
  assert.strictEqual(book('rZZ', '2026-11-10', 'A', 5).error, 'not_on_roster');
  assert.strictEqual(book('rT2', '2026-11-16', 'A', 5).error, 'not_in_window');
  assert.strictEqual(book('rT2', '2026-11-13', 'A', 5).error, 'not_in_window', 'Friday is not a school day');
  assert.strictEqual(book('rT2', '2026-11-10', 'A', 9).error, 'bad_request');
});

check('slot start must be in the future (today 08:05: A3 08:00 started, A4 08:15 ok)', () => {
  assert.strictEqual(book('rT2', '2026-11-09', 'A', 3).error, 'past');
  const r = book('rT2', '2026-11-09', 'A', 4);
  assert.strictEqual(r.ok, true);
});

check('ended slots are "past" with the name and outcome (rev 1.12); the current slot keeps its real status', () => {
  const b = ss.getSheetByName('Bookings');
  const n = b.getLastRow() + 1;
  b.fmt[`${n},2`] = '@';
  b.getRange(n, 1, 1, 9).setValues([['b-old', '2026-11-09', 'A', 1, 'rT1', 'Test Alpha', 'no-show', 't-old', '']]);
  b.fmt[`${n + 1},2`] = '@';
  b.getRange(n + 1, 1, 1, 9).setValues([['b-cur', '2026-11-09', 'A', 3, 'rT3', 'Test Charlie', 'done', 't-cur', '']]);
  const s = get();
  assert.deepStrictEqual(slotOf(s, '2026-11-09', 'A', 1),
    { i: 1, start: '07:30', code: 'A1', status: 'past', displayName: 'Test Alpha', outcome: 'no-show' });
  assert.deepStrictEqual(slotOf(s, '2026-11-09', 'A', 2), { i: 2, start: '07:45', code: 'A2', status: 'past' }, 'nobody booked it');
  assert.deepStrictEqual(slotOf(s, '2026-11-09', 'A', 3), { i: 3, start: '08:00', code: 'A3', status: 'done', displayName: 'Test Charlie' });
});

check('blocked at every granularity (date, date+class, date+class+slot) and precedence', () => {
  const bl = ss.getSheetByName('Blocked');
  bl.getRange(2, 1, 3, 4).setValues([
    ['2026-11-11', '', '', 'assembly'],
    ['2026-11-12', 'A', '', 'field trip'],
    ['2026-11-15', 'A', 2, 'maintenance']]);
  assert.strictEqual(book('rT2', '2026-11-11', 'A', 4).error, 'blocked');
  assert.strictEqual(book('rT3', '2026-11-11', 'B', 4).error, 'blocked');
  assert.strictEqual(book('rT2', '2026-11-12', 'A', 4).error, 'blocked');
  assert.strictEqual(book('rT2', '2026-11-15', 'A', 2).error, 'blocked');
  assert.strictEqual(book('rT3', '2026-11-12', 'B', 4).ok, true, 'other block same date still open');
  assert.strictEqual(book('rT2', '2026-11-15', 'A', 3).ok, true, 'other slot same block still open');
  const s = get();
  const d11 = s.days.find(d => d.date === '2026-11-11');
  assert.strictEqual(d11.blocked, true);
  assert.strictEqual(slotOf(s, '2026-11-11', 'A', 1).status, 'blocked', 'blocked wins over a booked row');
  assert.strictEqual(s.days.find(d => d.date === '2026-11-12').classes[0].blocked, true);
  assert.strictEqual(slotOf(s, '2026-11-15', 'A', 2).status, 'blocked');
});

check('email failure still books, with emailSent:false', () => {
  const r = book('rT3', '2026-11-15', 'B', 1);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.emailSent, false);
});

check('busy lock returns JSON busy error', () => {
  lockFree = false;
  assert.strictEqual(book('rT2', '2026-11-10', 'A', 1).error, 'busy');
  lockFree = true;
});

check('cancel: preview, confirm, already cancelled, invalid, rebook frees day', () => {
  const p = post({ action: 'cancel', token: tokenT1 });
  assert.strictEqual(p.ok, true); assert.strictEqual(p.preview, true);
  assert.strictEqual(p.booking.displayName, 'Test Alpha');
  const c = post({ action: 'cancel', token: tokenT1, confirm: true });
  assert.strictEqual(c.ok, true);
  assert.strictEqual(post({ action: 'cancel', token: tokenT1, confirm: true }).error, 'already_cancelled');
  assert.strictEqual(post({ action: 'cancel', token: 'nope', confirm: true }).error, 'invalid_token');
  assert.strictEqual(slotOf(get(), '2026-11-10', 'A', 6).status, 'open');
  assert.strictEqual(book('rT1', '2026-11-10', 'A', 2).ok, true, 'cancelled booking frees the day');
});

check('cancel after slot start is rejected', () => {
  const b = ss.getSheetByName('Bookings');
  const n = b.getLastRow() + 1;
  b.fmt[`${n},2`] = '@';
  b.getRange(n, 1, 1, 9).setValues([['b-started', '2026-11-09', 'B', 1, 'rT3', 'Test Charlie', 'booked', 'tok-started', '']]);
  fakeNowMs = Date.parse('2026-11-09T13:02:00+03:00');
  assert.strictEqual(post({ action: 'cancel', token: 'tok-started', confirm: true }).error, 'started');
  assert.strictEqual(post({ action: 'cancel', token: 'tok-started' }).error, 'started');
  fakeNowMs = Date.parse('2026-11-09T08:05:00+03:00');
});

const statusOf = id => {
  const b = ss.getSheetByName('Bookings');
  for (let r = 2; r <= b.getLastRow(); r++) if (b.getRange(r, 1).getValue() === id) return b.getRange(r, 7).getValue();
};
const logRows = () => ss.getSheetByName('Log').getLastRow() - 1;
const ev = (o) => ({ ts: '2026-11-09T08:10:00+03:00', ...o });

check('events: auth required', () => {
  assert.strictEqual(post({ action: 'events', agentKey: 'wrong', events: [] }).error, 'auth');
});

check('events: same eventId twice yields one Log row', () => {
  const body = { action: 'events', agentKey: KEY, events: [ev({ eventId: 'test-evt-0001', type: 'walkup_start', date: '2026-11-09', class: 'A', slot: 2, rosterId: 'rT1' })] };
  const before = logRows();
  const r1 = post(body), r2 = post(body);
  assert.deepStrictEqual(r1.acked, ['test-evt-0001']);
  assert.deepStrictEqual(r2.duplicates, ['test-evt-0001']);
  assert.strictEqual(logRows(), before + 1);
  assert.strictEqual(ss.getSheetByName('Log').getRange(logRows() + 1, 5).getValue(), '2026-11-09');
});

check('events: transitions booked→done / booked→no-show; terminal rows never rewritten', () => {
  // b-hand: 2026-11-11 A1 booked (Date cell) → no_show
  let r = post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e-ns', type: 'no_show', date: '2026-11-11', class: 'A', slot: 1 })] });
  assert.deepStrictEqual(r.acked, ['e-ns']);
  assert.strictEqual(statusOf('b-hand'), 'no-show');
  assert.strictEqual(ss.getSheetByName('Log').getRange(logRows() + 1, 4).getValue(), 'rT2', 'rosterId filled from booking');
  r = post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e-late', type: 'session_end', date: '2026-11-11', class: 'A', slot: 1, minutes: 9 })] });
  assert.deepStrictEqual(r.acked, ['e-late'], 'logged');
  assert.strictEqual(statusOf('b-hand'), 'no-show', 'terminal state untouched');
});

check('events: a walk-up session_end (other rosterId) never marks the booking done', () => {
  // A4 today booked by rT2 earlier
  post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e-wu', type: 'session_end', date: '2026-11-09', class: 'A', slot: 4, rosterId: 'rT1', minutes: 3 })] });
  const id = (() => { const b = ss.getSheetByName('Bookings'); for (let r = 2; r <= b.getLastRow(); r++) if (b.getRange(r, 2).getValue() === '2026-11-09' && b.getRange(r, 4).getValue() === 4) return b.getRange(r, 1).getValue(); })();
  assert.strictEqual(statusOf(id), 'booked');
  post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e-own', type: 'session_end', date: '2026-11-09', class: 'A', slot: 4, rosterId: 'rT2', minutes: 14.5 })] });
  assert.strictEqual(statusOf(id), 'done');
});

check('events: malformed events rejected individually, good ones acked', () => {
  const r = post({ action: 'events', agentKey: KEY, events: [
    ev({ eventId: 'e-good', type: 'rearm', date: '2026-11-09', class: 'A', slot: null }),
    ev({ eventId: 'e-bad', type: 'explode' }),
    ev({ eventId: '=HYPERLINK("x")', type: 'rearm' })] });
  assert.deepStrictEqual(r.acked, ['e-good']);
  assert.strictEqual(r.rejected.length, 2);
});

check('teacher cancelByIds_ only touches booked rows', () => {
  const res = ctx.cancelByIds_(ss, ['b-hand', 'b-started']);
  assert.strictEqual(res.cancelled, 1);
  assert.strictEqual(statusOf('b-hand'), 'no-show');
  assert.strictEqual(statusOf('b-started'), 'cancelled');
});

check('requireClassCode switch: on demands the code, off ignores it, the code itself is kept', () => {
  setRequireCode(true);
  assert.strictEqual(get().classCodeRequired, true);
  assert.strictEqual(book('rT2', '2026-11-10', 'A', 5, '').error, 'bad_code', 'missing code rejected when on');
  setRequireCode('');   // a blank cell (e.g. a live Sheet set up before this column existed) counts as off
  assert.strictEqual(get().classCodeRequired, false);
  const r = book('rT2', '2026-11-10', 'A', 5, '');
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  setRequireCode(false);
  assert.strictEqual(book('rT1', '2026-11-15', 'A', 5, 'wrong').ok, true, 'any code accepted when off');
  setRequireCode('TRUE');   // typed text works as well as a ticked checkbox
  assert.strictEqual(get().classCodeRequired, true);
  assert.strictEqual(book('rT3', '2026-11-10', 'B', 5, 'wrong').error, 'bad_code');
  assert.strictEqual(ss.getSheetByName('Config').getRange(2, 1).getValue(), CODE, 'class code untouched');
});

check('re-running setup() never resets the requireClassCode switch', () => {
  setRequireCode(true);
  ctx.setup();
  assert.strictEqual(ss.getSheetByName('Config').getRange(2, 3).getValue(), true);
});

// ---- class names (Config.blockAName / blockBName), the Lunch block, and checkRoster ----
const cfgSh = ss.getSheetByName('Config');
const lastMail = () => sent[sent.length - 1];
roster.getRange(6, 1, 2, 6).setValues([
  ['rN1', 'Name One', 'Nina N.', 'nina@example.com', 'cd', true],    // class names as the teacher types them
  ['rN2', 'Name Two', 'Gus G.', 'gus@example.com', ' EF ', true]]);

check('class names not set in Config: CD/EF rows are skipped, and checkRoster says how to fix it', () => {
  assert.deepStrictEqual(cfgSh.getRange(1, 4, 1, 2).getValues()[0], ['blockAName', 'blockBName']);
  assert.ok(!get().roster.some(p => p.rosterId === 'rN1' || p.rosterId === 'rN2'));
  const msg = ctx.checkRoster();
  assert.ok(msg.includes('rows 6–7') && msg.includes('Found: "cd", "EF"'), msg);
  assert.ok(msg.includes('blockAName for the 7:30 class'), msg);
  assert.ok(msg.includes('row 5') && msg.includes('FALSE (unticked)'), 'rT4 inactive: ' + msg);
});

check('class names set: roster, labels and slot codes use them; Lunch sits between the blocks', () => {
  cfgSh.getRange(2, 4, 1, 2).setValues([['CD', 'EF']]);
  const s = get();
  const cls = id => s.roster.find(p => p.rosterId === id).class;
  assert.deepStrictEqual([cls('rN1'), cls('rN2')], ['A', 'B']);
  const day = s.days.find(d => d.date === '2026-11-10');
  assert.deepStrictEqual(day.classes.map(c => [c.class, c.label, c.open]),
    [['A', 'CD', false], ['L', 'Lunch', true], ['B', 'EF', false]]);
  assert.deepStrictEqual(day.classes[1].slots.map(x => [x.i, x.start, x.code]), [[1, '10:40', 'Lunch 1'], [2, '10:55', 'Lunch 2']]);
  assert.strictEqual(slotOf(s, '2026-11-10', 'A', 3).code, 'CD3');
  assert.strictEqual(slotOf(s, '2026-11-10', 'B', 6).code, 'EF6');
  assert.strictEqual(ctx.slotCode_({ blockNames: { A: 'P1', B: 'Period 5' } }, 'A', 3), 'P1 3', 'space after a digit');
  assert.strictEqual(ctx.slotCode_({ blockNames: { A: 'P1', B: 'Period 5' } }, 'B', 2), 'Period 5 2');
});

check('booking: own class block by name, Lunch open to any class, 1 booking/day includes Lunch', () => {
  let r = book('rN1', '2026-11-10', 'A', 3);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(lastMail().body.includes('(CD, slot 3)'), lastMail().body);
  assert.strictEqual(book('rN1', '2026-11-12', 'B', 3).error, 'wrong_block');
  r = book('rN2', '2026-11-10', 'L', 2);                         // a EF student at lunch
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.ok(lastMail().body.includes('(Lunch, slot 2)'), lastMail().body);
  assert.deepStrictEqual(slotOf(get(), '2026-11-10', 'L', 2), { i: 2, start: '10:55', code: 'Lunch 2', status: 'booked', displayName: 'Gus G.' });
  assert.strictEqual(book('rN2', '2026-11-10', 'B', 2).error, 'already_booked_today', 'lunch uses the day');
  assert.strictEqual(book('rT1', '2026-11-12', 'L', 3).error, 'bad_request', 'lunch has 2 slots');
  assert.strictEqual(book('rT1', '2026-11-12', 'L', 1).ok, true, 'an CD student at lunch');
  const cancel = post({ action: 'cancel', token: ss.getSheetByName('Bookings').getRange(ss.getSheetByName('Bookings').getLastRow(), 8).getValue() });
  assert.deepStrictEqual([cancel.booking.code, cancel.booking.label], ['Lunch 1', 'Lunch']);
});

check('Blocked rows accept class names and "Lunch" (no longer widen to the whole day)', () => {
  const bl = ss.getSheetByName('Blocked');
  bl.getRange(5, 1, 2, 4).setValues([['2026-11-16', 'ef', '', 'trip'], ['2026-11-16', 'Lunch', 2, 'meeting']]);
  fakeNowMs = Date.parse('2026-11-12T08:05:00+03:00');       // so the 16th is in the window
  const d = get().days.find(x => x.date === '2026-11-16');
  fakeNowMs = Date.parse('2026-11-09T08:05:00+03:00');
  assert.strictEqual(d.blocked, false);
  assert.deepStrictEqual(d.classes.map(c => c.blocked), [false, false, true]);
  assert.deepStrictEqual(d.classes[1].slots.map(x => x.status), ['open', 'blocked']);
});

check('checkRoster: counts by class name, and flags missing ids, emails and clashing names', () => {
  let msg = ctx.checkRoster();
  assert.ok(msg.includes('6 students on the Roster tab: 5 show on the booking page (3 in CD, 2 in EF), 1 is skipped.'), msg);
  assert.ok(!msg.includes('Also worth fixing'), msg);
  roster.getRange(8, 1, 4, 6).setValues([
    ['', 'No Id', 'No Id', 'x@example.com', 'CD', true],
    ['', '', '', '', '', ''],                                           // blank row: ignored
    ['rT2', 'Dup Id', 'Dup Id', 'y@example.com', 'EF', true],
    ['rN9', 'Clash', 'Nina N.', '', 'EF', true]]);
  msg = ctx.checkRoster();
  assert.ok(msg.includes('Column A (rosterId) is empty: row 8.'), msg);
  assert.ok(msg.includes('rosterId "rT2" is on rows 3, 10.'), msg);
  assert.ok(msg.includes('rows 6, 11 have the same displayName'), msg);
  assert.ok(msg.includes('Column D (email) is empty on row 11.'), msg);
  roster.getRange(1, 5).setValue('Block');
  assert.ok(ctx.checkRoster().includes('Column E is headed "Block", expected "class".'));
  roster.getRange(1, 5).setValue('class');
  roster.cells = Object.fromEntries(Object.entries(roster.cells).filter(([k]) => k.startsWith('1,')));
  assert.ok(ctx.checkRoster().includes('The Roster tab has no students'));
});

// =====================================================================================
// Rev 1.12 — shifting bookings and the teacher admin page (SPEC §13, tests of §11 step 5.1)
// Week used: Sun 2026-11-15 … Thu 2026-11-19, then Sun 2026-11-22. Fake students only.
// =====================================================================================
const SUN = '2026-11-15', MON = '2026-11-16', TUE = '2026-11-17', WED = '2026-11-18', THU = '2026-11-19';
const SUN2 = '2026-11-22', MON2 = '2026-11-23', TUE2 = '2026-11-24', WED2 = '2026-11-25';
const at = t => { fakeNowMs = Date.parse(t + ':00+03:00'); };
const bk = ss.getSheetByName('Bookings'), bl = ss.getSheetByName('Blocked'), lg = ss.getSheetByName('Log');
const PEOPLE = {
  sB1: ['Ann Able', 'Ann A.', 'ann@example.com', 'B'], sB2: ['Ben Baker', 'Ben B.', 'ben@example.com', 'B'],
  sB3: ['Cy Cole', 'Cy C.', 'cy@example.com', 'B'], sB4: ['Dee Dunn', 'Dee D.', 'broken@example.com', 'B'],
  sA1: ['Eve East', 'Eve E.', 'eve@example.com', 'A'],
};
Object.keys(PEOPLE).forEach((id, i) => roster.getRange(i + 2, 1, 1, 6).setValues([[id, ...PEOPLE[id], true]]));
cfgSh.getRange(2, 4, 1, 2).setValues([['', '']]);      // plain "Block A/B" labels: slot codes read B4
setRequireCode(false);

/** Clears the data rows (formats stay, as in a real Sheet) and the outbox of sent mail. */
function resetData() {
  [bk, bl, lg].forEach(sh => { sh.cells = Object.fromEntries(Object.entries(sh.cells).filter(([k]) => k.startsWith('1,'))); });
  sent.length = 0;
}
function seed(id, date, cls, slot, rosterId, status = 'booked', movedFrom = '') {
  bk.getRange(bk.getLastRow() + 1, 1, 1, 10)
    .setValues([[id, date, cls, slot, rosterId, PEOPLE[rosterId][1], status, 'tok-' + id, '', movedFrom]]);
}
function rowOf(id) {
  for (let r = 2; r <= bk.getLastRow(); r++) {
    if (bk.getRange(r, 1).getValue() !== id) continue;
    const v = bk.getRange(r, 1, 1, 10).getValues()[0];
    return { date: v[1], cls: v[2], slot: v[3], status: v[6], token: v[7], movedFrom: v[9] };
  }
  return null;
}
const where = id => { const r = rowOf(id); return `${r.date} ${r.cls}${r.slot} ${r.status}`; };
const blockedRows = () => bl.getLastRow() < 2 ? [] : bl.getRange(2, 1, bl.getLastRow() - 1, 4).getValues();
const logOf = () => lg.getLastRow() < 2 ? [] : lg.getRange(2, 1, lg.getLastRow() - 1, 9).getValues()
  .map(v => ({ event: v[2], rosterId: v[3], date: v[4], cls: v[5], slot: v[6], detail: v[8] }));
const snapshot = () => JSON.stringify([bk.cells, bl.cells, lg.cells]);
const login = (passcode, remember) => post({ action: 'adminLogin', passcode, remember });
let TOKEN = '';
const adm = (op, extra = {}) => post({ action: 'admin', op, token: TOKEN, ...extra });
const ref = (date, cls, slot) => ({ date, class: cls, slot });
const preview = (date, cls, from, to) => adm('losePreview', { date, class: cls, from, to });
function lose(date, cls, from, to, reason) {
  const p = preview(date, cls, from, to);
  assert.strictEqual(p.ok, true, JSON.stringify(p));
  const r = adm('loseApply', { date, class: cls, from, to, reason, planId: p.planId });
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  return r;
}
const movesOf = p => p.moves.map(m => `${m.displayName} ${m.from.date} ${m.from.class}${m.from.slot} -> ${m.to.date} ${m.to.class}${m.to.slot}`);

// ---- admin auth (§13.1) ----
at(MON + 'T07:00');
resetData();

check('admin auth: blank adminPasscode → admin_off for sign-in and for every op', () => {
  assert.strictEqual(login('anything').error, 'admin_off');
  assert.strictEqual(adm('view').error, 'admin_off');
});

check('admin auth: a passcode typed as 0123 signs in as 0123 (the cell is Plain text)', () => {
  cfgSh.getRange(2, 6).setValue('0123');
  assert.strictEqual(cfgSh.getRange(2, 6).getValue(), '0123', 'not turned into the number 123');
  assert.strictEqual(login('123').error, 'wrong_passcode');
  const r = login(' 0123 ');
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  TOKEN = r.token;
  assert.strictEqual(adm('view').ok, true);
});

check('admin auth: changing the passcode signs every device out (→ auth); a bad token is auth too', () => {
  cfgSh.getRange(2, 6).setValue('letmein42');
  assert.strictEqual(adm('view').error, 'auth');
  TOKEN = 'nonsense';
  assert.strictEqual(adm('view').error, 'auth');
  TOKEN = KEY;                                           // the kiosk's agentKey is not an admin token
  assert.strictEqual(adm('view').error, 'auth');
  const r = login('letmein42');
  TOKEN = r.token;
  assert.match(TOKEN, /^\d+\.[A-Za-z0-9_-]{43}$/, 'expiry.base64url(HMAC-SHA256)');
  assert.strictEqual(r.expires, fakeNowMs / 1000 + 12 * 3600, '12 hours without Remember');
  assert.strictEqual(login('letmein42', true).expires, fakeNowMs / 1000 + 30 * 24 * 3600, '30 days with Remember');
  assert.strictEqual(adm('view').ok, true);
  const forged = (r.expires + 999) + '.' + TOKEN.split('.')[1];       // a longer expiry with the old signature
  assert.strictEqual(post({ action: 'admin', op: 'view', token: forged }).error, 'auth');
  assert.ok(!JSON.stringify(adm('view')).includes(scriptProps.ADMIN_SECRET), 'the secret never leaves the server');
});

check('admin auth: 4 wrong tries then the right one resets the count', () => {
  for (let i = 0; i < 4; i++) assert.strictEqual(login('nope').error, 'wrong_passcode');
  assert.strictEqual(login('letmein42').ok, true);
  for (let i = 0; i < 4; i++) assert.strictEqual(login('nope').error, 'wrong_passcode');
  assert.strictEqual(login('letmein42').ok, true);
});

check('admin auth: the 5th wrong try locks sign-in for 10 minutes; a token keeps working', () => {
  for (let i = 0; i < 4; i++) assert.strictEqual(login('nope').error, 'wrong_passcode');
  const fifth = login('nope');
  assert.deepStrictEqual([fifth.error, fifth.retryAfterSec], ['locked', 600]);
  at(MON + 'T07:04');
  const right = login('letmein42');
  assert.deepStrictEqual([right.error, right.retryAfterSec], ['locked', 360], 'even the right passcode is refused');
  assert.strictEqual(adm('view').ok, true, 'a device already signed in is unaffected');
  at(MON + 'T07:11');
  assert.strictEqual(login('letmein42').ok, true, 'unlocked after 10 minutes');
});

check('admin auth: a token expires (12 h without Remember)', () => {
  at(MON + 'T19:30');
  assert.strictEqual(adm('view').error, 'auth');
  TOKEN = login('letmein42', true).token;
  at(MON + 'T07:00');
});

check('the kiosk events endpoint cannot write admin Log rows', () => {
  const r = post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e-fake-move', type: 'moved', date: MON, class: 'B', slot: 1 })] });
  assert.deepStrictEqual([r.acked, r.rejected.length], [[], 1]);
});

// ---- schedule and events (§5) ----

check('schedule: ended slots carry displayName + outcome (used / no-show / missed); moved slots carry movedFrom', () => {
  resetData();
  at(MON + 'T13:50');                                    // B1–B3 ended, B4 (1:45) is current
  seed('s-used', MON, 'B', 1, 'sB1', 'done');
  seed('s-ns', MON, 'B', 2, 'sB2', 'no-show');
  seed('s-missed', MON, 'B', 3, 'sB3', 'booked', SUN + '|B|6');
  seed('s-cur', MON, 'B', 4, 'sB4', 'done');
  seed('s-next', MON, 'B', 5, 'sA1', 'cancelled');
  seed('s-moved', MON, 'B', 6, 'sB1', 'booked', MON + '|B|5');
  const s = get();
  assert.deepStrictEqual(slotOf(s, MON, 'B', 1), { i: 1, start: '13:00', code: 'B1', status: 'past', displayName: 'Ann A.', outcome: 'used' });
  assert.deepStrictEqual(slotOf(s, MON, 'B', 2), { i: 2, start: '13:15', code: 'B2', status: 'past', displayName: 'Ben B.', outcome: 'no-show' });
  assert.deepStrictEqual(slotOf(s, MON, 'B', 3), { i: 3, start: '13:30', code: 'B3', status: 'past', displayName: 'Cy C.', outcome: 'missed',
    movedFrom: { date: SUN, start: '14:15', code: 'B6' } });
  assert.deepStrictEqual(slotOf(s, MON, 'B', 4), { i: 4, start: '13:45', code: 'B4', status: 'done', displayName: 'Dee D.' }, 'current slot: real status');
  assert.deepStrictEqual(slotOf(s, MON, 'B', 5), { i: 5, start: '14:00', code: 'B5', status: 'open' }, 'cancelled rows never show');
  assert.deepStrictEqual(slotOf(s, MON, 'B', 6), { i: 6, start: '14:15', code: 'B6', status: 'booked', displayName: 'Ann A.',
    movedFrom: { date: MON, start: '14:00', code: 'B5' } });
  bl.getRange(2, 1, 1, 4).setValues([[MON, 'B', 1, 'quiz']]);
  assert.deepStrictEqual(slotOf(get(), MON, 'B', 1), { i: 1, start: '13:00', code: 'B1', status: 'blocked' }, 'blocked still wins: no name');
  assert.ok(!JSON.stringify(get()).includes('@'), 'still no emails in the public schedule');
});

check('events: session_start sets done; session_end keeps it and still sets done on a booked row', () => {
  resetData();
  at(MON + 'T13:02');
  seed('e-1', MON, 'B', 1, 'sB1');
  seed('e-2', MON, 'B', 2, 'sB2');
  post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e12-start', type: 'session_start', date: MON, class: 'B', slot: 1, rosterId: 'sB1' })] });
  assert.strictEqual(rowOf('e-1').status, 'done');
  assert.strictEqual(slotOf(get(), MON, 'B', 1).status, 'done');
  post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e12-end', type: 'session_end', date: MON, class: 'B', slot: 1, rosterId: 'sB1', minutes: 12 })] });
  assert.strictEqual(rowOf('e-1').status, 'done');
  assert.strictEqual(lg.getRange(lg.getLastRow(), 8).getValue(), 12, 'minutes logged');
  post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e12-end2', type: 'session_end', date: MON, class: 'B', slot: 2, minutes: 5 })] });
  assert.strictEqual(rowOf('e-2').status, 'done', 'a lost session_start is covered by session_end');
});

check('events: a no_show carrying a different student\'s rosterId than the slot\'s row changes nothing', () => {
  resetData();
  seed('e-3', MON, 'B', 3, 'sB2');                       // the teacher just moved Ben into Ann's old slot
  let r = post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e12-ns-other', type: 'no_show', date: MON, class: 'B', slot: 3, rosterId: 'sB1' })] });
  assert.deepStrictEqual(r.acked, ['e12-ns-other'], 'still logged');
  assert.strictEqual(rowOf('e-3').status, 'booked');
  r = post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e12-start-other', type: 'session_start', date: MON, class: 'B', slot: 3, rosterId: 'sB1' })] });
  assert.strictEqual(rowOf('e-3').status, 'booked', 'nor does a stale session_start');
  post({ action: 'events', agentKey: KEY, events: [ev({ eventId: 'e12-ns-own', type: 'no_show', date: MON, class: 'B', slot: 3, rosterId: 'sB2' })] });
  assert.strictEqual(rowOf('e-3').status, 'no-show');
});

// ---- Lose slots: the ripple (§13.3) ----

check('lose slots: the §13.3 example — A 1:45 → 2:00, B 2:00 → 2:15; lost slots blocked; Log and emails', () => {
  resetData();
  at(MON + 'T13:58');
  seed('x-a', MON, 'B', 4, 'sB1');
  seed('x-b', MON, 'B', 5, 'sB2');
  const before = snapshot();
  const p = preview(MON, 'B', 3, 4);
  assert.deepStrictEqual(movesOf(p), [`Ann A. ${MON} B4 -> ${MON} B5`, `Ben B. ${MON} B5 -> ${MON} B6`]);
  assert.deepStrictEqual([p.lost, p.unplaced], [[3, 4], []]);
  assert.deepStrictEqual([p.moves[0].from.start, p.moves[0].to.start, p.moves[0].bookingId], ['13:45', '14:00', 'x-a']);
  assert.match(p.planId, /^[0-9a-f]{64}$/, 'SHA-256 of the plan');
  assert.strictEqual(snapshot(), before, 'a preview writes nothing');

  const r = adm('loseApply', { date: MON, class: 'B', from: 3, to: 4, reason: 'Lecture', planId: p.planId });
  assert.deepStrictEqual([r.ok, r.applied, r.emailsFailed], [true, true, 0], JSON.stringify(r));
  assert.deepStrictEqual([where('x-a'), where('x-b')], [`${MON} B5 booked`, `${MON} B6 booked`]);
  assert.deepStrictEqual([rowOf('x-a').movedFrom, rowOf('x-b').movedFrom], [MON + '|B|4', MON + '|B|5']);
  assert.strictEqual(rowOf('x-a').token, 'tok-x-a', 'same row, same cancel token');
  assert.deepStrictEqual(blockedRows(), [[MON, 'B', 3, 'Lecture'], [MON, 'B', 4, 'Lecture']]);
  assert.deepStrictEqual(logOf(), [
    { event: 'lost_slots', rosterId: '', date: MON, cls: 'B', slot: '', detail: 'slots 3–4 · Lecture' },
    { event: 'moved', rosterId: 'sB1', date: MON, cls: 'B', slot: 5, detail: `from ${MON} B4 · lost slots: Lecture` },
    { event: 'moved', rosterId: 'sB2', date: MON, cls: 'B', slot: 6, detail: `from ${MON} B5 · lost slots: Lecture` }]);
  const s = get();
  assert.deepStrictEqual(['B', 'B', 'B', 'B'].map((c, i) => slotOf(s, MON, c, i + 3).status), ['blocked', 'blocked', 'booked', 'booked']);
  assert.deepStrictEqual(slotOf(s, MON, 'B', 5).movedFrom, { date: MON, start: '13:45', code: 'B4' });
});

check('emails: each moved student gets one email naming old and new times; its cancel link cancels the moved booking', () => {
  assert.deepStrictEqual(sent.map(m => m.to), ['ann@example.com', 'ben@example.com']);
  const m = sent[0];
  assert.match(m.subject, /slot moved: Mon Nov 16, 2:00 PM$/);
  assert.ok(m.body.includes('Was: Mon Nov 16, 1:45 PM–2:00 PM (Block B, slot 4)'), m.body);
  assert.ok(m.body.includes('Now: Mon Nov 16, 2:00 PM–2:15 PM (Block B, slot 5)'), m.body);
  assert.ok(m.body.includes('(Lecture)') && m.body.includes('Arrive within 5 minutes'), m.body);
  const token = m.body.match(/\?cancel=([^\s]+)/)[1];
  assert.strictEqual(token, 'tok-x-a');
  const c = post({ action: 'cancel', token, confirm: true });
  assert.deepStrictEqual([c.ok, c.booking.slot, c.booking.start], [true, 5, '14:00'], JSON.stringify(c));
  assert.strictEqual(rowOf('x-a').status, 'cancelled');
});

check('lose slots, safety: a second identical apply is an empty plan and writes nothing', () => {
  resetData();
  at(MON + 'T13:58');
  seed('x-a', MON, 'B', 4, 'sB1');
  seed('x-b', MON, 'B', 5, 'sB2');
  const p = preview(MON, 'B', 3, 4);
  const body = { date: MON, class: 'B', from: 3, to: 4, reason: 'Lecture', planId: p.planId };
  assert.strictEqual(adm('loseApply', body).ok, true);
  const after = snapshot(), mails = sent.length;
  const again = adm('loseApply', body);                  // the same request, sent twice
  assert.strictEqual(again.error, 'plan_changed');
  assert.deepStrictEqual([again.plan.moves, again.plan.unplaced, again.plan.toBlock], [[], [], []], 'the new plan is empty');
  const empty = adm('loseApply', { ...body, planId: again.plan.planId });   // …and confirming the empty plan
  assert.deepStrictEqual([empty.ok, empty.moves], [true, []]);
  assert.strictEqual(snapshot(), after, 'nothing written either time');
  assert.strictEqual(sent.length, mails, 'no second email');
});

check('lose slots, safety: a booking made between preview and apply → plan_changed, nothing written', () => {
  resetData();
  at(MON + 'T13:58');
  seed('x-a', MON, 'B', 4, 'sB1');
  seed('x-b', MON, 'B', 5, 'sB2');
  const p = preview(MON, 'B', 3, 4);
  assert.strictEqual(book('sB3', MON, 'B', 6).ok, true); // Cy books 2:15 on a phone meanwhile
  sent.length = 0;
  const before = snapshot();
  const r = adm('loseApply', { date: MON, class: 'B', from: 3, to: 4, reason: 'Lecture', planId: p.planId });
  assert.strictEqual(r.error, 'plan_changed');
  assert.strictEqual(snapshot(), before);
  assert.strictEqual(sent.length, 0);
  // The new plan is the §13.3 variant: slot 6 holds C, so C overflows to the next school day's first open slot.
  assert.deepStrictEqual(movesOf(r.plan), [`Ann A. ${MON} B4 -> ${MON} B5`, `Ben B. ${MON} B5 -> ${MON} B6`, `Cy C. ${MON} B6 -> ${TUE} B1`]);
  assert.strictEqual(adm('loseApply', { date: MON, class: 'B', from: 3, to: 4, planId: r.plan.planId }).ok, true);
  assert.deepStrictEqual(blockedRows()[0], [MON, 'B', 3, 'Class time'], 'default reason');
  assert.strictEqual(sent.length, 3);
});

check('lose slots: a started slot is never a landing spot and its booking never moves (the example at 2:01)', () => {
  resetData();
  at(MON + 'T14:01');                                    // slot 5 (2:00) has started
  seed('x-a', MON, 'B', 4, 'sB1');
  seed('x-b', MON, 'B', 5, 'sB2');
  seed('x-c', MON, 'B', 6, 'sB3');
  const r = lose(MON, 'B', 3, 4);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${MON} B4 -> ${MON} B6`, `Cy C. ${MON} B6 -> ${TUE} B1`]);
  assert.strictEqual(where('x-b'), `${MON} B5 booked`, 'B stays');
});

check('lose slots: an empty landing slot absorbs the ripple; later bookings don\'t move', () => {
  resetData();
  at(MON + 'T07:00');
  seed('x-a', TUE, 'B', 1, 'sB1');
  seed('x-b', TUE, 'B', 3, 'sB2');
  seed('x-c', TUE, 'B', 4, 'sB3');
  const r = lose(TUE, 'B', 1, 1);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${TUE} B1 -> ${TUE} B2`]);
  assert.deepStrictEqual([where('x-b'), where('x-c')], [`${TUE} B3 booked`, `${TUE} B4 booked`]);
  assert.deepStrictEqual([rowOf('x-b').movedFrom, sent.length], ['', 1], 'unaffected students get no email');
  assert.strictEqual(logOf()[0].detail, 'slot 1 · Class time');
});

check('lose slots: a blocked slot downstream is skipped; done and cancelled rows in lost slots stay put', () => {
  resetData();
  seed('x-done', TUE, 'B', 1, 'sB4', 'done');
  seed('x-canc', TUE, 'B', 2, 'sA1', 'cancelled');
  seed('x-a', TUE, 'B', 2, 'sB1');
  seed('x-b', TUE, 'B', 4, 'sB2');
  bl.getRange(2, 1, 1, 4).setValues([[TUE, 'B', 3, 'fire drill']]);
  const r = lose(TUE, 'B', 1, 2);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${TUE} B2 -> ${TUE} B4`, `Ben B. ${TUE} B4 -> ${TUE} B5`]);
  assert.deepStrictEqual([where('x-done'), where('x-canc')], [`${TUE} B1 done`, `${TUE} B2 cancelled`]);
  assert.deepStrictEqual(blockedRows().map(b => b[2]), [3, 1, 2]);
});

check('lose slots: an already-blocked lost slot gets no second Blocked row', () => {
  resetData();
  bl.getRange(2, 1, 1, 4).setValues([[TUE, 'B', 1, 'quiz']]);
  seed('x-a', TUE, 'B', 1, 'sB1');                        // booked before the block was added
  const r = lose(TUE, 'B', 1, 2, 'Quiz ran over');
  assert.deepStrictEqual([r.lost, r.toBlock, movesOf(r)], [[1, 2], [2], [`Ann A. ${TUE} B1 -> ${TUE} B3`]]);
  assert.deepStrictEqual(blockedRows(), [[TUE, 'B', 1, 'quiz'], [TUE, 'B', 2, 'Quiz ran over']]);
});

// ---- Lose slots: excused no-shows and missed ----

check('lose slots: a no-show in a lost slot is excused (→ booked) and moves; a missed booked row on an ended slot moves', () => {
  resetData();
  at(MON + 'T13:40');                                    // slots 1–2 ended, slot 3 (1:30) is current
  seed('x-ns', MON, 'B', 1, 'sB1', 'no-show');           // the kiosk fired it during the lecture
  seed('x-missed', MON, 'B', 2, 'sB2');                  // kiosk was paused: still booked
  seed('x-later', MON, 'B', 5, 'sB3');
  const p = preview(MON, 'B', 1, 3);
  assert.deepStrictEqual(p.moves.map(m => m.excused), [true, false, false]);
  const r = lose(MON, 'B', 1, 3);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${MON} B1 -> ${MON} B4`, `Ben B. ${MON} B2 -> ${MON} B5`, `Cy C. ${MON} B5 -> ${MON} B6`]);
  assert.strictEqual(where('x-ns'), `${MON} B4 booked`, 'no-show → booked, in a slot that has not started');
  assert.deepStrictEqual(blockedRows().map(b => [b[0], b[1], b[2]]), [[MON, 'B', 1], [MON, 'B', 2], [MON, 'B', 3]]);
  assert.strictEqual(slotOf(get(), MON, 'B', 4).status, 'booked', 'the kiosk will show RESERVED for Ann at 1:45');
});

// ---- Lose slots: overflow ----

check('lose slots, overflow: Thursday → Sunday\'s first open slots, in queue order', () => {
  resetData();
  at(THU + 'T12:00');
  seed('x-a', THU, 'B', 5, 'sB1');
  seed('x-b', THU, 'B', 6, 'sB2');
  seed('x-sun1', SUN2, 'B', 1, 'sB3');                   // Sunday's first slot is taken
  const r = lose(THU, 'B', 5, 6);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${THU} B5 -> ${SUN2} B2`, `Ben B. ${THU} B6 -> ${SUN2} B3`]);
  assert.deepStrictEqual([rowOf('x-a').movedFrom, where('x-a')], [THU + '|B|5', `${SUN2} B2 booked`]);
  assert.match(sent[0].subject, /slot moved: Sun Nov 22, 1:15 PM$/);
});

check('lose slots, overflow: skips a blocked day, a day blocked for that block, and a day the student already has a booking', () => {
  resetData();
  at(THU + 'T12:00');
  seed('x-a', THU, 'B', 6, 'sB1');
  seed('x-b', THU, 'B', 5, 'sB2');
  bl.getRange(2, 1, 2, 4).setValues([[SUN2, '', '', 'holiday'], [MON2, 'B', '', 'trip']]);
  seed('x-a-lunch', TUE2, 'L', 1, 'sB1');                // Ann already has Tuesday (in another block)
  const r = lose(THU, 'B', 5, 6);
  assert.deepStrictEqual(movesOf(r), [`Ben B. ${THU} B5 -> ${TUE2} B1`, `Ann A. ${THU} B6 -> ${WED2} B1`]);
});

check('lose slots, overflow: unplaced when nothing fits in the window — left as it is, listed, no email', () => {
  resetData();
  at(THU + 'T12:00');
  seed('x-a', THU, 'B', 6, 'sB1', 'no-show');
  seed('x-b', THU, 'B', 5, 'sB2');
  bl.getRange(2, 1, 3, 4).setValues([[SUN2, '', '', 'break'], [MON2, '', '', 'break'], [TUE2, '', '', 'break']]);
  for (let i = 2; i <= 6; i++) seed('x-full' + i, WED2, 'B', i, 'sB4');   // Wednesday has one open slot (B1)
  const r = lose(THU, 'B', 5, 6);
  assert.deepStrictEqual(movesOf(r), [`Ben B. ${THU} B5 -> ${WED2} B1`]);
  assert.deepStrictEqual(r.unplaced.map(u => [u.bookingId, u.displayName, u.status, u.from.slot]), [['x-a', 'Ann A.', 'no-show', 6]]);
  assert.strictEqual(where('x-a'), `${THU} B6 no-show`, 'status unchanged');
  assert.deepStrictEqual(sent.map(m => m.to), ['ben@example.com']);
});

check('lose slots, overflow: run for a past date → everyone lands today or later', () => {
  resetData();
  at(MON + 'T13:20');                                    // the morning after; today's B1 ended, B2 is current
  seed('x-a', SUN, 'B', 3, 'sB1');                        // yesterday, still booked (missed)
  seed('x-b', SUN, 'B', 4, 'sB2', 'no-show');
  seed('x-c', SUN, 'B', 6, 'sB3');                        // after the lost slots, but yesterday is over: it stays
  seed('x-b-today', MON, 'L', 2, 'sB2', 'done');          // Ben already has today
  const r = lose(SUN, 'B', 3, 4);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${SUN} B3 -> ${MON} B3`, `Ben B. ${SUN} B4 -> ${TUE} B1`]);
  assert.deepStrictEqual([where('x-b'), where('x-c')], [`${TUE} B1 booked`, `${SUN} B6 booked`]);
  assert.strictEqual(preview('2026-11-05', 'B', 1, 2).error, 'not_in_window', 'only dates the admin page shows');
  assert.strictEqual(preview(MON, 'L', 1, 3).error, 'bad_request', 'Lunch has 2 slots');
});

check('lose slots: two bookings one student holds are never put on the same day', () => {
  resetData();
  at(THU + 'T12:00');
  seed('x-1', THU, 'B', 5, 'sB1');
  seed('x-2', THU, 'B', 6, 'sB1');                        // a makeup booking: same student, same day
  const r = lose(THU, 'B', 5, 6);
  assert.deepStrictEqual(movesOf(r), [`Ann A. ${THU} B5 -> ${SUN2} B1`, `Ann A. ${THU} B6 -> ${MON2} B1`]);
});

// ---- Move (§13.4) ----

check('move: to a free slot; movedFrom keeps the ORIGINAL slot and clears when the booking returns there', () => {
  resetData();
  at(MON + 'T07:00');
  seed('m-a', MON, 'B', 2, 'sB1');
  let r = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(MON, 'B', 4) });
  assert.deepStrictEqual([r.ok, r.moved, r.emailsFailed, r.to.start], [true, true, 0, '13:45'], JSON.stringify(r));
  assert.deepStrictEqual([where('m-a'), rowOf('m-a').movedFrom], [`${MON} B4 booked`, MON + '|B|2']);
  assert.strictEqual(logOf()[0].detail, `from ${MON} B2 · moved by teacher`);
  assert.ok(sent[0].body.includes('Was: Mon Nov 16, 1:15 PM') && sent[0].body.includes('Now: Mon Nov 16, 1:45 PM'), sent[0].body);
  r = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 4), to: ref(TUE, 'L', 1) });   // on to Lunch tomorrow
  assert.deepStrictEqual([where('m-a'), rowOf('m-a').movedFrom], [`${TUE} L1 booked`, MON + '|B|2'], 'kept on later moves');
  r = adm('move', { bookingId: 'm-a', from: ref(TUE, 'L', 1), to: ref(MON, 'B', 2) });
  assert.deepStrictEqual([where('m-a'), rowOf('m-a').movedFrom], [`${MON} B2 booked`, ''], 'cleared when it is back');
  assert.strictEqual(slotOf(get(), MON, 'B', 2).movedFrom, undefined);
});

check('move: to a taken slot → taken; swap:true swaps both, emails both', () => {
  resetData();
  seed('m-a', MON, 'B', 2, 'sB1');
  seed('m-b', MON, 'B', 5, 'sB2');
  let r = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(MON, 'B', 5) });
  assert.deepStrictEqual([r.error, r.displayName, r.swappable], ['taken', 'Ben B.', true]);
  assert.strictEqual(where('m-a'), `${MON} B2 booked`);
  r = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(MON, 'B', 5), swap: true });
  assert.deepStrictEqual([r.ok, r.swappedWith.displayName], [true, 'Ben B.'], JSON.stringify(r));
  assert.deepStrictEqual([where('m-a'), where('m-b')], [`${MON} B5 booked`, `${MON} B2 booked`]);
  assert.deepStrictEqual(logOf().map(l => l.detail), [`from ${MON} B2 · swapped with Ben B.`, `from ${MON} B5 · swapped with Ann A.`]);
  assert.deepStrictEqual(sent.map(m => m.to), ['ann@example.com', 'ben@example.com']);
});

check('move: swap refused when the source slot has started; a Missed row can still move to a free slot', () => {
  resetData();
  at(MON + 'T13:20');                                    // B1 ended, B2 (1:15) is happening now
  seed('m-a', MON, 'B', 2, 'sB1');
  seed('m-missed', MON, 'B', 1, 'sB3');
  seed('m-b', MON, 'B', 5, 'sB2');
  const before = snapshot();
  const r = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(MON, 'B', 5), swap: true });
  assert.deepStrictEqual([r.error, r.swap, r.displayName], ['past', true, 'Ben B.']);
  assert.strictEqual(snapshot(), before);
  assert.strictEqual(adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(MON, 'B', 4) }).ok, true, 'a slot happening now can move');
  assert.strictEqual(adm('move', { bookingId: 'm-missed', from: ref(MON, 'B', 1), to: ref(MON, 'B', 6) }).ok, true, 'the retroactive case');
});

check('move: refused across dates when the student already has a booking there (also for the swapped student)', () => {
  resetData();
  at(MON + 'T07:00');
  seed('m-a', MON, 'B', 2, 'sB1');
  seed('m-a2', TUE, 'L', 1, 'sB1');
  seed('m-b', TUE, 'B', 3, 'sB2');
  seed('m-b2', MON, 'L', 2, 'sB2');
  assert.strictEqual(adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(TUE, 'B', 4) }).error, 'already_booked_that_day');
  assert.strictEqual(adm('cancel', { bookingId: 'm-a2' }).ok, true);
  const r = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(TUE, 'B', 3), swap: true });
  assert.deepStrictEqual([r.error, r.swap, r.displayName], ['already_booked_that_day', true, 'Ben B.'], 'Ben already has Monday');
  assert.strictEqual(adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 2), to: ref(TUE, 'B', 4) }).ok, true);
});

check('move: refused into another class\'s block, a blocked slot, a started slot, or outside the window', () => {
  resetData();
  at(MON + 'T13:20');
  seed('m-a', MON, 'B', 4, 'sB1');
  seed('m-eve', TUE, 'L', 1, 'sA1');                     // a class-A student at Lunch
  bl.getRange(2, 1, 1, 4).setValues([[TUE, 'B', 2, 'quiz']]);
  const mv = (id, from, to) => adm('move', { bookingId: id, from, to }).error;
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(TUE, 'A', 1)), 'wrong_block');
  assert.strictEqual(mv('m-eve', ref(TUE, 'L', 1), ref(TUE, 'B', 1)), 'wrong_block');
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(TUE, 'B', 2)), 'blocked');
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(MON, 'B', 2)), 'past', 'the slot happening now has started');
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(MON, 'B', 1)), 'past');
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(MON2, 'B', 1)), 'not_in_window');
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(MON, 'B', 4)), 'bad_request');
  assert.strictEqual(mv('m-a', ref(MON, 'B', 4), ref(MON, 'L', 3)), 'bad_request');
  assert.strictEqual(adm('move', { bookingId: 'm-eve', from: ref(TUE, 'L', 1), to: ref(TUE, 'A', 1) }).ok, true, 'Lunch → own class block');
  assert.deepStrictEqual([where('m-eve'), where('m-a')], [`${TUE} A1 booked`, `${MON} B4 booked`]);
});

check('move: refused for done / cancelled (not_movable); a stale from → changed; a no-show is excused by a move', () => {
  resetData();
  at(MON + 'T13:20');
  seed('m-done', MON, 'B', 1, 'sB1', 'done');
  seed('m-canc', MON, 'B', 1, 'sB2', 'cancelled');
  seed('m-a', MON, 'B', 5, 'sB3');
  seed('m-ns', MON, 'B', 2, 'sB4', 'no-show');
  assert.strictEqual(adm('move', { bookingId: 'm-done', from: ref(MON, 'B', 1), to: ref(MON, 'B', 4) }).error, 'not_movable');
  assert.strictEqual(adm('move', { bookingId: 'm-canc', from: ref(MON, 'B', 1), to: ref(MON, 'B', 4) }).error, 'not_movable');
  assert.strictEqual(adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 4), to: ref(MON, 'B', 6) }).error, 'changed', 'it is not at B4 any more');
  assert.strictEqual(adm('move', { bookingId: 'm-gone', from: ref(MON, 'B', 4), to: ref(MON, 'B', 6) }).error, 'changed');
  const r = adm('move', { bookingId: 'm-ns', from: ref(MON, 'B', 2), to: ref(MON, 'B', 4) });
  assert.deepStrictEqual([r.ok, r.emailsFailed], [true, 1], 'the write stands though the email failed');
  assert.strictEqual(where('m-ns'), `${MON} B4 booked`);
  const t = adm('move', { bookingId: 'm-a', from: ref(MON, 'B', 5), to: ref(MON, 'B', 1) });
  assert.strictEqual(t.error, 'past');
});

// ---- Makeup, cancel, forgive, block, unblock (§13.5, §13.6) ----

check('makeup: ignores the 1-per-day cap but not "slot free"; normal confirmation email plus one line', () => {
  resetData();
  at(MON + 'T07:00');
  seed('k-a', MON, 'B', 2, 'sB1', 'done');               // Ann already used today
  seed('k-b', MON, 'B', 3, 'sB2');
  const r = adm('makeup', { rosterId: 'sB1', date: MON, class: 'B', slot: 5 });
  assert.deepStrictEqual([r.ok, r.emailSent, r.displayName, r.start], [true, true, 'Ann A.', '14:00'], JSON.stringify(r));
  assert.strictEqual(where(r.bookingId), `${MON} B5 booked`);
  assert.ok(sent[0].body.includes('Your teacher added this booking.') && sent[0].body.includes('?cancel=' + rowOf(r.bookingId).token), sent[0].body);
  assert.match(sent[0].subject, /booked: Mon Nov 16, 2:00 PM/);
  assert.deepStrictEqual(logOf().map(l => [l.event, l.rosterId, l.slot]), [['makeup', 'sB1', 5]]);
  assert.strictEqual(book('sB1', MON, 'B', 6).error, 'already_booked_today', 'the public page still enforces 1/day');
  const mk = (rosterId, date, cls, slot) => adm('makeup', { rosterId, date, class: cls, slot }).error;
  assert.strictEqual(mk('sB1', MON, 'B', 3), 'slot_taken');
  assert.strictEqual(mk('sB1', MON, 'A', 3), 'wrong_block');
  assert.strictEqual(mk('zz9', MON, 'B', 4), 'not_on_roster');
  assert.strictEqual(mk('sB1', MON2, 'B', 4), 'not_in_window');
  assert.strictEqual(mk('sB1', SUN, 'B', 4), 'not_in_window');
  bl.getRange(2, 1, 1, 4).setValues([[TUE, 'L', '', 'meeting']]);
  assert.strictEqual(mk('sB1', TUE, 'L', 1), 'blocked');
  at(MON + 'T13:50');
  assert.strictEqual(mk('sB3', MON, 'B', 4), 'past');
  assert.strictEqual(adm('makeup', { rosterId: 'sA1', date: MON, class: 'L', slot: 9 }).error, 'bad_request');
});

check('teacher cancel: booked rows only; the email goes only for a slot that hasn\'t started', () => {
  resetData();
  at(MON + 'T13:20');
  seed('c-future', MON, 'B', 5, 'sB1');
  seed('c-started', MON, 'B', 1, 'sB2');                 // missed, already over
  seed('c-done', MON, 'B', 2, 'sB3', 'done');
  let r = adm('cancel', { bookingId: 'c-future' });
  assert.deepStrictEqual([r.ok, r.cancelled, r.emailSent], [true, 1, true]);
  assert.ok(sent[0].body.includes('cancelled by your teacher'), sent[0].body);
  r = adm('cancel', { bookingId: 'c-started' });
  assert.deepStrictEqual([r.ok, r.emailSent, sent.length], [true, false, 1], 'no email for a slot that started');
  assert.strictEqual(adm('cancel', { bookingId: 'c-done' }).error, 'not_booked');
  assert.strictEqual(adm('cancel', { bookingId: 'c-future' }).error, 'not_booked', 'already cancelled');
  assert.deepStrictEqual([where('c-future'), where('c-started'), where('c-done')],
    [`${MON} B5 cancelled`, `${MON} B1 cancelled`, `${MON} B2 done`]);
  assert.deepStrictEqual(logOf().map(l => l.event), ['teacher_cancel', 'teacher_cancel']);
});

check('forgive: only from no-show, to done or cancelled; no email; cancelled frees the day', () => {
  resetData();
  at(MON + 'T13:20');
  seed('f-1', MON, 'B', 1, 'sB1', 'no-show');
  seed('f-2', MON, 'L', 1, 'sB2', 'no-show');
  seed('f-3', MON, 'B', 5, 'sB3');
  assert.strictEqual(adm('forgive', { bookingId: 'f-3', status: 'done' }).error, 'not_no_show');
  assert.strictEqual(adm('forgive', { bookingId: 'f-1', status: 'booked' }).error, 'bad_request', 'never back to booked');
  assert.strictEqual(adm('forgive', { bookingId: 'f-1', status: 'done' }).ok, true);
  assert.strictEqual(book('sB2', MON, 'B', 6).error, 'already_booked_today');
  assert.strictEqual(adm('forgive', { bookingId: 'f-2', status: 'cancelled' }).ok, true);
  assert.deepStrictEqual([rowOf('f-1').status, rowOf('f-2').status], ['done', 'cancelled']);
  assert.strictEqual(adm('forgive', { bookingId: 'f-1', status: 'cancelled' }).error, 'not_no_show');
  assert.strictEqual(book('sB2', MON, 'B', 6).ok, true, 'Ben can rebook today');
  assert.deepStrictEqual(logOf().map(l => [l.event, l.detail]), [['forgiven', 'no-show → done'], ['forgiven', 'no-show → cancelled']]);
  assert.strictEqual(sent.length, 1, 'only the rebooking confirmation');
});

check('block: a day or a block; returns the booked rows it covers; cancel them and email in one go', () => {
  resetData();
  at(MON + 'T07:00');
  seed('b-1', WED, 'B', 2, 'sB1');
  seed('b-2', WED, 'A', 3, 'sA1');
  seed('b-3', WED, 'B', 4, 'sB2', 'cancelled');
  let r = adm('block', { date: WED, class: 'B', reason: 'Field trip' });
  assert.deepStrictEqual([r.ok, r.alreadyBlocked, r.affected.map(a => [a.bookingId, a.displayName, a.code, a.start])],
    [true, false, [['b-1', 'Ann A.', 'B2', '13:15']]], JSON.stringify(r));
  assert.deepStrictEqual(blockedRows(), [[WED, 'B', '', 'Field trip']]);
  assert.strictEqual(where('b-1'), `${WED} B2 booked`, 'blocking never silently cancels');
  assert.strictEqual(slotOf(get(), WED, 'B', 2).status, 'blocked');
  r = adm('block', { date: WED, reason: 'No AI day' });
  assert.deepStrictEqual(r.affected.map(a => a.bookingId), ['b-2', 'b-1']);
  assert.strictEqual(adm('block', { date: WED, class: 'B', reason: 'again' }).alreadyBlocked, true);
  assert.strictEqual(blockedRows().length, 2, 'no duplicate rows');
  assert.strictEqual(get().days.find(d => d.date === WED).blocked, true);
  const c = adm('cancel', { bookingIds: r.affected.map(a => a.bookingId) });
  assert.deepStrictEqual([c.ok, c.cancelled, c.emailsFailed, sent.length], [true, 2, 0, 2]);
  assert.deepStrictEqual(logOf().map(l => l.event), ['blocked', 'blocked', 'teacher_cancel', 'teacher_cancel']);
  assert.strictEqual(adm('block', { date: 'soon' }).error, 'bad_request');
});

check('unblock: blanks exactly-matching Blocked rows, never deletes rows; a wider block is reported, not removed', () => {
  resetData();
  bl.getRange(2, 1, 5, 4).setValues([
    [WED, '', '', 'holiday'], [THU, 'B', '', 'trip'], [THU, 'B', 3, 'quiz'], [THU, 'B', 3, 'quiz again'], [THU, 'A', 1, 'other']]);
  let r = adm('unblock', { date: WED, class: 'B' });
  assert.deepStrictEqual([r.error, r.level, r.reason], ['wider', 'day', 'holiday']);
  r = adm('unblock', { date: THU, class: 'B', slot: 2 });
  assert.deepStrictEqual([r.error, r.level], ['wider', 'block']);
  assert.strictEqual(blockedRows().filter(b => b[0]).length, 5, 'nothing changed');
  r = adm('unblock', { date: THU, class: 'B', slot: 3 });
  assert.deepStrictEqual([r.ok, r.cleared, r.stillBlocked], [true, 2, 'block'], JSON.stringify(r));
  r = adm('unblock', { date: THU, class: 'B' });
  assert.deepStrictEqual([r.ok, r.cleared, r.stillBlocked], [true, 1, undefined]);
  assert.deepStrictEqual(blockedRows(), [[WED, '', '', 'holiday'], ['', '', '', ''], ['', '', '', ''], ['', '', '', ''], [THU, 'A', 1, 'other']],
    'rows blanked in place: the tab keeps its shape');
  assert.strictEqual(slotOf(get(), THU, 'B', 3).status, 'open');
  assert.strictEqual(slotOf(get(), THU, 'A', 1).status, 'blocked');
  assert.deepStrictEqual(adm('unblock', { date: THU, class: 'B' }), { ok: true, cleared: 0 });
  assert.strictEqual(adm('unblock', { date: WED }).cleared, 1);
  assert.strictEqual(get().days.find(d => d.date === WED).blocked, false);
  assert.strictEqual(adm('unblock', { date: THU, slot: 3 }).error, 'bad_request');
  // A new Blocked row lands after the blanked ones and still works.
  assert.strictEqual(adm('block', { date: WED, class: 'L', reason: '' }).ok, true);
  assert.strictEqual(slotOf(get(), WED, 'L', 1).status, 'blocked');
});

// ---- the admin view, and plumbing ----

check('admin view: 5 school days back + the window; real status, ids, outcome, movedFrom, blocked reason, conflicts', () => {
  resetData();
  at(MON + 'T13:20');
  seed('v-1', MON, 'B', 1, 'sB1');                       // ended, still booked → missed
  seed('v-2', MON, 'B', 2, 'sB2', 'done', SUN + '|B|2');
  seed('v-3', MON, 'B', 4, 'sB3');
  seed('v-4', MON, 'B', 4, 'sB4', 'no-show');            // a hand edit put two rows in one slot
  seed('v-5', MON, 'B', 5, 'sB1', 'cancelled');
  seed('v-old', '2026-11-12', 'B', 1, 'sB2', 'no-show');
  bl.getRange(2, 1, 2, 4).setValues([[MON, 'B', 4, 'Lecture'], [TUE, '', '', 'holiday']]);
  const v = adm('view');
  assert.deepStrictEqual(v.days.map(d => d.date),
    ['2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', SUN, MON, TUE, WED, THU, SUN2]);
  assert.deepStrictEqual([v.today, v.window], [MON, [MON, TUE, WED, THU, SUN2]]);
  assert.deepStrictEqual(v.roster.map(p => [p.rosterId, p.class]).sort(), [['sA1', 'A'], ['sB1', 'B'], ['sB2', 'B'], ['sB3', 'B'], ['sB4', 'B']]);
  assert.ok(!JSON.stringify(v).includes('@example.com'), 'emails stay in the Sheet');
  assert.deepStrictEqual(slotOf(v, MON, 'B', 1), { i: 1, start: '13:00', code: 'B1', status: 'booked', started: true, ended: true,
    bookingId: 'v-1', rosterId: 'sB1', displayName: 'Ann A.', outcome: 'missed' });
  assert.deepStrictEqual(slotOf(v, MON, 'B', 2), { i: 2, start: '13:15', code: 'B2', status: 'done', started: true, ended: false,
    bookingId: 'v-2', rosterId: 'sB2', displayName: 'Ben B.',
    movedFrom: { date: SUN, class: 'B', slot: 2, start: '13:15', code: 'B2' } });
  const s4 = slotOf(v, MON, 'B', 4);
  assert.deepStrictEqual([s4.status, s4.bookingId, s4.blocked, s4.conflict],
    ['booked', 'v-3', { level: 'slot', reason: 'Lecture' }, [{ bookingId: 'v-4', rosterId: 'sB4', displayName: 'Dee D.', status: 'no-show' }]]);
  assert.deepStrictEqual(slotOf(v, MON, 'B', 5), { i: 5, start: '14:00', code: 'B5', status: 'open', started: false, ended: false });
  assert.deepStrictEqual([slotOf(v, '2026-11-12', 'B', 1).outcome, slotOf(v, '2026-11-12', 'B', 1).displayName], ['no-show', 'Ben B.']);
  const tue = v.days.find(d => d.date === TUE);
  assert.deepStrictEqual([tue.blocked, tue.blockedInfo, tue.classes[0].blockedInfo.level], [true, { level: 'day', reason: 'holiday' }, 'day']);
});

check('admin writes take the script lock (busy) and unknown ops are bad_request', () => {
  seed('z-1', TUE, 'B', 1, 'sB1');
  lockFree = false;
  assert.strictEqual(adm('cancel', { bookingId: 'z-1' }).error, 'busy');
  assert.strictEqual(adm('loseApply', { date: WED, class: 'B', from: 1, to: 1, planId: 'x' }).error, 'busy');
  assert.strictEqual(login('letmein42').error, 'busy');
  assert.strictEqual(adm('view').ok, true, 'reads need no lock');
  lockFree = true;
  assert.strictEqual(adm('explode').error, 'bad_request');
  assert.strictEqual(rowOf('z-1').status, 'booked');
});

check('before setup() is re-run: with no rev 1.12 headers or formats the old flows and the admin page still work', () => {
  resetData();
  at(MON + 'T07:00');
  [[bk, 10], [lg, 9]].forEach(([sh, col]) => { delete sh.cells[`1,${col}`]; });   // headers absent, as on the live Sheet today
  Object.keys(bk.fmt).forEach(k => { if (k.endsWith(',10')) delete bk.fmt[k]; });
  const r = book('sB1', MON, 'B', 2);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(slotOf(get(), MON, 'B', 2).displayName, 'Ann A.');
  assert.strictEqual(adm('move', { bookingId: r.bookingId, from: ref(MON, 'B', 2), to: ref(MON, 'B', 3) }).ok, true);
  assert.deepStrictEqual(slotOf(get(), MON, 'B', 3).movedFrom, { date: MON, start: '13:15', code: 'B2' });
  ctx.setup();
  assert.strictEqual(bk.getRange(1, 10).getValue(), 'movedFrom');
  assert.strictEqual(cfgSh.getRange(2, 6).getValue(), 'letmein42', 're-running setup() keeps the passcode');
});

console.log(`\n${pass} backend mock checks passed`);
