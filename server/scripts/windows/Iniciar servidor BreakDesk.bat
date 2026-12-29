@echo off
title Servidor BreakDesk
cd /d "%~dp0"
:abrir
"%~dp0node\node.exe" "%~dp0iniciar.mjs"
if %errorlevel%==75 goto abrir
if %errorlevel%==1 (
  echo O servidor caiu. Abrindo de novo em 5 segundos...
  timeout /t 5 /nobreak >nul
  goto abrir
)
echo.
echo O servidor parou. Pressione uma tecla para fechar.
pause >nul
