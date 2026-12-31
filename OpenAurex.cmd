@echo off
setlocal
set "ELECTRON_RUN_AS_NODE="
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo [OpenAurex] Electron runtime was not found in node_modules.
  echo [OpenAurex] Run "npm install" in this folder, then try again.
  pause
  exit /b 1
)
start "" "node_modules\electron\dist\electron.exe" "%~dp0." %*
endlocal
