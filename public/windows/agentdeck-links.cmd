@echo off
rem Agent Deck : ouvre les liens des terminaux dans Firefox (protocole agentdeck-open:), pour l'utilisateur courant.
rem A activer cote serveur avec "windowsLinkHandler": true dans data/config.json.
rem Desinstaller : reg delete "HKCU\Software\Classes\agentdeck-open" /f  puis supprimer %LOCALAPPDATA%\AgentDeck
set "D=%LOCALAPPDATA%\AgentDeck"
if not exist "%D%" mkdir "%D%"
set "V=%D%\open-link.vbs"
> "%V%" echo ' Agent Deck : agentdeck-open:https://... -^> Firefox
>> "%V%" echo If WScript.Arguments.Count = 0 Then WScript.Quit
>> "%V%" echo u = WScript.Arguments(0)
>> "%V%" echo p = "agentdeck-open:"
>> "%V%" echo If LCase(Left(u, Len(p))) = p Then u = Mid(u, Len(p) + 1)
>> "%V%" echo If Not (LCase(Left(u, 7)) = "http://" Or LCase(Left(u, 8)) = "https://") Then WScript.Quit
>> "%V%" echo If InStr(u, Chr(34)) Then WScript.Quit
>> "%V%" echo Set sh = CreateObject("WScript.Shell")
>> "%V%" echo ff = "firefox.exe"
>> "%V%" echo On Error Resume Next
>> "%V%" echo ff = sh.RegRead("HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\firefox.exe\")
>> "%V%" echo ff = sh.RegRead("HKCU\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\firefox.exe\")
>> "%V%" echo On Error Goto 0
>> "%V%" echo sh.Run Chr(34) + ff + Chr(34) + " " + Chr(34) + u + Chr(34), 1, False
reg add "HKCU\Software\Classes\agentdeck-open" /ve /d "URL:Agent Deck link" /f >nul
reg add "HKCU\Software\Classes\agentdeck-open" /v "URL Protocol" /d "" /f >nul
reg add "HKCU\Software\Classes\agentdeck-open\shell\open\command" /ve /d "wscript.exe //B //Nologo \"%V%\" \"%%1\"" /f >nul
if errorlevel 1 (echo Echec de l'enregistrement du protocole.) else (echo OK : les liens Agent Deck s'ouvriront dans Firefox.)
pause
