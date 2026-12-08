@echo off
title ASUS Local AI - Inicializador
:: Verifica privilegios de Administrador e eleva automaticamente se necessario
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Solicitando permissao de Administrador...
    powershell -Command "Start-Process '%~f0' -Verb RunAs"
    exit /b
)

echo Iniciando Servidor Backend...
start "ASUS AI - Server" cmd /k "cd /d C:\ASUS-Local-AI\server && npm start"

timeout /t 3 /nobreak >nul

echo Iniciando Cliente Frontend...
start "ASUS AI - Client" cmd /k "cd /d C:\ASUS-Local-AI\client && npm run dev"

timeout /t 3 /nobreak >nul
start http://localhost:5173
