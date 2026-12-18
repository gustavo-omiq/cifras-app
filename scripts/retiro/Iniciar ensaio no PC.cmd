@echo off
rem Cifras - ensaio pelo PC da rede (modo retiro). Dois cliques para abrir o servidor.
rem Portas diferentes (opcional): "Iniciar ensaio no PC.cmd" --http 8080 --https 8443
chcp 65001 >nul
cls
title Cifras - ensaio pelo PC
setlocal
set "NODE=%ProgramFiles%\nodejs\node.exe"
if not exist "%NODE%" for %%N in (node.exe) do set "NODE=%%~$PATH:N"
if not defined NODE goto semnode
if not exist "%NODE%" goto semnode
"%NODE%" "%~dp0servidor.js" %*
echo.
echo  O servidor do ensaio PAROU. Se apareceu um erro acima, leia a mensagem.
echo  Aperte uma tecla para fechar esta janela.
pause >nul
exit /b 0

:semnode
echo.
echo  Não achei o Node.js neste PC.
echo.
echo  Instale a versão LTS em https://nodejs.org - precisa de internet só para instalar,
echo  uma vez - e depois dê dois cliques neste arquivo de novo.
echo.
echo  Aperte uma tecla para fechar esta janela.
pause >nul
exit /b 1
