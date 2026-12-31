/**
 * OmniAgent Platform v7.0 Ω — Multi-Format Report Exporter
 * Zero external dependencies — Node.js built-ins only.
 * Produces Markdown, self-contained print-ready dark/aurora HTML (zero CDN, zero inline JS),
 * and structured JSON reports for Swarms, Evals, Sessions, and Code Intelligence scans.
 */

const MIME_BY_FORMAT = Object.freeze({
  markdown: 'text/markdown; charset=utf-8',
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
});

const EXT_BY_FORMAT = Object.freeze({
  markdown: 'md',
  html: 'html',
  json: 'json',
});

function sanitizeFilename(name) {
  const cleaned = String(name ?? 'report')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '')
    .slice(0, 120);
  return cleaned || 'report';
}

function normalizeFormat(format = 'markdown') {
  const raw = String(format ?? 'markdown').trim().toLowerCase();
  if (raw === 'md' || raw === 'markdown' || raw === '') return 'markdown';
  if (raw === 'html') return 'html';
  if (raw === 'json') return 'json';
  const err = new Error(`Unsupported export format "${format}". Expected one of: markdown, html, json`);
  err.status = 400;
  err.code = 'INVALID_EXPORT_FORMAT';
  throw err;
}

function makeExportResult(baseName, format, body) {
  return {
    contentType: MIME_BY_FORMAT[format],
    filename: sanitizeFilename(`${baseName}.${EXT_BY_FORMAT[format]}`),
    body,
  };
}

function formatUsd(val) {
  const num = Number(val || 0);
  if (!Number.isFinite(num) || num === 0) return '$0.0000';
  if (Math.abs(num) < 0.01) return `$${num.toFixed(6)}`;
  return `$${num.toFixed(4)}`;
}

function formatDurationMs(ms) {
  const num = Math.max(0, Number(ms || 0));
  if (!Number.isFinite(num)) return '0ms';
  if (num < 1000) return `${Math.round(num)}ms`;
  if (num < 60_000) return `${(num / 1000).toFixed(2)}s`;
  const mins = Math.floor(num / 60_000);
  const secs = ((num % 60_000) / 1000).toFixed(1);
  return `${mins}m ${secs}s`;
}

function formatInt(val) {
  const num = Number(val || 0);
  return Number.isFinite(num) ? Math.round(num).toLocaleString('en-US') : '0';
}

function mdCell(val) {
  return String(val ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function safeJsonStringify(value, indent = undefined) {
  const stack = [];
  try {
    const serialized = JSON.stringify(
      value,
      function (_key, val) {
        if (typeof val === 'bigint') return val.toString();
        if (val instanceof Error) {
          return { name: val.name, message: val.message, stack: val.stack };
        }
        if (val && typeof val === 'object') {
          const thisPos = stack.indexOf(this);
          if (thisPos !== -1) stack.splice(thisPos + 1);
          else stack.length = 0;
          if (stack.includes(val)) return '[Circular]';
          stack.push(val);
        }
        return val;
      },
      indent
    );
    return serialized === undefined ? 'null' : serialized;
  } catch {
    return JSON.stringify({ error: 'unserializable_payload' }, null, indent);
  }
}

function formatPassRate(val) {
  if (val === undefined || val === null || val === '') return '-';
  const prNum = Number(val);
  if (!Number.isFinite(prNum)) return '-';
  return prNum > 0 && prNum < 1
    ? `${(prNum * 100).toFixed(1)}%`
    : `${prNum.toFixed(1)}%`;
}

function statusBadgeClass(status) {
  const s = String(status || '').toLowerCase();
  if (['completed', 'ok', 'passed', 'approved', 'done', 'success'].includes(s)) return 'badge-ok';
  if (['failed', 'error', 'rejected', 'critical'].includes(s)) return 'badge-err';
  if (['running', 'active', 'pending', 'awaiting_plan', 'warning'].includes(s)) return 'badge-warn';
  if (['aborted', 'cancelled', 'skipped'].includes(s)) return 'badge-muted';
  return 'badge-info';
}

function renderBadge(label, explicitClass = null) {
  const cls = explicitClass || statusBadgeClass(label);
  return `<span class="badge ${cls}">${escapeHtml(label || 'unknown')}</span>`;
}

function renderKpiGrid(items) {
  if (!Array.isArray(items) || items.length === 0) return '';
  const cards = items
    .map(
      (item) => `
      <div class="kpi">
        <div class="kpi-label">${escapeHtml(item.label)}</div>
        <div class="kpi-value">${escapeHtml(item.value)}</div>
        ${item.hint ? `<div class="kpi-hint">${escapeHtml(item.hint)}</div>` : ''}
      </div>`
    )
    .join('');
  return `<div class="kpi-grid">${cards}</div>`;
}

function renderTable(headers, rows, alignRightIndices = []) {
  const rightSet = new Set(alignRightIndices);
  const thead = headers
    .map((h, i) => `<th${rightSet.has(i) ? ' class="num"' : ''}>${escapeHtml(h)}</th>`)
    .join('');
  const tbody = rows.length
    ? rows
        .map(
          (row) =>
            `<tr>${row
              .map((cell, i) => {
                const cls = rightSet.has(i) ? ' class="num"' : '';
                const rawHtml = cell && typeof cell === 'object' && cell.__html !== undefined
                  ? cell.__html
                  : escapeHtml(cell ?? '');
                return `<td${cls}>${rawHtml}</td>`;
              })
              .join('')}</tr>`
        )
        .join('')
    : `<tr><td colspan="${headers.length}" class="empty">No data recorded.</td></tr>`;

  return `<div class="table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`;
}

function htmlRaw(str) {
  return { __html: str };
}

function truncateText(str, maxChars = 1200) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, maxChars - 1)}…`;
}

/**
 * Escape HTML special characters (`&`, `<`, `>`, `"`, `'`).
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Wrap HTML body content in a self-contained, print-ready dark/aurora HTML report.
 * Zero external CDN links and zero inline JavaScript.
 */
