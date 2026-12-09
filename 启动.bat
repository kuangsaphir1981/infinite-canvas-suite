@echo off
chcp 65001 >nul
title 画图无限画布
cd /d "%~dp0"
echo.
echo   ============================================
echo      画图无限画布 - 可视化风格出图
echo   ============================================
echo.
echo   正在启动本地服务，请稍候...
echo   首次启动需加载 Strata 大模型，可能需要 1-3 分钟。
echo.

python -c "import PIL" >nul 2>&1
if errorlevel 1 (
  echo   正在安装线稿提取依赖 Pillow...
  python -m pip install pillow
)

python server.py

if errorlevel 1 (
  echo.
  echo   [错误] 服务启动失败。请确认本机 Python 3.10+ 已安装并在 PATH 中。
  pause
)
