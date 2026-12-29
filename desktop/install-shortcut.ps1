$desktopDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $desktopDir
$vbsPath = Join-Path $desktopDir 'OmniAgent.vbs'
$icoPath = Join-Path $desktopDir 'omniagent.ico'
$userDesktop = [Environment]::GetFolderPath('Desktop')
$shortcutPath = Join-Path $userDesktop 'OmniAgent.lnk'

$wsh = New-Object -ComObject WScript.Shell
$shortcut = $wsh.CreateShortcut($shortcutPath)
$shortcut.TargetPath = "$env:WINDIR\System32\wscript.exe"
$shortcut.Arguments = "`"$vbsPath`""
$shortcut.WorkingDirectory = $rootDir
$shortcut.Description = 'OmniAgent Platform v2.0 — 统一多模型 AI Agent 桌面平台'
if (Test-Path $icoPath) {
    $shortcut.IconLocation = "$icoPath,0"
}
$shortcut.Save()

Write-Output "SHORTCUT_CREATED=$shortcutPath"
Write-Output "TARGET=$($shortcut.TargetPath)"
Write-Output "ARGS=$($shortcut.Arguments)"
Write-Output "ICON=$($shortcut.IconLocation)"
