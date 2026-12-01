@echo off
rem Windows — publish.mjs 실행 (작업 스케줄러·바로가기에서 부를 때)
rem   publish.cmd            빌드 → Vercel 배포
rem   publish.cmd --dry-run  빌드·점검만
node "%~dp0publish.mjs" %*
exit /b %ERRORLEVEL%
