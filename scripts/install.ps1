# Baton installer for Windows (PowerShell)
# Usage: irm https://raw.githubusercontent.com/mxgamecoder/baton/main/scripts/install.ps1 | iex
$ErrorActionPreference = 'Stop'

$version = '0.4.7'
$asset = "baton-$version-windows-x64.zip"
$url = "https://github.com/mxgamecoder/baton/releases/download/v$version/$asset"
$homeDir = Join-Path $env:USERPROFILE '.baton'
$runtime = Join-Path $homeDir "runtime\$version"
$binDir = Join-Path $homeDir 'bin'
$tmp = Join-Path $env:TEMP $asset

Write-Host "Downloading baton $version (windows-x64)..."
Invoke-WebRequest -Uri $url -OutFile $tmp -UseBasicParsing

New-Item -ItemType Directory -Force -Path $runtime, $binDir | Out-Null
Expand-Archive -Path $tmp -DestinationPath $runtime -Force
Remove-Item $tmp -Force

$package = Join-Path $runtime "baton-$version-windows-x64"
if (-not (Test-Path $package)) { $package = $runtime }
foreach ($name in @('baton.exe', 'opencode.exe')) {
  Copy-Item (Join-Path $package $name) (Join-Path $binDir $name) -Force
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath -notlike "*$binDir*") {
  [Environment]::SetEnvironmentVariable('Path', "$binDir;$userPath", 'User')
  $env:Path = "$binDir;$env:Path"
  Write-Host "Added $binDir to your user PATH (open a new terminal to pick it up)."
}

Write-Host ''
Write-Host 'Baton installed under Lumora. Next steps:'
Write-Host '  baton auth                          # add an AI provider'
Write-Host '  baton auth rawai lmr_YOUR_KEY       # Lumora Raw AI (built-in)'
Write-Host '  baton model rawai/rawai             # default for Alex & Nova'
Write-Host '  cd your-project; baton              # start Alex + Nova'
Write-Host '  baton link                          # local / HTTPS URL for phone access'
Write-Host ''
Write-Host 'GitHub: https://github.com/mxgamecoder/baton'
Write-Host 'Web:    https://baton.lumorapp.app'
