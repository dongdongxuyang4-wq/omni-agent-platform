/**
 * OmniAgent Platform v7.0 Ω — Modular REST Sub-Router
 * Handles Knowledge Base (FTS5 RAG), Long-Term Memory, Prompt Studio,
 * Observability/OTLP, Code Intelligence, and Multi-Format Report Exports.
 * Zero external dependencies — Node.js built-ins only.
 */

import path from 'node:path';
import { isPathInsideWorkspace } from '../core/sandbox.mjs';
import { parseBoundedInt } from './http-utils.mjs';
import {
  exportSwarmReport,
  exportEvalReport,
  exportSessionReport,
  exportCodeIntelReport,
} from '../core/exporter.mjs';

const V7_PREFIXES = [
  '/api/v1/knowledge',
  '/api/v1/memories',
  '/api/v1/prompts',
  '/api/v1/observability',
  '/api/v1/code-intel',
  '/api/v1/exports',
  '/api/v1/security',
];

const SAFE_INDEX_EXTS = new Set([
  '.md', '.markdown', '.mdx', '.txt',
  '.mjs', '.cjs', '.js', '.jsx', '.ts', '.tsx',
  '.py', '.go', '.rs', '.java', '.c', '.cc', '.cpp', '.h', '.hpp',
  '.cs', '.rb', '.php', '.swift', '.kt', '.scala', '.sql',
  '.css', '.scss', '.html', '.xml', '.json', '.yml', '.yaml', '.toml',
]);

const EXPORT_HTML_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'";

function sanitizeDownloadFilename(name) {
  const cleaned = String(name ?? 'report.txt')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 120);
  return cleaned || 'report.txt';
}

