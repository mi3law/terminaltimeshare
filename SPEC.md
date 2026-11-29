# AI Terminal Timeshare — v1 Specification

Booking and automatic timekeeping for one shared AI-coding workstation ("the AI terminal") in a high-school classroom. Two class blocks plus a lunch block daily, 15-minute slots, teacher-supervised.

**Design goals:** minimal, zero-cost, casual-proof (not tamper-proof), teacher-operable from a phone (the admin page, §13) with the Google Sheet as the database and fallback.

*Rev 1.12 — shift bookings when class time runs over, a teacher admin page, and names with show-up results on ended slots (see §13 and §12). Rev 1.11 — the kiosk updates itself from GitHub (see §12). Rev 1.10 — the timer pill can move to any monitor (see §12). Rev 1.9 — kiosk lock screen in the school look; open slots read OPEN (see §12). Rev 1.8 — the timer pill is draggable (see §12). Rev 1.7 — one-command backend deploy (see §12). Rev 1.6 — Lunch block, class names, roster check (see §12). Rev 1.5 — class code is a switch, off by default (see §12). Rev 1.3 — school week is Sunday–Thursday (see §12). Rev 1.2 — incorporates a seven-lens adversarial design review (40 findings folded in) plus a requirements-coverage audit (all original requirements and agreed decisions verified covered) and a final author consistency pass.*

## 1. Architecture — three components

