param(
    [string]$RepoName = 'omni-agent-platform',
    [switch]$Public
)

$ErrorActionPreference = 'Stop'
$desktopDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$rootDir = Split-Path -Parent $desktopDir
Set-Location $rootDir

# Prefer already-installed user-level portable Git & GitHub CLI (no admin required)
$portableGitBin = "$env:LOCALAPPDATA\Programs\git-portable\cmd"
$portableGhBin  = "$env:LOCALAPPDATA\Programs\gh-portable\bin"
if (Test-Path $portableGitBin) { $env:Path = "$portableGitBin;$env:Path" }
if (Test-Path $portableGhBin)  { $env:Path = "$portableGhBin;$env:Path" }

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Host 'Git not found. Installing Git via winget...' -ForegroundColor Yellow
    winget install --id Git.Git -e --source winget --accept-source-agreements --accept-package-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
}

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
    Write-Host 'GitHub CLI (gh) not found. Installing via winget...' -ForegroundColor Yellow
    winget install --id GitHub.cli -e --source winget --accept-source-agreements --accept-package-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
}

if (-not (Test-Path (Join-Path $rootDir '.git'))) {
    git init -b main
}

# Verify .gitignore excludes secrets & local data before staging
git add .
git status --short

$hasCommit = $false
try { git rev-parse HEAD *> $null; $hasCommit = $true } catch {}
if (-not $hasCommit) {
    git commit -m 'feat: OmniAgent Platform v5.0 (multi-model hub, CLI bridge, workflows, AI-chan UI)'
} else {
    $dirty = git status --porcelain
    if ($dirty) {
        git commit -m 'chore: update OmniAgent Platform v5.0'
    }
}

$authOk = $false
try { gh auth status *> $null; $authOk = $true } catch {}
if (-not $authOk) {
    Write-Host 'Please complete GitHub login in your browser:' -ForegroundColor Cyan
    gh auth login --web
}

$visibility = if ($Public) { '--public' } else { '--private' }
gh repo create $RepoName $visibility --source . --remote origin --push
Write-Host "Successfully published to GitHub repository '$RepoName'!" -ForegroundColor Green
