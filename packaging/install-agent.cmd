@echo off
rem UEM agent installer shim. ASCII only, no BOM: cmd.exe mis-parses a UTF-8 BOM
rem and Windows PowerShell decodes a BOM-less file as ANSI.
rem
rem GPO startup items get this as the command line with the real parameters appended,
rem so the quoting here is fixed once instead of at every call site:
rem
rem   \\domain\sysvol\domain\scripts\uem\install-agent.cmd ^
rem     -ServerUrl https://uem.example.com -EnrollToken abc123 -Mode script
rem
rem Exit code is passed through unchanged, which is what lets a GPO startup item or
rem SCCM report a real failure instead of silently succeeding.

setlocal

set "PS1=%~dp0install-agent.ps1"
if not exist "%PS1%" (
    echo ERROR: install-agent.ps1 not found next to this shim at "%PS1%"
    exit 9009
)

rem -NoProfile: a GPO startup item runs under SYSTEM with no profile, but this also
rem   keeps a user profile from injecting modules that redefine Write-Step.
rem -ExecutionPolicy Bypass: AllSigned or RemoteSigned blocks an unsigned script
rem   copied down through SYSVOL. The script is not signed, so this is required.
rem -File: passes %* through as separate argv entries, which is what lets PowerShell
rem   bind -ServerUrl / -EnrollToken as real named parameters. Using -Command with
rem   raw text would force every value to be re-quoted by the caller.

powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%PS1%" %*
set "RC=%ERRORLEVEL%"

if not "%RC%"=="0" (
    echo UEM agent installer finished with exit code %RC%.
    echo See %%ProgramData%%\UEM\logs\install-agent.log
)

endlocal & exit /b %RC%
