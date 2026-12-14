@echo off
rem Starts the Remote Desk host on Windows. Keep this window open.
cd /d "%~dp0"
if not exist node_modules call npm install
node server.js
pause
