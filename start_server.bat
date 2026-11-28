@echo off
title Waste Game - Co-Op Relay Server
color 0A
cls
echo ==========================================================
echo        STARTING WASTE GAME CO-OP RELAY SERVER
echo ==========================================================
echo.
python relay_server.py
if %ERRORLEVEL% NEQ 0 (
    echo.
    echo [ERROR] Failed to start Python server.
    echo Please make sure Python is installed and accessible in your PATH.
    pause
)
