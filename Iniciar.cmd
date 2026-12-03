@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Instale o Node.js 22.12 ou mais recente e abra este arquivo novamente.
  pause
  exit /b 1
)
if not exist ".env" copy /Y ".env.example" ".env" >nul
if not exist "node_modules\tsx\package.json" (
  call npm.cmd ci --omit=peer --no-audit --no-fund
  if errorlevel 1 goto :erro
)
call npm.cmd start
if errorlevel 1 goto :erro
exit /b 0
:erro
echo Confira a mensagem acima e o README.md.
pause
exit /b 1
