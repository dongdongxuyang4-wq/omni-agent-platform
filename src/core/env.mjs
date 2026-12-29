import fs from 'node:fs';
import path from 'node:path';

/**
 * Zero-dependency .env loader.
 * Loads KEY=VALUE pairs into process.env without overwriting existing variables.
 */
export function loadDotEnv(filePath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(filePath)) return { loaded: false, count: 0 };
  const raw = fs.readFileSync(filePath, 'utf8');
  let count = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = val;
      count++;
    }
  }
  return { loaded: true, filePath, count };
}
