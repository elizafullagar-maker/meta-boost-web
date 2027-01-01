@echo off
chcp 65001 >nul
setlocal EnableExtensions
title Meta Boost Web - تشغيل محلي للتجربة
cd /d "%~dp0"

if not exist "server.js" (
    echo [خطأ] ملف server.js مش موجود. شغّل الملف ده من مجلد المشروع.
    pause
    exit /b 1
)

where node >nul 2>&1
if errorlevel 1 goto :no_node
where npm >nul 2>&1
if errorlevel 1 goto :no_node

REM اختياري: run-local.bat كلمة_المرور رقم_البورت
if not "%~1"=="" set "APP_PASSWORD=%~1"
if not "%~2"=="" set "PORT=%~2"
if not defined PORT set "PORT=3000"

if not exist "node_modules\" (
    echo [معلومة] الحزم مش متثبتة - بثبّتها دلوقتي، مرة واحدة بس...
    call npm install
    if errorlevel 1 goto :install_failed
    echo.
)

if defined APP_PASSWORD goto :password_done
set /p "APP_PASSWORD=اكتب كلمة مرور الأداة للتجربة المحلية [Enter = 1234]: "
if not defined APP_PASSWORD set "APP_PASSWORD=1234"
:password_done

echo.
echo =========================================
echo  Meta Boost Web - تشغيل محلي للتجربة
echo  الرابط:        http://localhost:%PORT%
echo  كلمة المرور:   %APP_PASSWORD%
echo  للإيقاف:       Ctrl+C ثم Y
echo =========================================
echo.
echo [معلومة] كلمة المرور دي للتجربة المحلية بس - على السيرفر حط كلمة قوية في APP_PASSWORD
echo.

start "Meta Boost - المتصفح" /min cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:%PORT%"

node server.js
set "EXITCODE=%ERRORLEVEL%"

echo.
echo توقف السيرفر (exit code %EXITCODE%).
pause
exit /b %EXITCODE%

:no_node
echo.
echo [خطأ] Node.js مش موجود على الجهاز.
echo ثبّت Node.js 20 أو أحدث من https://nodejs.org وبعدين شغّل الملف ده تاني.
pause
exit /b 1

:install_failed
echo.
echo [خطأ] فشل تثبيت الحزم (npm install). اتأكد من النت وحاول تاني.
pause
exit /b 1
