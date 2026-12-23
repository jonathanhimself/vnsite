# Prepara el sidecar Node para Tauri: descarga Node 22 LTS (Windows x64)
# y deja node.exe donde Tauri espera el externalBin:
#   windows/src-tauri/binaries/node-x86_64-pc-windows-msvc.exe
# vnsite necesita Node >= 22.5 por node:sqlite, y no se puede dar por
# hecho que el PC tenga Node instalado, así que viaja en el instalador.
#
# Uso (desde la raíz del repo o desde windows/):
#   powershell -ExecutionPolicy Bypass -File windows/scripts/prepare-sidecar.ps1
param(
    [string]$NodeVersion = "22.14.0"
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$binariesDir = Join-Path $repoRoot "windows\src-tauri\binaries"
$target = Join-Path $binariesDir "node-x86_64-pc-windows-msvc.exe"
New-Item -ItemType Directory -Force -Path $binariesDir | Out-Null

if (Test-Path $target) {
    Write-Host "Sidecar ya presente: $target"
    & $target --version
    exit 0
}

$zipName = "node-v$NodeVersion-win-x64.zip"
$url = "https://nodejs.org/dist/v$NodeVersion/$zipName"
$tmp = Join-Path $env:TEMP "vnsite-node-sidecar"
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$zipPath = Join-Path $tmp $zipName

Write-Host "Descargando $url"
Invoke-WebRequest -Uri $url -OutFile $zipPath
Expand-Archive -Path $zipPath -DestinationPath $tmp -Force

$nodeExe = Join-Path $tmp "node-v$NodeVersion-win-x64\node.exe"
Copy-Item $nodeExe $target -Force
Write-Host "Sidecar listo: $target"
& $target --version
