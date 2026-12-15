@echo off
chcp 65001 >nul
title CSUtility
cd /d "%~dp0"
echo Starting CSUtility...
echo Site:  http://127.0.0.1:4173/
echo Admin: http://127.0.0.1:4173/admin
node server\server.mjs
