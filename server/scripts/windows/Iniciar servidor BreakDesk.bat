@echo off
title Servidor BreakDesk
cd /d "%~dp0"
:abrir
"%~dp0node\node.exe" "%~dp0iniciar.mjs"
if %errorlevel%==75 goto abrir
echo.
echo O servidor parou. Pressione uma tecla para fechar.
pause >nul
