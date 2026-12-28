@echo off
title Servidor BreakDesk
cd /d "%~dp0"
"%~dp0node\node.exe" "%~dp0iniciar.mjs"
echo.
echo O servidor parou. Pressione uma tecla para fechar.
pause >nul
