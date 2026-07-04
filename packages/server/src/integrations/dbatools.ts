import { execFile } from 'node:child_process';

/**
 * Optional dbatools (https://dbatools.io) enrichment for SQL Server.
 * Auto-detected; PulseDBA works identically without it (pure-SQL fallback).
 * Credentials are passed to the child PowerShell process via environment
 * variables — never on the command line, never logged.
 * Windows-only (PowerShell + dbatools module).
 */
let detected: boolean | null = null;

function runPs(script: string, env: Record<string, string> = {}, timeoutMs = 60_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, ...env }, timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
  });
}

export async function detectDbatools(): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  if (detected !== null) return detected;
  try {
    const out = await runPs(
      `if (Get-Module -ListAvailable -Name dbatools) { 'yes' } else { 'no' }`,
      {},
      30_000,
    );
    detected = out.trim().startsWith('yes');
  } catch {
    detected = false;
  }
  if (detected) console.log('[pulsedba] dbatools detected — MSSQL inventory enrichment enabled');
  return detected;
}

export interface DbatoolsDb {
  Name: string;
  SizeMB?: number;
  Status?: string;
  RecoveryModel?: string;
  Owner?: string;
  CreateDate?: string;
  CompatibilityLevel?: string;
  LastFullBackup?: string;
}

/** Rich database inventory via Get-DbaDatabase. Returns null on any failure. */
export async function dbatoolsInventory(
  host: string,
  port: number,
  username: string,
  password: string,
): Promise<DbatoolsDb[] | null> {
  if (!(await detectDbatools())) return null;
  const script = `
    $sec = ConvertTo-SecureString $env:PULSEDBA_DBA_PASS -AsPlainText -Force
    $cred = New-Object System.Management.Automation.PSCredential($env:PULSEDBA_DBA_USER, $sec)
    $inst = "$env:PULSEDBA_DBA_HOST,$env:PULSEDBA_DBA_PORT"
    Get-DbaDatabase -SqlInstance $inst -SqlCredential $cred -EnableException |
      Select-Object Name,
        @{n='SizeMB';e={[math]::Round($_.SizeMB,0)}},
        @{n='Status';e={"$($_.Status)"}},
        @{n='RecoveryModel';e={"$($_.RecoveryModel)"}},
        @{n='Owner';e={$_.Owner}},
        @{n='CreateDate';e={$_.CreateDate.ToString('yyyy-MM-dd')}},
        @{n='CompatibilityLevel';e={"$($_.CompatibilityLevel)"}},
        @{n='LastFullBackup';e={ if ($_.LastBackupDate -gt [datetime]::MinValue) { $_.LastBackupDate.ToString('o') } else { $null } }} |
      ConvertTo-Json -Depth 3 -AsArray`;
  try {
    const out = await runPs(script, {
      PULSEDBA_DBA_HOST: host,
      PULSEDBA_DBA_PORT: String(port),
      PULSEDBA_DBA_USER: username,
      PULSEDBA_DBA_PASS: password,
    });
    const parsed = JSON.parse(out.trim() || '[]') as DbatoolsDb[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null; // fall back to pure SQL
  }
}
