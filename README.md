# AI Terminal Timeshare

Booking and automatic timekeeping for one shared AI-coding workstation in a classroom: two daily class blocks, 15-minute solo slots, teacher-supervised. The full design contract is [SPEC.md](SPEC.md). This README is the setup and operations guide.

| Part | What it is | Where it lives |
|---|---|---|
| Booking page | `index.html`, `app.js`, `style.css` (plain HTML/JS) | GitHub Pages, this public repo |
| Teacher admin page | `admin.html`, `admin.js` (same look, for your phone) | GitHub Pages, same repo; signed in with a passcode |
| Backend | `backend/Code.gs` (Google Apps Script) + a Google Sheet | Your Google account, private |
| Kiosk agent | `agent/` (Python 3.11+, standard library only) | The classroom Windows laptop, at `C:\kiosk` |

The **Google Sheet is the database**: roster, bookings, blocked days, config, and the usage log. Day-to-day teacher actions (class time ran over, move a booking, cancel, block a day) are on the **teacher admin page**, `admin.html` ([§4.1](#41-teacher-admin-page)); the Sheet and its Timeshare menu keep working as the fallback.

> **Placeholders used below.** Replace anything in `CAPS-WITH-DASHES`: `YOUR-GITHUB-USERNAME`, your web-app `/exec` URL, your class code, and your agentKey. Never commit real student data, the class code, the agentKey, the kiosk passcode, or the admin passcode. If one ever reaches git history, rotate them all (§ [Rotating secrets](#rotating-secrets)).

---

## Contents

1. [Platform gate (do this first)](#1-platform-gate-do-this-first)
2. [Backend: Sheet and Apps Script](#2-backend-sheet-and-apps-script)
3. [Backend acceptance tests (curl)](#3-backend-acceptance-tests-curl)
4. [Booking page on GitHub Pages](#4-booking-page-on-github-pages)
5. [Kiosk laptop install](#5-kiosk-laptop-install)
6. [Dress rehearsal (before the first class)](#6-dress-rehearsal-before-the-first-class)
7. [Teacher operations](#7-teacher-operations)
8. [For developers](#8-for-developers)
9. [Going live with rev 1.12](#9-going-live-with-rev-112)

---

## 1. Platform gate (do this first)

Before anything else, prove that your Google account can publish a web app that **anyone** can reach without signing in. Some school Workspace tenants block this.

1. Signed in as the Google account you plan to use, go to <https://script.google.com>, click **New project**, and replace the code with:

   ```js
   function doGet() { return ContentService.createTextOutput('hello'); }
   ```

2. Click **Deploy → New deployment**, choose the gear icon, then **Web app**. Set **Execute as: Me** and **Who has access: Anyone**. Click **Deploy**, approve the permissions, and copy the **Web app URL** (it ends in `/exec`).
3. From a terminal (Terminal on macOS, or **Git Bash** on Windows), curl it. curl carries no Google cookies, so it is automatically "logged out":

   ```bash
   curl -sL 'https://script.google.com/macros/s/PASTE-THE-ID/exec'
   ```

   - It prints `hello`: you're good. Use this account.
   - It prints an HTML sign-in page, or the deploy dialog had no **Anyone** option: your tenant blocks it. Use your **personal Google account** for the Sheet and script instead. The code is the same, emails will come from gmail.com, and the personal quota (100 emails a day) is still about 4× what this needs.

Delete the hello-world project afterwards.

---

## 2. Backend: Sheet and Apps Script

### 2.1 Create the Sheet and paste the code

1. In the chosen account, create a new Google Sheet (name it anything, e.g. "AI terminal").
2. **Extensions → Apps Script**. Delete the sample code in `Code.gs` and paste the whole of [`backend/Code.gs`](backend/Code.gs).
3. Edit the two constants at the top:
   - `SCHOOL_TZ`: your school's IANA timezone. The laptop runs on **UTC+3**, so the default is `'Asia/Riyadh'`. **Confirm it's right for your city.** Other UTC+3 zones are `Asia/Kuwait`, `Asia/Qatar`, `Asia/Bahrain`, `Asia/Baghdad`, `Europe/Istanbul` and `Africa/Nairobi`.
   - `SPA_URL`: `https://YOUR-GITHUB-USERNAME.github.io/terminaltimeshare/`. This is where the cancel links in emails point. It's predictable, so set it now even though the page goes up in step 4.
   - `MAIL_NAME` (optional): the name your emails come from and sign off with. It also appears in subject lines. Default `'AI Terminal'`.
4. Set the **script** timezone to the same zone. Open **Project Settings** (gear icon) and either pick it under *Time zone*, or tick *Show "appsscript.json" manifest file in editor*, then set `"timeZone": "Asia/Riyadh"` (your zone) in `appsscript.json`.
5. Save, select `setup` in the function dropdown, and click **Run**. Approve the permissions (Sheets, sending email). `setup()`:
   - creates the tabs **Roster, Bookings, Blocked, Log, Config** with the exact column headers,
   - formats every date column as **Plain text** (so Google Sheets can't turn `2026-11-09` into a date and break comparisons),
   - sets the Sheet's timezone to `SCHOOL_TZ` and warns you if the script timezone differs,
   - fills **Config** with a random `classCode` and `agentKey` if they're empty, and adds an unticked `requireClassCode` checkbox (students aren't asked for the code until you tick it),
   - adds the rev 1.12 columns (`movedFrom` in Bookings, `detail` in Log, `adminPasscode` in Config) and formats them as Plain text.

   It is safe to run again; it never deletes data.
6. Reload the Sheet. A **Timeshare** menu appears (Cancel selected booking + email student · Block a date… · Cancel all bookings for a date… · Check roster · Run setup()).

### 2.2 Fill in the Roster and Config tabs

**Roster** has one row per student:

| rosterId | fullName | displayName | email | class | active |
|---|---|---|---|---|---|
| r01 | Maya Example | Maya E. | maya.e@school.example | A | TRUE |
| r02 | Sam Sample | Sam S. | sam.s@school.example | B | TRUE |

- `rosterId` is an **opaque id you make up for this system** (`r01`…`r24`). Never use a school student ID or an email prefix.
- `displayName` is what everyone sees on the public grid. Keep it short, and de-duplicate collisions by hand ("Maya Ro." / "Maya Re.").
- `class` is the student's class: `A` (the 7:30–9:00 block) or `B` (the 1:00–2:30 PM block), or your own class names once you've set them in **Config** (below), e.g. `CD` and `EF`.
- Every active student can also book **Lunch** (10:40–11:10, two slots), whatever their class.
- `active` is `TRUE` to show the student; set it to `FALSE` to hide them without deleting history.
- Full names and emails never leave the Sheet.
- When you've filled it in, run **Timeshare → Check roster**. It lists any row the booking page skips, and why.

**Config** has row 2 = `classCode`, `agentKey`, `requireClassCode`, `blockAName`, `blockBName`, `adminPasscode`. Leave `agentKey` as the random value; you'll copy it into the laptop's `config.json`.

- `adminPasscode`: the passcode for the teacher admin page ([§4.1](#41-teacher-admin-page)). You type it; blank means the admin page is switched off. Use **at least 6 characters**, and preferably not the kiosk passcode (that one is typed in front of the class). Changing it signs every device out.

- `blockAName` / `blockBName` (optional): your names for the 7:30 class and the 1:00 class, e.g. `CD` and `EF`. The booking page, the kiosk and the emails then say *CD* instead of *Block A*, and the Roster `class` column (and the Blocked tab) can use them. Blank = *Block A* / *Block B*. A Sheet set up before these columns existed: run `setup()` again to add the headers, then type the names in row 2.

- `requireClassCode` is **unticked by default**: the booking page doesn't ask for a code, and anyone with the page URL can book as any student on the roster. Tick it to make students type `classCode` when they book. It takes effect right away (open booking pages pick it up within about a minute), and `classCode` keeps its value while it's off.
- If you turn it on, change `classCode` to something easy to post on the wall.
- A Sheet set up before this column existed has no `requireClassCode` cell. Blank counts as off. To get the checkbox, run `setup()` again.

### 2.3 Deploy once

1. **Deploy → New deployment → Web app**, with **Execute as: Me** and **Who has access: Anyone**. Click **Deploy**.
2. Copy the **Web app URL** (`https://script.google.com/macros/s/…/exec`). This is your **EXEC URL**; you'll paste it in two places (`exec-url.js` and the laptop's `config.json`).

> **Updating the code later:** paste the new `Code.gs`, then **Deploy → Manage deployments → ✏️ (edit) → Version: New version → Deploy**. **Never** click *New deployment* again: that makes a new URL, and the booking page and kiosk would keep calling the old one. Saving the code alone does not change what the web app runs.
>
> Or do both steps with one command from a computer with the repo: `node backend/deploy.js` (one-time setup in [§8](#8-for-developers)). It keeps your `SCHOOL_TZ`, `SPA_URL` and `MAIL_NAME` from the live copy.

---

## 3. Backend acceptance tests (curl)

Run these from Terminal (macOS) or Git Bash (Windows) **before** building anything else (SPEC §11 step 1). They use fake test students, never real ones.

### 3.0 Setup for the tests

1. In the Apps Script editor, select `addTestStudents` and **Run**. It adds three fake students using *your own* email: `rT1` Test Alpha (A), `rT2` Test Bravo (A), `rT3` Test Charlie (B).
2. In the terminal, set these variables (copy `classCode` and `agentKey` from the Config tab):

```bash
EXEC='https://script.google.com/macros/s/PASTE-YOUR-DEPLOYMENT-ID/exec'
CODE='PASTE-CLASS-CODE'
KEY='PASTE-AGENT-KEY'
post() { curl -sL -H 'Content-Type: text/plain;charset=utf-8' --data "$1" "$EXEC"; echo; }
book() { post "{\"action\":\"book\",\"rosterId\":\"$1\",\"date\":\"$2\",\"class\":\"$3\",\"slot\":$4,\"classCode\":\"$CODE\"}"; }
```

3. Look at the booking window and note the five dates:

```bash
curl -sL "$EXEC?action=schedule" | grep -o '"date":"[0-9-]*"'
```

4. Set D2–D5 to the **2nd through 5th** dates it printed. These are all after today, so every slot on them is in the future:

```bash
D2='YYYY-MM-DD'; D3='YYYY-MM-DD'; D4='YYYY-MM-DD'; D5='YYYY-MM-DD'
```

### Test 1: a booked date round-trips as the identical `YYYY-MM-DD` string

```bash
book rT1 "$D2" A 6
```

Expect `{"ok":true,…,"emailSent":true}` and a confirmation email in your inbox. Then:

```bash
curl -sL "$EXEC?action=schedule" | grep -o "\"date\":\"$D2\""
```

Expect exactly `"date":"<D2>"`. In the **Bookings** tab, the new row's `date` cell must show the identical string, **left-aligned** (text, not a date). **Format → Number** should show *Plain text*.

### Test 2: double-booking the same slot from two parallel curls

```bash
book rT1 "$D3" A 5 & book rT2 "$D3" A 5 & wait
```

Expect **one** `{"ok":true,…}` and **one** `{"ok":false,"error":"slot_taken"}`. The order varies. Bookings must gain exactly one row for D3 A5.

### Test 3: a blocked slot is rejected at every granularity

Using the Sheet menu **Timeshare → Block a date…**, add three blocks. Answer "No" when it offers to cancel bookings; there are none.

1. `D5`, class *blank* (whole day)
2. `D4`, class `B`, slot *blank* (all of Block B)
3. `D3`, class `A`, slot `2`

Then:

```bash
book rT1 "$D5" A 3    # whole day blocked      → "error":"blocked"
book rT3 "$D4" B 3    # date + class blocked   → "error":"blocked"
book rT1 "$D3" A 2    # date + class + slot    → "error":"blocked"
book rT2 "$D4" A 3    # control: Block A on D4 is open → "ok":true
```

The schedule should also report those slots as `"status":"blocked"`.

### Test 4: cancel after the slot has started is rejected

In the **Bookings** tab, type one row by hand. Use the **previous school day's** date, typed as plain text, so the slot has certainly started:

| id | date | class | slot | rosterId | displayName | status | cancelToken | createdAt |
|---|---|---|---|---|---|---|---|---|
| b-test-started | YYYY-MM-DD (yesterday) | A | 1 | rT1 | Test Alpha | booked | test-started-token | |

```bash
post '{"action":"cancel","token":"test-started-token","confirm":true}'   # → "error":"started"
```

Positive control: copy the `cancelToken` of the Test 1 booking from the Bookings tab (or click the link in its email).

```bash
TOKEN='PASTE-CANCEL-TOKEN'
post "{\"action\":\"cancel\",\"token\":\"$TOKEN\",\"confirm\":true}"   # → "ok":true (cancel email arrives)
post "{\"action\":\"cancel\",\"token\":\"$TOKEN\",\"confirm\":true}"   # → "error":"already_cancelled"
```

### Test 5: the same eventId POSTed twice yields one Log row

```bash
EV="{\"action\":\"events\",\"agentKey\":\"$KEY\",\"events\":[{\"eventId\":\"test-evt-0001\",\"type\":\"walkup_start\",\"date\":\"$D2\",\"class\":\"A\",\"slot\":1,\"rosterId\":\"rT1\",\"ts\":\"2026-01-01T08:00:00+03:00\"}]}"
post "$EV"    # → "acked":["test-evt-0001"]
post "$EV"    # → "duplicates":["test-evt-0001"]
```

The **Log** tab must contain exactly **one** `test-evt-0001` row. A wrong key is refused:

```bash
post '{"action":"events","agentKey":"wrong","events":[]}'   # → "error":"auth"
```

### 3.6 Teacher admin API (rev 1.12)

These need the rev 1.12 backend deployed, `setup()` re-run, and a passcode typed into Config `adminPasscode` ([§4.1](#41-teacher-admin-page)). Same fake students as above.

> Five wrong passcodes in a row lock admin sign-in for 10 minutes, for everyone. If you see `"error":"locked"`, wait it out.

Sign in and keep the token (it lasts 12 hours):

```bash
PASS='PASTE-ADMIN-PASSCODE'
TOKEN=$(post "{\"action\":\"adminLogin\",\"passcode\":\"$PASS\",\"remember\":false}" | grep -o '"token":"[^"]*"' | cut -d'"' -f4)
adm() { post "{\"action\":\"admin\",\"op\":\"$1\",\"token\":\"$TOKEN\"${2:+,$2}}"; }
adm view | head -c 300        # → {"ok":true,"serverTime":…  (10 days: 5 back, 5 ahead)
post '{"action":"admin","op":"view","token":"nope"}'    # → "error":"auth"
```

**Lose slots.** Book two fake students back to back, then lose the first one's slot:

```bash
book rT3 "$D2" B 1
book rT1 "$D2" L 1     # a second booking, in Lunch, to move later
adm losePreview "\"date\":\"$D2\",\"class\":\"B\",\"from\":1,\"to\":1"
```

Expect a plan with one move (Test Charlie, slot 1 → slot 2), `"unplaced":[]` and a `planId`. Nothing has changed yet. Apply it with that `planId`:

```bash
PLAN='PASTE-THE-planId'
adm loseApply "\"date\":\"$D2\",\"class\":\"B\",\"from\":1,\"to\":1,\"reason\":\"Test lecture\",\"planId\":\"$PLAN\""
```

Expect `"applied":true,"emailsFailed":0`. Check: the Bookings row now has slot `2` and `movedFrom` = `<D2>|B|1`; the Blocked tab gained a row for D2 / B / 1; the Log tab gained `lost_slots` and `moved` rows; a "slot moved" email arrived, and its cancel link still works. Run the same `loseApply` again: `"error":"plan_changed"` with an empty plan, and nothing new in the Sheet.

**Move, with swap.** `ID1` is the `id` of Test Charlie's row in Bookings:

```bash
ID1='PASTE-BOOKING-ID'
adm move "\"bookingId\":\"$ID1\",\"from\":{\"date\":\"$D2\",\"class\":\"B\",\"slot\":2},\"to\":{\"date\":\"$D2\",\"class\":\"B\",\"slot\":5}"   # → "moved":true
adm move "\"bookingId\":\"$ID1\",\"from\":{\"date\":\"$D2\",\"class\":\"B\",\"slot\":2},\"to\":{\"date\":\"$D2\",\"class\":\"B\",\"slot\":6}"   # stale "from" → "error":"changed"
adm move "\"bookingId\":\"$ID1\",\"from\":{\"date\":\"$D2\",\"class\":\"B\",\"slot\":5},\"to\":{\"date\":\"$D2\",\"class\":\"L\",\"slot\":1}"   # Test Alpha is there → "error":"taken"
adm move "\"bookingId\":\"$ID1\",\"from\":{\"date\":\"$D2\",\"class\":\"B\",\"slot\":5},\"to\":{\"date\":\"$D2\",\"class\":\"A\",\"slot\":1}"   # another class's block → "error":"wrong_block"
```

(A swap needs both students to be allowed in each other's block, so try `"swap":true` with two students of the same class.)

**Makeup, cancel, forgive:**

```bash
adm makeup "\"rosterId\":\"rT3\",\"date\":\"$D2\",\"class\":\"B\",\"slot\":3"   # a 2nd booking that day → "ok":true (email says "Your teacher added this booking.")
adm makeup "\"rosterId\":\"rT3\",\"date\":\"$D2\",\"class\":\"B\",\"slot\":3"   # → "error":"slot_taken"
adm cancel "\"bookingId\":\"$ID1\""                                                # → "cancelled":1,"emailSent":true
adm cancel "\"bookingId\":\"$ID1\""                                                # → "error":"not_booked"
adm forgive "\"bookingId\":\"$ID1\",\"status\":\"done\""                             # not a no-show → "error":"not_no_show"
```

**Block and unblock:**

```bash
adm block "\"date\":\"$D5\",\"class\":\"A\",\"reason\":\"Test trip\""    # → "affected":[…] (the booked rows it covers; none are cancelled)
adm unblock "\"date\":\"$D5\",\"class\":\"A\",\"slot\":2"              # a wider block covers it → "error":"wider","level":"block"
adm unblock "\"date\":\"$D5\",\"class\":\"A\""                          # → "cleared":1 (the Blocked row's cells are blanked, the row stays)
```

**Schedule and events:** `curl -sL "$EXEC?action=schedule"` now shows `"movedFrom":{…}` on a moved booking, and, for today's slots that have ended, `"status":"past"` with `"displayName"` and `"outcome"` (`used` / `no-show` / `missed`). The kiosk's key can't do admin ops: `post "{\"action\":\"admin\",\"op\":\"view\",\"token\":\"$KEY\"}"` → `"error":"auth"`.

### 3.7 Clean up before students start booking

While nobody is booking yet, delete the test rows from **Bookings**, **Blocked** and **Log**, and the `rT1`–`rT3` rows from **Roster**. (During real use you never delete Bookings rows; see [the edit contract](#the-sheet-edit-contract).)

---

## 4. Booking page on GitHub Pages

1. On GitHub, create a **public** repository named `terminaltimeshare` and push this folder to it.
2. Edit `exec-url.js`, commit and push:

   ```js
   const EXEC_URL = 'https://script.google.com/macros/s/PASTE-YOUR-DEPLOYMENT-ID/exec';
   ```

   The URL is public by design; anyone can already read the schedule. The booking page, the admin page and `backend/deploy.js` all read it from this one file (before rev 1.12 it sat at the top of `app.js`).
3. In the repo, go to **Settings → Pages**: *Source: Deploy from a branch*, *Branch: `main`*, folder `/ (root)`. Save.
4. After a minute the page is live at `https://YOUR-GITHUB-USERNAME.github.io/terminaltimeshare/`. This must match `SPA_URL` in `Code.gs`. If it doesn't, fix `SPA_URL` and redeploy a **new version** (§2.3).
5. Post the page URL next to the machine (plus the class code, if you've ticked `requireClassCode`).

Check it on a phone. The grid shows the next 5 school days; book a test slot with a test student, cancel it from the email link, and confirm "Booked, but the email didn't send" never appears.

Today's slots that have ended show who had them and what happened: **Used**, **No-show**, or **Missed** (nobody started it and no no-show fired, e.g. the kiosk was paused in teacher mode). A booking you moved shows "moved from …".

### 4.1 Teacher admin page

The admin page is `admin.html`, next to the booking page: `https://YOUR-GITHUB-USERNAME.github.io/terminaltimeshare/admin.html`. Students never see a link to it (the booking page links there only while you're signed in as teacher), but its code is public like the rest of the repo: **the passcode is what protects it**.

One-time setup:

1. Make sure the rev 1.12 backend is deployed ([§2.3](#23-deploy-once)).
2. In the Apps Script editor, run **`setup`** once more (or **Timeshare → Run setup()** in the Sheet). It adds the `adminPasscode` column to **Config** (and `movedFrom` / `detail` to Bookings / Log). It never deletes data.
3. In the **Config** tab, type a passcode into the cell under `adminPasscode` (row 2). At least 6 characters; letters and digits both work, and a leading zero is kept.
4. On your phone, open `…/admin.html`, type the passcode, tick **Remember this device** (you stay signed in for 30 days), and tap **Sign in**. Add the page to your home screen or bookmarks.
5. On the kiosk laptop, or any shared computer, leave **Remember** unticked: you're signed out when the tab closes.

What it does (the page shows one day at a time, from 5 school days back to the end of the booking window):

| You want to… | On the admin page |
|---|---|
| Block one slot | Tap the small switch at the right end of the slot. Green means open; an empty slot is blocked at once and the switch turns red. Tap it again to unblock. If a student is booked there, you first see where they would move; nothing happens until you confirm. |
| Class time ate some slots (or will) | The block's **Block slots…** → first and last slot, a reason → **Preview** → check who moves where → confirm. The slots are blocked and each booking slides later in the same order; whoever doesn't fit goes to the first open slot of the same block on the next school day they have nothing booked. Each moved student gets an email. |
| Move one booking, or swap two | Tap the booking → **Move…** → tap the new slot (other days too; slots it can't go to are dimmed) → confirm. Tapping a slot someone else holds offers a swap. |
| Give a student extra time | Tap an open slot → **Add makeup booking…** → pick the student. The one exception to 1 booking per day. |
| Cancel a booking | Tap it → **Cancel + email**. |
| Forgive a no-show | Tap it → **Forgive → mark done** (day stays used) or **→ cancel** (they can book again that day). |
| Block a day or a block | **Block day** / **Block this block**. If bookings are in the way it lists them and offers **Cancel them and email** or **Leave them**. |
| Unblock | The slot's red switch / **Unblock day** / **Unblock** on the block. Nobody who was moved is moved back. |

Every action that emails students tells you who gets what before you confirm, and afterwards says if an email failed. **Sign out** forgets the passcode on that device only; to sign out everywhere, change `adminPasscode` in the Sheet.

Five wrong passcodes lock sign-in for 10 minutes (for everyone, since the backend can't tell devices apart). The Sheet and its Timeshare menu work throughout.

**Blocking from the booking page (teacher mode).** You don't need the admin page just to block or unblock a slot. On the booking page, tap **Teacher** at the very bottom and sign in with the same passcode. The same green / red switch then appears on every slot, working exactly as on the admin page, and a bar at the top has **Sign out** and a link to the admin page. Signing in on either page signs you in on both. Students who tap Teacher only get the passcode prompt, and wrong guesses there count towards the same 10-minute lockout.

---

## 5. Kiosk laptop install

1. **Python 3.11 or newer** from <https://www.python.org/downloads/windows/>. In the installer, keep **"tcl/tk and IDLE"** and the **py launcher** ticked; they're on by default.
2. **Git for Windows** from <https://git-scm.com/download/win>. It gives you `git` and **Git Bash**.
3. Clone to a folder that is **not synced by OneDrive** (OneDrive can lock files mid-write). Use `C:\kiosk`, not Documents or Desktop:

   ```bash
   git clone https://github.com/YOUR-GITHUB-USERNAME/terminaltimeshare.git /c/kiosk
   ```

4. In `C:\kiosk\agent`, copy `config.example.json` to **`config.json`** and fill it in. `config.json` is gitignored, so it never gets committed and `git pull` never touches it.

   ```json
   {
     "execUrl": "https://script.google.com/macros/s/PASTE-YOUR-DEPLOYMENT-ID/exec",
     "agentKey": "PASTE-THE-agentKey-FROM-THE-CONFIG-TAB",
     "passcode": "a passcode only you know",
     "pollSec": 30,
     "testWindows": []
   }
   ```

   Pick a passcode that is **not** your laptop or Google password. It's typed in front of students (the field is masked), and anyone who kills the agent via Task Manager could read this file.
5. **Start at login.** Press **Win+R**, type `shell:startup`, and press Enter. Right-click → **New → Shortcut**, set the target to `C:\kiosk\agent\watchdog.cmd`, and name it *AI Terminal kiosk*. Then right-click the shortcut → **Properties → Run: Minimized** → OK. Double-click it once now to start it.
6. **Power, once:** Control Panel → Power Options → *Choose what closing the lid does* → **Plugged in: Do nothing**. In class, keep the laptop plugged in with the lid open; closing the lid or a critical battery overrides the agent's keep-awake.
7. **Projector:** *Duplicate* (Win+P) is simplest. *Extend* also works: the agent blacks out the second screen while locked.

**How it behaves:** the agent arms at **7:25–9:05**, **10:35–11:15** (Lunch) and **12:55–2:35 PM** on school days (**Sunday–Thursday**) that aren't blocked. Outside those times it is completely invisible ("dormant").

- **To see its status:** double-click the shortcut again. A second copy can't start; it tells the running one to open a small **status window** (mode, last schedule fetch, pending log events, badges). It also offers **Arm now** (re-arm from teacher mode) and **Quit agent**, both behind the passcode. Quitting also stops the watchdog; double-click the shortcut to start again.
- **Badges** on the lock screen:
  - **TEST**: test windows are configured.
  - **OFFLINE**: 3 failed polls, or no schedule for today yet. Walk-ups still work and the passcode always works.
  - **CLOCK OFF BY n s**: fix the laptop clock.
  - **EVENTS FAILING — check agentKey**: the backend refused the log events.
  - **LOG SYNC: n pending**: events are waiting more than 5 minutes; they drain on their own when the network returns.
- **Files** in `C:\kiosk\agent` (all gitignored):
  - `config.json`
  - `cache.json`: the last schedule, valid only on the day it was fetched.
  - `session.json`: today's session state, so a crash or reboot resumes the session.
  - `outbox.json`: log events not yet delivered.
  - `agent.log`: errors and events. Look here first if anything is odd.
  - `update.log`: what the last automatic `git pull` said.
- **Updating is automatic.** Every time the watchdog starts the agent (at login, or after a crash), it first runs `git pull` in `C:\kiosk`, so the kiosk runs whatever is on GitHub's `main` branch. Merge a change on GitHub and the kiosk picks it up the next time the laptop starts. To pick it up now, quit the agent from the status window and double-click the shortcut. If the pull fails (no network, or someone edited files in `C:\kiosk` by hand), the kiosk runs the code it already has; `update.log` says why. `config.json` is untouched. Because anything merged to `main` goes live, test changes on a branch first.

**First run inside an armed window with no cache yet:** the kiosk shows OPEN + OFFLINE, walk-ups only, until the first successful poll. That is expected.

---

## 6. Dress rehearsal (before the first class)

Rehearse with **test students** under a **test window**. A test window arms the kiosk at a time you choose and plays *today's real bookings* for one block (by slot number) at that time. Add one to `config.json` and restart the agent:

```json
"testWindows": [{ "block": "B", "start": "11:20" }]
```

That arms 11:15–12:55 with B1 at 11:20, B2 at 11:35, … B6 at 12:35, using today's **Block B** bookings, which you can still make on the booking page because B's real slots (1:00 PM onwards) are in the future. Do it on a school-day morning. It's the only full 6-slot gap that fits: a test window that overlaps a real block, Lunch included, is ignored. For a shorter rehearsal at any free time, add `"slotMinutes": 5`. Optional fields: `"date": "YYYY-MM-DD"` (only that day) and `"slotMinutes": 15`.

- The TEST badge shows the whole time.
- Test windows are *added to* the real windows. Real class blocks still arm normally, and a test window overlapping a real block is ignored.
- Events from a rehearsal are posted against today's real Block B rows, so use **only test students**.
- Remove `testWindows` (set it to `[]`) when you're done.

Re-add the test students (`addTestStudents`), then check off each item (SPEC §11.4):

- [ ] Book on a phone → email arrives → cancel from the email link → rebook the same day.
- [ ] Don't start a booked session: at **+5:00** the slot releases (the screen reads **OPEN**) and a `no_show` row appears in the **Log** tab (the booking's status becomes `no-show`).
- [ ] Walk-up with no teacher: on the **OPEN** screen tap **Start a walk-up session**, tap a test name, then **Start as …**. The session starts and a `walkup_start` row appears in the **Log** tab (then `session_end` with the minutes when it ends).
- [ ] Walk-up re-fetch catches a just-made booking: while the kiosk shows OPEN for, say, B3, book **B3** on a phone (its real 1:30 PM time is still in the future), then tap walk-up right away. The button fetches first, so the kiosk switches to **RESERVED** for the booker instead.
- [ ] Overtime bumped by a just-in-time phone booking: run a session into empty slots, then book the next slot on a phone with under 30 s left. The pill turns red and locks **30 s after the kiosk sees it**.
- [ ] Drag the pill away from the top-right during a session: it stays where you put it, including when it turns orange/red, and can't be dragged off the screen. Drag it onto the **second monitor** too: it moves across and stays fully on that screen. The next session starts it back in the top-right of the main screen.
- [ ] Hard lock at block end.
- [ ] **Win+D** while the lock screen is up: it's back within ~1 s.
- [ ] Second monitor (Extend mode) is blacked out while the lock screen is up.
- [ ] Kill the agent (Task Manager → end `pythonw.exe`) mid-session. The watchdog relaunches it within ~5 s into the **same** session.
- [ ] Pull the network mid-session: timing continues from the cache, **LOG SYNC: n pending** appears after 5 min, then drains when reconnected.
- [ ] Reboot mid-session: it resumes.
- [ ] Teacher passcode during a session marks the booking `done` with the real minutes.
- [ ] Block today (date-level) with the menu: the kiosk stays dormant.
- [ ] Lunch: a test student from the *other* class books a Lunch slot; the kiosk arms at 10:35, shows them as RESERVED at their slot, and the walk-up list shows every student.
- [ ] Put a wrong `agentKey` in `config.json` and restart: **EVENTS FAILING — check agentKey** appears. Put it back.

Rev 1.12 (SPEC §11.5), with the admin page open on your phone:

- [ ] **Sign in / remember / sign out:** a wrong passcode is refused; the right one with **Remember** ticked survives closing the tab; **Sign out** returns to the sign-in box.
- [ ] **Lose slots from the phone:** book two test students in neighbouring slots of the test block. On the admin page, **Block slots…** for the first one's slot and the one before it → the preview lists both moves → confirm. Within 30 s the kiosk shows the new order (the lost slots read Blocked, the moved tiles say **MOVED**), each "slot moved" email arrives, and the cancel link in one of them still cancels that booking.
- [ ] **Ended tiles:** after a used slot, a no-show and an untouched booking have ended, the kiosk tiles and the booking page show the names with **USED / NO-SHOW / MISSED**.
- [ ] **Teacher mode is the pause:** enter the passcode on the kiosk during a booked slot and wait out the slot. Re-arm: the tile reads **MISSED**, not NO-SHOW, and no `no_show` row is in the Log.
- [ ] **Start re-fetch:** while the kiosk shows RESERVED for student 1, move student 2 into that slot from the admin page (swap), then tap **Start my session** right away. The screen says "Checking the schedule…" and re-renders for student 2 instead of starting.
- [ ] **Move with swap**, **makeup booking**, **block a day and cancel its bookings**, **unblock**: each from the phone, checking the Sheet's Bookings / Blocked / Log tabs after each.
- [ ] **Booking page:** a slot whose session has started reads **In use — name**; a no-show's reads **Released**; a moved booking shows "moved from …".

Clean up the test rows afterwards (§3.7).

---

## 7. Teacher operations

Use the **admin page** first ([§4.1](#41-teacher-admin-page)); the Sheet menu and hand edits below are the fallback.

### When class time runs over

- **Unplanned (a lecture ran long):** when the content starts, type the passcode on the kiosk. That's teacher mode, and it is also the pause: no no-shows fire while it's on. Re-arm when you're done. Afterwards (even the next morning) open the admin page and **Lose slots…** for the slots you lost: everyone booked in them moves later, in order, and gets an email.
- **Forgot to pause?** Lose slots also excuses the no-shows the kiosk fired in those slots: those bookings move like the rest.
- **A student had already started** when you took over: their booking is `done`, so it doesn't move. Give them a **makeup booking** if they were cut short.
- **Planned ahead ("Tuesday 1:00–1:30 quiz"):** Lose slots for those slots in advance. They show as Blocked so nobody books them, and anyone already there moves later.

### The Sheet edit contract

- **Bookings:** edit cell *values* only (the status, never the ids) and prefer the admin page or the **Timeshare** menu for cancels and moves. **Never sort, insert, or delete rows in Bookings.** Moving a booking by hand (editing its `date` / `slot`) sends no email and doesn't check the target is free; if two bookings end up in one slot, the admin page flags it with ⚠.
- **Blocked:** append-only. Add rows (use **Block a date…** or the admin page); don't rearrange. The admin page's Unblock blanks a row's cells; it never deletes rows.
- **Roster / Config:** edit freely.

### Everyday tasks

| Situation | What to do |
|---|---|
| Force-end a session | Type the passcode on the kiosk (the pill's **Teacher** button during a session). The real minutes go in the Log (the booking is already `done` from the moment it started). Press **Re-arm kiosk** when finished; teacher mode also ends by itself when the next block arms. |
| Forgive a wrong no-show | Admin page: tap it → **Forgive**. By hand: set the row's status to **`done`** (day stays used, mark cleared) or **`cancelled`** (student can rebook today). **Never set it back to `booked`** in the same slot: the kiosk would immediately fire the no-show again. |
| Cancel one booking | Admin page: tap it → **Cancel + email**. Or select its row in Bookings → **Timeshare → Cancel selected booking + email student**. |
| Day off / substitute / no-AI day | **Timeshare → Block a date…** (blank class = whole day). It lists that date's bookings and offers to cancel and email them all in one step. Blocking never silently cancels. The kiosk stays dormant on a blocked day. |
| Block one block or one slot | Same menu, with a block: your class name (or `A`/`B`) or `Lunch`, and optionally a slot number (1–6, or 1–2 for Lunch). |
| A student is missing from the name list | **Timeshare → Check roster**. It names the row and what's wrong (usually the `class` or `active` column). |
| Turn the class code on or off | Tick or untick `requireClassCode` in **Config**. Open booking pages pick it up within about a minute. |
| Fake bookings / class code leaked | Tick `requireClassCode` in **Config** if it's off, or change `classCode` if it's on. Then **Timeshare → Cancel all bookings for a date…** (optional rosterId and "created after" filters; it emails each affected student). |
| Who used it? | The **Log** tab: sessions, minutes, no-shows, walk-ups. Read it as *supervised trust*: the machine doesn't verify who is at the keyboard. |

### Rotating secrets

- **classCode:** edit Config. Takes effect immediately; post the new one.
- **agentKey:** put a new random value in Config **and** in the laptop's `config.json`, then restart the agent.
- **passcode** (kiosk): edit `config.json` on the laptop, then restart the agent.
- **adminPasscode:** edit Config. Takes effect immediately and signs out every device.

Rotate the first three if `config.json` might have been seen (e.g. someone killed the agent via Task Manager), or if any secret or roster data ever reached git history. Deleting it from git doesn't remove it from history.

### Semester reset

1. **File → Make a copy** of the Sheet as the archive.
2. In the **live** Sheet: clear the data rows of Bookings and Log, replace the Roster, and rotate `classCode`.
3. On the laptop, delete `cache.json` and `outbox.json` in `C:\kiosk\agent` (quit the agent first).

Never switch to the copy: the script and its never-changing `/exec` URL belong to the original. This is also the retention policy: a minor's usage and no-show log doesn't outlive the term.

Keep the Sheet and the Apps Script project **private** to your account; never link-share them. If someone needs data, export it with the Roster and Config tabs removed.

---

## 8. For developers

```bash
cd agent && python3 -m unittest          # pure scheduling logic (core.py) + store
node backend/test/mock_test.js           # Code.gs rules against an in-memory fake Sheet (offline)
node backend/test/deploy_test.js         # backend/deploy.js helpers (offline)
```

### Deploying backend changes in one command

`node backend/deploy.js` replaces pasting `Code.gs` and clicking **New version**. It uses Google's [clasp](https://github.com/google/clasp) tool.

**One-time setup** (on the computer you deploy from, signed in to the Google account that owns the Sheet):

1. Install clasp: `npm install -g @google/clasp@3` (needs [Node.js](https://nodejs.org)).
2. Turn on **Google Apps Script API** at <https://script.google.com/home/usersettings>.
3. Run `clasp login`. A browser tab opens: sign in with that account and allow access. If your school's Google Workspace blocks this ("app blocked" or "access denied"), keep updating by hand ([§2.3](#23-deploy-once)).
4. In the Apps Script editor, open **Project Settings** (gear icon) and copy the **Script ID**. Save it as the only line of `backend/script-id.txt`. Git ignores that file.
5. Check with `node backend/deploy.js --dry-run`. It shows the settings it will keep and the files it would push, and changes nothing.

**Each deploy:** from an up-to-date `main` with `backend/Code.gs` committed, run `node backend/deploy.js`. It:

- refuses to run on any other branch, or with uncommitted changes to `Code.gs`,
- runs both offline test files, and stops if either fails,
- downloads the live project, and keeps the `SCHOOL_TZ`, `SPA_URL` and `MAIL_NAME` lines from the live `Code.gs`. Your settings never go in git, so set them in the online editor once,
- uploads the new `Code.gs` (plus the project's other files, unchanged),
- moves the deployment in `exec-url.js`'s `EXEC_URL` to a new version, described `git <commit>`. The URL stays the same,
- checks that the web app answers, and prints how many students it shows.

What it doesn't do:

- **Run functions.** When a change adds Config columns or tabs, run `setup()` once in the editor afterwards.
- **Keep other online edits.** Any change made in the online editor other than those three lines is overwritten, as a paste would.
- **Approve new permissions.** If a change starts using a new Google service, open the editor and run any function once to approve it. Until then, the web app returns an authorization error.

- `agent/core.py` holds all kiosk decisions as pure functions: slot math, armed windows, the no-show formula, overtime / just-in-time / 30-second grace, cache date-validity, blocked precedence, teacher mode, the ended-tile words, the Start re-fetch check, and badges. `agent/agent.py` is the tkinter shell, the network threads and the Windows shims. It has no scheduling logic of its own.
- Run the agent on macOS/Linux for development with `cd agent && python3 agent.py`. That defaults to `--windowed` off Windows; Windows-only features (DPI awareness, keep-awake, chimes, multi-monitor blackout) degrade to no-ops. You need a `config.json`, plus a `testWindows` entry to make it arm. You also need a Python build with Tk: the python.org installers have it, Homebrew's `python` needs `brew install python-tk@3.x` for your version.
- Agent exit codes: `3` = another copy is running (watchdog stops), `4` = teacher quit or config error (watchdog stops), anything else → the watchdog relaunches after 5 s.

---

## 9. Going live with rev 1.12

Rev 1.12 adds the admin page, Lose slots, and names with Used / No-show / Missed on ended slots. Merging to `main` publishes both pages and, at its next launch, updates the kiosk, so it all ships together. Do these in order, outside class time:

1. **Merge** the rev 1.12 branch into `main` on GitHub. The pages update within a minute or two. Until step 2 they keep working exactly as before (the new fields are simply absent); only the admin page needs the new backend.
2. **Deploy the backend** from an up-to-date `main`:

   ```bash
   git checkout main && git pull && node backend/deploy.js
   ```

   (Or paste `backend/Code.gs` and deploy a **New version** by hand, [§2.3](#23-deploy-once), keeping your `SCHOOL_TZ` / `SPA_URL` / `MAIL_NAME` lines.) This version uses two more Google services (the script cache and script properties). They normally need no new approval; if the web app answers with an authorization error, open the Apps Script editor and run any function once.
3. **Run `setup()` once** (Apps Script editor, or **Timeshare → Run setup()**). It adds the three new column headers and never touches your data.
4. **Set `adminPasscode`** in the Config tab (row 2, under the new header).
5. **Open `…/admin.html` on your phone**, sign in with **Remember this device** ticked, and bookmark it ([§4.1](#41-teacher-admin-page)).
6. **Restart the kiosk** so it pulls the new code: on the laptop, quit the agent from the status window and double-click the shortcut (or just restart the laptop).
7. **Rehearse** the rev 1.12 items in [§6](#6-dress-rehearsal-before-the-first-class) under a test window, with test students.

One behaviour change to know about: a booking's status now becomes `done` when the student **starts** the session, not when it ends.