| Component | Tech | Lives | Job |
|---|---|---|---|
| Booking page + admin page (SPA) | Vanilla HTML/CSS/JS | GitHub Pages, public repo `terminaltimeshare` | Booking page: week grid, book, cancel. Admin page (`admin.html`, teacher only, rev 1.12): lose slots, move, makeup, cancel, forgive, block/unblock (§13) |
| Backend | Google Apps Script web app + Google Sheet | Teacher's Google account | Store bookings, enforce rules, send email, serve JSON, admin |
| Kiosk agent | Python 3 + tkinter, stdlib only | Classroom Windows laptop (teacher's personal machine) | Timer, warnings, lock overlay, session logging |

The Sheet is the **database and the fallback console**: roster, config, blocked days, usage log, and hand edits. Day-to-day teacher actions live on the admin page (§13, rev 1.12 — this reverses v1's "no admin UI"); the Sheet's Timeshare menu keeps working unchanged.

## 2. Fixed parameters

- **Block A (morning):** 7:30–9:00. Slots A1–A6 start 7:30, 7:45, 8:00, 8:15, 8:30, 8:45.
- **Lunch (L):** 10:40–11:10. Two slots, start 10:40 and 10:55. **Open to every active student**, whatever their class.
- **Block B (afternoon):** 1:00–2:30 PM. Slots B1–B6 start 1:00, 1:15, 1:30, 1:45, 2:00, 2:15.
- Block ids stay `A` / `L` / `B` everywhere in data (Bookings, Blocked, Log, events). What people *see* is the label: the class names in Config `blockAName` / `blockBName` (e.g. CD / EF; blank = "Block A" / "Block B") and "Lunch". Slot codes follow the label: CD3, EF6, Lunch 1 (A3 when no name is set).
- 15-minute slots, **solo** (one student per slot).
- **Booking window:** always the next 5 school days (**Sunday–Thursday**) including today (if today is a school day). Blocked dates render as Blocked columns and **never extend the window**. A slot is bookable online only if its start time is in the future.
- **Max 1 booking per student per calendar date.** Statuses `booked`, `done`, and `no-show` all consume the day; only `cancelled` frees it. The one exception is a teacher's **makeup booking** (§13.5); a teacher's move never gives a student a second booking on a date (§13.3, §13.4).
- Students may only book slots in **their own class's block** (roster carries class membership).
- **Walk-ups** (claimed at the machine) are uncapped, recorded only in the Log, and neither require nor consume a booking.
- **Timezone:** school local time everywhere. Dates travel as `YYYY-MM-DD` strings plus slot index — never epoch day-math — so DST transitions can't shift a booking. (See §5 "Dates in Sheets" for how this survives Google Sheets.)

## 3. Identity and secrets

- Each student is a **rosterId + display name** ("Maya R.") client-side. **rosterId is an opaque value minted for this system** (`r01`…`r24` or short random strings) — never a school-issued student ID, never an email prefix. Full names and emails exist only in the Sheet. Teacher de-duplicates display-name collisions by hand ("Maya Ro.").
- **Class code:** one shared code (Config tab), posted in the room next to the SPA's URL, rotatable any time by editing the Sheet. Known to all students by design. **Required to book only while `requireClassCode` is ticked in Config; unticked (the default) means the booking page doesn't ask for it and the backend doesn't check it.** The code value is kept either way, so switching it back on is one tick.
- **Teacher passcode:** lives only in the agent's local `config.json` on the laptop. Unlocks/overrides the kiosk any time. Entry field is always masked (the screen may be projected).
- **agentKey:** random shared secret in Config tab + agent `config.json`; authenticates the agent's event POSTs so random internet traffic can't write to the log.
- **cancelToken:** random UUID per booking, included only in the confirmation email. A teacher's move keeps the row and its token, so the student's emailed cancel link keeps working for the new time.
- **Admin passcode** (rev 1.12): Config cell `adminPasscode`, typed by the teacher (the Sheet is private to the teacher). Signs in to the admin page (§13.1). Blank = admin page off. Separate from the kiosk passcode: the teacher *may* type the same value, but the kiosk's copy sits in `config.json` on the laptop (reachable per §8) and is typed in front of the class, so a different value is recommended. Changing it signs out every device.
- **Repo hygiene (public repo):** the repo, README, and SPA (booking and admin pages) contain no school name, teacher surname, class names, real student data, or secrets; curl tests and fixtures use fake roster entries. Ship `agent/config.example.json` with placeholders; real `config.json` is gitignored. If a real secret or roster data ever reaches git history, rotate agentKey, classCode, passcode, and adminPasscode — history survives deletion.

## 4. Booking page (GitHub Pages SPA)

- Public URL, mobile-friendly, no sign-in to view. `const EXEC_URL` lives in `exec-url.js` (public by design), loaded by both `index.html` and `admin.html` before their own script; `backend/deploy.js` reads the deployment id from there (rev 1.12 — it used to sit at the top of `app.js`).
- **House rules blurb** rendered above the grid, one line per rule: 1 booking/day · your own block only · arrive within 5 min or your slot releases · walk-ups free whenever the machine shows OPEN (tap your name, no teacher needed) · if class time runs over, your teacher may move your slot later — you'll get an email · cancel from your confirmation email.
- **Grid:** next 5 school days × three blocks (A, Lunch, B; 6 + 2 + 6 slots), headed by each block's label and times. Booking a Lunch slot lists every student's name; a class block lists only its class. Cell states: `Open` / `Booked — Maya R.` / `Mine` (via localStorage name, cosmetic only) / `Blocked` / `Past`. A started *current* slot whose booking was released as a no-show renders as `Released` — claimable as a walk-up at the machine, never bookable online. A current slot whose booking is `done` renders `In use — Maya R.` (rev 1.12: `done` now means the session started, §5; if it ended early, the kiosk itself shows OPEN for walk-ups).
- **Ended slots show who and what happened** (rev 1.12, owner's call): `Past — Maya R. · Used` / `· No-show` / `· Missed` (outcomes defined in §5); an ended slot with no booking reads `Past`. Only today can have ended slots — earlier days aren't on the page. A slot that ends between polls takes its outcome from the last schedule's status (`done` → Used, `no-show` → No-show, `booked` → Missed) until the next poll.
- **Moved bookings** (any slot) add "moved from 1:45" — or "moved from Sun 1:45" when the original slot was on another date — from the schedule's `movedFrom`.
- **Booking flow:** tap an open slot → pick your name (dropdown filtered to that block's class) → enter class code (only shown while it's required) → Book → confirmation banner + "check your email." If the backend reports the email failed to send, the banner says: *"Booked, but the email didn't send — ask your teacher if you need to cancel."*
- **Cancel flow:** email link opens SPA with `?cancel=TOKEN` → shows the booking → Confirm → cancelled, slot reopens. Cancel error states rendered inline: link invalid · already cancelled · slot already started ("a no-show releases it automatically — see your teacher if needed").
- One `schedule` fetch on page load (it includes the roster, §5), then polls every 60 s **with ±10 s jitter** and on tab focus. On any non-JSON or error response, keep rendering the last good grid with its "last updated" stamp and retry next tick — never blank the page.
- **Booking error states shown inline:** slot just taken · you already have a booking that day · wrong class code · name not in this block · backend busy, try again · backend unreachable ("show your teacher this message").
- Privacy: display names only; student emails never reach the browser.

## 5. Backend (Apps Script + Google Sheet)

**Sheet tabs:**

| Tab | Columns |
|---|---|
| Roster | rosterId, fullName, displayName, email, class (A/B, or the Config name for that block), active |
| Bookings | id, date, class, slot, rosterId, displayName, status (`booked/done/no-show/cancelled`), cancelToken, createdAt, movedFrom (rev 1.12) |
| Blocked | date, class (optional), slot (optional), reason |
| Log | eventId, timestamp, event, rosterId, date, class, slot, minutes, detail (rev 1.12) |
| Config | classCode, agentKey, requireClassCode (checkbox), blockAName, blockBName, adminPasscode (rev 1.12) |

Rev 1.12 columns are appended at the right, so existing rows and the kiosk are unaffected; `setup()` writes their headers and formats them **Plain text** (a typed passcode like `0123` must stay text). The backend works before `setup()` is re-run — a missing cell reads as blank. `movedFrom` is blank, or the slot the booking was **originally** booked for as `YYYY-MM-DD|C|n` (e.g. `2026-11-15|B|4`): set on a booking's first move, kept on later moves, cleared if a move returns it there. `detail` is free text for teacher actions (e.g. `from 2026-11-15 B4 · lost slots: Class time`); kiosk events leave it blank.

**Status transitions (hard rule):** `booked → done | no-show | cancelled`, nothing else — with two teacher exceptions from rev 1.12: an excused **no-show → booked** happens only inside a Lose slots or Move write that also moves the row to a slot that hasn't started (§13.3, §13.4), and **forgive** sets `no-show → done | cancelled` (§13.5). `done`, `no-show`, and `cancelled` are otherwise terminal — an event targeting a row in a terminal state appends to the Log but never rewrites status. A `booked` row left behind on a past date is inert by design (the 1/day rule is keyed to the date; the Log is the fairness record).

**Outcome of an ended slot** (rev 1.12), derived from the occupying row's status: `done` → **used**, `no-show` → **no-show**, still `booked` → **missed** (nobody started it: the kiosk was paused in teacher mode, off, or offline — not a no-show; it can also read missed briefly while an offline kiosk's `session_start` waits in its outbox). A booking becomes `done` **when its session starts** (`session_start`), so a student still running overtime after their slot ends already reads Used.

**Dates in Sheets (correctness-critical):** Google Sheets auto-converts typed or appended `YYYY-MM-DD` strings into Date cells, which breaks string comparison. Therefore: every date column (Bookings.date, Blocked.date, Log.date) is formatted **Plain text** by setup(); the backend validates `^\d{4}-\d{2}-\d{2}$` on write, and on read normalizes any value (Date object or string) to `YYYY-MM-DD` using the spreadsheet timezone; rows that still fail validation are **skipped, never thrown on**. Both the Apps Script project timezone and the Sheet timezone are set to the school's IANA zone. The "Block a date…" menu writes canonical strings so hand-typing is the exception.

**Endpoints** (one web app, routed by `action`):

| Call | Action | Returns / does |
|---|---|---|
| GET | `schedule` | `{serverTime, classCodeRequired, roster:[{rosterId, displayName, class}], days:[{date, blocked, classes:[{class, label, open, blocked, slots:[{i, start, code, status, displayName?, outcome?, movedFrom?}]}]}]}` — `classes` in time order A, L, B; `open: true` = any student may book (Lunch); roster `class` is always the block id A/B. **Ended slots** (end time before serverTime) return `status: "past"`; if a non-cancelled booking occupies one, it also carries `displayName` and `outcome` (`used` / `no-show` / `missed`, above) — rev 1.12, owner's call (the old rule hid both). The current in-progress slot keeps its real status and name. Any slot whose booking has `movedFrom` carries `movedFrom: {date, start, code}` (the original slot). Blocked still wins: a blocked slot shows `blocked` and no name. Old clients ignore the new fields. |
| POST | `book` | Validates under the script lock: active rosterId · class code (only if `requireClassCode`) · student's class matches block (skipped for Lunch) · date in window + school day · **no Blocked row matches at any granularity (date, date+class, or date+class+slot)** · slot start in future · slot free · no booking that date for that student → writes row, then sends email **after releasing the lock** |
| POST | `cancel` | Token lookup; row must be `booked` **and the slot's start time must be in the future** → marks cancelled, sends cancel-confirmation email |
| POST | `events` | Requires agentKey. Body: `{agentKey, events:[{eventId, type, date, class, slot, rosterId?, minutes?, ts}]}`. Idempotent by eventId: an eventId already in the Log is silently acked. Appends Log rows; resolves (date, class, slot) to the booking row and applies the status transition table (`session_start → done` — rev 1.12, was `session_end`; `session_end` still writes the minutes and also sets `done` if the row is somehow still `booked`; `no_show → no-show`); a status change applies only when the event's rosterId is blank or matches the row's; walk-up events write to the Log only |
| POST | `adminLogin`, `admin` | Teacher admin page only (rev 1.12): sign-in, then `admin` ops with a token — see §13.8 |

- **Locking:** `book`/`cancel`/`events` and every admin write take the script lock with `waitLock(10 s)`; on failure they return a JSON "busy, try again" error (never Google's HTML error page). `SpreadsheetApp.flush()` runs **before** the lock is released; emails are sent after release. Writes re-locate rows **by booking id at write time inside the lock** — never by remembered row index — so teacher edits can't misdirect them.
- All POSTs sent as `text/plain` with a JSON body (avoids CORS preflight — Apps Script can't answer OPTIONS; responses ride the 302 to script.googleusercontent.com, which is anonymously readable only with an access-anyone deployment). Deployment: execute-as-me, access: **anyone**; **one deployment updated in place** so the `/exec` URL never changes.
- **Email** (MailApp): booking confirmation (date, time, block, "arrive within 5 minutes or your slot releases," cancel link) and cancellation confirmation; from rev 1.12 also "slot moved" and makeup emails (§13.7). If MailApp throws after the row is written, `book` still returns success with `emailSent: false` (SPA shows the banner in §4). Quota: 1,500 recipients/day on Workspace, 100/day on a personal account — both far above the ~25/day ceiling here.
- **Teacher convenience menu** (`onOpen`): "Cancel selected booking + email student" · "Block a date…" (writes the Blocked row, then lists that date's non-cancelled bookings and offers cancel-all + email in one confirmation) · "Cancel all bookings for a date…" (optional rosterId / created-after filter, emails each affected student — the cleanup tool if the class code leaks) · "Check roster" (read-only report of Roster rows the booking page skips and why — bad class/active/id/name — plus duplicate ids, clashing display names and missing emails). Rev 1.12 adds no menu items: Lose slots, Move and the rest live on the admin page (§13); the menu stays as the fallback.
- Load: ~26 steady-state requests/min is concurrency ≈1–2 against the 30-simultaneous-executions cap; the SPA-side jitter and single-fetch rule in §4 keep the 7:30 phone rush under it.

## 6. Kiosk agent (Windows laptop)

Python 3.11+ (python.org installer, tcl/tk component checked), stdlib only (`tkinter`, `urllib`, `threading`, `ctypes`, `json`, `winsound`). Code lives in the repo under `/agent`; **installed clone lives at a non-OneDrive path (e.g. `C:\kiosk`)** — OneDrive-synced folders can lock session/outbox files mid-write.

**Files** (all resolved relative to `Path(__file__).parent`, never CWD — Startup shortcuts launch with CWD=%USERPROFILE%): `config.json` `{execUrl, agentKey, passcode, pollSec: 30, testWindows?: [...]}` (hand-copied from `config.example.json`, gitignored) · `cache.json` (last schedule+roster plus its **fetch date**) · `session.json` · `outbox.json` · `agent.log`.

**Process model**
- The Startup-folder shortcut runs `watchdog.cmd`: an infinite loop that launches the agent under `pythonw` and relaunches it 5 s after any exit — a dead agent must fail **closed**, not open. Before every launch it runs `git pull --ff-only` in `C:\kiosk` (prompts disabled, output to `update.log`); a failed pull never blocks the launch. The loop is one parenthesized block that always leaves by `goto`, so a pull that rewrites `watchdog.cmd` can't corrupt the running copy. The shortcut's Run mode is **Minimized** so no console window sits on the teacher's desktop. The agent exits with a **distinct exit code when the single-instance port is already taken, and the watchdog stops looping on that code** — a second launch signals the running copy and dies quietly instead of spawn-looping. All exceptions (including `root.report_callback_exception`) go to `agent.log`.
- **Single-instance guard:** the agent binds a localhost port at startup. A second launch (e.g. the teacher re-running the shortcut) detects the running copy, signals it over that port to show the **status window**, and exits — overlays never stack.
- **Status window** (small, normal window; how the teacher interacts outside class): Status · Arm now (passcode) · Quit. "Dormant" = the Tk root is `withdraw()`n — truly invisible on the teacher's personal desktop. There is no system-tray icon (not buildable in stdlib tkinter); re-running the Startup shortcut is the "reopen" gesture.
- All network I/O runs on a background worker thread with a ~10 s timeout, results handed to the UI via `root.after` — the countdown, passcode field, and walk-up button never freeze during outages. Chimes use `winsound.PlaySound(..., SND_ASYNC)`.
- At startup: `SetProcessDpiAwareness(1)` (crisp at 125–150 % scaling). During armed windows the agent holds `ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED` so neither idle sleep nor display blanking fights the kiosk.

**Lifecycle**
- **Armed windows:** 7:25–9:05, 10:35–11:15 (Lunch) and 12:55–2:35 PM on school days (Sun–Thu) whose date (or date+class, for that block) isn't blocked — or `testWindows` from config, which display a visible TEST badge. Outside armed windows the agent is dormant. Teacher mode ends automatically when the next armed window begins (fresh arm).
- Polls `schedule` every 30 s, **immediately on arming, and immediately on detecting a wake/clock jump**; caches to disk with its fetch date. After 3 failed polls: OFFLINE badge, keep running from cache. The passcode always works offline.
- **Cache validity:** the cached schedule and `session.json` are valid only while their date equals today's local date. Stale or absent cache while offline (the first-morning-of-the-week case) → the kiosk arms with the OFFLINE badge, reads OPEN and offers walk-ups from the cached roster, and **never enters RESERVED or posts no-show** — bookings are unknowable.
- Every UI tick is **stateless**: display = f(cached schedule, local clock, session.json). Crash or reboot mid-slot resumes the session. Clock-drift warning if local clock differs from `serverTime` by >60 s.

**States**

| State | Trigger | Screen |
|---|---|---|
| LOCKED | Armed, current slot unbooked/unclaimed/released | Fullscreen topmost overlay in the school look (rev 1.9): seal, clock, today's block schedule as slot tiles, who's next, house rules (small), masked passcode field (bottom-right). **While a walk-up is allowed it reads OPEN** — open padlock, "Open for walk-ups", **Start a walk-up session** button; students start it themselves, no teacher. It reads LOCKED (closed padlock) only when nothing can start: the armed minutes before the first slot or after the last, or a blocked slot. **Ended tiles** (rev 1.12) show the student's name and, in the tile's top-right corner (where the current tile says NOW), USED / NO-SHOW / MISSED, from the schedule's `outcome`; for a slot that ended since the last poll, from the cached status (`done` → USED, `no-show` → NO-SHOW, `booked` → MISSED) — except that a slot in this kiosk's own `released` list whose cached status is still `booked` shows no word until the next poll, so a student who just finished never flashes MISSED. Upcoming tiles whose booking has `movedFrom` show MOVED in that corner (NOW wins on the current tile) |
| RESERVED | Current slot booked, not yet started | "Reserved for Maya R." + **Start my session**. Tapping it first triggers an **immediate fresh schedule fetch**, like the walk-up button (rev 1.12): if a teacher's move changed who holds the slot, the screen re-renders for the new holder instead of starting (if offline, it proceeds from cache). **No-show rule:** fires at `max(slot start, first time this kiosk displayed RESERVED for this booking) + 5:00` — the kiosk never punishes time it wasn't armed or displayed — and only while the slot is still current; if the deadline would land past slot end, no no-show is posted (the row stays `booked`, inert). On firing: POST `no_show`, slot releases (screen reads OPEN for walk-ups) |
| WALK-UP claim | From the OPEN screen (LOCKED state, unbooked/released slot) | Tapping the walk-up button first triggers an **immediate fresh schedule fetch**; if the slot turns out just-booked, the kiosk switches to RESERVED for the booker instead (if offline, the walk-up proceeds — accepted risk). Otherwise: tap your name (current block's roster, from cache, as name tiles; the slot tiles hide meanwhile), then Start → session starts, Log-only |
| IN_SESSION | Started booking or walk-up | Overlay shrinks to a topmost pill: name, countdown, next-up. It starts in the top-right corner and can be **dragged anywhere on any monitor** — always fully on one monitor's work area, never off-screen or under the taskbar; each new session or teacher mode starts back in the top-right. **End = start of the next booked-or-blocked slot, else block end** (overtime over empty slots; overtime never crosses a blocked slot). Warnings: T-5 orange + chime, T-1 red + chime. A just-in-time next booking (detected ≤30 s) shortens the session live; **if the recomputed end is ≤ now + 30 s (or past), show the red warning and lock 30 s after detection** — the incoming student's 5-minute arrival window absorbs it. At 0 → lock |
| TEACHER | Passcode entered | Fully unlocked, pill shows "Teacher mode — re-arm". **Entering teacher mode while a session is running first posts `session_end` with elapsed minutes** (the booking is already `done` from its `session_start`). **Teacher mode is also the pause for unplanned class time:** while it's on, no no-show fires, so a booking whose slot ends during it stays `booked` and reads Missed, not No-show (§7). On re-arm, a current slot whose booking is in a terminal state renders OPEN (walk-up available) for its remainder |

**Lock integrity (casual-proof)**
- The 1 s watchdog tick re-asserts topmost **and restores window state**: `deiconify()`, `lift()`, re-apply `-fullscreen` and geometry whenever the overlay is minimized, hidden, or not covering the screen — Win+D / Win+M / show-desktop self-heal within a second. Alt-F4 is swallowed.
- **Multi-display:** while LOCKED/RESERVED, if `GetSystemMetrics(SM_CMONITORS) > 1`, spawn plain black topmost `overrideredirect` toplevels covering the virtual-screen extent beyond the primary — a projector in Extend mode is not an escape hatch.
- Not blocked (accepted): Ctrl-Alt-Del / Task Manager; the Win-key Start menu can flash over the overlay (visible, self-healing).

**Blocked precedence (agent + everywhere):** blocked wins. A blocked-but-booked slot reports `blocked` in the schedule (the booking row is retained in the Sheet for the teacher to cancel); the kiosk never enters RESERVED, never posts no-show, and offers no walk-up during it; running sessions end at a blocked slot's start exactly as at a booked one. A date-level block keeps the kiosk dormant all day; a date+class block keeps it dormant for that block's armed window only.

**Event reporting**
- Events: `session_start`, `session_end` (minutes), `no_show`, `walkup_start`, `teacher_unlock`, `rearm` — each stamped with a UUID `eventId` (idempotent server-side), queued in the durable on-disk outbox, retried with backoff.
- **Failure visibility:** an auth/validation rejection (as opposed to unreachable) shows a distinct badge — "EVENTS FAILING — check agentKey" — and stops hot retries (hourly thereafter), keeping items queued. Whenever the oldest outbox entry exceeds 5 minutes, the pill/overlay shows "LOG SYNC: n pending". The Log must never die silently.

## 7. Teacher operations

- **Admin page first** (rev 1.12, §13): on your phone or computer, `…/admin.html`, signed in with the Config `adminPasscode`. Lose slots, move, makeup, cancel + email, forgive, block/unblock all live there; the Sheet menu and hand edits below are the fallback.
- **Class time runs over (unplanned):** when the content starts, enter the passcode at the kiosk (teacher mode) — no no-shows fire while it's on — and re-arm when it ends. Afterwards (or the next morning), **Lose slots** on the admin page for the slots you lost: everyone booked in them moves later, in order (§13.3). If you forgot to pause, Lose slots excuses the no-shows the kiosk fired in those slots. A student who had already started at the machine is `done`, so Lose slots doesn't move them; give them a makeup booking if the content cut them short.
- **Class time planned in advance** ("Tuesday 1:00–1:30 quiz"): Lose slots for those slots ahead of time. They show as Blocked so nobody can book them, and anyone already booked there moves later and is emailed.
- **Edit contract (prevents mid-write corruption):** in Bookings, edit cell *values* only (never ids) and prefer the admin page or menu for cancels and moves; **never sort, insert, or delete rows in Bookings**. Append-only edits in Blocked (the admin page's Unblock blanks a row's cells, it never deletes rows); cell edits in Roster/Config are free.
- **Moving a booking by hand** (fallback): edit its `date`/`slot` cells. No email goes out, and nothing checks the target is free — two non-cancelled rows in one slot hide one of them (the admin page flags it, §13.2).
- Force-end a session: walk over, passcode → teacher mode (records the real minutes; the booking is `done` from its start, per §6).
- **Forgive a wrong no-show:** on the admin page, or set the row's status to `done` (day stays consumed, mark cleared) or `cancelled` (frees the student to rebook today). **Never back to `booked` in the same slot** after start+5:00 — the stateless agent would instantly re-fire the no-show. Back to `booked` is safe only together with a move to a slot that hasn't started (which is what Lose slots and Move do).
- Blocking a date that already has bookings: the "Block a date…" menu lists them and cancels+emails in one step (§5). Blocking never silently cancels.
- Substitute / no-AI day: block the date; kiosk stays dormant.
- Class-code leak / mass fake bookings: rotate classCode in Config, then run "Cancel all bookings for a date…" per §5.
- Power settings, once: during class the laptop is plugged in with the lid open; set lid-close action to "Do nothing" on AC (lid close and critical battery override `SetThreadExecutionState`). Projector: Duplicate mode is simplest; Extend is covered by the multi-display blackout (§6).
- Usage review: Log tab is the fairness report (who used it, minutes, no-shows, walk-ups). Read it as **supervised-trust**, not verified identity — the machine takes no identity at the keyboard (v2 start-PIN is the real check).
- **Semester reset:** make a copy of the Sheet for archive, then in the **live** Sheet clear Bookings/Log data rows, replace the Roster, rotate classCode, and delete the agent's cache/outbox files. Never switch to a copied Sheet — the script and its never-changing `/exec` URL are bound to the original. (This is also the retention policy: a minor's usage/no-show log doesn't outlive the term.)
- The Sheet and the Apps Script project stay private to the teacher's account — never link-shared. Anyone needing data gets an export with Roster/Config removed. Shared access is v2.

## 8. Accepted residual risks

- A determined student can kill the overlay via Ctrl-Alt-Del / Task Manager — visible, supervised, accepted. **Doing so also exposes `config.json` (passcode + agentKey)**; both rotate cheaply (local file edit + Config tab), and the Log is supervised-trust anyway. The Win-key Start menu can flash over the overlay before the watchdog self-heals.
- **Anyone with the class code — not just classmates — can book as any student, which also sends that student a confirmation email.** The code is posted on a classroom wall (photographable). Bookings are visible on the public grid; the 1/day cap bounds the rate; rotation + "Cancel all bookings for a date…" is the recovery. Accepted for v1. **With `requireClassCode` off (the default since rev 1.5), the same applies to anyone who has the page URL**; the recovery adds "tick `requireClassCode`".
- Public endpoints expose the schedule, the active-student roster (display names, opaque ids, class letter), and booked display names — by design; no emails, no full names. **Since rev 1.12 (owner's call) ended slots also show the name and the outcome — Used / No-show / Missed — and moved bookings show where they moved from**, so anyone with the page URL can see today's no-shows by display name until the day ends (earlier days aren't on the page; the admin page shows them behind the passcode). The kiosk lock screen, which faces the class, shows the same.
- **Admin passcode** (rev 1.12): a short passcode on a public endpoint can be guessed. 5 wrong tries lock admin sign-in for 10 minutes; the backend can't tell devices apart, so the lockout is global and someone spamming guesses can keep the teacher out 10 minutes at a time (the Sheet keeps working throughout). Use at least 6 characters: the lockout makes guessing slow, not impossible. If it equals the kiosk passcode, a `config.json` exposure (above) or a watched keypad also opens the admin page. A device that ticked "Remember" stays signed in for 30 days — anyone holding it unlocked can use the admin page; Sign out or a passcode change ends that.
- Walk-up claims and "Start my session" take no identity at the machine: the Log reflects whoever was at the keyboard.
- The teacher's claude.ai account is reachable on the kiosk outside the terminal app (v2: separate browser profile / restrictions).

## 9. v2 parking lot

Google Calendar holiday sync (auto-block non-meeting days) · per-student workspace launcher (`C:\students\caps\dev\<name>`) · morning-of reminder email · 4-digit start PIN in the confirmation email (identity check at the machine) · fairness dashboard page · remote passcode management · pair bookings · shared Sheet access for a co-teacher · Google sign-in for the admin page instead of a passcode · kiosk-side shift prompt (on re-arm: "Paused 1:30–2:00, 2 bookings missed — shift them?") · repeating blocks (e.g. every Tuesday 1:00–1:30) · walk-ups on the grids and lock screen (read from the Log) · Sheet-menu versions of Lose slots / Move.

## 10. Setup & deployment

1. **Platform gate (before any real code):** from the intended Google account, deploy a hello-world web app execute-as-me / access-anyone and curl it from a logged-out shell. If the school Workspace tenant blocks "anyone" access, host the Sheet + script on the teacher's personal Google account instead — same code, emails come from gmail.com, 100-recipient/day quota still ≈4× the ceiling here.
2. **Backend:** create the Sheet; run `setup()` in Apps Script to create tabs, exact column headers, and plain-text date-column formats; set script + Sheet timezone to the school's zone; fill Roster (mint `r01…` ids) and Config (classCode, random agentKey, requireClassCode unticked); deploy once; record the `/exec` URL. Updates: paste + Manage deployments → New version, or `node backend/deploy.js` (clasp), which carries the per-install constants `SCHOOL_TZ` / `SPA_URL` / `MAIL_NAME` over from the live copy, so they stay out of git (§3), then moves the same deployment to a new version.
3. **SPA:** set `EXEC_URL` in `exec-url.js` (rev 1.12; before that, in `app.js`); push to GitHub Pages.
3a. **Admin page** (rev 1.12): after deploying the rev 1.12 backend, run `setup()` once (adds the `movedFrom`, `detail` and `adminPasscode` headers and formats), type a passcode into Config `adminPasscode`, open `…/admin.html` on your phone, sign in with "Remember this device" ticked, and bookmark it. On the kiosk laptop, leave Remember unticked.
4. **Agent:** clone repo to `C:\kiosk`; copy `config.example.json` → `config.json` and fill execUrl/agentKey/passcode; install Python 3.11+ (tcl/tk checked); put a shortcut to `watchdog.cmd` in the Startup folder. Updates are automatic: the watchdog pulls `main` before every launch (config.json untouched).
5. First run inside an armed window with no cache yet: OPEN + OFFLINE badge, walk-up-only, until the first successful poll.

## 11. Build order and acceptance tests

1. **Sheet + backend** — curl-testable before any UI exists. Must pass: a booked date round-trips as the identical `YYYY-MM-DD` string; double-book of the same slot from two parallel curls yields one success + one "slot just taken"; blocked-slot booking rejected at every granularity; cancel after slot start rejected; same eventId POSTed twice yields one Log row.
2. **SPA** on GitHub Pages.
3. **Kiosk agent.**
4. **Dress rehearsal** (under `testWindows`, TEST badge showing) before first class: book → email arrives → cancel → rebook · no-show releases at +5:00 and the Log row appears in the Sheet · walk-up claim (and walk-up button re-fetch catches a just-made booking) · overtime bumped by a just-in-time phone booking, with the ≥30 s grace · hard lock at block end · a dragged pill holds its spot, on either monitor · Win+D self-heals within 1 s · second monitor blacked out while the lock screen is up · kill the agent process — watchdog relaunches it into the same session · network cable pulled mid-session (cache keeps timing; "LOG SYNC: n pending" appears, then drains) · reboot mid-session (resumes) · teacher passcode override marks the booking `done` · blocked date keeps kiosk dormant · wrong agentKey shows "EVENTS FAILING".
5. **Rev 1.12 (shifting + admin page)** — build in this order, each step tested before the next:
   1. **Backend**, offline in `backend/test/mock_test.js` (add fakes for `CacheService`, `PropertiesService`, `Utilities.computeHmacSha256Signature` / `computeDigest`) and then live with curl. Must pass:
      - **Lose slots, the ripple:** the §13.3 example (A 1:45 → 2:00, B 2:00 → 2:15); an empty landing slot absorbs the ripple (later bookings don't move); a blocked slot downstream is skipped; a started slot is never a landing spot and its booking never moves; `done` and `cancelled` rows in lost slots stay put.
      - **Lose slots, excused no-shows and missed:** a `no-show` row in a lost slot moves and becomes `booked`; a `booked` row on a lost slot that already ended moves; lost slots get Blocked rows.
      - **Lose slots, overflow:** to the next school day's first open slot (Thursday → Sunday); skips a blocked day, a day blocked for that block, and a day the student already has a booking; unplaced when nothing fits in the window; run for a past date → everyone lands today or later.
      - **Lose slots, safety:** a second identical apply is an empty plan; a booking made between preview and apply returns `plan_changed` and writes nothing.
      - **Move:** to a free slot; to a taken slot → `taken`, then `swap:true` swaps; swap refused when the source slot has started; refused across dates when the student already has a booking there; refused into another class's block, a blocked slot, or a started slot; refused for `done`; stale `from` → `changed`.
      - **Makeup, cancel, forgive, block, unblock:** makeup ignores the 1/day cap but not "slot free"; teacher cancel emails only for a slot that hasn't started; forgive only from `no-show`; unblock blanks exactly-matching Blocked rows and never deletes rows; a wider block is reported, not removed.
      - **Admin auth:** blank `adminPasscode` → `admin_off`; wrong ×5 → `locked` for 10 min; a token keeps working; changing the passcode → `auth`; a passcode typed as `0123` signs in as `0123`.
      - **Schedule and events:** ended slots carry `displayName` + `outcome`; moved slots carry `movedFrom`; `session_start` sets `done`; a `no_show` carrying a different student's rosterId than the slot's row changes nothing.
      - **Emails:** each moved student gets one email naming old and new times, and its cancel link cancels the moved booking.
   2. **Admin page** on GitHub Pages: sign in / remember / sign out; the §13.3 flow from a phone; Move with swap; makeup; block a day and cancel its bookings; unblock.
   3. **Booking page:** ended slots show name + outcome; "moved from" shows; a current slot whose session started reads `In use — <name>`, a no-show's reads `Released`; house rule line added.
   4. **Kiosk:** ended tiles show name + USED / NO-SHOW / MISSED, upcoming moved tiles show MOVED; teacher mode during a booked slot → MISSED, not NO-SHOW; "Start my session" re-fetches and a just-moved slot re-renders for the new holder.
   5. **Rehearsal** (under `testWindows`): during a test block, Lose two slots from the admin page on a phone → the kiosk shows the new order within 30 s, the moved student's email arrives, and its cancel link works.
   6. **Going live:** merging to `main` publishes both pages and, since rev 1.11, updates the kiosk at its next launch, so it all ships together. Right after the merge, deploy the backend (`node backend/deploy.js`, which deploys `main`), run `setup()` once, and set `adminPasscode` (§10 step 3a). Until the backend is deployed, the booking page and kiosk keep working as before (the new fields are just absent); only the admin page needs the new backend.

## 12. Decisions log

- Stack: GH Pages SPA + Apps Script/Sheet + Python tkinter agent (chosen over all-Google, serverless, all-GitHub).
- Identity: roster dropdown + shared class code. All students have school Google Workspace email.
- Slot rules: overtime-when-free, no-show auto-release at 5 min, walk-up claiming, cancel link in email — all enabled.
- 15-min slots, 6 per class block (2 for Lunch); solo only.
- Block times 7:30–9:00 and 1:00–2:30 PM; no non-meeting days handled in v1 (manual Blocked tab; calendar sync deferred to v2).
- No-shows consume the student's daily booking; walk-ups never do. Walk-ups are Log-only (no Bookings rows).
- The laptop is the teacher's personal machine — agent stays dormant outside armed windows; no IT constraints.
- Per-student workspaces deferred to v2 (students already use their own folders under `C:\students\caps\dev\`).
- Rate limits: non-issue in practice (high-tier plan, two weeks of real use).
- Rev 1.1: all seven review lenses' findings accepted and folded in (walk-up race, Sheets date coercion, Win+D recovery, watchdog fail-closed, teacher-mode status transitions, cache date-validity, blocked precedence, event idempotency + sync badges, privacy tightenings, setup/test-mode sections added).
- Rev 1.12 (owner's call): **shifting bookings when class time runs over, and a teacher admin page** (§13).
  - **Lost slots, not minutes:** the teacher names the slots lost to class time; bookings in them slide later in their original order and bump a later booking only when they land on it, so an empty slot ends the chain. A fixed "+N minutes" was rejected: +15 can leave a booking inside the lecture, +30 pushes students off the block for nothing. Lose slots also blocks those slots, so the same tool works ahead of time (nobody can book them) and afterwards (the kiosk stops counting no-shows there).
  - **Overflow** goes to the first open slot of the same block on the next school day where the student has no booking (option A). Rejected: putting it at the front of the next day and sliding that day too (one lost half-hour could reshuffle a fully booked week, emailing students who were never affected), and cancelling with "rebook" (loses the student's place).
  - **Excused no-shows:** a no-show fired in a lost slot moves like a `booked` booking — the one way back from `no-show` to `booked`, always with a move to a slot that hasn't started, so the kiosk can't re-fire it.
  - **Moves happen in place** (same row, id and cancel token) so the student's cancel link keeps working; `movedFrom` keeps the original slot for display, and the Log keeps every move (`moved`, `detail`).
  - **A booking is `done` when its session starts**, not when it ends — otherwise a student in overtime would read Missed on the public page while still at the machine. Knock-ons: the booking page shows a current `done` slot as `In use` rather than `Released`, and a student already at the machine is never moved by Lose slots.
  - **Admin page on the website** instead of new Sheet menu items: custom menus don't show in the Sheets phone app, and the teacher is in class. It reverses v1's "no admin UI"; the Sheet stays the database and fallback, and its menu is unchanged.
  - **Sign-in is a passcode in the Sheet** (Config `adminPasscode`), not a long random key or Google sign-in (parked in v2): simplest for the teacher, and the Sheet is private. It may equal the kiosk passcode at the teacher's discretion (risk in §8). Tokens are stateless HMACs, so changing the passcode signs everyone out with nothing to clean up.
  - **Names and show-up results on ended slots are public** (booking page and kiosk), reversing rev 1.2's privacy tightening; only today is affected, since earlier days aren't on the public page.
  - **Teacher extras:** Move (with swap), makeup booking (the one exception to 1/day), forgive a no-show, block/unblock a day or block. Unblock blanks rows rather than deleting them, so the Blocked tab keeps its append-only contract.
  - **"Start my session" re-fetches** before starting, like the walk-up button, so a move made in the last 30 s can't hand someone else's slot to the old holder.
  - Walk-ups on the grids, a kiosk-side shift prompt, and repeating blocks are parked in v2.
  - **Build notes** (where the build had to pick a reading; none changes a rule above):
    - *Sign-in:* `expires` is epoch seconds. The 5th wrong try itself answers `locked`; tries 1–4 answer `wrong_passcode` with `triesLeft`. Sign-in runs under the script lock (so parallel guesses can't dodge the count) and can therefore answer `busy`.
    - *Lose slots:* the plan also carries its inputs, `toBlock` (the lost slots that still need a Blocked row) and `excused` per move. `planId` is the SHA-256 of the inputs, `toBlock`, the moves and the unplaced; the reason isn't in it because `losePreview` doesn't take one. Sending the same `loseApply` twice answers `plan_changed` with the (empty) new plan and writes nothing; confirming an empty plan is `ok` and also writes nothing, not even a Log row. A slot that hasn't started but holds a `done` / `no-show` row (only a hand edit can do that) is not a landing spot, so two rows never share it. Dates outside the admin page's range answer `not_in_window`.
    - *Move:* a problem with the target itself (`not_in_window`, `past`, `blocked`, `wrong_block`) is reported before `taken`. `taken` carries `swappable` (false when the holder isn't a single `booked` row). A refused swap carries `swap: true` and the `displayName` of the student it failed for; a swap whose source slot has started answers `past`. A move between a class block and Lunch also writes the row's `class`.
    - *Cancel* also takes `bookingIds` (the page's "Cancel them and email" after a block) and answers `cancelled: n` with `emailsFailed`.
    - *Block* on something already blocked at that level or wider appends nothing and answers `alreadyBlocked: true` with the same `affected` list. *Unblock* clears the exactly-matching rows even when a wider row still covers them, and then says so (`stillBlocked`); `wider` is the answer only when there was nothing at that level to clear.
    - *View* adds `today`, `window`, per-slot `started` / `ended`, `blockedInfo` on days and blocks, and gives each `conflict` entry its `bookingId`, `rosterId` and `status` (not just the name) so the page can move or cancel either row.
    - *Pages:* the admin page shows one day at a time (a row of day buttons), since it's built for a phone. Both pages write "moved from 1:45 PM", with AM/PM like every other time on them.
    - *Kiosk:* only NOW is letter-spaced in a tile's corner; USED / NO-SHOW / MISSED / MOVED are plain capitals, and are left out if a long class name leaves no room beside the slot code. The lock screen's own house-rules line is unchanged.
- Rev 1.11 (owner's call): the **kiosk updates itself**. `watchdog.cmd` runs `git pull --ff-only` in `C:\kiosk` before every launch (login and every relaunch), so the kiosk runs GitHub's `main`; merging to `main` is now deploying to the kiosk. Git prompts are off so a pull can never wait for input, and a failed pull (no network, no git, local edits) just runs the existing code; the last pull's output goes to `agent/update.log` (gitignored). The loop sits in one parenthesized block that always exits by `goto`, because cmd reads a running batch file by byte offset and a pull may rewrite `watchdog.cmd` itself. The kiosk laptop must be switched to this watchdog once by hand (pull + restart); after that it stays current.
- Rev 1.10 (owner's call): the **pill can be dragged to any monitor**; the kiosk runs with two. While dragging, it goes to the monitor under the pointer and sits fully inside that monitor's work area (taskbar excluded), never straddling two. The 1 s watchdog keeps it on the monitor holding most of it, so if that monitor is unplugged it comes back to the nearest one. Uses Win32 `MonitorFromRect` / `GetMonitorInfo`; if that call ever fails, the agent logs it once and keeps the pill on the primary screen, as in rev 1.8. Lock integrity is unchanged: the pill exists only while unlocked, and LOCKED/RESERVED still black out every non-primary display.
- Rev 1.9 (owner's call): **kiosk lock screen in the school look**, taken from the school wallpaper: a navy vignette, the school-blue seal (#233e82) with a soft glow and a gold ring around a padlock (LOCKED), an open padlock (OPEN) or a person (RESERVED), white words, and gold for what you can act on, as on the booking page. The kiosk carries the booking page's branding (globe logo + "CAPS AI Terminal"), extending rev 1.4's branding exception to the kiosk; PNG copies of the logo live in `agent/assets/` (tkinter can't read the page's `.webp`). Today's slots show as a row of tiles. The walk-up picker is a grid of name tiles (20 per page, Previous/Next beyond that) with a Start button that names the student, instead of a list box; the slot tiles and next-up hide while it is open. The teacher passcode moved to the bottom-right corner. **A slot open for walk-ups now reads OPEN, not LOCKED**: the old screen said LOCKED there (and the house rule said walk-ups were free "when the machine shows LOCKED"), which read as "ask the teacher" although students always started walk-ups themselves; walk-ups are still logged (`walkup_start`, then `session_end` with minutes, in the Log tab). The screen is drawn on one canvas that follows Windows display scaling and shrinks to fit, so no screen size or scaling cuts anything off. The in-session pill uses the same colours.
- Rev 1.8 (owner's call): the IN_SESSION / TEACHER **pill is draggable**, so it can be moved off whatever it covers. Drag anywhere on it except its buttons. It stays fully on the primary screen and is still re-asserted topmost every second; the 1 s watchdog now holds it at the dragged spot instead of snapping it back. Each new session (and teacher mode) starts in the top-right again, so every student finds it in the same place. The Teacher passcode popup opens next to the pill.
- Rev 1.7 (owner's call): **one-command backend deploy**. `backend/deploy.js` uses clasp to push `Code.gs` and move the existing deployment (the one in `app.js`'s `EXEC_URL`) to a new version, so the `/exec` URL is unchanged. It deploys only committed code from `main`, runs the offline tests first, and keeps the live copy's `SCHOOL_TZ` / `SPA_URL` / `MAIL_NAME` lines, because those are edited per install and never committed. The Script ID lives in the git-ignored `backend/script-id.txt`. The manual paste + New version path still works.
- Rev 1.6 (owner's call): **Lunch block** 10:40–11:10 (2 slots), open to every active student; the 1-booking-per-day rule counts it like any other block. **Class names**: Config `blockAName` / `blockBName` label the page, kiosk and emails, and are accepted in Roster.class and Blocked.class; data keeps the ids A/L/B, so existing bookings and logs are unaffected. Names live in the Sheet, not the repo (§3 hygiene). A Blocked row's class now matches by name too — before, an unrecognized value such as a class name widened to the whole day. **Timeshare → Check roster** added after a roster typed with class names was silently skipped. The README rehearsal test window moved to 11:20, since a test window overlapping a real block (now including Lunch) is ignored.
- Rev 1.5 (owner's call): the class code is **off by default**. The roster is one class and the code was shared, not per student, so it added a step without telling students apart. It stays built in behind the Config checkbox `requireClassCode` (ticked = the page asks for it and `book` checks it; blank/unticked = neither). A blank cell counts as off, so a Sheet set up before rev 1.5 needs no edits. `schedule` reports the switch as `classCodeRequired`; a booking page talking to an older backend that doesn't send it keeps asking for the code.
- Rev 1.4 (during setup, owner's call): the booking page is branded **"CAPS AI Terminal Booking"** in the school's colours with its globe logo (matching the teacher's other school tool), relaxing the §3 "no school/class name" rule for the page's branding only. Student data, full names, emails and secrets stay out of the repo as before. Email sender name is set per-deployment via `MAIL_NAME` in the pasted `Code.gs`.
- Rev 1.3 (during setup): the school week is **Sunday–Thursday**, not Mon–Fri. "Weekday" everywhere means a Sun–Thu school day: `SCHOOL_DAYS` in `backend/Code.gs` and `SCHOOL_WEEKDAYS` in `agent/core.py` (kept in sync).
- Rev 1.2: requirements-coverage audit passed (all 15 requirements/decisions satisfied, zero holes); final consistency pass added the `Released` grid state, the minimized watchdog shortcut, and the duplicate-instance exit-code rule.

## 13. Shifting bookings and the teacher admin page (rev 1.12)

Class time sometimes runs over (content, a lecture, a group session) and eats booked slots. The teacher marks the **lost slots**; the bookings in them slide later in order. It works ahead of time (the slots are blocked before anyone books them) and afterwards (including the next morning). Everything here is done from the admin page.

### 13.1 Sign-in

- `POST {action:"adminLogin", passcode, remember}`. Config `adminPasscode` blank → `admin_off` (the admin page is off). The passcode must match the cell exactly after trimming surrounding spaces.
- **Lockout:** wrong tries are counted in the script cache (`CacheService.getScriptCache()`); the 5th wrong try within 10 minutes locks sign-in for 10 minutes → `{ok:false, error:"locked", retryAfterSec}`. During a lockout even the right passcode is refused. A successful sign-in resets the count.
- **Token:** success → `{ok:true, token, expires}`, token = `<expiresEpochSec>.<sig>`, sig = base64url HMAC-SHA256 of `<expiresEpochSec>` keyed with `ADMIN_SECRET + "|" + adminPasscode`. `ADMIN_SECRET` is a random script property (`PropertiesService`) created on first use; it never leaves the server, so a token seen on a device can't be used to guess the passcode offline. Lifetime: 30 days with Remember, 12 hours without. Nothing is stored per token: changing `adminPasscode` invalidates every token at once.
- Every admin op is `POST {action:"admin", op, token, …}`; a bad or expired token → `auth`, and the page returns to sign-in.
- **On the page:** a masked passcode field and a **Remember this device** checkbox, unticked by default, with the hint "Leave this unticked on the kiosk laptop". Remember → the token goes in `localStorage`; otherwise `sessionStorage` (gone when the tab closes). **Sign out** forgets the token on that device only; to sign out everywhere, change the passcode.
- The kiosk's `events` endpoint can't do admin ops, and admin ops don't accept the agentKey.

### 13.2 The admin page (`admin.html`)

- A separate page next to `index.html` in the same look (`style.css`), phone-first, loading `exec-url.js` and its own `admin.js`. **Not linked from the booking page** — but the code is public, so the passcode is what protects it, not the page being unlisted.
- **View:** the previous 5 school days plus the booking window, opening at today. Each day → blocks → slots, showing time and code, the student's name, the state (Booked / Used / No-show / Missed / Open / Blocked with its reason), and "moved from …". If two non-cancelled rows share a slot (a hand edit), the slot shows ⚠ with both names, to fix by moving or cancelling one. Cancelled rows aren't shown.
- Refreshes every 60 s, on tab focus, and after every action, with a "last updated" stamp; on an error it keeps the last good view (same rule as §4).
- **Tap a booking:** Move… · Cancel + email (`booked` only) · Forgive → Mark done / Cancel (`no-show` only).
- **Tap an open slot that hasn't started:** Add makeup booking… (pick a student — the block's class, or everyone for Lunch).
- **Block header:** Lose slots… (pick the first and last lost slot; reason, default "Class time") · Block this block / Unblock. **Day header:** Block day / Unblock.
- Move works by tapping Move…, then the new slot (slots it can't go to are dimmed), then confirming.
- **Every action that emails students lists who gets what before you confirm**; the result reports any email that failed. Moving a `booked` row whose slot is happening now warns first: "If this student is at the machine, end the session in teacher mode first" (a started session is normally already `done` and can't be moved, but an offline kiosk reports it late).
- Messages: `auth` → sign-in · `locked` → "Too many tries — wait N min" · `admin_off` → "Set adminPasscode in the Sheet's Config tab" · `busy` → try again · `plan_changed` → shows the new preview · `changed` → "That booking changed — refreshed" · the rest as plain sentences.

### 13.3 Lose slots

Input: date D (any date the admin page shows), block C, lost slots `from…to` (contiguous), reason. Evaluated at "now":

1. **Block the lost slots:** one Blocked row (D, C, slot, reason) per lost slot not already blocked at any level.
2. **Displaced** = rows in the lost slots with status `booked` or `no-show`, in slot order. `done` (the session started, even if the content cut it short) and `cancelled` stay where they are.
3. **Landing slots** = slots of C on D after `to` that start after now and aren't blocked (counting step 1), in order.
4. **Queue** = the displaced bookings, then the `booked` rows in landing slots, in slot order. A booking in a slot that has started is never in the queue and never moves.
5. **Ripple:** walk the queue with a cursor over the landing slots. Each booking takes the first landing slot at or after the cursor — and, if it wasn't displaced, at or after its own slot (**nobody moves earlier**). The cursor moves past the slot taken. A booking that lands on its own slot doesn't move, and nothing after it does either.
6. **Overflow** = bookings left when the landing slots run out, in queue order. Each goes to the **first open slot of block C on the next school day** that is after D and not before today, is in the booking window, isn't blocked for the day or for C, and on which the student has no non-cancelled booking in any block. Open = no non-cancelled row, not blocked, starts after now, and not already taken earlier in this plan. If that day has no open slot, try the next.
7. **Unplaced** = overflow with nowhere to go in the window: left exactly as it is (status unchanged) and listed for the teacher to Move, makeup, cancel, or forgive.
8. **Each move** sets the row's `date`, `slot`, status `booked`, and `movedFrom` (§5), keeping its id and cancel token; appends a Log row `moved` (rosterId, new date/class/slot, `detail` = `from <date> <C><n> · lost slots: <reason>`); and emails the student after the lock (§13.7). One more Log row, `lost_slots`, records the action (date, class, `detail` = the slots and reason).
9. **Preview, then apply.** `losePreview` returns the plan — `{lost, moves:[{bookingId, displayName, from, to}], unplaced, planId}` with `from`/`to` as `{date, class, slot, start}` and `planId` = SHA-256 of the plan. `loseApply` (same inputs plus `planId`) recomputes the plan inside the script lock; if its `planId` differs, it writes nothing and returns `plan_changed` with the new plan; otherwise it writes everything, releases the lock, and sends the emails. Applying the same request again yields an empty plan: the lost slots are already empty and blocked.

**Example** (block B, today, lose slots 3–4 = 1:30–2:00, run at 1:58). Slot 4 (1:45) holds A, slot 5 (2:00) holds B, slot 6 (2:15) is empty. Displaced: A. Landing slots: 5, 6. Queue: A, B. A → 5; B → 6 (the cursor is past 5). If slot 6 had held C, C would overflow to the first open block-B slot on the next school day. Run at 2:01 instead: slot 5 has started, so B stays; the only landing slot is 6, so A → 6 (and C, if any, overflows).

### 13.4 Move

`op:"move"` `{bookingId, from:{date,class,slot}, to:{date,class,slot}, swap?}` — the manual way to reorder.

- The source row must be `booked` or `no-show` and still at `from` (else `changed`). `done` or `cancelled` → `not_movable` (use a makeup booking instead). A `booked` row whose slot already ended (Missed) can move: that's the manual retroactive case.
- The target must be a slot that hasn't started, in the booking window, not blocked, in the student's class block or Lunch.
- Moving to another date requires the student to have no other non-cancelled booking that date (`already_booked_that_day`; a makeup booking is the override).
- If another `booked` row holds the target → `taken {displayName}`, unless `swap:true`. A swap also needs the source slot not to have started, and the other student must be allowed the source block and pass the same date check. Both rows move and both students are emailed.
- Written as in §13.3 step 8, with `detail` = `from <date> <C><n> · moved by teacher` (or `· swapped with <name>`).
- A source slot happening right now can be moved; the page warns first (§13.2).

### 13.5 Makeup, cancel, forgive

- **Makeup** `{rosterId, date, class, slot}`: an active student; a slot that hasn't started, in the window, not blocked, free, and in the student's class block or Lunch. **Ignores the 1-per-day cap** — for a student owed time (e.g. content cut their session short). Writes a new row (new id and cancel token), a Log row `makeup`, and sends the normal confirmation email plus "Your teacher added this booking."
- **Cancel** `{bookingId}`: `booked` rows only, any time. The "cancelled by your teacher" email goes only if the slot hasn't started. Log `teacher_cancel`.
- **Forgive** `{bookingId, status:"done"|"cancelled"}`: `no-show` rows only; no email. `cancelled` frees the student's day. Log `forgiven`.

### 13.6 Block and unblock

- **Block** `{date, class?, reason}`: a whole day, or one block on a date (slot ranges go through Lose slots). Appends the Blocked row and returns the `booked` rows it covers; the page then offers **Cancel them and email** (one confirm) or **Leave them**, as the Sheet menu does. Log `blocked`. To block a whole block but keep students' places, Lose slots on all its slots instead (everyone overflows to the next school day).
- **Unblock** `{date, class?, slot?}`: blanks the cells of every Blocked row at exactly that level (day / day+block / day+block+slot); it never deletes rows, so the tab stays append-only for hand edits. If a wider row is what blocks it, nothing changes and the page says which ("blocked for the whole day — unblock the day"). Unblocking moves nobody back. Log `unblocked`.

### 13.7 Emails

- **Slot moved:** subject `<MAIL_NAME> slot moved: <new date, time>`; the body gives the old and new date, time, block and slot, the reason when there is one, "arrive within 5 minutes or your slot releases", and the same cancel link as before. A swap emails both students.
- **Makeup:** the normal confirmation email plus one line. **Teacher cancel:** the existing cancellation email ("by your teacher").
- Sent after the lock is released. A failure is counted in the result (`emailsFailed`) and never undoes the write.
- Unplaced students get no email; the teacher decides what to do.

### 13.8 Admin API

All `POST`, `text/plain` JSON, like the rest of §5. Every write runs inside the script lock and re-locates rows by id at write time. Admin Log rows (`moved`, `lost_slots`, `makeup`, `teacher_cancel`, `forgiven`, `blocked`, `unblocked`) get a fresh eventId and the `detail` column; the kiosk's `events` endpoint still accepts only its six types, so it can't write these.

| Body | Returns / does |
|---|---|
| `{action:"adminLogin", passcode, remember}` | `{token, expires}` · `admin_off` · `wrong_passcode` · `locked {retryAfterSec}` |
| `{action:"admin", op:"view", token}` | `{serverTime, roster (all active, with class), days}` — days shaped like `schedule`, from 5 school days back through the window; every slot with its real status, `bookingId`, `rosterId`, `displayName`, `outcome` (ended slots), `movedFrom`, `blocked {level, reason}`, and `conflict` (the other names, when two non-cancelled rows share the slot) |
| `op:"losePreview"` `{date, class, from, to}` | the plan (§13.3) |
| `op:"loseApply"` `{date, class, from, to, reason, planId}` | the applied plan + `emailsFailed`, or `plan_changed` + the new plan |
| `op:"move"` `{bookingId, from, to, swap?}` | `moved` · `taken {displayName}` · `changed` · `not_movable` · `already_booked_that_day` · `wrong_block` · `blocked` · `past` · `not_in_window` |
| `op:"makeup"` `{rosterId, date, class, slot}` | the new booking · `slot_taken` · `blocked` · `past` · `wrong_block` · `not_in_window` · `not_on_roster` |
| `op:"cancel"` `{bookingId}` | cancelled + `emailSent` · `not_booked` |
| `op:"forgive"` `{bookingId, status}` | updated · `not_no_show` |
| `op:"block"` `{date, class?, reason}` | `{affected:[bookings]}` |
| `op:"unblock"` `{date, class?, slot?}` | `{cleared:n}` · `wider {level}` |

Every op can also return `auth`, `admin_off`, `busy`, or `bad_request`.
