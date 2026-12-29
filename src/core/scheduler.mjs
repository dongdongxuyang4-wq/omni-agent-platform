import crypto from 'node:crypto';

/**
 * Antigravity-inspired Background Automation Scheduler.
 * Runs recurring agent prompts on intervals / simple cron rules.
 */
export class SchedulerService {
  constructor(db, kernel, onTrigger) {
    this.db = db;
    this.kernel = kernel;
    this.onTrigger = onTrigger;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this._tick(), 30_000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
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
    this.db.raw.prepare('UPDATE schedules SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id);
    return this.get(id);
  }

  delete(id) {
    this.db.raw.prepare('DELETE FROM schedules WHERE id = ?').run(id);
    return { deleted: true, id };
  }

  async runNow(id) {
    const sched = this.get(id);
    if (!sched) throw new Error(`Schedule not found: ${id}`);
    const now = new Date().toISOString();
    const nextRunAt = computeNextRun(sched.cronExpr);
    this.db.raw.prepare(`
      UPDATE schedules SET last_run_at = ?, next_run_at = ?, run_count = run_count + 1 WHERE id = ?
    `).run(now, nextRunAt, id);

    if (typeof this.onTrigger === 'function') {
      return await this.onTrigger(sched);
    }
    return { triggered: true, schedule: this.get(id) };
  }

  async _tick() {
    const nowMs = Date.now();
    const items = this.list().filter((s) => s.enabled && s.nextRunAt && new Date(s.nextRunAt).getTime() <= nowMs);
    for (const sched of items) {
      try {
        await this.runNow(sched.id);
      } catch (err) {
        this.kernel.emit('kernel:error', { component: 'scheduler', scheduleId: sched.id, error: err.message });
      }
    }
  }
}

function computeNextRun(cronExpr) {
  const expr = String(cronExpr || '').trim();
  const minuteMatch = expr.match(/^\*\/(\d+)\s+\*\s+\*\s+\*\s+\*$/);
  const offsetMs = minuteMatch ? Math.max(1, Number(minuteMatch[1])) * 60_000 : 60 * 60_000;
  return new Date(Date.now() + offsetMs).toISOString();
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
