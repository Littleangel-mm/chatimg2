@echo off
setlocal
chcp 65001 >nul
set "PYTHONIOENCODING=utf-8"
cd /d "%~dp0"
python -u "%~dp0deploy\deploy_cli.py" %*
set "DEPLOY_EXIT=%ERRORLEVEL%"
echo.
if "%DEPLOY_EXIT%"=="0" (
  echo [OK] Command completed successfully.
) else (
  echo [FAILED] Exit code: %DEPLOY_EXIT%. Check the log in deploy\logs.
)
echo Logs: %~dp0deploy\logs
pause
exit /b %DEPLOY_EXIT%
