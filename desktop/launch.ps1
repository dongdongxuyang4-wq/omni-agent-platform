$ErrorActionPreference = 'Stop'
$desktopDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $desktopDir

$port = 3880
if ($env:PORT) {
    $parsedPort = 0
    if (-not [int]::TryParse($env:PORT, [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show("Invalid PORT environment variable: '$($env:PORT)'. Must be an integer between 1 and 65535.", 'OmniAgent', 'OK', 'Error') | Out-Null
        exit 1
    }
    $port = $parsedPort
}

$url = "http://127.0.0.1:$port"
$healthUrl = "$url/api/v1/health"
$dataDir = Join-Path $rootDir 'data'
$logOut = Join-Path $dataDir 'server.out.log'
$logErr = Join-Path $dataDir 'server.err.log'
$profileDir = Join-Path $dataDir 'window-profile'

function Test-ServerReady {
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2 -ErrorAction Stop
        return ($resp -and $resp.ok -eq $true)
    } catch {
        return $false
    }
}

if (-not (Test-ServerReady)) {
    New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show('Node.js not found in PATH. Please install Node.js 22.5+.', 'OmniAgent', 'OK', 'Error') | Out-Null
        exit 1
    }
    $serverScript = Join-Path $rootDir 'src\server.mjs'
    Start-Process -FilePath $nodeCmd.Source -ArgumentList "`"$serverScript`"" -WorkingDirectory $rootDir -WindowStyle Hidden -RedirectStandardOutput $logOut -RedirectStandardError $logErr

    $ready = $false
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 300
        if (Test-ServerReady) {
            $ready = $true
            break
        }
    }
    if (-not $ready) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show("OmniAgent backend failed to start on $url.`nCheck log: $logErr", 'OmniAgent', 'OK', 'Error') | Out-Null
        exit 1
    }
}

# Launch as a dedicated standalone desktop window (no browser tabs or address bar)
$candidates = @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe"
)
$browser = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($browser) {
    New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
    $browserArgs = @(
        "--app=$url",
        "--user-data-dir=`"$profileDir`"",
        "--window-size=1440,920",
        "--disable-features=TranslateUI",
        "--no-first-run",
        "--no-default-browser-check"
    )
    Start-Process -FilePath $browser -ArgumentList ($browserArgs -join ' ')
} else {
    Start-Process $url
}
