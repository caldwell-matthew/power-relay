@echo off
rem Builds:
rem   "RDL Images.exe"  into paginated-reports\ in the working folder (POWERRELAY_FILES, default
rem                     powerbi_files next to this script), next to the reports it edits
rem   RdlPreview.exe    into lib\ (next to the ReportViewer DLLs it needs)
rem Restores lib\ from nuget.org first if it is missing. Uses the C# compiler that ships with
rem Windows (.NET Framework 4.x).
setlocal
set TOOLS=%~dp0
if "%POWERRELAY_FILES%"=="" set POWERRELAY_FILES=%TOOLS%powerbi_files
set OUT=%POWERRELAY_FILES%\paginated-reports
if not exist "%OUT%" mkdir "%OUT%"
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe

if not exist "%TOOLS%lib\Microsoft.ReportViewer.WinForms.dll" (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%TOOLS%scripts\preview\Restore-Lib.ps1"
  if errorlevel 1 goto failed
)

rem Tell "RDL Images.exe" where the unpack/pack scripts live.
> "%TOOLS%lib\BuildInfo.cs" echo static class BuildInfo { public const string ToolsDir = @"%TOOLS%scripts\images"; }

"%CSC%" /nologo /target:winexe /optimize+ ^
  /out:"%OUT%\RDL Images.exe" ^
  /reference:System.Windows.Forms.dll /reference:System.Drawing.dll ^
  "%TOOLS%scripts\images\RdlImagesApp.cs" "%TOOLS%lib\BuildInfo.cs"
if errorlevel 1 goto failed

"%CSC%" /nologo /target:exe /optimize+ /platform:x64 ^
  /out:"%TOOLS%lib\RdlPreview.exe" ^
  /reference:"%TOOLS%lib\Microsoft.ReportViewer.WinForms.dll" ^
  /reference:"%TOOLS%lib\Microsoft.ReportViewer.Common.dll" ^
  /reference:System.Data.dll /reference:System.Xml.Linq.dll /reference:System.Xml.dll ^
  "%TOOLS%scripts\preview\RdlPreview.cs"
if errorlevel 1 goto failed

echo Built "%OUT%\RDL Images.exe" and "%TOOLS%lib\RdlPreview.exe"
exit /b 0

:failed
echo Build failed.
pause
exit /b 1
