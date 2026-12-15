@echo off
rem Corre todas las pruebas de Blend en local y abre el informe. Doble clic o: probar.cmd [api^|web^|admin^|prod]
setlocal
set "PATH=C:\Program Files\nodejs;%APPDATA%\npm;%PATH%"
cd /d "%~dp0"
if not exist node_modules call npm install
if "%~1"=="prod" (
  call npm run test:prod
  exit /b %ERRORLEVEL%
)
if "%~1"=="" (call npm test) else (call npm run test:%~1)
set RESULT=%ERRORLEVEL%
echo.
if %RESULT%==0 (echo TODO PASO.) else (echo HUBO FALLOS: revisa el informe que se abre en el navegador.)
call npm run report
exit /b %RESULT%
