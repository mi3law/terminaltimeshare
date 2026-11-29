@echo off
rem ===========================================================================
rem  AI Terminal Timeshare - kiosk watchdog (SPEC section 6, process model)
rem
rem  The Startup-folder shortcut points HERE, with "Run: Minimized".
rem  Before every launch it runs "git pull" in the kiosk folder, so the kiosk
rem  picks up whatever is on GitHub's main branch (rev 1.11). A failed pull
rem  (no network, no git, local edits) just runs the code already here.
rem  The result of the last pull is written to update.log.
rem
rem  Launches the agent windowless and relaunches it 5 s after ANY exit, so a
rem  dead agent fails CLOSED. Stops looping only on these agent exit codes:
rem     3 = another copy is already running (it was told to show its status)
rem     4 = teacher chose Quit, or config.json is missing/invalid
rem  Needs the Python launcher (pyw), installed by the python.org installer.
rem
rem  The whole loop sits in ONE parenthesized block on purpose: cmd reads a
rem  block in full before running it, so a pull that rewrites this file can't
rem  make the running copy read half-old, half-new lines. The block always
rem  leaves by "goto", which finds labels in the file as it is now.
rem ===========================================================================
setlocal
cd /d "%~dp0"
set GIT_TERMINAL_PROMPT=0
set GCM_INTERACTIVE=never

:loop
(
  echo %DATE% %TIME%> "%~dp0update.log"
  git -C "%~dp0.." pull --ff-only >> "%~dp0update.log" 2>&1
  start "" /wait pyw -3 "%~dp0agent.py"
  rem "if errorlevel N" means "exit code is N or more": 5+ relaunches, 3-4 stop
  if errorlevel 5 (
    ping -n 6 127.0.0.1 >nul
    goto loop
  )
  if errorlevel 3 goto done
  rem ~5 s pause: ping works even when the console has no keyboard input
  ping -n 6 127.0.0.1 >nul
  goto loop
)

:done
endlocal
exit /b 0
