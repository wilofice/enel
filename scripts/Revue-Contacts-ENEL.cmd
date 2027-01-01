@echo off
setlocal
title ENEL - Revue des contacts (Hors WhatsApp)
cd /d "C:\Users\gener\sources\enel"
if errorlevel 1 (
  echo Impossible de trouver le dossier ENEL.
  pause
  exit /b 1
)
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js est introuvable.
  pause
  exit /b 1
)
echo.
echo ENEL - Interface web autonome de revue des contacts.
echo Hors WhatsApp : aucun processus WhatsApp ni aucun envoi n'est lance.
echo Les decisions sont enregistrees en temps reel dans data\enel.sqlite.
echo Pour arreter le serveur : Ctrl+C.
echo.
node src/reviewUi.js
pause
