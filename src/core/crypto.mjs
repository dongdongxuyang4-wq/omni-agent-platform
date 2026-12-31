import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'enc:v1:';
const HEX_KEY_RE = /^[0-9a-fA-F]{64}$/;
const SCRYPT_SALT = 'omni-agent-vault-v1';
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

/**
 * Derive a 32-byte AES-256 key from either a 64-char hex string or a passphrase.
 */
function deriveKeyFromRaw(rawInput) {
  const raw = String(rawInput).trim();
  if (!raw) {
    throw new Error('Master key material must not be empty');
  }
  if (HEX_KEY_RE.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  return crypto.scryptSync(raw, SCRYPT_SALT, 32, SCRYPT_OPTIONS);
}

/**
 * Normalize optional Additional Authenticated Data (AAD) into a Buffer or null.
 */
function normalizeAad(aad) {
  if (aad === undefined || aad === null) return null;
  if (Buffer.isBuffer(aad)) return aad;
  if (aad instanceof Uint8Array) return Buffer.from(aad);
  return Buffer.from(String(aad), 'utf8');
}

/**
 * Parse and strictly validate an `enc:v1:<iv>:<tag>:<ciphertext>` envelope.
 */
function parseEnvelope(stored) {
  const rest = stored.slice(PREFIX.length);
  const parts = rest.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted envelope: expected exactly 3 colon-separated parts');
  }
  const [ivB64, tagB64, encB64] = parts;
  if (!ivB64 || !tagB64 || typeof encB64 !== 'string') {
    throw new Error('Malformed encrypted envelope: missing IV, auth tag, or ciphertext segment');
  }
  const iv = Buffer.from(ivB64, 'base64');
  const tag = Buffer.from(tagB64, 'base64');
  const enc = Buffer.from(encB64, 'base64');
  if (iv.length !== IV_LENGTH) {
    throw new Error(`Invalid IV length: expected ${IV_LENGTH} bytes, got ${iv.length}`);
  }
  if (tag.length !== AUTH_TAG_LENGTH) {
    throw new Error(`Invalid authentication tag length: expected ${AUTH_TAG_LENGTH} bytes, got ${tag.length}`);
  }
  return { iv, tag, enc };
}

/**
 * Read and strictly validate a `.master.key` hex file from disk.
 */
function readValidatedKeyFile(keyFile) {
  const hex = fs.readFileSync(keyFile, 'utf8').trim();
  if (!HEX_KEY_RE.test(hex)) {
    throw new Error(`Corrupted master key file "${keyFile}": expected 64 hexadecimal characters`);
  }
  const buf = Buffer.from(hex, 'hex');
  if (buf.length !== 32) {
    throw new Error(`Corrupted master key file "${keyFile}": expected 32-byte key, got ${buf.length}`);
  }
  return buf;
}

/**
 * Local AES-256-GCM secret vault for provider API keys stored in SQLite.
 * Uses a per-installation 256-bit key stored in `<dataDir>/.master.key`
 * (or `OMNI_MASTER_KEY` env override). Seamlessly reads legacy plaintext keys.
 */
export function createSecretVault({ dataDir = null, keyHex = null, logger = null } = {}) {
  let keyBuffer;
  const envKey = process.env.OMNI_MASTER_KEY;
  if ((keyHex && String(keyHex).trim()) || (envKey && String(envKey).trim())) {
    const raw = (keyHex && String(keyHex).trim()) ? keyHex : envKey;
    keyBuffer = deriveKeyFromRaw(raw);
  } else if (dataDir) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const keyFile = path.join(dataDir, '.master.key');
    if (fs.existsSync(keyFile)) {
      keyBuffer = readValidatedKeyFile(keyFile);
    } else {
      const generated = crypto.randomBytes(32);
      const generatedHex = generated.toString('hex');
      try {
        fs.writeFileSync(keyFile, generatedHex, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
        keyBuffer = generated;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          keyBuffer = readValidatedKeyFile(keyFile);
        } else {
          throw err;
        }
      }
    }
  } else {
    // Ephemeral key for in-memory test databases
    keyBuffer = crypto.randomBytes(32);
  }

  function decryptEnvelopeStrict(stored, aad) {
    const { iv, tag, enc } = parseEnvelope(stored);
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv, {
      authTagLength: AUTH_TAG_LENGTH,
    });
    const aadBuf = normalizeAad(aad);
    if (aadBuf) {
      decipher.setAAD(aadBuf);
    }
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  }

  return {
    encrypt(plaintext, aad = undefined) {
      if (!plaintext || typeof plaintext !== 'string') return '';
      const trimmed = plaintext.trim();
      if (!trimmed) return '';
      const iv = crypto.randomBytes(IV_LENGTH);
      const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv, {
        authTagLength: AUTH_TAG_LENGTH,
      });
      const aadBuf = normalizeAad(aad);
      if (aadBuf) {
        cipher.setAAD(aadBuf);
      }
      const enc = Buffer.concat([cipher.update(trimmed, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${PREFIX}${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
    },

    decryptStrict(stored, aad = undefined) {
      if (!stored || typeof stored !== 'string') return '';
      if (!stored.startsWith(PREFIX)) return stored.trim();
      return decryptEnvelopeStrict(stored, aad);
    },

    decrypt(stored, aad = undefined) {
      if (!stored || typeof stored !== 'string') return '';
      if (!stored.startsWith(PREFIX)) return stored.trim();
      try {
        return decryptEnvelopeStrict(stored, aad);
      } catch (err) {
        const msg = `Vault decryption failed: ${err?.message || String(err)}`;
        if (logger?.warn) {
          logger.warn('crypto', msg);
        } else {
          console.warn(`[OmniAgent:crypto] ${msg}`);
        }
        return '';
      }
    },

    mask(secret, aad = undefined) {
      const clean = this.decrypt(secret, aad);
      if (!clean) return '';
      if (clean.length <= 12) return '••••';
      return `${clean.slice(0, 3)}••••${clean.slice(-3)}`;
    },

    isEncrypted(val) {
      return typeof val === 'string' && val.startsWith(PREFIX);
    },
  };
}
