/**
 * Google Antigravity Local Language Server (`product.v1.ConversationService`) Client.
 *
 * Uses ONLY the documented Connect HTTP+JSON interface:
 *   POST http://<ANTIGRAVITY_LS_ADDRESS>/product.v1.ConversationService/<Method>
 *   Headers:
 *     Content-Type: application/json
 *     Connect-Protocol-Version: 1
 *     x-antigravity-csrf-token: <ANTIGRAVITY_CSRF_TOKEN>
 *
 * Configuration precedence:
 *   1. Explicit saved settings (db setting `antigravity_config`, CSRF encrypted via vault)
 *   2. Environment variables (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_PROJECT_ID`)
 *
 * Security invariants:
 *   - Defaults to loopback-only hosts (127.0.0.1 / localhost / ::1 / [::1]) unless `allowRemote: true`
 *   - Never returns, logs, or exports the raw CSRF token
 *   - Never probes undocumented local daemon files or bypasses authentication
 */

import { redactSecrets } from '../core/security-audit.mjs';

const SERVICE_PREFIX = '/product.v1.ConversationService';
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const ALLOWED_MODELS = new Set(['flash_lite', 'flash', 'pro']);
const MAX_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 500;

export function normalizeLsAddress(rawAddress, { allowRemote = false } = {}) {
  if (rawAddress === null || rawAddress === undefined) return null;
  const trimmed = String(rawAddress).trim();
  if (!trimmed) return null;
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error('Antigravity lsAddress contains disallowed control characters.');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`Invalid Antigravity lsAddress: ${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Antigravity lsAddress must use http or https (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Antigravity lsAddress must not embed credentials.');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('Antigravity lsAddress must be host:port without a path.');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Antigravity lsAddress must not contain query or hash components.');
  }
  const hostname = (parsed.hostname || '').toLowerCase();
  if (!allowRemote && !LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`Antigravity lsAddress host "${hostname}" must be loopback unless allowRemote=true.`);
  }
  return {
    origin: parsed.origin,
    address: parsed.host,
    hostname,
  };
}

function redactErrorText(text, csrfToken) {
  let out = redactSecrets(String(text || ''));
  if (csrfToken && csrfToken.length >= 6) {
    out = out.split(csrfToken).join('[REDACTED:csrf_token]');
  }
  out = out.replace(/(x-antigravity-csrf-token["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED:csrf_token]');
  return out.slice(0, 400);
}

function normalizePromptItems(prompt) {
  if (prompt === null || prompt === undefined) return [];
  if (typeof prompt === 'string') {
    const trimmed = prompt.trim();
    return trimmed ? [{ text: trimmed }] : [];
  }
  if (Array.isArray(prompt)) {
    return prompt
      .map((item) => {
        if (typeof item === 'string') {
          const t = item.trim();
          return t ? { text: t } : null;
        }
        if (item && typeof item === 'object' && typeof item.text === 'string' && item.text.trim()) {
          return { text: item.text };
        }
        return null;
      })
      .filter(Boolean);
  }
  return [];
}

function validateModelAlias(model) {
  if (model === null || model === undefined || model === '') return 'flash';
  const trimmed = String(model).trim();
  if (!trimmed) return 'flash';
  if (CONTROL_CHARS_RE.test(trimmed) || trimmed.length > 128) {
    throw new Error('Invalid Antigravity model identifier.');
  }
  return trimmed;
}

export class AntigravityService {
  constructor({ db = null, vault = null, logger = null, agentBridge = null } = {}) {
    this.db = db;
    this.vault = vault;
    this.logger = logger;
    this.agentBridge = agentBridge;
    this._lastProbe = null;
    this._saved = this._loadConfig();
  }

  _loadConfig() {
    if (!this.db) return {};
    const raw = this.db.getSetting('antigravity_config', {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return {
      lsAddress: typeof raw.lsAddress === 'string' ? raw.lsAddress : '',
      csrfTokenEnc: typeof raw.csrfTokenEnc === 'string' ? raw.csrfTokenEnc : '',
      projectId: typeof raw.projectId === 'string' ? raw.projectId : '',
      defaultModel: typeof raw.defaultModel === 'string' && raw.defaultModel ? raw.defaultModel : 'flash',
      allowRemote: Boolean(raw.allowRemote),
    };
  }

  _saveConfig() {
    if (!this.db) return;
    this.db.setSetting('antigravity_config', {
      lsAddress: this._saved.lsAddress || '',
      csrfTokenEnc: this._saved.csrfTokenEnc || '',
      projectId: this._saved.projectId || '',
      defaultModel: this._saved.defaultModel || 'flash',
      allowRemote: Boolean(this._saved.allowRemote),
    });
  }

  _resolveConnection() {
    const allowRemote = Boolean(this._saved.allowRemote);
    const savedAddr = (this._saved.lsAddress || '').trim();
    const envAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const rawAddr = savedAddr || envAddr;

    let normalized = null;
    let addressError = null;
    if (rawAddr) {
      try {
        normalized = normalizeLsAddress(rawAddr, { allowRemote: savedAddr ? allowRemote : false });
      } catch (err) {
        addressError = err.message;
      }
    }

    let csrfToken = '';
    let csrfSource = 'none';
    if (this._saved.csrfTokenEnc) {
      csrfToken = this.vault ? (this.vault.decrypt(this._saved.csrfTokenEnc) || '') : this._saved.csrfTokenEnc;
      if (csrfToken) csrfSource = 'vault';
    }
    if (!csrfToken && process.env.ANTIGRAVITY_CSRF_TOKEN) {
      csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN.trim();
      if (csrfToken) csrfSource = 'env';
    }

    const projectId = (this._saved.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '').trim() || null;
    const defaultModel = validateModelAlias(this._saved.defaultModel || 'flash');

    return {
      origin: normalized?.origin || null,
      lsAddress: normalized?.address || null,
      addressSource: savedAddr ? 'config' : envAddr ? 'env' : 'none',
      addressError,
      csrfToken,
      hasCsrfToken: Boolean(csrfToken),
      csrfSource,
      projectId,
      defaultModel,
      allowRemote,
      configured: Boolean(normalized?.origin && csrfToken),
    };
  }

  isConfigured() {
    return this._resolveConnection().configured;
  }

  configure({ lsAddress, csrfToken, projectId, defaultModel, allowRemote } = {}) {
    const next = { ...this._saved };

    const effectiveAllowRemote = allowRemote !== undefined ? Boolean(allowRemote) : Boolean(next.allowRemote);
    if (allowRemote !== undefined) next.allowRemote = effectiveAllowRemote;

    if (lsAddress !== undefined) {
      if (lsAddress === null || lsAddress === '') {
        next.lsAddress = '';
      } else {
        const norm = normalizeLsAddress(lsAddress, { allowRemote: effectiveAllowRemote });
        next.lsAddress = norm.address;
      }
    } else if (next.lsAddress) {
      // Re-validate existing address if allowRemote changed to false
      normalizeLsAddress(next.lsAddress, { allowRemote: effectiveAllowRemote });
    }

    if (csrfToken !== undefined) {
      if (csrfToken === null || csrfToken === '') {
        next.csrfTokenEnc = '';
      } else {
        if (typeof csrfToken !== 'string' || CONTROL_CHARS_RE.test(csrfToken)) {
          throw new Error('Invalid Antigravity csrfToken.');
        }
        const trimmed = csrfToken.trim();
        next.csrfTokenEnc = this.vault ? this.vault.encrypt(trimmed) : trimmed;
      }
    }

    if (projectId !== undefined) {
      if (projectId === null || projectId === '') {
        next.projectId = '';
      } else {
        const trimmed = String(projectId).trim();
        if (CONTROL_CHARS_RE.test(trimmed) || trimmed.length > 200) {
          throw new Error('Invalid Antigravity projectId.');
        }
        next.projectId = trimmed;
      }
    }

    if (defaultModel !== undefined) {
      next.defaultModel = validateModelAlias(defaultModel);
    }

    this._saved = next;
    this._saveConfig();
    this._lastProbe = null;
    this.agentBridge?.clearCache?.('antigravity');
    return this.getStatus({ probe: false });
  }

  async _callRpc(method, body = {}, { timeoutMs = 15_000, signal = null } = {}) {
    const conn = this._resolveConnection();
    if (conn.addressError) {
      const err = new Error(`Antigravity configuration invalid: ${conn.addressError}`);
      err.status = 400;
      throw err;
    }
    if (!conn.configured) {
      const missing = [];
      if (!conn.origin) missing.push('ANTIGRAVITY_LS_ADDRESS');
      if (!conn.hasCsrfToken) missing.push('ANTIGRAVITY_CSRF_TOKEN');
      const err = new Error(`Antigravity ConversationService is not configured (missing: ${missing.join(', ')}).`);
      err.status = 503;
      err.code = 'antigravity_not_configured';
      throw err;
    }

    const safeTimeout = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(Number(timeoutMs) || 15_000)));
    const timeoutSignal = AbortSignal.timeout(safeTimeout);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const url = `${conn.origin}${SERVICE_PREFIX}/${method}`;

    const startedAt = Date.now();
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': conn.csrfToken,
        },
        body: JSON.stringify(body ?? {}),
        redirect: 'error',
        signal: reqSignal,
      });
    } catch (err) {
      const cleanMsg = redactErrorText(err?.message || err, conn.csrfToken);
      const wrapped = new Error(`Antigravity RPC ${method} failed: ${cleanMsg}`);
      wrapped.status = err?.name === 'TimeoutError' ? 504 : 502;
      wrapped.code = err?.name === 'TimeoutError' ? 'antigravity_timeout' : 'antigravity_unreachable';
      throw wrapped;
    }

    const durationMs = Date.now() - startedAt;
    const rawText = await res.text().catch(() => '');
    if (!res.ok) {
      const cleanDetail = redactErrorText(rawText || `HTTP ${res.status}`, conn.csrfToken);
      const err = new Error(`Antigravity RPC ${method} returned HTTP ${res.status}: ${cleanDetail}`);
      err.status = res.status >= 400 && res.status < 600 ? res.status : 502;
      err.code = 'antigravity_rpc_error';
      throw err;
    }

    let data = {};
    if (rawText.trim()) {
      try {
        data = JSON.parse(rawText);
      } catch {
        const err = new Error(`Antigravity RPC ${method} returned invalid JSON`);
        err.status = 502;
        throw err;
      }
    }
    return { data, durationMs, lsAddress: conn.lsAddress };
  }

  async getStatus({ probe = false } = {}) {
    const conn = this._resolveConnection();
    const bridgeStatus = this.agentBridge?.getBridgeStatus?.('antigravity') || null;
    const cliInstalled = Boolean(bridgeStatus?.cliInstalled);

    let probeResult = this._lastProbe;
    if (probe && conn.configured) {
      try {
        const res = await this._callRpc('ListConversations', { pageSize: 1, includeArchived: false }, { timeoutMs: 5000 });
        probeResult = {
          ok: true,
          latencyMs: res.durationMs,
          checkedAt: new Date().toISOString(),
          conversationSampleCount: Array.isArray(res.data?.conversations) ? res.data.conversations.length : 0,
        };
      } catch (err) {
        probeResult = {
          ok: false,
          error: err.message,
          checkedAt: new Date().toISOString(),
        };
      }
      this._lastProbe = probeResult;
    }

    const transport = conn.configured && cliInstalled
      ? 'cli+connect'
      : conn.configured
        ? 'connect-http'
        : cliInstalled
          ? 'cli'
          : 'none';

    return {
      configured: conn.configured,
      connectReady: conn.configured,
      cliInstalled,
      cliPath: cliInstalled ? (bridgeStatus?.binaryPath || null) : null,
      transport,
      lsAddress: conn.lsAddress,
      addressSource: conn.addressSource,
      addressError: conn.addressError,
      hasCsrfToken: conn.hasCsrfToken,
      csrfSource: conn.csrfSource,
      projectId: conn.projectId,
      defaultModel: conn.defaultModel,
      allowRemote: conn.allowRemote,
      lsVersion: process.env.ANTIGRAVITY_LS_VERSION || null,
      supportedModels: [...ALLOWED_MODELS],
      methods: ['ListConversations', 'GetConversation', 'CreateConversation', 'UpdateConversation', 'DeleteConversation'],
      probe: probeResult,
    };
  }

  async listConversations({
    pageSize = 20,
    pageToken = '',
    projectId = null,
    parentConversationId = undefined,
    tags = null,
    includeArchived = false,
    signal = null,
  } = {}) {
    const safePageSize = Math.min(100, Math.max(1, Math.floor(Number(pageSize) || 20)));
    const payload = {
      pageSize: safePageSize,
      includeArchived: Boolean(includeArchived),
    };
    if (pageToken) payload.pageToken = String(pageToken);
    if (projectId !== null && projectId !== undefined && String(projectId).trim() !== '') {
      payload.projectId = String(projectId).trim();
    }
    if (parentConversationId !== undefined && parentConversationId !== null) {
      payload.parentConversationId = String(parentConversationId);
    }
    if (Array.isArray(tags) && tags.length > 0) {
      payload.tags = tags.map((t) => String(t).trim()).filter(Boolean);
    }

    const { data, durationMs } = await this._callRpc('ListConversations', payload, { signal });
    return {
      conversations: Array.isArray(data.conversations) ? data.conversations : [],
      nextPageToken: data.nextPageToken || '',
      durationMs,
    };
  }

  async getConversation(conversationId, { signal = null } = {}) {
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      const err = new Error('conversationId is required');
      err.status = 400;
      throw err;
    }
    const { data, durationMs } = await this._callRpc(
      'GetConversation',
      { conversationId: conversationId.trim() },
      { signal }
    );
    return {
      conversation: data.conversation || data,
      durationMs,
    };
  }

  async createConversation({
    title = '',
    model = null,
    tags = null,
    prompt = null,
    projectId = null,
    environmentId = null,
    signal = null,
  } = {}) {
    const conn = this._resolveConnection();
    const payload = {};
    const effectiveProjectId = projectId !== null && projectId !== undefined
      ? String(projectId).trim()
      : (conn.projectId && conn.projectId !== 'outside-of-project' ? conn.projectId : '');
    if (effectiveProjectId) {
      payload.projectId = effectiveProjectId;
      if (environmentId && String(environmentId).trim()) {
        payload.environmentId = String(environmentId).trim();
      }
    }
    if (title && String(title).trim()) payload.title = String(title).trim();
    payload.model = validateModelAlias(model || conn.defaultModel || 'flash');
    if (Array.isArray(tags) && tags.length > 0) {
      payload.tags = tags.map((t) => String(t).trim()).filter(Boolean);
    }
    const promptItems = normalizePromptItems(prompt);
    if (promptItems.length > 0) payload.prompt = promptItems;

    const { data, durationMs } = await this._callRpc('CreateConversation', payload, { signal });
    return {
      conversation: data.conversation || data,
      durationMs,
    };
  }

  async updateConversation(conversationId, annotations = {}, { signal = null } = {}) {
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      const err = new Error('conversationId is required');
      err.status = 400;
      throw err;
    }
    if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
      const err = new Error('annotations object is required');
      err.status = 400;
      throw err;
    }
    const clean = {};
    if (annotations.title !== undefined) clean.title = String(annotations.title);
    if (annotations.archived !== undefined) clean.archived = Boolean(annotations.archived);
    if (annotations.pinned !== undefined) clean.pinned = Boolean(annotations.pinned);
    if (annotations.starred !== undefined) clean.starred = Boolean(annotations.starred);
    if (Array.isArray(annotations.tags)) {
      clean.tags = annotations.tags.map((t) => String(t).trim()).filter(Boolean);
    }
    if (annotations.conversationGroupId !== undefined) {
      clean.conversationGroupId = String(annotations.conversationGroupId);
    }

    const { data, durationMs } = await this._callRpc(
      'UpdateConversation',
      { conversationId: conversationId.trim(), annotations: clean },
      { signal }
    );
    return {
      conversation: data.conversation || data,
      durationMs,
    };
  }

  async deleteConversation(conversationId, { signal = null } = {}) {
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      const err = new Error('conversationId is required');
      err.status = 400;
      throw err;
    }
    const { durationMs } = await this._callRpc(
      'DeleteConversation',
      { conversationId: conversationId.trim() },
      { signal }
    );
    return {
      ok: true,
      deleted: true,
      conversationId: conversationId.trim(),
      durationMs,
    };
  }

  async sendPrompt({ prompt, title = '', model = null, tags = ['omniagent'], projectId = null, environmentId = null, signal = null } = {}) {
    const promptStr = String(prompt ?? '').trim();
    if (!promptStr) {
      const err = new Error('prompt is required');
      err.status = 400;
      throw err;
    }
    const effectiveTitle = title && String(title).trim()
      ? String(title).trim()
      : `OmniAgent: ${promptStr.slice(0, 48)}`;
    const { conversation, durationMs } = await this.createConversation({
      title: effectiveTitle,
      model,
      tags,
      prompt: promptStr,
      projectId,
      environmentId,
      signal,
    });
    const convId = conversation?.id || null;
    const runState = conversation?.state?.runState || 'RUN_STATE_RUNNING';
    return {
      ok: true,
      mode: 'connect-http',
      conversationId: convId,
      runState,
      conversation,
      durationMs,
      content: [
        `[Google Antigravity ConversationService | mode=connect-http]`,
        convId ? `已创建并提交 Antigravity 会话: \`${convId}\` (状态: \`${runState}\`)` : '已提交 Antigravity 会话',
        conversation?.annotations?.title ? `标题: ${conversation.annotations.title}` : null,
        `可使用 \`GET /api/v1/antigravity/conversations/${convId || '<id>'}\` 或 MCP \`omni_antigravity_conversations\` 查询运行状态。`,
      ].filter(Boolean).join('\n'),
    };
  }
}
