@echo off
setlocal EnableExtensions

title Outlook Calendar MCP Server
set "CONFIG=%~dp0outlook-calendar.json"

if not exist "%CONFIG%" (
  echo Outlook calendar config not found:
  echo   %CONFIG%
  echo.
  echo Copy outlook-calendar.json.example to outlook-calendar.json and edit it
  echo with your EWS URL, credentials or access token, and email address.
  echo.
  pause
  exit /b 1
)

echo.
echo Outlook Calendar MCP endpoint:
echo   http://127.0.0.1:8768/mcp
echo.
echo Config:
echo   %CONFIG%
echo.
echo Keep this window open while Chat AI uses the calendar.
echo Press Ctrl+C to stop.
echo.

"%~dp0outlook-calendar-mcp.exe" --http --config "%CONFIG%"

endlocal