export function wrapHtmlReport({ title, subtitle = '', bodyHtml = '', generatedAt = null } = {}) {
  const safeTitle = escapeHtml(title || 'OmniAgent Report');
  const safeSubtitle = subtitle ? `<p class="subtitle">${escapeHtml(subtitle)}</p>` : '';
  const ts = generatedAt || new Date().toISOString();

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none';">
<title>${safeTitle}</title>
<style>
  :root {
    --bg: #070b14;
    --surface: rgba(15, 23, 42, 0.84);
    --surface-solid: #0f172a;
    --border: rgba(148, 163, 184, 0.18);
    --text: #e2e8f0;
    --muted: #94a3b8;
    --accent: #38bdf8;
    --accent-2: #a78bfa;
    --ok: #34d399;
    --warn: #fbbf24;
    --err: #fb7185;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }
  body {
    background-image:
      radial-gradient(ellipse 80% 50% at 15% -5%, rgba(56, 189, 248, 0.16), transparent 60%),
      radial-gradient(ellipse 70% 45% at 85% 0%, rgba(167, 139, 250, 0.15), transparent 60%),
      radial-gradient(ellipse 60% 40% at 50% 100%, rgba(52, 211, 153, 0.08), transparent 60%);
    min-height: 100vh;
    padding: 28px 20px 56px;
  }
  .container {
    max-width: 1120px;
    margin: 0 auto;
  }
  header.report-header {
    padding: 26px 28px;
    border-radius: 16px;
    background: linear-gradient(135deg, rgba(15, 23, 42, 0.92), rgba(30, 27, 75, 0.72));
    border: 1px solid rgba(56, 189, 248, 0.24);
    box-shadow: 0 20px 45px rgba(2, 6, 23, 0.55);
    margin-bottom: 24px;
  }
  .brand-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin-bottom: 10px;
  }
  .brand {
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--accent);
  }
  .timestamp {
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  h1 {
    margin: 0;
    font-size: 26px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #f8fafc;
  }
  .subtitle {
    margin: 8px 0 0;
    color: #cbd5e1;
    font-size: 14px;
  }
  section.card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 14px;
    padding: 20px 22px;
    margin-bottom: 18px;
    box-shadow: 0 8px 24px rgba(2, 6, 23, 0.35);
    page-break-inside: avoid;
  }
  h2 {
    margin: 0 0 14px;
    font-size: 17px;
    font-weight: 600;
    color: #f1f5f9;
    border-bottom: 1px solid var(--border);
    padding-bottom: 8px;
  }
  h3 {
    margin: 14px 0 8px;
    font-size: 14px;
    font-weight: 600;
    color: #e2e8f0;
  }
  p { margin: 6px 0 10px; }
  .muted { color: var(--muted); font-size: 13px; }
  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  .kpi {
    background: rgba(15, 23, 42, 0.9);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
  }
  .kpi-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--muted);
    margin-bottom: 4px;
  }
  .kpi-value {
    font-size: 20px;
    font-weight: 700;
    color: #f8fafc;
    font-variant-numeric: tabular-nums;
  }
  .kpi-hint {
    font-size: 11px;
    color: var(--muted);
    margin-top: 2px;
  }
  .table-wrap {
    overflow-x: auto;
    border-radius: 10px;
    border: 1px solid var(--border);
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th, td {
    padding: 9px 12px;
    text-align: left;
    border-bottom: 1px solid rgba(148, 163, 184, 0.12);
    vertical-align: top;
  }
  th {
    background: rgba(30, 41, 59, 0.8);
    color: #cbd5e1;
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    white-space: nowrap;
  }
  tr:last-child td { border-bottom: none; }
  tbody tr:nth-child(even) td { background: rgba(30, 41, 59, 0.24); }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .empty { text-align: center; color: var(--muted); padding: 18px; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    font-size: 12px;
    background: rgba(30, 41, 59, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.18);
    padding: 1px 5px;
    border-radius: 5px;
    color: #bae6fd;
  }
  pre {
    margin: 8px 0 12px;
    padding: 12px 14px;
    background: #020617;
    border: 1px solid rgba(148, 163, 184, 0.2);
    border-radius: 10px;
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    font-size: 12px;
    line-height: 1.5;
    color: #cbd5e1;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .badge {
    display: inline-block;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    white-space: nowrap;
  }
  .badge-ok { background: rgba(52, 211, 153, 0.16); color: #6ee7b7; border: 1px solid rgba(52, 211, 153, 0.35); }
  .badge-err { background: rgba(251, 113, 133, 0.16); color: #fda4af; border: 1px solid rgba(251, 113, 133, 0.35); }
  .badge-warn { background: rgba(251, 191, 36, 0.16); color: #fde68a; border: 1px solid rgba(251, 191, 36, 0.35); }
  .badge-muted { background: rgba(148, 163, 184, 0.15); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.3); }
  .badge-info { background: rgba(56, 189, 248, 0.16); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.35); }
  ul.clean-list {
    margin: 6px 0 0;
    padding-left: 18px;
  }
  ul.clean-list li { margin-bottom: 5px; }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: 8px 18px;
    font-size: 13px;
  }
  .meta-item strong { color: #cbd5e1; }
  .footer {
    margin-top: 26px;
    text-align: center;
    font-size: 12px;
    color: var(--muted);
  }
  @media print {
    body {
      background: #ffffff !important;
      color: #0f172a !important;
      padding: 12px;
    }
    header.report-header, section.card, .kpi {
      background: #ffffff !important;
      color: #0f172a !important;
      border: 1px solid #cbd5e1 !important;
      box-shadow: none !important;
    }
    h1, h2, h3, .kpi-value { color: #0f172a !important; }
    .subtitle, .muted, .kpi-label, .kpi-hint, .timestamp, .footer { color: #475569 !important; }
    .brand { color: #0284c7 !important; }
    th { background: #f1f5f9 !important; color: #1e293b !important; }
    tbody tr:nth-child(even) td { background: #f8fafc !important; }
    td, th { border-color: #cbd5e1 !important; }
    code, pre {
      background: #f8fafc !important;
      color: #0f172a !important;
      border-color: #cbd5e1 !important;
    }
    .badge { border-color: #94a3b8 !important; color: #0f172a !important; background: #f1f5f9 !important; }
  }
</style>
</head>
<body>
  <div class="container">
    <header class="report-header">
      <div class="brand-row">
        <div class="brand">OmniAgent Platform v7.0 Ω</div>
        <div class="timestamp">Generated: ${escapeHtml(ts)}</div>
      </div>
      <h1>${safeTitle}</h1>
      ${safeSubtitle}
    </header>
    <main>
      ${bodyHtml}
    </main>
    <footer class="footer">
      Self-contained report generated by OmniAgent Platform · Zero external dependencies
    </footer>
  </div>
</body>
</html>`;
}

/**
 * Export a Swarm run report in `markdown`, `html`, or `json`.
 */
export function exportSwarmReport(swarmDetail, format = 'markdown') {
  const fmt = normalizeFormat(format);
  const swarm = swarmDetail?.swarm || swarmDetail || {};
  const nodes = Array.isArray(swarmDetail?.nodes) ? swarmDetail.nodes : [];
  const blackboard = swarmDetail?.blackboard ?? swarm.blackboard ?? {};
  const messages = Array.isArray(swarmDetail?.messages) ? swarmDetail.messages : [];
  const artifacts = Array.isArray(swarmDetail?.artifacts) ? swarmDetail.artifacts : (Array.isArray(swarm.artifacts) ? swarm.artifacts : []);
  const generatedAt = new Date().toISOString();
  const baseName = `swarm-${swarm.id || 'report'}`;

  if (fmt === 'json') {
    return makeExportResult(
      baseName,
      fmt,
      safeJsonStringify({ generatedAt, swarm, nodes, blackboard, messages, artifacts }, 2)
    );
  }

  const totalInput = nodes.reduce((sum, n) => sum + Number(n.inputTokens || 0), 0);
  const totalOutput = nodes.reduce((sum, n) => sum + Number(n.outputTokens || 0), 0);
  const totalCached = nodes.reduce((sum, n) => sum + Number(n.cachedTokens || 0), 0);
  const totalCost = swarm.spentUsd !== undefined
    ? Number(swarm.spentUsd || 0)
    : nodes.reduce((sum, n) => sum + Number(n.costUsd || 0), 0);
  const cacheRate = totalInput > 0 ? ((totalCached / totalInput) * 100).toFixed(1) : '0.0';
  const bbEntries = blackboard && typeof blackboard === 'object' ? Object.entries(blackboard) : [];

  if (fmt === 'markdown') {
    const lines = [
      `# Swarm Report: ${swarm.name || swarm.id || 'Untitled Swarm'}`,
      '',
      `- **Swarm ID**: \`${swarm.id || 'n/a'}\``,
      `- **Status**: ${swarm.status || 'unknown'}`,
      `- **Goal**: ${swarm.goal || 'n/a'}`,
      `- **Preset**: ${swarm.presetId || 'custom'}`,
      `- **Budget / Spent**: ${formatUsd(swarm.budgetUsd)} / ${formatUsd(totalCost)}`,
      `- **Tokens**: ${formatInt(totalInput)} in / ${formatInt(totalOutput)} out (${cacheRate}% cache hit)`,
      `- **Started At**: ${swarm.startedAt || 'n/a'}`,
      `- **Finished At**: ${swarm.finishedAt || 'in progress'}`,
      `- **Generated At**: ${generatedAt}`,
      '',
    ];

    if (swarm.summary) {
      lines.push('## Summary', '', String(swarm.summary), '');
    }
    if (swarm.errorMessage) {
      lines.push('## Error', '', String(swarm.errorMessage), '');
    }

    lines.push('## Execution Nodes', '');
    if (nodes.length === 0) {
      lines.push('_No nodes recorded._', '');
    } else {
      lines.push(
        '| Node | Role | Model | Status | Attempts | Duration | Tokens (in/out) | Cost |',
        '| :--- | :--- | :--- | :--- | ---: | ---: | ---: | ---: |'
      );
      for (const n of nodes) {
        lines.push(
          `| ${mdCell(n.label || n.id)} | ${mdCell(n.role)} | \`${mdCell(n.modelId)}\` | ${mdCell(n.status)} | ${Number(n.attempts || 0)} | ${formatDurationMs(n.durationMs)} | ${formatInt(n.inputTokens)}/${formatInt(n.outputTokens)} | ${formatUsd(n.costUsd)} |`
        );
      }
      lines.push('');
    }

    if (bbEntries.length > 0) {
      lines.push('## Blackboard', '');
      for (const [k, v] of bbEntries) {
        const rendered = typeof v === 'string' ? v : safeJsonStringify(v, 2);
        lines.push(`### \`${k}\``, '', truncateText(rendered, 1500), '');
      }
    }

    if (artifacts.length > 0) {
      lines.push('## Artifacts', '');
      for (const art of artifacts) {
        const title = art.title || art.id || 'Artifact';
        const content = art.content || (typeof art === 'string' ? art : safeJsonStringify(art, 2));
        lines.push(`### ${title}`, '', truncateText(content, 2000), '');
      }
    }

    if (messages.length > 0) {
      lines.push('## Inter-Agent Messages', '');
      lines.push(
        '| From | To | Topic | Time |',
        '| :--- | :--- | :--- | :--- |'
      );
      for (const m of messages.slice(0, 100)) {
        lines.push(
          `| ${mdCell(m.fromNode)} | ${mdCell(m.toNode || '*')} | ${mdCell(m.topic)} | ${mdCell(m.createdAt)} |`
        );
      }
      lines.push('');
    }

    return makeExportResult(baseName, fmt, lines.join('\n'));
  }

  // HTML
  const kpiHtml = renderKpiGrid([
    { label: 'Status', value: String(swarm.status || 'unknown').toUpperCase() },
    { label: 'Nodes', value: String(nodes.length), hint: `${nodes.filter((n) => n.status === 'completed').length} completed` },
    { label: 'Spent / Budget', value: formatUsd(totalCost), hint: `Budget ${formatUsd(swarm.budgetUsd)}` },
    { label: 'Tokens', value: formatInt(totalInput + totalOutput), hint: `${cacheRate}% cached` },
    { label: 'Messages', value: String(messages.length), hint: `${bbEntries.length} blackboard keys` },
  ]);

  const nodeRows = nodes.map((n) => [
    htmlRaw(`<strong>${escapeHtml(n.label || n.id)}</strong><div class="muted"><code>${escapeHtml(n.id)}</code></div>`),
    n.role || '-',
    htmlRaw(`<code>${escapeHtml(n.modelId || '-')}</code>`),
    htmlRaw(renderBadge(n.status)),
    String(n.attempts ?? 0),
    formatDurationMs(n.durationMs),
    `${formatInt(n.inputTokens)} / ${formatInt(n.outputTokens)}`,
    formatUsd(n.costUsd),
  ]);

  const bodyParts = [
    kpiHtml,
    `<section class="card">
      <h2>Overview</h2>
      <div class="meta-grid">
        <div class="meta-item"><strong>Swarm ID:</strong> <code>${escapeHtml(swarm.id || 'n/a')}</code></div>
        <div class="meta-item"><strong>Preset:</strong> ${escapeHtml(swarm.presetId || 'custom')}</div>
        <div class="meta-item"><strong>Session:</strong> <code>${escapeHtml(swarm.sessionId || 'n/a')}</code></div>
        <div class="meta-item"><strong>Started:</strong> ${escapeHtml(swarm.startedAt || 'n/a')}</div>
        <div class="meta-item"><strong>Finished:</strong> ${escapeHtml(swarm.finishedAt || 'in progress')}</div>
      </div>
      ${swarm.goal ? `<h3>Goal</h3><p>${escapeHtml(swarm.goal)}</p>` : ''}
      ${swarm.summary ? `<h3>Summary</h3><pre>${escapeHtml(swarm.summary)}</pre>` : ''}
      ${swarm.errorMessage ? `<h3>Error</h3><pre>${escapeHtml(swarm.errorMessage)}</pre>` : ''}
    </section>`,
    `<section class="card">
      <h2>Execution Nodes (${nodes.length})</h2>
      ${renderTable(['Node', 'Role', 'Model', 'Status', 'Attempts', 'Duration', 'Tokens (in/out)', 'Cost'], nodeRows, [4, 5, 6, 7])}
    </section>`,
  ];

  if (bbEntries.length > 0) {
    const bbHtml = bbEntries
      .map(([k, v]) => {
        const rendered = typeof v === 'string' ? v : safeJsonStringify(v, 2);
        return `<h3><code>${escapeHtml(k)}</code></h3><pre>${escapeHtml(truncateText(rendered, 2000))}</pre>`;
      })
      .join('');
    bodyParts.push(`<section class="card"><h2>Blackboard (${bbEntries.length})</h2>${bbHtml}</section>`);
  }

  if (artifacts.length > 0) {
    const artHtml = artifacts
      .map((a) => {
        const title = a.title || a.id || 'Artifact';
        const content = a.content || (typeof a === 'string' ? a : safeJsonStringify(a, 2));
        return `<h3>${escapeHtml(title)}</h3><pre>${escapeHtml(truncateText(content, 2500))}</pre>`;
      })
      .join('');
    bodyParts.push(`<section class="card"><h2>Artifacts (${artifacts.length})</h2>${artHtml}</section>`);
  }

  if (messages.length > 0) {
    const msgRows = messages.slice(0, 100).map((m) => [
      m.fromNode || '-',
      m.toNode || '*',
      htmlRaw(renderBadge(m.topic || 'finding', 'badge-info')),
      truncateText(typeof m.payload === 'string' ? m.payload : safeJsonStringify(m.payload ?? {}), 180),
      m.createdAt || '',
    ]);
    bodyParts.push(`<section class="card"><h2>Inter-Agent Messages (${messages.length})</h2>${renderTable(['From', 'To', 'Topic', 'Payload Preview', 'Time'], msgRows)}</section>`);
  }

  const html = wrapHtmlReport({
    title: `Swarm Report — ${swarm.name || swarm.id || 'Untitled'}`,
    subtitle: swarm.goal || '',
    bodyHtml: bodyParts.join('\n'),
    generatedAt,
  });
  return makeExportResult(baseName, fmt, html);
}

/**
 * Export an Eval Arena benchmark report in `markdown`, `html`, or `json`.
 */
export function exportEvalReport(evalDetail, format = 'markdown') {
  const fmt = normalizeFormat(format);
  const run = evalDetail?.run || evalDetail || {};
  const results = Array.isArray(evalDetail?.results) ? evalDetail.results : [];
  const leaderboard = Array.isArray(evalDetail?.leaderboard)
    ? evalDetail.leaderboard
    : (Array.isArray(run.leaderboard) ? run.leaderboard : []);
  const generatedAt = new Date().toISOString();
  const baseName = `eval-${run.id || 'report'}`;

  if (fmt === 'json') {
    return makeExportResult(
      baseName,
      fmt,
      safeJsonStringify({ generatedAt, run, leaderboard, results }, 2)
    );
  }

  const passedCount = results.filter((r) => r.passed).length;
  const passRate = results.length > 0 ? ((passedCount / results.length) * 100).toFixed(1) : '0.0';

  if (fmt === 'markdown') {
    const lines = [
      `# Eval Report: ${run.suiteName || run.suiteId || run.id || 'Benchmark'}`,
      '',
      `- **Run ID**: \`${run.id || 'n/a'}\``,
      `- **Suite**: ${run.suiteName || run.suiteId || 'n/a'} (${run.suiteCategory || 'general'})`,
      `- **Status**: ${run.status || 'unknown'}`,
      `- **Judge Model**: ${run.judgeModelId || 'deterministic / heuristic'}`,
      `- **Cells Completed**: ${Number(run.completedCells || results.length)} / ${Number(run.totalCells || results.length)}`,
      `- **Pass Rate**: ${passRate}% (${passedCount}/${results.length})`,
      `- **Total Cost**: ${formatUsd(run.totalCostUsd)}`,
      `- **Started At**: ${run.startedAt || 'n/a'}`,
      `- **Finished At**: ${run.finishedAt || 'in progress'}`,
      `- **Generated At**: ${generatedAt}`,
      '',
      '## Leaderboard',
      '',
    ];

    if (leaderboard.length === 0) {
      lines.push('_No leaderboard entries._', '');
    } else {
      lines.push(
        '| Rank | Model | Avg Score | Pass Rate | Avg Latency | Avg Cost | Total Cost | Pareto |',
        '| ---: | :--- | ---: | ---: | ---: | ---: | ---: | :---: |'
      );
      leaderboard.forEach((row, idx) => {
        const rank = row.rank ?? row.arenaRank ?? idx + 1;
        const lat = row.avgLatencyMs ?? row.p50LatencyMs ?? 0;
        const isPareto = Boolean(row.pareto ?? row.paretoOptimal);
        const pr = formatPassRate(row.passRate);
        lines.push(
          `| ${rank} | \`${mdCell(row.modelId || row.displayName)}\` | ${Number(row.avgScore ?? row.meanScore ?? 0).toFixed(2)} | ${pr} | ${formatDurationMs(lat)} | ${formatUsd(row.avgCostUsd)} | ${formatUsd(row.totalCostUsd)} | ${isPareto ? 'YES' : '-'} |`
        );
      });
      lines.push('');
    }

    lines.push('## Case Results', '');
    if (results.length === 0) {
      lines.push('_No case results recorded._', '');
    } else {
      lines.push(
        '| Case | Model | Status | Passed | Det. Score | Judge | Final | Latency | Cost |',
        '| :--- | :--- | :--- | :---: | ---: | ---: | ---: | ---: | ---: |'
      );
      for (const r of results.slice(0, 300)) {
        lines.push(
          `| \`${mdCell(r.caseId)}\` | \`${mdCell(r.modelId)}\` | ${mdCell(r.status)} | ${r.passed ? 'PASS' : 'FAIL'} | ${Number(r.deterministicScore || 0).toFixed(1)} | ${r.judgeScore !== null && r.judgeScore !== undefined ? Number(r.judgeScore).toFixed(1) : '-'} | ${Number(r.finalScore || 0).toFixed(1)} | ${formatDurationMs(r.latencyMs)} | ${formatUsd(r.costUsd)} |`
        );
      }
      if (results.length > 300) {
        lines.push('', `_...truncated ${results.length - 300} additional results (use JSON export for full matrix)._`);
      }
      lines.push('');
    }

    return makeExportResult(baseName, fmt, lines.join('\n'));
  }

  // HTML
  const kpiHtml = renderKpiGrid([
    { label: 'Status', value: String(run.status || 'unknown').toUpperCase() },
    { label: 'Pass Rate', value: `${passRate}%`, hint: `${passedCount} / ${results.length} passed` },
    { label: 'Models', value: String(Array.isArray(run.models) ? run.models.length : leaderboard.length) },
    { label: 'Cells', value: `${Number(run.completedCells || results.length)} / ${Number(run.totalCells || results.length)}` },
    { label: 'Total Cost', value: formatUsd(run.totalCostUsd) },
  ]);

  const lbRows = leaderboard.map((row, idx) => {
    const rank = row.rank ?? row.arenaRank ?? idx + 1;
    const lat = row.avgLatencyMs ?? row.p50LatencyMs ?? 0;
    const isPareto = Boolean(row.pareto ?? row.paretoOptimal);
    const pr = formatPassRate(row.passRate);
    return [
      String(rank),
      htmlRaw(`<code>${escapeHtml(row.modelId || row.displayName || '-')}</code>`),
      Number(row.avgScore ?? row.meanScore ?? 0).toFixed(2),
      pr,
      formatDurationMs(lat),
      formatUsd(row.avgCostUsd),
      formatUsd(row.totalCostUsd),
      htmlRaw(isPareto ? renderBadge('Pareto', 'badge-ok') : '<span class="muted">-</span>'),
    ];
  });

  const resRows = results.slice(0, 300).map((r) => [
    htmlRaw(`<code>${escapeHtml(r.caseId)}</code>`),
    htmlRaw(`<code>${escapeHtml(r.modelId)}</code>`),
    htmlRaw(renderBadge(r.status)),
    htmlRaw(renderBadge(r.passed ? 'PASS' : 'FAIL', r.passed ? 'badge-ok' : 'badge-err')),
    Number(r.deterministicScore || 0).toFixed(1),
    r.judgeScore !== null && r.judgeScore !== undefined ? Number(r.judgeScore).toFixed(1) : '-',
    htmlRaw(`<strong>${Number(r.finalScore || 0).toFixed(1)}</strong>`),
    formatDurationMs(r.latencyMs),
    formatUsd(r.costUsd),
  ]);

  const bodyHtml = [
    kpiHtml,
    `<section class="card">
      <h2>Run Metadata</h2>
      <div class="meta-grid">
        <div class="meta-item"><strong>Run ID:</strong> <code>${escapeHtml(run.id || 'n/a')}</code></div>
        <div class="meta-item"><strong>Suite:</strong> ${escapeHtml(run.suiteName || run.suiteId || 'n/a')}</div>
        <div class="meta-item"><strong>Category:</strong> ${escapeHtml(run.suiteCategory || 'general')}</div>
        <div class="meta-item"><strong>Judge:</strong> <code>${escapeHtml(run.judgeModelId || 'heuristic')}</code></div>
        <div class="meta-item"><strong>Started:</strong> ${escapeHtml(run.startedAt || 'n/a')}</div>
        <div class="meta-item"><strong>Finished:</strong> ${escapeHtml(run.finishedAt || 'in progress')}</div>
      </div>
    </section>`,
    `<section class="card">
      <h2>Model Leaderboard (${leaderboard.length})</h2>
      ${renderTable(['Rank', 'Model', 'Avg Score', 'Pass Rate', 'Avg Latency', 'Avg Cost', 'Total Cost', 'Frontier'], lbRows, [0, 2, 3, 4, 5, 6])}
    </section>`,
    `<section class="card">
      <h2>Case Results (${results.length})</h2>
      ${renderTable(['Case', 'Model', 'Status', 'Passed', 'Det.', 'Judge', 'Final', 'Latency', 'Cost'], resRows, [4, 5, 6, 7, 8])}
    </section>`,
  ].join('\n');

  const html = wrapHtmlReport({
    title: `Eval Report — ${run.suiteName || run.suiteId || run.id || 'Benchmark'}`,
    subtitle: `Multi-model benchmark matrix · ${results.length} evaluated cells`,
    bodyHtml,
    generatedAt,
  });
  return makeExportResult(baseName, fmt, html);
}

/**
 * Export a Session report (metadata, runs, artifacts, timeline) in `markdown`, `html`, or `json`.
 */
export function exportSessionReport(sessionDetail, timeline = [], format = 'markdown') {
  const fmt = normalizeFormat(format);
  const session = sessionDetail?.session || sessionDetail || {};
  const events = Array.isArray(timeline)
    ? timeline
    : (Array.isArray(timeline?.timeline) ? timeline.timeline : []);
  const runs = Array.isArray(session.runs) ? session.runs : [];
  const artifacts = Array.isArray(session.artifacts) ? session.artifacts : [];
  const checkpoints = Array.isArray(session.checkpoints) ? session.checkpoints : [];
  const generatedAt = new Date().toISOString();
  const baseName = `session-${session.id || 'report'}`;

  if (fmt === 'json') {
    return makeExportResult(
      baseName,
      fmt,
      safeJsonStringify({ generatedAt, session, timeline: events }, 2)
    );
  }

  const totalCost = Number(session.spentUsd ?? session.spent_usd ?? session.totalCostUsd ?? session.total_cost_usd ?? 0);
  const totalIn = Number(session.totalInputTokens ?? session.total_input_tokens ?? 0);
  const totalOut = Number(session.totalOutputTokens ?? session.total_output_tokens ?? 0);
  const cachedIn = Number(session.cachedInputTokens ?? session.cached_input_tokens ?? 0);
  const cacheRate = session.cacheHitRate !== undefined
    ? Number(session.cacheHitRate)
    : (totalIn > 0 ? Number(((cachedIn / totalIn) * 100).toFixed(1)) : 0);

  if (fmt === 'markdown') {
    const lines = [
      `# Session Report: ${session.title || session.id || 'Untitled Session'}`,
      '',
      `- **Session ID**: \`${session.id || 'n/a'}\``,
      `- **Root Model**: \`${session.rootModelId || session.root_model_id || 'n/a'}\``,
      `- **Sandbox Mode**: ${session.sandboxMode || session.sandbox_mode || 'n/a'}`,
      `- **Workspace**: \`${session.workspacePath || session.workspace_path || 'n/a'}\``,
      `- **Budget / Cost**: ${formatUsd(session.budgetUsd ?? session.budget_usd)} / ${formatUsd(totalCost)}`,
      `- **Tokens**: ${formatInt(totalIn)} in / ${formatInt(totalOut)} out (${cacheRate}% cache hit)`,
      `- **Created At**: ${session.createdAt || session.created_at || 'n/a'}`,
      `- **Updated At**: ${session.updatedAt || session.updated_at || 'n/a'}`,
      `- **Generated At**: ${generatedAt}`,
      '',
    ];

    if (runs.length > 0) {
      lines.push('## Agent Runs', '');
      lines.push(
        '| Run ID | Role | Model | Status | Cost |',
        '| :--- | :--- | :--- | :--- | ---: |'
      );
      for (const r of runs) {
        lines.push(
          `| \`${mdCell(r.id)}\` | ${mdCell(r.role || 'root')} | \`${mdCell(r.modelId || r.model_id)}\` | ${mdCell(r.status)} | ${formatUsd(r.costUsd ?? r.cost_usd)} |`
        );
      }
      lines.push('');
    }

    if (artifacts.length > 0) {
      lines.push('## Artifacts', '');
      for (const art of artifacts) {
        lines.push(`### ${art.title || art.id || 'Artifact'} (${art.kind || 'text'})`, '', truncateText(art.content || '', 2000), '');
      }
    }

    lines.push('## Trajectory Timeline', '');
    if (events.length === 0) {
      lines.push('_No trajectory events recorded._', '');
    } else {
      lines.push(
        '| # | Event | Actor / Model | Summary | Cost | Cum. Cost | Time |',
        '| ---: | :--- | :--- | :--- | ---: | ---: | :--- |'
      );
      events.slice(0, 300).forEach((ev, idx) => {
        lines.push(
          `| ${ev.step ?? idx + 1} | ${mdCell(ev.eventType)} | ${mdCell(ev.modelId || ev.actor || '-')} | ${mdCell(truncateText(ev.summary || '', 120))} | ${formatUsd(ev.costUsd)} | ${formatUsd(ev.cumCostUsd)} | ${mdCell(ev.createdAt)} |`
        );
      });
      if (events.length > 300) {
        lines.push('', `_...truncated ${events.length - 300} events._`);
      }
      lines.push('');
    }

    if (checkpoints.length > 0) {
      lines.push('## Checkpoints', '');
      for (const c of checkpoints) {
        lines.push(`- \`${c.id}\` — **${c.label || 'checkpoint'}** (${c.fileCount ?? 0} files, ${c.createdAt || ''})`);
      }
      lines.push('');
    }

    return makeExportResult(baseName, fmt, lines.join('\n'));
  }

  // HTML
  const kpiHtml = renderKpiGrid([
    { label: 'Total Cost', value: formatUsd(totalCost), hint: `Budget ${formatUsd(session.budgetUsd ?? session.budget_usd)}` },
    { label: 'Tokens', value: formatInt(totalIn + totalOut), hint: `${cacheRate}% cached` },
    { label: 'Events', value: String(events.length) },
    { label: 'Runs', value: String(runs.length) },
    { label: 'Artifacts', value: String(artifacts.length), hint: `${checkpoints.length} checkpoints` },
  ]);

  const timelineRows = events.slice(0, 300).map((ev, idx) => [
    String(ev.step ?? idx + 1),
    htmlRaw(renderBadge(ev.eventType || 'event', 'badge-info')),
    htmlRaw(`<code>${escapeHtml(ev.modelId || ev.actor || '-')}</code>`),
    truncateText(ev.summary || '', 160),
    formatUsd(ev.costUsd),
    formatUsd(ev.cumCostUsd),
    ev.createdAt || '',
  ]);

  const bodyParts = [
    kpiHtml,
    `<section class="card">
      <h2>Session Details</h2>
      <div class="meta-grid">
        <div class="meta-item"><strong>Session ID:</strong> <code>${escapeHtml(session.id || 'n/a')}</code></div>
        <div class="meta-item"><strong>Root Model:</strong> <code>${escapeHtml(session.rootModelId || session.root_model_id || 'n/a')}</code></div>
        <div class="meta-item"><strong>Sandbox:</strong> ${escapeHtml(session.sandboxMode || session.sandbox_mode || 'n/a')}</div>
        <div class="meta-item"><strong>Workspace:</strong> <code>${escapeHtml(session.workspacePath || session.workspace_path || 'n/a')}</code></div>
        <div class="meta-item"><strong>Created:</strong> ${escapeHtml(session.createdAt || session.created_at || 'n/a')}</div>
        <div class="meta-item"><strong>Updated:</strong> ${escapeHtml(session.updatedAt || session.updated_at || 'n/a')}</div>
      </div>
    </section>`,
  ];

  if (runs.length > 0) {
    const runRows = runs.map((r) => [
      htmlRaw(`<code>${escapeHtml(r.id)}</code>`),
      r.role || 'root',
      htmlRaw(`<code>${escapeHtml(r.modelId || r.model_id || '-')}</code>`),
      htmlRaw(renderBadge(r.status)),
      formatUsd(r.costUsd ?? r.cost_usd),
    ]);
    bodyParts.push(`<section class="card"><h2>Agent Runs (${runs.length})</h2>${renderTable(['Run ID', 'Role', 'Model', 'Status', 'Cost'], runRows, [4])}</section>`);
  }

  if (artifacts.length > 0) {
    const artHtml = artifacts
      .map((a) => `<h3>${escapeHtml(a.title || a.id || 'Artifact')} <span class="muted">(${escapeHtml(a.kind || 'text')})</span></h3><pre>${escapeHtml(truncateText(a.content || '', 2500))}</pre>`)
      .join('');
    bodyParts.push(`<section class="card"><h2>Artifacts (${artifacts.length})</h2>${artHtml}</section>`);
  }

  bodyParts.push(`<section class="card">
    <h2>Trajectory Timeline (${events.length})</h2>
    ${renderTable(['#', 'Event', 'Actor / Model', 'Summary', 'Cost', 'Cum. Cost', 'Time'], timelineRows, [0, 4, 5])}
  </section>`);

  const html = wrapHtmlReport({
    title: `Session Report — ${session.title || session.id || 'Untitled'}`,
    subtitle: `Model: ${session.rootModelId || session.root_model_id || 'n/a'} · ${events.length} timeline events`,
    bodyHtml: bodyParts.join('\n'),
    generatedAt,
  });
  return makeExportResult(baseName, fmt, html);
}

/**
 * Export a Code Intelligence scan report in `markdown`, `html`, or `json`.
 */
export function exportCodeIntelReport(scanResult, format = 'markdown') {
  const fmt = normalizeFormat(format);
  const res = scanResult || {};
  const stats = res.stats || {};
  const hotspots = Array.isArray(res.hotspots) ? res.hotspots : [];
  const cycles = Array.isArray(res.cycles) ? res.cycles : [];
  const todos = Array.isArray(res.todos) ? res.todos : [];
  const generatedAt = res.scannedAt || new Date().toISOString();
  const baseName = 'code-intel-report';

  if (fmt === 'json') {
    return makeExportResult(baseName, fmt, safeJsonStringify(res, 2));
  }

  const langSummary = Object.entries(stats.byLanguage || {})
    .sort((a, b) => b[1] - a[1])
    .map(([lang, count]) => `${lang}: ${count}`)
    .join(', ') || 'none';

  if (fmt === 'markdown') {
    const lines = [
      '# Code Intelligence Report',
      '',
      `- **Workspace**: \`${res.workspacePath || 'n/a'}\``,
      `- **Scanned At**: ${generatedAt}`,
      `- **Languages**: ${langSummary}`,
      '',
      '## Repository Summary',
      '',
      '| Metric | Value |',
      '| :--- | ---: |',
      `| Files | ${formatInt(stats.totalFiles)} |`,
      `| Total Lines | ${formatInt(stats.totalLines)} |`,
      `| Code Lines | ${formatInt(stats.totalCodeLines)} |`,
      `| Symbols | ${formatInt(stats.totalSymbols)} |`,
      `| Exports | ${formatInt(stats.totalExports)} |`,
      `| Dependency Edges | ${formatInt(stats.totalEdges)} |`,
      `| Circular Dependencies | ${formatInt(stats.cycleCount ?? cycles.length)} |`,
      `| Technical Debt (TODO/FIXME/HACK/XXX) | ${formatInt(stats.totalTodos ?? todos.length)} |`,
      '',
      '## Top Hotspots',
      '',
    ];

    if (hotspots.length === 0) {
      lines.push('_No source files analyzed._', '');
    } else {
      lines.push(
        '| File | Lang | Lines | Complexity | Fan-In | TODOs | Score | Cycle |',
        '| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: |'
      );
      for (const h of hotspots.slice(0, 20)) {
        lines.push(
          `| \`${mdCell(h.path)}\` | ${mdCell(h.language)} | ${formatInt(h.lines)} | ${formatInt(h.complexity)} | ${formatInt(h.inDegree)} | ${formatInt(h.todoCount)} | ${Number(h.hotspotScore || 0).toFixed(2)} | ${h.isCycle ? 'YES' : '-'} |`
        );
      }
      lines.push('');
    }

    lines.push('## Circular Dependencies', '');
    if (cycles.length === 0) {
      lines.push('No circular dependencies detected.', '');
    } else {
      for (const cycle of cycles.slice(0, 30)) {
        lines.push(`- ${cycle.map((p) => `\`${p}\``).join(' -> ')}`);
      }
      lines.push('');
    }

    lines.push('## Technical Debt (TODO / FIXME / HACK / XXX)', '');
    if (todos.length === 0) {
      lines.push('No TODO/FIXME/HACK/XXX comments detected.', '');
    } else {
      for (const t of todos.slice(0, 30)) {
        lines.push(`- \`${t.file}:${t.line}\` [${t.tag}] ${t.snippet}`);
      }
      lines.push('');
    }

    return makeExportResult(baseName, fmt, lines.join('\n'));
  }

  // HTML
  const kpiHtml = renderKpiGrid([
    { label: 'Files', value: formatInt(stats.totalFiles), hint: langSummary },
    { label: 'Code Lines', value: formatInt(stats.totalCodeLines), hint: `${formatInt(stats.totalLines)} total` },
    { label: 'Symbols', value: formatInt(stats.totalSymbols), hint: `${formatInt(stats.totalExports)} exported` },
    { label: 'Edges', value: formatInt(stats.totalEdges) },
    { label: 'Cycles', value: formatInt(stats.cycleCount ?? cycles.length) },
    { label: 'TODOs', value: formatInt(stats.totalTodos ?? todos.length) },
  ]);

  const hotspotRows = hotspots.slice(0, 25).map((h) => [
    htmlRaw(`<code>${escapeHtml(h.path)}</code>`),
    h.language || '-',
    formatInt(h.lines),
    formatInt(h.complexity),
    formatInt(h.inDegree),
    formatInt(h.todoCount),
    Number(h.hotspotScore || 0).toFixed(2),
    htmlRaw(h.isCycle ? renderBadge('CYCLE', 'badge-err') : '<span class="muted">-</span>'),
  ]);

  const cycleHtml = cycles.length === 0
    ? '<p class="muted">No circular dependencies detected.</p>'
    : `<ul class="clean-list">${cycles.slice(0, 30).map((c) => `<li>${c.map((p) => `<code>${escapeHtml(p)}</code>`).join(' &rarr; ')}</li>`).join('')}</ul>`;

  const todoRows = todos.slice(0, 40).map((t) => [
    htmlRaw(`<code>${escapeHtml(`${t.file}:${t.line}`)}</code>`),
    htmlRaw(renderBadge(t.tag || 'TODO', t.tag === 'FIXME' || t.tag === 'HACK' ? 'badge-warn' : 'badge-info')),
    t.snippet || '',
  ]);

  const bodyHtml = [
    kpiHtml,
    `<section class="card">
      <h2>Top Hotspots (${hotspots.length})</h2>
      ${renderTable(['File', 'Lang', 'Lines', 'Complexity', 'Fan-In', 'TODOs', 'Score', 'Cycle'], hotspotRows, [2, 3, 4, 5, 6])}
    </section>`,
    `<section class="card">
      <h2>Circular Dependencies (${cycles.length})</h2>
      ${cycleHtml}
    </section>`,
    `<section class="card">
      <h2>Technical Debt (${todos.length})</h2>
      ${renderTable(['Location', 'Tag', 'Snippet'], todoRows)}
    </section>`,
  ].join('\n');

  const html = wrapHtmlReport({
    title: 'Code Intelligence Report',
    subtitle: `Workspace: ${res.workspacePath || 'n/a'}`,
    bodyHtml,
    generatedAt,
  });
  return makeExportResult(baseName, fmt, html);
}
