@echo off
setlocal
title ENEL - Test WhatsApp Business
cd /d "C:\Users\gener\sources\enel"
if errorlevel 1 (
  echo Impossible de trouver le dossier ENEL.
  pause
  exit /b 1
)
where npm.cmd >nul 2>nul
if errorlevel 1 (
  echo Node.js et npm sont introuvables.
  pause
  exit /b 1
)
echo.
echo ENEL - Test d'envoi WhatsApp Business
echo Laissez cette fenetre ouverte pendant le test.
echo Scannez le QR depuis WhatsApp Business : Appareils connectes.
echo Si le navigateur ne s'ouvre pas, copiez l'adresse privee affichee ici.
echo Ne partagez pas cette adresse. Pour arreter : Ctrl+C.
echo.
call npm.cmd run send-test:ui
echo.
echo Le programme est termine. Consultez le message ci-dessus.
pause
