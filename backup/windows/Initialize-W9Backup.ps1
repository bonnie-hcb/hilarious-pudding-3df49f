# One-time setup for Rental Compliance Inc. nightly W-9 USB backups.
# Run in Windows PowerShell as the Windows account that will own the scheduled task.
param(
  [switch]$InstallTask
)
$ErrorActionPreference = 'Stop'
$ConfigDir = Join-Path $env:LOCALAPPDATA 'RentalCompliance\W9Backup'
$TokenFile = Join-Path $ConfigDir 'backup-token.dpapi'
$Entropy = [Text.Encoding]::UTF8.GetBytes('RCI-W9-USB-Backup-v1')
$TaskName = 'Rental Compliance - Nightly W-9 USB Backup'
$BackupScript = Join-Path $PSScriptRoot 'Backup-W9ToUsb.ps1'

Add-Type -AssemblyName System.Security
New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null

if (-not $InstallTask) {
  $random = New-Object byte[] 48
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($random) } finally { $rng.Dispose() }
  $token = [Convert]::ToBase64String($random).TrimEnd('=').Replace('+','-').Replace('/','_')
  $protected = [Security.Cryptography.ProtectedData]::Protect(
    [Text.Encoding]::UTF8.GetBytes($token),
    $Entropy,
    [Security.Cryptography.DataProtectionScope]::CurrentUser
  )
  [IO.File]::WriteAllBytes($TokenFile, $protected)

  Write-Host ''
  Write-Host 'Your unique W-9 backup token is:' -ForegroundColor Green
  Write-Host $token -ForegroundColor Yellow
  Write-Host ''
  Write-Host 'Copy this value into Render > rental-compliance-payment-api > Environment as W9_BACKUP_TOKEN.'
  Write-Host 'Do not email it, paste it into chat, or put it in a script.'
  Write-Host 'The token is saved locally in encrypted form for this Windows user.'
  Write-Host ''
  Write-Host 'After saving W9_BACKUP_TOKEN in Render, run this script again with -InstallTask.'
  exit 0
}

if (-not (Test-Path -LiteralPath $TokenFile)) {
  throw 'No local backup token exists. Run this script once without -InstallTask first.'
}
if (-not (Test-Path -LiteralPath $BackupScript)) {
  throw 'Backup-W9ToUsb.ps1 must be in the same folder as this setup script.'
}

$who = (whoami).Trim()
$credential = Get-Credential -UserName $who -Message 'Enter your Windows account password so the nightly task can run when you are signed out.'
$password = $credential.GetNetworkCredential().Password

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ('-NoProfile -ExecutionPolicy Bypass -File "' + $BackupScript + '"')
$trigger = New-ScheduledTaskTrigger -Daily -At '11:30PM'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 1)
$principal = New-ScheduledTaskPrincipal -UserId $who -LogonType Password -RunLevel Limited

Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -User $who -Password $password -Force | Out-Null

Write-Host ''
Write-Host 'Scheduled task created for 11:30 PM every night.' -ForegroundColor Green
Write-Host 'The USB drive must be connected and labeled RCI-W9-BACKUP.'
Write-Host 'The task runs under this Windows account and uses DPAPI encryption.'
Write-Host 'The old USB backup is retained unless the new download and USB copy both pass verification.'
