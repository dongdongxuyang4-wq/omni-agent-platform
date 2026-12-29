import crypto from 'node:crypto';

/**
 * Webhook Notification Service for OmniAgent v5.0.
 * Dispatches structured JSON notifications (compatible with Feishu, DingTalk,
 * Slack, Discord, WeCom, or custom HTTP receivers) on key lifecycle events:
 * `task_completed`, `plan_proposed`, `budget_alert`, `workflow_completed`, `error`.
 */
export class WebhookService {
  constructor(db, kernel, logger = null) {
    this.db = db;
    this.kernel = kernel;
    this.logger = logger;
    this._bindHooks();
  }

  list() {
    return this.db.getSetting('webhooks', []);
  }

  add({ name, url, events = ['plan_proposed', 'budget_alert', 'workflow_completed'], format = 'generic' }) {
    if (!url || !/^https?:\/\//i.test(url)) {
      throw new Error('Webhook URL must start with http:// or https://');
    }
    const list = this.list();
    const record = {
      id: `wh_${crypto.randomUUID().slice(0, 8)}`,
      name: String(name || 'Webhook').trim(),
      url: String(url).trim(),
      events: Array.isArray(events) && events.length ? events : ['task_completed'],
      format,
      enabled: true,
      sentCount: 0,
      lastStatus: null,
      createdAt: new Date().toISOString(),
    };
    list.push(record);
    this.db.setSetting('webhooks', list);
    this.logger?.info('webhook', `Registered webhook "${record.name}"`, { events: record.events });
    return record;
  }

  remove(id) {
    const next = this.list().filter((w) => w.id !== id);
    this.db.setSetting('webhooks', next);
    return { deleted: true, id };
  }

  toggle(id, enabled) {
    const list = this.list();
    const target = list.find((w) => w.id === id);
    if (!target) throw new Error(`Webhook not found: ${id}`);
    target.enabled = Boolean(enabled);
    this.db.setSetting('webhooks', list);
    return target;
  }

  async dispatch(eventType, summary, payload = {}) {
    const hooks = this.list().filter((w) => w.enabled && (w.events.includes('*') || w.events.includes(eventType)));
    const results = [];
    for (const wh of hooks) {
      const body = formatPayload(wh.format, eventType, summary, payload);
      try {
        const res = await fetch(wh.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5000),
          body: JSON.stringify(body),
        });
        wh.sentCount = (wh.sentCount || 0) + 1;
        wh.lastStatus = res.status;
        results.push({ id: wh.id, ok: res.ok, status: res.status });
      } catch (err) {
        wh.lastStatus = `ERR:${err.message.slice(0, 40)}`;
        results.push({ id: wh.id, ok: false, error: err.message });
      }
    }
    if (hooks.length) {
      this.db.setSetting('webhooks', this.list().map((w) => hooks.find((h) => h.id === w.id) || w));
    }
    return results;
  }

  _bindHooks() {
    if (!this.kernel) return;
    this.kernel.on('trajectory:event', (ev) => {
      if (['plan_proposed', 'workflow_completed', 'orchestration_synthesized'].includes(ev.eventType)) {
        this.dispatch(ev.eventType, ev.summary, { sessionId: ev.sessionId, modelId: ev.modelId }).catch(() => {});
      }
    });
  }
}

function formatPayload(format, eventType, summary, payload) {
  const text = `[OmniAgent · ${eventType}] ${summary}`;
  if (format === 'feishu') return { msg_type: 'text', content: { text } };
  if (format === 'dingtalk' || format === 'wecom') return { msgtype: 'text', text: { content: text } };
  if (format === 'slack') return { text };
  if (format === 'discord') return { content: text };
  return { event: eventType, summary, payload, timestamp: new Date().toISOString() };
}