function sendExportDownload(res, payload) {
  if (!res || res.headersSent || res.writableEnded || res.destroyed) return false;
  const safeFilename = sanitizeDownloadFilename(payload?.filename || 'report.txt');
  const contentType = payload?.contentType || 'application/octet-stream';
  const headers = {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${safeFilename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (String(contentType).toLowerCase().startsWith('text/html')) {
    headers['Content-Security-Policy'] = EXPORT_HTML_CSP;
  }
  res.writeHead(200, headers);
  res.end(payload?.body ?? '');
  return true;
}

function parseBoolParam(val) {
  if (val === null || val === undefined || val === '') return false;
  const s = String(val).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes';
}

function parseOptionalInt(val) {
  if (val === null || val === undefined || val === '') return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? Math.floor(num) : undefined;
}

function parseOptionalNumber(val) {
  if (val === null || val === undefined || val === '') return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? num : undefined;
}

function requireService(svc, label, HttpError) {
  if (!svc) {
    throw new HttpError(503, `Service unavailable: ${label}`, { code: 'service_unavailable' });
  }
  return svc;
}

function toHttpError(err, HttpError) {
  if (err instanceof HttpError) return err;
  if (err?.code === 'BUILTIN_PROTECTED') {
    return new HttpError(403, err.message || 'Built-in resource is protected', { code: err.code });
  }
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 600) {
    return new HttpError(err.status, err.message || 'Request failed', {
      code: err.code || null,
      details: err.missingVariables ? { missingVariables: err.missingVariables } : undefined,
    });
  }
  return err;
}

export async function handleV7Routes({
  req,
  res,
  url,
  method,
  pathname,
  services,
  sendJson,
  readJsonBody,
  safeDecodeParam,
  HttpError,
  authResult = null,
  assertBridgeModelsAuthorized = null,
}) {
  if (!V7_PREFIXES.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`))) {
    return false;
  }

  const m = String(method || 'GET').toUpperCase();
  const defaultWorkspace = services?.workspacePath || process.cwd();

  try {
    // =========================================================================
    // Knowledge Base / FTS5 RAG (/api/v1/knowledge/*)
    // =========================================================================
    if (pathname === '/api/v1/knowledge/stats' && m === 'GET') {
      const kb = requireService(services.knowledge, 'knowledge', HttpError);
      sendJson(res, 200, { stats: kb.getStats() });
      return true;
    }

    if (pathname === '/api/v1/knowledge/documents' && m === 'GET') {
      const kb = requireService(services.knowledge, 'knowledge', HttpError);
      const collection = url.searchParams.get('collection') || null;
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      sendJson(res, 200, {
        documents: kb.listDocuments({ collection, ...(limit !== undefined ? { limit } : {}) }),
      });
      return true;
    }

    if (pathname === '/api/v1/knowledge/documents' && m === 'POST') {
      const kb = requireService(services.knowledge, 'knowledge', HttpError);
      const body = await readJsonBody(req);
      const { doc, skipped } = kb.ingestDocument(body);
      sendJson(res, 201, { doc, skipped });
      return true;
    }

    if (pathname === '/api/v1/knowledge/index-workspace' && m === 'POST') {
      const kb = requireService(services.knowledge, 'knowledge', HttpError);
      const body = await readJsonBody(req);
      const resolvedDefault = path.resolve(defaultWorkspace);
      let requestedWorkspace = resolvedDefault;
      if (body.workspacePath !== undefined && body.workspacePath !== null && body.workspacePath !== '') {
        if (typeof body.workspacePath !== 'string' || !body.workspacePath.trim()) {
          throw new HttpError(400, 'workspacePath must be a non-empty string', { code: 'invalid_workspace' });
        }
        requestedWorkspace = path.resolve(resolvedDefault, body.workspacePath);
        if (!isPathInsideWorkspace(resolvedDefault, requestedWorkspace)) {
          throw new HttpError(403, 'Custom workspacePath must reside inside the configured server workspace', {
            code: 'workspace_forbidden',
          });
        }
      }
      const maxFiles = parseBoundedInt(body.maxFiles, 200, 1, 500);
      const maxFileBytes = parseBoundedInt(body.maxFileBytes, 256 * 1024, 1024, 512 * 1024);
      let extensions;
      if (body.extensions !== undefined) {
        if (!Array.isArray(body.extensions)) {
          throw new HttpError(400, 'extensions must be an array of file extensions', { code: 'invalid_extensions' });
        }
        const filtered = body.extensions
          .map((e) => {
            const lower = String(e || '').trim().toLowerCase();
            return lower ? (lower.startsWith('.') ? lower : `.${lower}`) : '';
          })
          .filter((e) => SAFE_INDEX_EXTS.has(e));
        if (body.extensions.length > 0 && filtered.length === 0) {
          throw new HttpError(400, 'No allowed extensions specified', { code: 'invalid_extensions' });
        }
        if (filtered.length > 0) extensions = [...new Set(filtered)];
      }
      const result = kb.indexWorkspace({
        workspacePath: requestedWorkspace,
        collection: body.collection,
        maxFiles,
        maxFileBytes,
        pruneMissing: body.pruneMissing !== undefined ? Boolean(body.pruneMissing) : true,
        ...(extensions ? { extensions } : {}),
      });
      sendJson(res, 200, { result });
      return true;
    }

    if (pathname === '/api/v1/knowledge/search' && m === 'POST') {
      const kb = requireService(services.knowledge, 'knowledge', HttpError);
      const body = await readJsonBody(req);
      const results = kb.search(body.query, {
        collection: body.collection ?? null,
        tags: body.tags ?? null,
        topK: body.topK,
        minScore: body.minScore,
      });
      sendJson(res, 200, { results });
      return true;
    }

    if (pathname === '/api/v1/knowledge/retrieve' && m === 'POST') {
      const kb = requireService(services.knowledge, 'knowledge', HttpError);
      const body = await readJsonBody(req);
      const context = kb.retrieveContext(body.query, {
        collection: body.collection ?? null,
        topK: body.topK,
        maxChars: body.maxChars,
      });
      sendJson(res, 200, { context });
      return true;
    }

    const kbDocMatch = pathname.match(/^\/api\/v1\/knowledge\/documents\/([^/]+)$/);
    if (kbDocMatch) {
      const id = safeDecodeParam(kbDocMatch[1]);
      if (m === 'GET') {
        const kb = requireService(services.knowledge, 'knowledge', HttpError);
        const doc = kb.getDocument(id);
        if (!doc) throw new HttpError(404, `Knowledge document not found: ${id}`);
        sendJson(res, 200, { doc });
        return true;
      }
      if (m === 'DELETE') {
        const kb = requireService(services.knowledge, 'knowledge', HttpError);
        const deleted = kb.deleteDocument(id);
        if (!deleted) throw new HttpError(404, `Knowledge document not found: ${id}`);
        sendJson(res, 200, { ok: true, id });
        return true;
      }
    }

    // =========================================================================
    // Long-Term Memory (/api/v1/memories/*)
    // =========================================================================
    if (pathname === '/api/v1/memories/stats' && m === 'GET') {
      const mem = requireService(services.memory, 'memory', HttpError);
      sendJson(res, 200, { stats: mem.getStats() });
      return true;
    }

    if (pathname === '/api/v1/memories/recall' && m === 'POST') {
      const mem = requireService(services.memory, 'memory', HttpError);
      const body = await readJsonBody(req);
      const memories = mem.recall(body.query ?? '', {
        scope: body.scope ?? null,
        kinds: body.kinds ?? null,
        topK: body.topK,
        includePinned: body.includePinned !== undefined ? Boolean(body.includePinned) : true,
      });
      sendJson(res, 200, { memories });
      return true;
    }

    if (pathname === '/api/v1/memories/extract' && m === 'POST') {
      const mem = requireService(services.memory, 'memory', HttpError);
      const body = await readJsonBody(req);
      const result = mem.extractFromSession(body.sessionId, {
        maxMemories: body.maxMemories,
        scope: body.scope,
      });
      sendJson(res, 200, { result });
      return true;
    }

    if (pathname === '/api/v1/memories' && m === 'GET') {
      const mem = requireService(services.memory, 'memory', HttpError);
      const scope = url.searchParams.get('scope') || null;
      const kind = url.searchParams.get('kind') || null;
      const pinnedOnly = parseBoolParam(url.searchParams.get('pinnedOnly'));
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      sendJson(res, 200, {
        memories: mem.list({
          scope,
          kind,
          pinnedOnly,
          ...(limit !== undefined ? { limit } : {}),
        }),
      });
      return true;
    }

    if (pathname === '/api/v1/memories' && m === 'POST') {
      const mem = requireService(services.memory, 'memory', HttpError);
      const body = await readJsonBody(req);
      const memory = mem.remember(body);
      sendJson(res, 201, { memory });
      return true;
    }

    const memPinMatch = pathname.match(/^\/api\/v1\/memories\/([^/]+)\/pin$/);
    if (memPinMatch && m === 'POST') {
      const mem = requireService(services.memory, 'memory', HttpError);
      const id = safeDecodeParam(memPinMatch[1]);
      const body = await readJsonBody(req);
      const memory = mem.togglePin(id, body.pinned);
      if (!memory) throw new HttpError(404, `Memory not found: ${id}`);
      sendJson(res, 200, { memory });
      return true;
    }

    const memMatch = pathname.match(/^\/api\/v1\/memories\/([^/]+)$/);
    if (memMatch) {
      const id = safeDecodeParam(memMatch[1]);
      if (m === 'GET') {
        const mem = requireService(services.memory, 'memory', HttpError);
        const memory = mem.get(id);
        if (!memory) throw new HttpError(404, `Memory not found: ${id}`);
        sendJson(res, 200, { memory });
        return true;
      }
      if (m === 'PATCH') {
        const mem = requireService(services.memory, 'memory', HttpError);
        const body = await readJsonBody(req);
        const memory = mem.update(id, body);
        if (!memory) throw new HttpError(404, `Memory not found: ${id}`);
        sendJson(res, 200, { memory });
        return true;
      }
      if (m === 'DELETE') {
        const mem = requireService(services.memory, 'memory', HttpError);
        const outcome = mem.remove(id);
        if (!outcome?.removed) throw new HttpError(404, `Memory not found: ${id}`);
        sendJson(res, 200, { ok: true, id });
        return true;
      }
    }

    // =========================================================================
    // Prompt Studio (/api/v1/prompts/*)
    // =========================================================================
    if (pathname === '/api/v1/prompts' && m === 'GET') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const category = url.searchParams.get('category') || null;
      sendJson(res, 200, { templates: studio.listTemplates({ category }) });
      return true;
    }

    if (pathname === '/api/v1/prompts' && m === 'POST') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const body = await readJsonBody(req);
      const template = studio.createTemplate(body);
      sendJson(res, 201, { template });
      return true;
    }

    const promptVerMatch = pathname.match(/^\/api\/v1\/prompts\/([^/]+)\/versions$/);
    if (promptVerMatch && m === 'POST') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const id = safeDecodeParam(promptVerMatch[1]);
      const body = await readJsonBody(req);
      const version = studio.addVersion(id, body);
      sendJson(res, 201, { version });
      return true;
    }

    const promptActivateMatch = pathname.match(/^\/api\/v1\/prompts\/([^/]+)\/activate$/);
    if (promptActivateMatch && m === 'POST') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const id = safeDecodeParam(promptActivateMatch[1]);
      const body = await readJsonBody(req);
      const template = studio.activateVersion(id, body.version);
      sendJson(res, 200, { template });
      return true;
    }

    const promptRenderMatch = pathname.match(/^\/api\/v1\/prompts\/([^/]+)\/render$/);
    if (promptRenderMatch && m === 'POST') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const id = safeDecodeParam(promptRenderMatch[1]);
      const body = await readJsonBody(req);
      const rendered = studio.render(id, {
        version: body.version ?? null,
        vars: body.vars || {},
        strict: Boolean(body.strict),
      });
      sendJson(res, 200, { rendered });
      return true;
    }

    const promptDiffMatch = pathname.match(/^\/api\/v1\/prompts\/([^/]+)\/diff$/);
    if (promptDiffMatch && m === 'GET') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const id = safeDecodeParam(promptDiffMatch[1]);
      const versionA = parseOptionalInt(url.searchParams.get('versionA'));
      const versionB = parseOptionalInt(url.searchParams.get('versionB'));
      if (versionA === undefined || versionB === undefined) {
        throw new HttpError(400, 'versionA and versionB query parameters are required');
      }
      const diff = studio.diffVersions(id, versionA, versionB);
      sendJson(res, 200, { diff });
      return true;
    }

    const promptAbMatch = pathname.match(/^\/api\/v1\/prompts\/([^/]+)\/ab-test$/);
    if (promptAbMatch && m === 'POST') {
      const studio = requireService(services.prompts, 'prompts', HttpError);
      const id = safeDecodeParam(promptAbMatch[1]);
      const body = await readJsonBody(req);
      if (typeof assertBridgeModelsAuthorized === 'function') {
        assertBridgeModelsAuthorized([body.modelId, body.judgeModelId]);
      }
      const abTest = await studio.runAbTest({
        templateId: id,
        versionA: body.versionA,
        versionB: body.versionB,
        modelId: body.modelId || null,
        vars: body.vars || {},
        judgeModelId: body.judgeModelId || null,
      });
      sendJson(res, 200, { abTest });
      return true;
    }

    const promptMatch = pathname.match(/^\/api\/v1\/prompts\/([^/]+)$/);
    if (promptMatch) {
      const id = safeDecodeParam(promptMatch[1]);
      if (m === 'GET') {
        const studio = requireService(services.prompts, 'prompts', HttpError);
        const template = studio.getTemplate(id);
        if (!template) throw new HttpError(404, `Prompt template not found: ${id}`);
        sendJson(res, 200, { template });
        return true;
      }
      if (m === 'DELETE') {
        const studio = requireService(services.prompts, 'prompts', HttpError);
        studio.deleteTemplate(id);
        sendJson(res, 200, { ok: true });
        return true;
      }
    }

    // =========================================================================
    // Observability & OTLP (/api/v1/observability/*)
    // =========================================================================
    if (pathname === '/api/v1/observability/traces' && m === 'GET') {
      const obs = requireService(services.observability, 'observability', HttpError);
      const sessionId = url.searchParams.get('sessionId') || null;
      const kind = url.searchParams.get('kind') || null;
      const status = url.searchParams.get('status') || null;
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      sendJson(res, 200, {
        traces: obs.listTraces({
          sessionId,
          kind,
          status,
          ...(limit !== undefined ? { limit } : {}),
        }),
      });
      return true;
    }

    const obsTraceMatch = pathname.match(/^\/api\/v1\/observability\/traces\/([^/]+)$/);
    if (obsTraceMatch && m === 'GET') {
      const obs = requireService(services.observability, 'observability', HttpError);
      const traceId = safeDecodeParam(obsTraceMatch[1]);
      const spans = obs.getTraceWaterfall(traceId);
      sendJson(res, 200, { spans });
      return true;
    }

    if (pathname === '/api/v1/observability/metrics' && m === 'GET') {
      const obs = requireService(services.observability, 'observability', HttpError);
      const windowHours = parseOptionalNumber(url.searchParams.get('windowHours')) ?? 24;
      sendJson(res, 200, { metrics: obs.getMetrics({ windowHours }) });
      return true;
    }

    if (pathname === '/api/v1/observability/anomalies' && m === 'GET') {
      const obs = requireService(services.observability, 'observability', HttpError);
      const windowHours = parseOptionalNumber(url.searchParams.get('windowHours')) ?? 24;
      const { anomalies, checkedAt } = obs.detectAnomalies({ windowHours });
      sendJson(res, 200, { anomalies, checkedAt });
      return true;
    }

    if (pathname === '/api/v1/observability/export-otlp' && m === 'GET') {
      const obs = requireService(services.observability, 'observability', HttpError);
      const traceId = url.searchParams.get('traceId') || null;
      const limit = parseOptionalInt(url.searchParams.get('limit')) ?? 200;
      sendJson(res, 200, obs.exportOtlpJson({ traceId, limit }));
      return true;
    }

    if (pathname === '/api/v1/observability/prune' && m === 'POST') {
      const obs = requireService(services.observability, 'observability', HttpError);
      const body = await readJsonBody(req);
      const result = obs.pruneOldSpans(body.maxDays);
      sendJson(res, 200, { result });
      return true;
    }

    // =========================================================================
    // Code Intelligence (/api/v1/code-intel/*)
    // =========================================================================
    if (pathname === '/api/v1/code-intel/scan' && m === 'GET') {
      const ci = requireService(services.codeIntel, 'codeIntel', HttpError);
      const scopes = Array.isArray(authResult?.scopes) ? authResult.scopes : [];
      const canForce = !authResult || scopes.includes('admin') || scopes.includes('orchestrate');
      const force = canForce && parseBoolParam(url.searchParams.get('force'));
      const scan = ci.scan({ workspacePath: defaultWorkspace, force });
      sendJson(res, 200, { scan });
      return true;
    }

    if (pathname === '/api/v1/code-intel/hotspots' && m === 'GET') {
      const ci = requireService(services.codeIntel, 'codeIntel', HttpError);
      const scan = ci.scan({ workspacePath: defaultWorkspace });
      sendJson(res, 200, { hotspots: scan.hotspots, stats: scan.stats });
      return true;
    }

    if (pathname === '/api/v1/code-intel/cycles' && m === 'GET') {
      const ci = requireService(services.codeIntel, 'codeIntel', HttpError);
      const scan = ci.scan({ workspacePath: defaultWorkspace });
      sendJson(res, 200, { cycles: scan.cycles, stats: scan.stats });
      return true;
    }

    if (pathname === '/api/v1/code-intel/symbols' && m === 'GET') {
      const ci = requireService(services.codeIntel, 'codeIntel', HttpError);
      const q = url.searchParams.get('q') || '';
      const kind = url.searchParams.get('kind') || null;
      const limit = parseOptionalInt(url.searchParams.get('limit'));
      const symbols = ci.searchSymbols(q, {
        workspacePath: defaultWorkspace,
        kind,
        ...(limit !== undefined ? { limit } : {}),
      });
      sendJson(res, 200, { symbols });
      return true;
    }

    if (pathname === '/api/v1/code-intel/file' && m === 'GET') {
      const ci = requireService(services.codeIntel, 'codeIntel', HttpError);
      const relPath = url.searchParams.get('path') || '';
      if (!relPath.trim()) {
        throw new HttpError(400, 'path query parameter is required');
      }
      const file = ci.getFileSummary(relPath, { workspacePath: defaultWorkspace });
      if (!file) throw new HttpError(404, `File not found in scan index: ${relPath}`);
      sendJson(res, 200, { file });
      return true;
    }

    // =========================================================================
    // Report Exports (/api/v1/exports/*)
    // =========================================================================
    const exportSwarmMatch = pathname.match(/^\/api\/v1\/exports\/swarm\/([^/]+)$/);
    if (exportSwarmMatch && m === 'GET') {
      const swarmEngine = requireService(services.swarmEngine, 'swarmEngine', HttpError);
      const id = safeDecodeParam(exportSwarmMatch[1]);
      const format = url.searchParams.get('format') || 'markdown';
      const detail = swarmEngine.getSwarm(id);
      if (!detail) throw new HttpError(404, `Swarm not found: ${id}`);
      sendExportDownload(res, exportSwarmReport(detail, format));
      return true;
    }

    const exportEvalMatch = pathname.match(/^\/api\/v1\/exports\/eval\/([^/]+)$/);
    if (exportEvalMatch && m === 'GET') {
      const evalEngine = requireService(services.evalEngine, 'evalEngine', HttpError);
      const id = safeDecodeParam(exportEvalMatch[1]);
      const format = url.searchParams.get('format') || 'markdown';
      const detail = evalEngine.getRun(id);
      if (!detail) throw new HttpError(404, `Eval run not found: ${id}`);
      sendExportDownload(res, exportEvalReport(detail, format));
      return true;
    }

    const exportSessionMatch = pathname.match(/^\/api\/v1\/exports\/session\/([^/]+)$/);
    if (exportSessionMatch && m === 'GET') {
      const engine = requireService(services.engine, 'engine', HttpError);
      const id = safeDecodeParam(exportSessionMatch[1]);
      const format = url.searchParams.get('format') || 'markdown';
      const session = engine.getSession(id);
      if (!session) throw new HttpError(404, `Session not found: ${id}`);
      let timeline = [];
      if (services.trajectory && typeof services.trajectory.getTimeline === 'function') {
        try {
          const tl = services.trajectory.getTimeline(id, { includePayloads: true });
          timeline = Array.isArray(tl?.timeline) ? tl.timeline : (Array.isArray(tl) ? tl : []);
        } catch {
          timeline = [];
        }
      }
      sendExportDownload(res, exportSessionReport(session, timeline, format));
      return true;
    }

    if (pathname === '/api/v1/exports/code-intel' && m === 'GET') {
      const ci = requireService(services.codeIntel, 'codeIntel', HttpError);
      const format = url.searchParams.get('format') || 'markdown';
      const scan = ci.scan({ workspacePath: defaultWorkspace });
      sendExportDownload(res, exportCodeIntelReport(scan, format));
      return true;
    }

    // =========================================================================
    // Security Audit & Secret Scanner (/api/v1/security/*)
    // =========================================================================
    if (pathname === '/api/v1/security/audit' && m === 'GET') {
      const sec = requireService(services.securityAudit, 'securityAudit', HttpError);
      const includeTests = parseBoolParam(url.searchParams.get('includeTests'));
      const audit = sec.runFullAudit({ workspacePath: defaultWorkspace, includeTests });
      sendJson(res, 200, { audit });
      return true;
    }

    if (pathname === '/api/v1/security/scan' && m === 'POST') {
      const sec = requireService(services.securityAudit, 'securityAudit', HttpError);
      const body = await readJsonBody(req);
      const resolvedDefault = path.resolve(defaultWorkspace);
      let requestedWorkspace = resolvedDefault;
      if (body.workspacePath !== undefined && body.workspacePath !== null && body.workspacePath !== '') {
        if (typeof body.workspacePath !== 'string' || !body.workspacePath.trim()) {
          throw new HttpError(400, 'workspacePath must be a non-empty string', { code: 'invalid_workspace' });
        }
        requestedWorkspace = path.resolve(resolvedDefault, body.workspacePath);
        if (!isPathInsideWorkspace(resolvedDefault, requestedWorkspace)) {
          throw new HttpError(403, 'Custom workspacePath must reside inside the configured server workspace', {
            code: 'workspace_forbidden',
          });
        }
      }
      const maxFiles = parseBoundedInt(body.maxFiles, 300, 1, 500);
      const maxFileBytes = parseBoundedInt(body.maxFileBytes, 256 * 1024, 1024, 512 * 1024);
      const result = sec.scanWorkspaceSecrets({
        workspacePath: requestedWorkspace,
        maxFiles,
        maxFileBytes,
        includeTests: Boolean(body.includeTests),
      });
      sendJson(res, 200, { result });
      return true;
    }

    if (pathname === '/api/v1/security/report' && m === 'GET') {
      const sec = requireService(services.securityAudit, 'securityAudit', HttpError);
      const includeTests = parseBoolParam(url.searchParams.get('includeTests'));
      const format = String(url.searchParams.get('format') || 'markdown').trim().toLowerCase();
      const audit = sec.runFullAudit({ workspacePath: defaultWorkspace, includeTests });
      if (format === 'json') {
        sendJson(res, 200, { audit });
        return true;
      }
      const markdown = sec.toMarkdownReport(audit);
      sendExportDownload(res, {
        filename: 'omni-security-report.md',
        contentType: 'text/markdown; charset=utf-8',
        body: markdown,
      });
      return true;
    }

    return false;
  } catch (err) {
    throw toHttpError(err, HttpError);
  }
}
