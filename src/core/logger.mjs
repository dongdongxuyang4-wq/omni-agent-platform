import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MB rotation threshold

function safeJsonStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(value, (_key, val) => {
      if (typeof val === 'bigint') return val.toString();
      if (val instanceof Error) {
        return { name: val.name, message: val.message, stack: val.stack };
      }
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    });
  } catch {
    return '{"error":"unserializable_meta"}';
  }
}

/**
 * Structured Ring-Buffer & File-Backed Live Logger for OmniAgent v6.0 Ω.
 * Features circular-safe metadata serialization, 5MB log file rotation,
 * and buffered async writes with safe exit flushing.
 */
export class LiveLogger extends EventEmitter {
  constructor({ maxEntries = 500, logFile = null, maxFileBytes = MAX_LOG_FILE_BYTES } = {}) {
    super();
    this.setMaxListeners(100);
    this.maxEntries = maxEntries;
    this.logFile = logFile;
    this.maxFileBytes = maxFileBytes;
    this.entries = [];
    this.nextSeq = 1;
    this._writeBuffer = [];
    this._flushing = false;
    this._flushScheduled = false;

    if (this.logFile) {
      fs.mkdirSync(path.dirname(this.logFile), { recursive: true });
      this._onExit = () => this.flushSync();
      process.once('exit', this._onExit);
    }
  }

  _formatLine(entry) {
    const hasMeta = entry.meta && typeof entry.meta === 'object' && Object.keys(entry.meta).length > 0;
    const metaStr = hasMeta ? ' ' + safeJsonStringify(entry.meta) : '';
    return `[${entry.ts}] [${entry.level.toUpperCase()}] [${entry.component}] ${entry.message}${metaStr}`;
  }

  _rotateIfNeededSync() {
    if (!this.logFile) return;
    try {
      const stat = fs.statSync(this.logFile);
      if (stat.size >= this.maxFileBytes) {
        const rotated = `${this.logFile}.1`;
        try {
          if (fs.existsSync(rotated)) fs.unlinkSync(rotated);
        } catch {
          // ignore
        }
        fs.renameSync(this.logFile, rotated);
      }
    } catch {
      // File may not exist yet
    }
  }

  _scheduleFlush() {
    if (!this.logFile || this._flushScheduled || this._flushing) return;
    this._flushScheduled = true;
    setImmediate(() => {
      this._flushScheduled = false;
      this._flushAsync();
    });
  }

  async _flushAsync() {
    if (!this.logFile || this._flushing || this._writeBuffer.length === 0) return;
    this._flushing = true;
    const chunk = this._writeBuffer.splice(0, this._writeBuffer.length).join('');
    try {
      try {
        const stat = await fs.promises.stat(this.logFile);
        if (stat.size >= this.maxFileBytes) {
          const rotated = `${this.logFile}.1`;
          await fs.promises.rm(rotated, { force: true }).catch(() => {});
          await fs.promises.rename(this.logFile, rotated).catch(() => {});
        }
      } catch {
        // File does not exist yet
      }
      await fs.promises.appendFile(this.logFile, chunk, 'utf8');
    } catch {
      // Never crash app on log file I/O failure
    } finally {
      this._flushing = false;
      if (this._writeBuffer.length > 0) this._scheduleFlush();
    }
  }

  flushSync() {
    if (!this.logFile || this._writeBuffer.length === 0) return;
    const chunk = this._writeBuffer.splice(0, this._writeBuffer.length).join('');
    try {
      this._rotateIfNeededSync();
      fs.appendFileSync(this.logFile, chunk, 'utf8');
    } catch {
      // Never crash app on log file I/O failure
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
      this._writeBuffer.push(this._formatLine(entry) + '\n');
      this._scheduleFlush();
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
          safeJsonStringify(e.meta).toLowerCase().includes(q)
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
    return this.entries.map((e) => this._formatLine(e)).join('\n');
  }

  close() {
    this.flushSync();
    if (this._onExit) {
      process.removeListener('exit', this._onExit);
      this._onExit = null;
    }
  }
}
