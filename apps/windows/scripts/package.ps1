# Builds Keepbox's Windows installer: publishes the app (Release, self-contained) and
# compiles installer\Keepbox.iss with Inno Setup 6 into dist\Keepbox-Setup-<version>-<arch>.exe.
#
#   powershell -NoProfile -File scripts\package.ps1                 # x64, unsigned
#   powershell -NoProfile -File scripts\package.ps1 -Arch arm64
#   powershell -NoProfile -File scripts\package.ps1 -CertificateThumbprint <sha1>
#
# Signing is optional until a certificate is chosen (ADR-0043): with -CertificateThumbprint
# (a code-signing certificate in Cert:\CurrentUser\My) the app's exe and the installer are
# signed with SHA-256 and timestamped. Unsigned installers work, but Windows SmartScreen
# warns about an unknown publisher.
# Needs: the .NET 10 SDK, and Inno Setup 6 (winget install JRSoftware.InnoSetup --scope user).
param(
    [ValidateSet('x64', 'arm64')] [string]$Arch = 'x64',
    [string]$CertificateThumbprint,
    [string]$TimestampUrl = 'http://timestamp.digicert.com'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$project = Join-Path $root 'src\Keepbox.Windows\Keepbox.Windows.csproj'
$version = ([xml](Get-Content $project)).Project.PropertyGroup.Version | Where-Object { $_ } | Select-Object -First 1
$publish = Join-Path $root "obj\publish\$Arch"
$dist = Join-Path $root 'dist'

$dotnet = (Get-Command dotnet -ErrorAction SilentlyContinue).Source
if (-not $dotnet) { $dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe' }
$iscc = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
    (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) { throw 'Inno Setup 6 is not installed: winget install JRSoftware.InnoSetup --scope user' }

function Find-SignTool {
    $kit = Get-ChildItem (Join-Path $env:USERPROFILE '.nuget\packages\microsoft.windows.sdk.buildtools') -Recurse -Filter signtool.exe -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -match '\\x64\\' } | Sort-Object FullName -Descending | Select-Object -First 1
    if (-not $kit) { throw 'signtool.exe not found (restore the app once: it comes with Microsoft.Windows.SDK.BuildTools)' }
    $kit.FullName
}

function Invoke-Sign([string]$file) {
    if (-not $CertificateThumbprint) { return }
    & $script:signtool sign /sha1 $CertificateThumbprint /fd SHA256 /tr $TimestampUrl /td SHA256 /d 'Keepbox' $file
    if ($LASTEXITCODE -ne 0) { throw "Signing $file failed" }
}

Write-Host "Keepbox $version for $Arch"
if ($CertificateThumbprint) { $script:signtool = Find-SignTool }

Remove-Item -Recurse -Force $publish -ErrorAction SilentlyContinue
& $dotnet publish $project -c Release -r "win-$Arch" --self-contained true -p:Platform=$Arch -p:PlatformTarget=$Arch -o $publish -v q
if ($LASTEXITCODE -ne 0) { throw 'dotnet publish failed' }
Invoke-Sign (Join-Path $publish 'Keepbox.exe')

New-Item -ItemType Directory -Force $dist | Out-Null
& $iscc /Q "/DAppVersion=$version" "/DArch=$Arch" "/DSourceDir=$publish" (Join-Path $root 'installer\Keepbox.iss')
if ($LASTEXITCODE -ne 0) { throw 'Inno Setup failed' }
$setup = Join-Path $dist "Keepbox-Setup-$version-$Arch.exe"
Invoke-Sign $setup

$size = (Get-Item $setup).Length / 1MB
Write-Host ("{0} ({1:N0} MB){2}" -f $setup, $size, $(if ($CertificateThumbprint) { ', signed' } else { ', unsigned' }))
