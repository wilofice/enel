@echo off
setlocal
title ENEL - Test WhatsApp en terminal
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
echo ENEL - Test unique dans le terminal, sans interface web.
echo Apres saisie du numero et connexion, un message de test sera envoye automatiquement.
echo Si le resultat precedent est incertain, verifiez d'abord WhatsApp.
echo Ne partagez pas le QR qui pourrait s'afficher ici.
echo.
node src/sendOnce.js --auto-prompt
echo.
echo Programme termine. Le journal de diagnostic est enregistre localement.
pause
