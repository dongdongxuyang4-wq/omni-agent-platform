import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_PATH = path.resolve(__dirname, '../../package.json');

let resolvedVersion = '7.0.0';
try {
  const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
  if (typeof pkg?.version === 'string' && pkg.version.trim()) {
    resolvedVersion = pkg.version.trim();
  }
} catch {
  // Fallback to hardcoded version only if package.json is unreadable
}

export const PLATFORM_VERSION = resolvedVersion;
