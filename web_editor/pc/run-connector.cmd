@echo off
rem Runs the web editor connector (normally started hidden by start-web-editor.ps1).
rem Settings come from web-editor.env.cmd next to this file when it exists (set WEB_EDITOR_DATA=..., WEB_EDITOR_PORT=...).
setlocal
set "HERE=%~dp0"
if exist "%HERE%web-editor.env.cmd" call "%HERE%web-editor.env.cmd"
if not defined WEB_EDITOR_PYTHON set "WEB_EDITOR_PYTHON=pythonw"
if not defined WEB_EDITOR_APP set "WEB_EDITOR_APP=%HERE%..\.."
cd /d "%WEB_EDITOR_APP%"
if defined WEB_EDITOR_DATA if not exist "%WEB_EDITOR_DATA%" mkdir "%WEB_EDITOR_DATA%"
"%WEB_EDITOR_PYTHON%" -m web_editor serve >> "%WEB_EDITOR_DATA%\connector.log" 2>&1
