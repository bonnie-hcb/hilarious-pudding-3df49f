# Restore the latest Rental Compliance Inc. W-9 backup
# Run as the same Windows user who initialized the scheduled backup.
$ErrorActionPreference = 'Stop'
$DriveLabel = 'RCI-W9-BACKUP'
$Entropy = [Text.Encoding]::UTF8.GetBytes('RCI-W9-USB-Backup-v1')
Add-Type -AssemblyName System.Security

$volumes = @(Get-Volume -FileSystemLabel $DriveLabel -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter })
if ($volumes.Count -ne 1) { throw "Connect exactly one USB drive labeled $DriveLabel." }

$driveRoot = $volumes[0].DriveLetter + ':\'
$backupFile = Join-Path $driveRoot 'RCI-W9-LATEST.tar.gz.dpapi'
if (-not (Test-Path -LiteralPath $backupFile)) { throw 'The latest W-9 backup file was not found on the USB drive.' }

$protected = [IO.File]::ReadAllBytes($backupFile)
$archive = [Security.Cryptography.ProtectedData]::Unprotect(
  $protected, $Entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser
)

$restoreDir = Join-Path ([Environment]::GetFolderPath('MyDocuments')) ('RCI-W9-Restore-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
New-Item -ItemType Directory -Path $restoreDir -Force | Out-Null
$tempArchive = Join-Path $env:TEMP ('rci-w9-restore-' + [Guid]::NewGuid().ToString('N') + '.tar.gz')
try {
  [IO.File]::WriteAllBytes($tempArchive, $archive)
  $tar = Get-Command tar.exe -ErrorAction SilentlyContinue
  if (-not $tar) { throw 'Windows tar.exe was not found. Use a current Windows 10/11 computer to extract this backup.' }
  & $tar.Source -xzf $tempArchive -C $restoreDir
  if ($LASTEXITCODE -ne 0) { throw 'The backup archive could not be extracted.' }
  Write-Host "W-9 backup restored to: $restoreDir" -ForegroundColor Green
  Write-Host 'Keep this restored folder private. It contains sensitive taxpayer information.'
} finally {
  if (Test-Path -LiteralPath $tempArchive) { Remove-Item -LiteralPath $tempArchive -Force -ErrorAction SilentlyContinue }
}
