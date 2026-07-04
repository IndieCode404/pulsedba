import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';
import { MASTER_KEY_PATH } from '../config.js';

/**
 * Credential vault: AES-256-GCM with a machine-local master key.
 * Comparable to DBeaver's local credentials store — secrets are encrypted at
 * rest and the key never leaves this machine. The key file is created with
 * owner-only permissions (chmod 600 / icacls on Windows, best effort).
 */
let cachedKey: Buffer | null = null;

function loadMasterKey(): Buffer {
  if (cachedKey) return cachedKey;
  if (!existsSync(MASTER_KEY_PATH)) {
    mkdirSync(dirname(MASTER_KEY_PATH), { recursive: true });
    const key = randomBytes(32);
    writeFileSync(MASTER_KEY_PATH, key.toString('hex'), { mode: 0o600 });
    restrictWindowsAcl(MASTER_KEY_PATH);
  }
  cachedKey = Buffer.from(readFileSync(MASTER_KEY_PATH, 'utf8').trim(), 'hex');
  if (cachedKey.length !== 32) throw new Error('master.key is corrupt (expected 32 bytes hex)');
  return cachedKey;
}

function restrictWindowsAcl(path: string): void {
  if (process.platform !== 'win32') return;
  const user = process.env.USERNAME;
  if (!user) return;
  try {
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore' });
  } catch {
    // best effort — file still lives under the user profile
  }
}

/** Encrypt a JSON-serializable secret. Format: base64(iv).base64(tag).base64(ciphertext) */
export function encryptSecret(secret: unknown): string {
  const key = loadMasterKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(secret), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${enc.toString('base64')}`;
}

export function decryptSecret<T = Record<string, string>>(payload: string): T {
  const key = loadMasterKey();
  const [ivB64, tagB64, dataB64] = payload.split('.');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('invalid secret payload');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(dec.toString('utf8')) as T;
}

/** Test hook: reset the cached key (used with PULSEDBA_HOME pointed at a temp dir). */
export function resetVaultCache(): void {
  cachedKey = null;
}
