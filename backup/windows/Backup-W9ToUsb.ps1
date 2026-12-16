# Rental Compliance Inc. — nightly encrypted W-9 USB backup
# Run by Windows Task Scheduler as the same Windows user who initialized the backup.
$ErrorActionPreference = 'Stop'
$ApiUrl = 'https://rental-compliance-payment-api.onrender.com/api/admin/w9-backup'
$DriveLabel = 'RCI-W9-BACKUP'
$ConfigDir = Join-Path $env:LOCALAPPDATA 'RentalCompliance\W9Backup'
$TokenFile = Join-Path $ConfigDir 'backup-token.dpapi'
$Entropy = [Text.Encoding]::UTF8.GetBytes('RCI-W9-USB-Backup-v1')

function Get-Sha256Hex([byte[]] $Bytes) {
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Get-BackupToken {
  if (-not (Test-Path -LiteralPath $TokenFile)) { throw 'Backup token is not initialized on this Windows account.' }
  $protected = [IO.File]::ReadAllBytes($TokenFile)
  $plain = [Security.Cryptography.ProtectedData]::Unprotect(
    $protected, $Entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  return [Text.Encoding]::UTF8.GetString($plain)
}

$tempLocal = Join-Path $env:TEMP ('rci-w9-' + [Guid]::NewGuid().ToString('N') + '.tar.gz')
$tempUsb = $null
$oldUsb = $null
$client = $null
try {
  $volumes = @(Get-Volume -FileSystemLabel $DriveLabel -ErrorAction SilentlyContinue | Where-Object { $_.DriveLetter })
  if ($volumes.Count -ne 1) {
    throw "Insert exactly one USB drive labeled $DriveLabel. No previous backup was changed."
  }
  $driveRoot = $volumes[0].DriveLetter + ':\'
  if (-not (Test-Path -LiteralPath $driveRoot)) { throw 'The labeled USB drive is not accessible.' }

  $token = Get-BackupToken
  Add-Type -AssemblyName System.Net.Http
  Add-Type -AssemblyName System.Security
  $client = New-Object System.Net.Http.HttpClient
  $client.Timeout = [TimeSpan]::FromMinutes(10)
  $client.DefaultRequestHeaders.Authorization =
    New-Object System.Net.Http.Headers.AuthenticationHeaderValue('Bearer', $token)

  $response = $client.GetAsync($ApiUrl, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
  if (-not $response.IsSuccessStatusCode) {
    throw "Backup server returned HTTP $([int]$response.StatusCode). The previous USB backup was kept."
  }
  $expectedHash = $response.Headers.GetValues('x-rci-backup-sha256') | Select-Object -First 1
  if (-not $expectedHash -or $expectedHash -notmatch '^[a-f0-9]{64}$') {
    throw 'Backup response did not include a valid integrity hash. Previous backup was kept.'
  }
  $archive = $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult()
  $actualHash = Get-Sha256Hex $archive
  if ($actualHash -ne $expectedHash) { throw 'Downloaded backup failed its SHA-256 check. Previous backup was kept.' }
  [IO.File]::WriteAllBytes($tempLocal, $archive)

  # Encrypt the complete archive with Windows DPAPI for this Windows user.
  $protectedArchive = [Security.Cryptography.ProtectedData]::Protect(
    $archive, $Entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  $tempUsb = Join-Path $driveRoot 'RCI-W9-LATEST.new'
  $finalUsb = Join-Path $driveRoot 'RCI-W9-LATEST.tar.gz.dpapi'
  $oldUsb = Join-Path $driveRoot 'RCI-W9-PREVIOUS.tar.gz.dpapi'
  [IO.File]::WriteAllBytes($tempUsb, $protectedArchive)

  # Verify the encrypted file after writing it to the USB before replacing the prior copy.
  $readBack = [IO.File]::ReadAllBytes($tempUsb)
  $verifiedArchive = [Security.Cryptography.ProtectedData]::Unprotect(
    $readBack, $Entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  if ((Get-Sha256Hex $verifiedArchive) -ne $expectedHash) {
    throw 'USB verification failed. The previous backup was kept.'
  }

  if (Test-Path -LiteralPath $oldUsb) { Remove-Item -LiteralPath $oldUsb -Force }
  if (Test-Path -LiteralPath $finalUsb) { Move-Item -LiteralPath $finalUsb -Destination $oldUsb -Force }
  try {
    Move-Item -LiteralPath $tempUsb -Destination $finalUsb -Force
  } catch {
    if ((Test-Path -LiteralPath $oldUsb) -and -not (Test-Path -LiteralPath $finalUsb)) {
      Move-Item -LiteralPath $oldUsb -Destination $finalUsb -Force
    }
    throw
  }
  if (Test-Path -LiteralPath $oldUsb) { Remove-Item -LiteralPath $oldUsb -Force }

  $count = $response.Headers.GetValues('x-rci-backup-count') | Select-Object -First 1
  $status = 'Successful backup: ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz') +
    [Environment]::NewLine + 'Documents: ' + $count +
    [Environment]::NewLine + 'SHA256: ' + $expectedHash
  [IO.File]::WriteAllText((Join-Path $driveRoot 'RCI-W9-BACKUP-STATUS.txt'), $status, [Text.Encoding]::UTF8)
  Write-Output $status
} catch {
  Write-Error $_
  exit 1
} finally {
  if ($client) { $client.Dispose() }
  if ($tempLocal -and (Test-Path -LiteralPath $tempLocal)) { Remove-Item -LiteralPath $tempLocal -Force -ErrorAction SilentlyContinue }
  if ($tempUsb -and (Test-Path -LiteralPath $tempUsb)) { Remove-Item -LiteralPath $tempUsb -Force -ErrorAction SilentlyContinue }
}
