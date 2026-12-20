<#
Downloads the Depth Parallax model (depth_model.onnx, about 95 MB) for Graffiti.

The model is not inside the installer, so the installer stays small. It is
served by the Graffiti website in parts (the host limits single files to
25 MB), listed in a manifest. Each part is checked against the manifest, and
the joined file against the SHA-256 written below, so a damaged or altered
download is never used. Parts already on disk are kept, so an interrupted
download resumes.

Run by the installer after it copies Graffiti, and by the app when the model
is missing. Exit code 0 = the model is in place; 1 = it could not be fetched.
#>
param(
    [Parameter(Mandatory = $true)][string]$Dest,
    [string]$BaseUrl = 'https://app.graffiti-wall.workers.dev/depth/'
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # the progress bar slows downloads down a lot in PowerShell 5
$ExpectedSha256 = 'AFB6A5C28F3B6BF1618C6E43F02073EF9DFDC70E937502D51603E57B0A1DF10C'
$ExpectedSize = 99060839

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToUpperInvariant()
}

function Test-Model([string]$Path) {
    (Test-Path -LiteralPath $Path -PathType Leaf) -and
        ((Get-Item -LiteralPath $Path).Length -eq $ExpectedSize) -and
        ((Get-Sha256 $Path) -eq $ExpectedSha256)
}

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    $Dest = [IO.Path]::GetFullPath($Dest)
    if (Test-Model $Dest) {
        Write-Output 'Depth model already installed.'
        exit 0
    }
    if (-not $BaseUrl.EndsWith('/')) { $BaseUrl += '/' }
    $dir = Split-Path -Parent $Dest
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $work = "$Dest.download"
    New-Item -ItemType Directory -Force -Path $work | Out-Null

    $manifest = Invoke-RestMethod -UseBasicParsing -Uri ($BaseUrl + 'manifest.json') -TimeoutSec 60
    if ($manifest.sha256.ToUpperInvariant() -ne $ExpectedSha256 -or [int64]$manifest.size -ne $ExpectedSize) {
        throw 'The server offers a different model than this version of Graffiti expects.'
    }
    $parts = @($manifest.parts)
    if ($parts.Count -lt 1 -or $parts.Count -gt 64) { throw 'The model manifest is invalid.' }

    $i = 0
    foreach ($part in $parts) {
        $i++
        $name = [string]$part.name
        # Part names come from the server: allow only the expected pattern.
        if ($name -notmatch '^depth_model\.onnx\.part\d{3}$') { throw "Unexpected part name: $name" }
        $hash = ([string]$part.sha256).ToUpperInvariant()
        $file = Join-Path $work $name
        if ((Test-Path -LiteralPath $file) -and (Get-Sha256 $file) -eq $hash) {
            Write-Output "Part $i of $($parts.Count) already downloaded."
            continue
        }
        $ok = $false
        for ($try = 1; $try -le 3 -and -not $ok; $try++) {
            try {
                Invoke-WebRequest -UseBasicParsing -Uri ($BaseUrl + $name) -OutFile $file -TimeoutSec 300
                $ok = (Get-Sha256 $file) -eq $hash
            } catch {
                Start-Sleep -Seconds (2 * $try)
            }
        }
        if (-not $ok) { throw "Part $i of $($parts.Count) could not be downloaded." }
        Write-Output "Downloaded part $i of $($parts.Count)."
    }

    # Join the parts, check the result, then move it into place.
    $tmp = "$Dest.tmp"
    $out = [IO.File]::Create($tmp)
    try {
        foreach ($part in $parts) {
            $in = [IO.File]::OpenRead((Join-Path $work ([string]$part.name)))
            try { $in.CopyTo($out) } finally { $in.Dispose() }
        }
    } finally {
        $out.Dispose()
    }
    if (-not (Test-Model $tmp)) {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
        throw 'The downloaded model failed its integrity check.'
    }
    Move-Item -LiteralPath $tmp -Destination $Dest -Force
    Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
    Write-Output 'Depth model installed.'
    exit 0
} catch {
    Write-Output "Depth model download failed: $($_.Exception.Message)"
    exit 1
}
