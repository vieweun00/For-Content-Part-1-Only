@echo off
rem Windows — auto-cycle.mjs 실행 (작업 스케줄러 등록용)
rem   auto-cycle.cmd --publish
node "%~dp0auto-cycle.mjs" %*
exit /b %ERRORLEVEL%
