param([string]$Marker)
$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class WindowDpi {
 [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
 [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
}
'@
$null=[WindowDpi]::SetThreadDpiAwarenessContext([IntPtr](-4))
$target=Get-Process -Name chrome | Where-Object {$_.MainWindowTitle -like "*$Marker*"} | Select-Object -First 1
if (!$target) {throw 'missing foreground browser window'}
[WindowDpi]::GetDpiForWindow($target.MainWindowHandle)
