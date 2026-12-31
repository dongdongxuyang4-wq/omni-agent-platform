$port = 3880
if ($env:PORT) {
    $parsedPort = 0
    if (-not [int]::TryParse($env:PORT, [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
        Write-Error "Invalid PORT environment variable: '$($env:PORT)'. Must be an integer between 1 and 65535."
        exit 1
    }
    $port = $parsedPort
}

$headers = @{}
if ($env:OMNI_API_KEY) {
    $headers['Authorization'] = "Bearer $($env:OMNI_API_KEY)"
}

try {
    Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/v1/system/shutdown" -Method Post -Headers $headers -TimeoutSec 3 -ErrorAction Stop | Out-Null
    Write-Output "OmniAgent server on port $port stopped gracefully."
} catch {
    $statusCode = $null
    if ($_.Exception.Response -and $_.Exception.Response.StatusCode) {
        $statusCode = [int]$_.Exception.Response.StatusCode
    }
    if ($statusCode -eq 401 -or $statusCode -eq 403) {
        Write-Error "OmniAgent server on port $port rejected shutdown request (HTTP $statusCode). Set OMNI_API_KEY with admin scope."
        exit 1
    }
    Write-Output "OmniAgent server is not currently running on port $port."
}
