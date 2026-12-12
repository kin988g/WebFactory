$ErrorActionPreference = 'Stop'
$credentialDir = Join-Path $env:LOCALAPPDATA 'WebFactory\credentials'
$injected = [System.Collections.Generic.List[string]]::new()

function Set-SearchCredential([string]$Name, [string]$Value) {
    if (![Environment]::GetEnvironmentVariable($Name, 'Process') -and $Value) {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
        $injected.Add($Name)
    }
}

function Import-SearchCredential([string]$FileName, [string]$EnvName) {
    if ([Environment]::GetEnvironmentVariable($EnvName, 'Process')) {
        return
    }

    $path = Join-Path $credentialDir "$FileName.dpapi"
    if (!(Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Missing $FileName in the local credential directory."
    }

    $text = [IO.File]::ReadAllText($path).Trim()
    try {
        $secret = ConvertTo-SecureString $text
        try {
            Set-SearchCredential $EnvName ([Net.NetworkCredential]::new('', $secret).Password)
        } finally {
            $secret.Dispose()
        }
    } catch {
        Set-SearchCredential $EnvName $text
    }
}

try {
    if ($args.Count -ne 1) {
        throw 'Usage: .\scripts\submit-search-engines.ps1 https://example.com'
    }

    Import-SearchCredential 'GOOGLE_OAUTH_CLIENT_ID' 'GOOGLE_OAUTH_CLIENT_ID'
    Import-SearchCredential 'GOOGLE_OAUTH_CLIENT_SECRET' 'GOOGLE_OAUTH_CLIENT_SECRET'
    Import-SearchCredential 'GOOGLE_OAUTH_REFRESH_TOKEN' 'GOOGLE_OAUTH_REFRESH_TOKEN'
    Import-SearchCredential 'BING_WEBMASTER_API_KEY' 'BING_WEBMASTER_API_KEY'
    Import-SearchCredential 'CLOUDFLARE_DNS_TOKEN' 'CLOUDFLARE_DNS_API_TOKEN'

    & node (Join-Path $PSScriptRoot 'submit-search-engines.mjs') $args[0]
    $result = $LASTEXITCODE
} finally {
    foreach ($name in $injected) {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
}

exit $result
