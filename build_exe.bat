@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo.
echo   ============================================
echo      画图无限画布 - 打包单文件 exe
echo   ============================================
echo.

py -m pip install pyinstaller
if errorlevel 1 goto :fail

py -m PyInstaller --onefile --clean --noconfirm --console --name 画图无限画布 --collect-all PIL --add-data "static;static" --add-data "data;data" --add-data "static_media;static_media" --add-data "static_setup;static_setup" --hidden-import media_api --hidden-import lifecycle --hidden-import env_probe --hidden-import setup_wizard --hidden-import downloader --hidden-import acceptance server.py
if errorlevel 1 goto :fail

echo.
echo   [完成] 输出文件：dist\画图无限画布.exe
echo   可直接双击运行，无需安装 Python。
echo.
pause
exit /b 0

:fail
echo.
echo   [错误] 打包失败，请检查 Python 3.10+ 是否已安装。
echo.
pause
exit /b 1
