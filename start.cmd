@echo off
title AI Usage Dashboard
cd /d "%~dp0"
start "" http://localhost:7878
rem --watch-path: restarts by itself when server.mjs changes, so updates need no manual restart.
node --watch-path=server.mjs server.mjs %*
pause
