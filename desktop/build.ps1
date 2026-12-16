# Builds KIE Pilot with the C# compiler that comes with Windows (nothing to install).
#   powershell -ExecutionPolicy Bypass -File desktop\build.ps1                        -> public\KIE-Pilot.exe
#   powershell -ExecutionPolicy Bypass -File desktop\build.ps1 -Test -Out C:\x\t.exe  -> console test version
param([switch]$Test, [switch]$Trace, [string]$Out = "$PSScriptRoot\..\public\KIE-Pilot.exe")
$net = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
$a = @('/nologo', '/optimize+', '/codepage:65001', '/platform:anycpu', "/out:$Out", "/win32icon:$PSScriptRoot\..\public\favicon.ico",
  "/r:$net\WPF\UIAutomationClient.dll", "/r:$net\WPF\UIAutomationTypes.dll", "/r:$net\WPF\WindowsBase.dll", "/r:$net\WPF\System.Speech.dll",
  '/r:System.Web.Extensions.dll', '/r:Microsoft.CSharp.dll', '/r:System.Core.dll', '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll')
if ($Test) { $a += '/define:TEST', '/target:exe' } else { $a += '/target:winexe' }
if ($Trace) { $a += '/define:TRACE' }
& "$net\csc.exe" $a "$PSScriptRoot\KiePilot.cs"
exit $LASTEXITCODE
