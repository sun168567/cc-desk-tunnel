param(
  [string]$VendorDirectory = (Join-Path $PSScriptRoot '../apps/desktop/vendor'),
  [switch]$IncludePowerShell
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'Run with PowerShell 7 (pwsh.exe).' }
if (-not [Environment]::Is64BitProcess) { throw 'The current Windows package supports x64 only.' }
$cache = Join-Path $PSScriptRoot '../.tools'
New-Item -ItemType Directory -Path $cache,$VendorDirectory -Force | Out-Null
function Get-VerifiedArchive([string]$Name, [string]$Url, [string]$Sha256) {
  $path = Join-Path $cache $Name
  if (-not (Test-Path -LiteralPath $path)) {
    Invoke-WebRequest -Uri $Url -OutFile $path
  }
  if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Sha256) {
    throw "Checksum mismatch for $Name"
  }
  return $path
}
$archive = Get-VerifiedArchive 'OpenSSH-Win64.zip' 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.0.0.0p2-Preview/OpenSSH-Win64.zip' '23f50f3458c4c5d0b12217c6a5ddfde0137210a30fa870e98b29827f7b43aba5'
$extract = Join-Path $cache 'openssh'
Expand-Archive -LiteralPath $archive -DestinationPath $extract -Force
$openssh = Join-Path $VendorDirectory 'openssh'
New-Item -ItemType Directory -Path $openssh -Force | Out-Null
Copy-Item -Path (Join-Path $extract 'OpenSSH-Win64/*') -Destination $openssh -Recurse -Force
if ($IncludePowerShell) {
  $pwshArchive = Get-VerifiedArchive 'PowerShell-7.6.6-win-x64.zip' 'https://github.com/PowerShell/PowerShell/releases/download/v7.6.6/PowerShell-7.6.6-win-x64.zip' '02fe458be20493fbdf43f61ea20610b811ee6c738ab1676c61b9cfcd1a33c860'
  $pwshDirectory = Join-Path $VendorDirectory 'pwsh'
  Expand-Archive -LiteralPath $pwshArchive -DestinationPath $pwshDirectory -Force
  & (Join-Path $pwshDirectory 'pwsh.exe') -NoLogo -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()'
  if ($LASTEXITCODE) { throw 'Bundled PowerShell verification failed.' }
}
# Microsoft eXecution Containers, which keep Claude's commands in a sandbox: only wxc-exec.exe and the license, out
# of the SDK package Microsoft publishes on npm.
$mxcArchive = Get-VerifiedArchive 'mxc-sdk-1.1.0.tgz' 'https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.1.0.tgz' '22806bcc1ff61768c47c8463905129cd479a96bcfcd54c9acf93f316e4b82e19'
$mxcExtract = Join-Path $cache 'mxc'
Remove-Item -LiteralPath $mxcExtract -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $mxcExtract -Force | Out-Null
# The system's tar, which another one first on the PATH would not be.
& (Join-Path $env:SystemRoot 'System32\tar.exe') -xzf $mxcArchive -C $mxcExtract package/bin/x64/wxc-exec.exe package/LICENSE.md
if ($LASTEXITCODE) { throw 'MXC extraction failed.' }
$mxc = Join-Path $VendorDirectory 'mxc'
New-Item -ItemType Directory -Path $mxc -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $mxcExtract 'package/bin/x64/wxc-exec.exe'), (Join-Path $mxcExtract 'package/LICENSE.md') -Destination $mxc -Force
if ((Get-FileHash -LiteralPath (Join-Path $mxc 'wxc-exec.exe') -Algorithm SHA256).Hash.ToLowerInvariant() -ne '6d466c6b0109bab4bcace6738e11f886d801ea977346db49707488fcbd3afc8a') {
  throw 'Checksum mismatch for wxc-exec.exe'
}
& (Join-Path $openssh 'sshd.exe') -V
if ($LASTEXITCODE) { throw 'OpenSSH verification failed.' }
Write-Output "Windows components ready. PowerShell $($PSVersionTable.PSVersion); no existing sshd service or registry configuration modified."
