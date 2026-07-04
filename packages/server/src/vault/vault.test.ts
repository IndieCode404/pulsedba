import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Point the vault at a temp home BEFORE importing modules that read config.
process.env.PULSEDBA_HOME = mkdtempSync(join(tmpdir(), 'pulsedba-test-'));

const { encryptSecret, decryptSecret } = await import('./index.js');

describe('credential vault (AES-256-GCM)', () => {
  it('round-trips secrets', () => {
    const secret = { username: 'dba', password: 'p@ss w0rd "quoted" é' };
    const enc = encryptSecret(secret);
    expect(enc).not.toContain('p@ss');
    expect(decryptSecret(enc)).toEqual(secret);
  });

  it('produces different ciphertext each time (unique IV)', () => {
    const a = encryptSecret({ x: 1 });
    const b = encryptSecret({ x: 1 });
    expect(a).not.toEqual(b);
    expect(decryptSecret(a)).toEqual(decryptSecret(b));
  });

  it('rejects tampered payloads', () => {
    const enc = encryptSecret({ password: 'secret' });
    const [iv, tag, data] = enc.split('.');
    const flipped = Buffer.from(data, 'base64');
    flipped[0] ^= 0xff;
    expect(() => decryptSecret(`${iv}.${tag}.${flipped.toString('base64')}`)).toThrow();
  });
});
