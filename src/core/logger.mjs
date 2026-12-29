import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Structured Ring-Buffer & File-Backed Live Logger for OmniAgent v4.5.
 * Captures API requests, kernel events, bridge calls, auth blocks, and runtime errors
 * and pushes them in real time to SSE subscribers.
 */
export class LiveLogger extends EventEmitter {
  constructor({ maxEntries = 500, logFile = null } = {}) {
    super();
    this.setMaxListeners(100);
    this.maxEntries = maxEntries;
    this.logFile = logFile;
    this.entries = [];
    this.nextSeq = 1;
    if (this.logFile) {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
    }
  }

  log(level, component, message, meta = {}) {
    const entry = {
      id: this.nextSeq++,
      ts: new Date().toISOString(),
      level: String(level || 'info').toLowerCase(),
      component: String(component || 'system'),
      message: String(message || ''),
      meta: meta && typeof meta === 'object' ? meta : {},
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }

    if (this.logFile) {
      try {
        const line = `[${entry.ts}] [${entry.level.toUpperCase()}] [${entry.component}] ${entry.message}${Object.keys(entry.meta).length ? ' ' + JSON.stringify(entry.meta) : ''}\n`;
        fs.appendFileSync(this.logFile, line, 'utf8');
      } catch {
        // Never crash app on log file I/O failure
      }
    }

    this.emit('entry', entry);
    return entry;
  }

  info(component, message, meta) { return this.log('info', component, message, meta); }
  warn(component, message, meta) { return this.log('warn', component, message, meta); }
  error(component, message, meta) { return this.log('error', component, message, meta); }

  query({ level = null, search = null, limit = 200, sinceId = 0 } = {}) {
    const minId = Number(sinceId) || 0;
    const lvl = level ? String(level).toLowerCase() : null;
    const q = search ? String(search).toLowerCase() : null;

    let items = this.entries.filter((e) => e.id > minId);
    if (lvl && lvl !== 'all') items = items.filter((e) => e.level === lvl);
    if (q) {
      items = items.filter(
        (e) =>
          e.message.toLowerCase().includes(q) ||
          e.component.toLowerCase().includes(q) ||
          JSON.stringify(e.meta).toLowerCase().includes(q)
      );
    }
    const max = Math.min(Math.max(Number(limit) || 200, 1), this.maxEntries);
    return items.slice(-max);
  }

  clear() {
    this.entries = [];
    this.emit('cleared', { ts: new Date().toISOString() });
    return { cleared: true };
  }

  exportText() {
    return this.entries
      .map((e) => `[${e.ts}] [${e.level.toUpperCase()}] [${e.component}] ${e.message}${Object.keys(e.meta).length ? ' ' + JSON.stringify(e.meta) : ''}`)
      .join('\n');
  }
}
