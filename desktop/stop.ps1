$port = if ($env:PORT) { [int]$env:PORT } else { 3880 }
try {
    Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/v1/system/shutdown" -Method Post -TimeoutSec 3 | Out-Null
    Write-Output "OmniAgent server on port $port stopped gracefully."
} catch {
    Write-Output "OmniAgent server is not currently running on port $port."
}
