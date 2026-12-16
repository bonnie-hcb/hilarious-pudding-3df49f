# Rental Compliance Inc. — W-9 USB backup

This is the Windows-side companion for the private Supabase W-9 bucket.

## What the backup contains

- Every W-9 PDF in the private `inspector-w9` Supabase bucket.
- A `manifest.json` containing submission IDs, inspector IDs, submission/review dates, status, and administrator notes.
- Both current and historical submissions, including rejected and superseded forms.

The export endpoint fails the whole backup if any document cannot be retrieved. It never produces a partial archive.

## Security and replacement behavior

- The export endpoint requires a separate `W9_BACKUP_TOKEN` and uses the Render server's Supabase service-role key. Neither key is placed in the public website or the USB scripts.
- Transfer is over HTTPS.
- The Windows script encrypts the archive using Windows DPAPI for the Windows account that initialized the task.
- It checks the server SHA-256, verifies the encrypted USB copy can be decrypted to the same SHA-256, and only then replaces the prior USB archive.
- If the download, integrity check, encryption, or USB verification fails, the previous backup is retained.
- The task writes only one current archive to the USB after a successful run.

**DPAPI limitation:** this archive can be decrypted only by the same Windows user profile on the same computer. It is suitable for recovery from a Supabase outage while that Windows profile remains available. For recovery after loss of the computer or Windows profile, a separately managed recovery method (such as BitLocker To Go with a separately stored recovery key) must also be configured.

## One-time setup (not yet activated)

1. Apply `supabase/migrations/20261216190000_inspector_w9_secure_intake.sql` in a controlled Supabase environment and run `tests/w9_security_test.sql`. Do not enable the export endpoint before the private bucket and table exist.
2. Merge and deploy the Render API changes to `rental-compliance-payment-api` only after review.
3. Run `Initialize-W9Backup.ps1` in Windows PowerShell. Copy the generated token into the Render service environment as `W9_BACKUP_TOKEN`. Do not paste the token into ChatGPT or commit it to a file.
4. Label the USB drive exactly `RCI-W9-BACKUP`.
5. Run `Initialize-W9Backup.ps1 -InstallTask`. It creates a daily 11:30 PM task and asks for the Windows account password locally. Change the trigger time if the business closing time differs.
6. Test a manual run before relying on the scheduled task:
   `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\Backup-W9ToUsb.ps1`
7. To restore, run `Restore-W9Backup.ps1` as the same Windows user. It extracts the archive to a private folder under Documents.

The live Render service, live Supabase project, and live IONOS portal are not changed by these source files alone.
