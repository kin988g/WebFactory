$ErrorActionPreference = 'Stop'
$localSettings = Join-Path (Split-Path -Parent $PSScriptRoot) '.webfactory'
$credentialDir = Join-Path $env:USERPROFILE 'AppData/Local/WebFactory/credentials'
$injected = [System.Collections.Generic.List[string]]::new()

function Set-OnboardingValue([string]$Name, [string]$Value) {
    if (![Environment]::GetEnvironmentVariable($Name, 'Process') -and $Value) {
        [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
        $injected.Add($Name)
    }
}

function Import-WindowsProxy {
    if (!$env:HTTPS_PROXY) {
        $systemProxy = [System.Net.WebRequest]::GetSystemWebProxy()
        $hosts = 'api.godaddy.com', 'api.cloudflare.com', 'api.github.com', 'cloudflare-dns.com'
        $routes = foreach ($hostname in $hosts) {
            $target = [uri]"https://$hostname/"
            $proxy = $systemProxy.GetProxy($target)
            [pscustomobject]@{
                Hostname = $hostname
                Proxy = if ($proxy -and $proxy -ne $target) { $proxy.AbsoluteUri }
            }
        }
        $proxyUrls = @($routes.Proxy | Where-Object { $_ } | Sort-Object -Unique)
        if ($proxyUrls.Count -eq 1 -and $proxyUrls[0] -match '^https?://') {
            Set-OnboardingValue 'HTTPS_PROXY' $proxyUrls[0]
            Set-OnboardingValue 'NO_PROXY' (($routes | Where-Object { !$_.Proxy }).Hostname -join ',')
        }
    }
    if ($env:HTTPS_PROXY -or $env:HTTP_PROXY) {
        Set-OnboardingValue 'NODE_USE_ENV_PROXY' '1'
    }
}

try {
    Import-WindowsProxy

    $accountConfig = Join-Path $localSettings 'cloudflare-account.json'
    if (!$env:CLOUDFLARE_ACCOUNT_ID -and (Test-Path -LiteralPath $accountConfig -PathType Leaf)) {
        $account = Get-Content -Raw -LiteralPath $accountConfig | ConvertFrom-Json
        Set-OnboardingValue 'CLOUDFLARE_ACCOUNT_ID' $account.accountId
    }

    $appConfig = Join-Path $localSettings 'github-app.json'
    if (Test-Path -LiteralPath $appConfig -PathType Leaf) {
        Set-OnboardingValue 'WEBFACTORY_GITHUB_APP_CONFIG' $appConfig
    }

    foreach ($name in 'CLOUDFLARE_DNS_TOKEN', 'CLOUDFLARE_PROVISIONING_TOKEN', 'GODADDY_PAT') {
        $path = Join-Path $credentialDir "$name.dpapi"
        if ([Environment]::GetEnvironmentVariable($name, 'Process') -or !(Test-Path -LiteralPath $path -PathType Leaf)) {
            continue
        }
        try {
            $secret = ConvertTo-SecureString ([IO.File]::ReadAllText($path).Trim())
            try {
                Set-OnboardingValue $name ([System.Net.NetworkCredential]::new('', $secret).Password)
            } finally {
                $secret.Dispose()
            }
        } catch {
            throw "Could not unlock $name. Run using the Windows account that saved this credential."
        }
    }

    & node (Join-Path $PSScriptRoot 'site-onboarding.mjs') @args
    $result = $LASTEXITCODE
} finally {
    foreach ($name in $injected) {
        [Environment]::SetEnvironmentVariable($name, $null, 'Process')
    }
}
exit $result
