import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'enc:v1:';

/**
 * Local AES-256-GCM secret vault for provider API keys stored in SQLite.
 * Uses a per-installation 256-bit key stored in `<dataDir>/.master.key`
 * (or `OMNI_MASTER_KEY` env override). Seamlessly reads legacy plaintext keys.
 */
export function createSecretVault({ dataDir = null, keyHex = null } = {}) {
  let keyBuffer;
  if (keyHex || process.env.OMNI_MASTER_KEY) {
    const raw = keyHex || process.env.OMNI_MASTER_KEY;
    keyBuffer = /^[0-9a-fA-F]{64}$/.test(raw)
      ? Buffer.from(raw, 'hex')
      : crypto.createHash('sha256').update(raw).digest();
  } else if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true });
    const keyFile = path.join(dataDir, '.master.key');
    if (fs.existsSync(keyFile)) {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      keyBuffer = Buffer.from(hex, 'hex');
    } else {
      keyBuffer = crypto.randomBytes(32);
      fs.writeFileSync(keyFile, keyBuffer.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    }
  } else {
    // Ephemeral key for in-memory test databases
    keyBuffer = crypto.randomBytes(32);
  }

  return {
    encrypt(plaintext) {
      if (!plaintext || typeof plaintext !== 'string') return '';
      const trimmed = plaintext.trim();
      if (!trimmed) return '';
      if (trimmed.startsWith(PREFIX)) return trimmed;
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
      const enc = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
    },

    decrypt(stored) {
      if (!stored || typeof stored !== 'string') return '';
      if (!stored.startsWith(PREFIX)) return stored.trim();
      try {
        const rest = stored.slice(PREFIX.length);
        const [ivB64, tagB64, encB64] = rest.split(':');
        const iv = Buffer.from(ivB64, 'base64');
        const tag = Buffer.from(tagB64, 'base64');
        const enc = Buffer.from(encB64, 'base64');
        const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
      } catch {
        return '';
      }
    },

    mask(plaintext) {
      const clean = this.decrypt(plaintext);
      if (!clean) return null;
      if (clean.length <= 8) return `${clean.slice(0, 2)}••••`;
      return `${clean.slice(0, 4)}••••${clean.slice(-4)}`;
    },

    isEncrypted(val) {
      return typeof val === 'string' && val.startsWith(PREFIX);
    },
  };
}
