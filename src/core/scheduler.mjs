import crypto from 'node:crypto';

/**
 * Antigravity-inspired Background Automation Scheduler.
 * Runs recurring agent prompts on full 5-field cron schedules with
 * re-entrancy guards, concurrent execution, and graceful drain on stop().
 */
export class SchedulerService {
  constructor(db, kernel, onTrigger) {
    this.db = db;
    this.kernel = kernel;
    this.onTrigger = onTrigger;
    this.timer = null;
    this._ticking = false;
    this._activeRuns = new Set();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), 30_000);
    if (this.timer.unref) this.timer.unref();
  }

  async stop(timeoutMs = 5000) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this._activeRuns.size > 0) {
      const pending = Promise.allSettled([...this._activeRuns]);
      let timerId = null;
      const timeout = new Promise((resolve) => {
        timerId = setTimeout(resolve, timeoutMs);
        if (timerId.unref) timerId.unref();
      });
      await Promise.race([pending, timeout]);
      if (timerId) clearTimeout(timerId);
    }
  }

  create({ name, cronExpr, prompt, modelId, sandboxMode = 'read-only' }) {
    const id = `sched_${crypto.randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    const nextRunAt = computeNextRun(cronExpr);

    this.db.raw.prepare(`
      INSERT INTO schedules (id, name, cron_expr, prompt, model_id, sandbox_mode, enabled, next_run_at, run_count, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, 0, ?)
    `).run(id, name, cronExpr, prompt, modelId, sandboxMode, nextRunAt, now);

    return this.get(id);
  }

  list() {
    return this.db.raw.prepare('SELECT * FROM schedules ORDER BY created_at DESC').all().map(hydrateSchedule);
  }

  get(id) {
    const r = this.db.raw.prepare('SELECT * FROM schedules WHERE id = ?').get(id);
    return r ? hydrateSchedule(r) : null;
  }

  toggle(id, enabled) {
    if (enabled) {
      const existing = this.get(id);
      const nextRunAt = existing ? computeNextRun(existing.cronExpr) : null;
      this.db.raw.prepare('UPDATE schedules SET enabled = 1, next_run_at = ? WHERE id = ?').run(nextRunAt, id);
    } else {
      this.db.raw.prepare('UPDATE schedules SET enabled = 0 WHERE id = ?').run(id);
    }
    return this.get(id);
  }

  delete(id) {
    this.db.raw.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    return { deleted: true, id };
  }

  async runNow(id) {
    const sched = this.get(id);
    if (!sched) throw new Error(`Schedule not found: ${id}`);

    const startedAt = new Date().toISOString();
    const nextRunAt = computeNextRun(sched.cronExpr);
    // Reserve next_run_at and last_run_at immediately so concurrent ticks do not double-fire
    this.db.raw.prepare(`
      UPDATE schedules SET last_run_at = ?, next_run_at = ? WHERE id = ?
    `).run(startedAt, nextRunAt, id);

    let result;
    if (typeof this.onTrigger === 'function') {
      result = await this.onTrigger(sched);
    } else {
      result = { triggered: true, schedule: this.get(id) };
    }

    // Increment run_count after execution completes cleanly
    this.db.raw.prepare('UPDATE schedules SET run_count = run_count + 1 WHERE id = ?').run(id);
    return result;
  }

  async _tick() {
    if (this._ticking) return;
    this._ticking = true;
    try {
      const nowMs = Date.now();
      const due = this.list().filter(
        (s) => s.enabled && s.nextRunAt && new Date(s.nextRunAt).getTime() <= nowMs
      );
      if (!due.length) return;

      const tasks = due.map((sched) => {
        const p = Promise.resolve()
          .then(() => this.runNow(sched.id))
          .catch((err) => {
            this.kernel?.emit('kernel:error', {
              component: 'scheduler',
              scheduleId: sched.id,
              error: err.message,
            });
          });
        this._activeRuns.add(p);
        p.finally(() => this._activeRuns.delete(p));
        return p;
      });

      await Promise.allSettled(tasks);
    } finally {
      this._ticking = false;
    }
  }
}

function parseCronField(field, min, max, normalize = null) {
  const values = new Set();
  const parts = String(field || '').trim().split(',');

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;

    let step = 1;
    let rangePart = part;
    if (part.includes('/')) {
      const segments = part.split('/');
      if (segments.length !== 2) return null;
      rangePart = segments[0];
      step = Number(segments[1]);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) return null;
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (!Number.isInteger(start) || !Number.isInteger(end)) return null;
      if (normalize) {
        start = normalize(start);
        end = normalize(end);
      }
      if (start < min || end > max || start > end) return null;
    } else {
      const single = Number(rangePart);
      if (!Number.isInteger(single)) return null;
      const norm = normalize ? normalize(single) : single;
      if (norm < min || norm > max) return null;
      start = norm;
      end = part.includes('/') ? max : norm;
    }

    for (let v = start; v <= end; v += step) {
      values.add(v);
    }
  }

  return values.size > 0 ? values : null;
}

/**
 * Full 5-field cron parser (minute hour day-of-month month day-of-week).
 * Supports wildcard, step expressions, exact values, ranges (a-b),
 * stepped ranges (a-b step N), and comma lists (a,b,c).
 * Falls back gracefully to +1 hour on invalid expressions.
 */
export function computeNextRun(cronExpr, fromDate = new Date()) {
  const base = fromDate instanceof Date ? fromDate : new Date(fromDate);
  const expr = String(cronExpr || '').trim();
  const fallback = () => new Date(base.getTime() + 60 * 60_000).toISOString();

  const fields = expr.split(/\s+/);
  if (fields.length !== 5) return fallback();

  const normDow = (v) => (v === 7 ? 0 : v);
  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const doms = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const dows = parseCronField(fields[4], 0, 6, normDow);

  if (!minutes || !hours || !doms || !months || !dows) return fallback();

  const domWild = fields[2] === '*';
  const dowWild = fields[4] === '*';

  // Start checking from the next whole minute
  const cursor = new Date(base.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxLimit = base.getTime() + 366 * 24 * 60 * 60_000;
  while (cursor.getTime() <= maxLimit) {
    const month = cursor.getMonth() + 1;
    if (!months.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = cursor.getDate();
    const dow = cursor.getDay();
    const domMatch = doms.has(dom);
    const dowMatch = dows.has(dow);
    const dayOk = (!domWild && !dowWild) ? (domMatch || dowMatch) : (domMatch && dowMatch);
    if (!dayOk) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const hour = cursor.getHours();
    if (!hours.has(hour)) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    return cursor.toISOString();
  }

  return fallback();
}

function hydrateSchedule(r) {
  return {
    id: r.id,
    name: r.name,
    cronExpr: r.cron_expr,
    prompt: r.prompt,
    modelId: r.model_id,
    sandboxMode: r.sandbox_mode,
    enabled: Boolean(r.enabled),
    lastRunAt: r.last_run_at,
    nextRunAt: r.next_run_at,
    runCount: r.run_count,
    createdAt: r.created_at,
  };
}
