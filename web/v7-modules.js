(() => {
  const UI = window.OmniUI;
  if (!UI) return;

  const {
    state,
    VIEW_META,
    CMDK_ACTIONS,
    esc,
    safeNum,
    renderMarkdown,
    api,
    showToast,
    openModal,
    switchView,
    getChanForModel,
    getAvatar,
    registerView,
  } = UI;

  // ==========================================================================
  // Register v7.0 Ω Metadata & Command Palette Actions
  // ==========================================================================
  if (VIEW_META) {
    VIEW_META.knowledge = [
      '知识库混合 RAG',
      'SQLite FTS5 + BM25 + CJK 混合分块检索，支持一键索引当前工作区与 LLM 上下文预览',
    ];
    VIEW_META.memory = [
      '跨会话长期记忆',
      '持久化偏好、决策、经验与代码片段，支持 Hybrid Recall 混合召回与会话自动提炼',
    ];
    VIEW_META.prompts = [
      'Prompt 工坊 & A/B 试跑',
      '内置 6 套工程化模板，支持不可变版本快照、LCS Diff 对比与双版本并发 A/B 评测',
    ];
    VIEW_META['code-intel'] = [
      '代码依赖图谱 & 符号检索',
      'AST 词法级全仓扫描：分层 SVG 依赖拓扑、循环依赖检测、架构热点与跨文件符号搜索',
    ];
  }

  if (Array.isArray(CMDK_ACTIONS)) {
    CMDK_ACTIONS.push(
      { label: '📚 知识库 RAG (v7)', action: () => switchView('knowledge') },
      { label: '🧠 长期记忆库 (v7)', action: () => switchView('memory') },
      { label: '🧪 Prompt 工坊 & A/B 试跑 (v7)', action: () => switchView('prompts') },
      { label: '🕸 代码依赖图谱 & 符号检索 (v7)', action: () => switchView('code-intel') },
      {
        label: '⚡ 知识库：索引当前工作区',
        action: () => {
          switchView('knowledge');
          indexWorkspaceKnowledge();
        },
      },
      {
        label: '↻ 代码图谱：强制重新扫描',
        action: () => {
          switchView('code-intel');
          loadCodeIntel(true);
        },
      },
      {
        label: '⬇ 可观测性：导出 OTLP JSON',
        action: () => exportOtlpJson(),
      }
    );
  }

  // ==========================================================================
  // Shared Helpers
  // ==========================================================================
  function triggerBlobDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function downloadReport(endpoint, fallbackName) {
    try {
      const resp = await fetch(endpoint);
      if (!resp.ok) {
        let errMsg = `HTTP ${resp.status}`;
        try {
          const data = await resp.json();
          if (data?.error) errMsg = data.error;
        } catch {
          // ignore non-JSON error
        }
        throw new Error(errMsg);
      }
      const cd = resp.headers.get('content-disposition') || '';
      const fnMatch = cd.match(/filename="([^"]+)"/i);
      const filename = fnMatch ? fnMatch[1] : fallbackName;
      const blob = await resp.blob();
      triggerBlobDownload(blob, filename);
      showToast(`已导出：${filename}`);
    } catch (err) {
      showToast(`导出失败：${err?.message || err}`, true);
    }
  }

  function formatCost(cost) {
    const n = safeNum(cost);
    if (n === 0) return '$0.00';
    const sign = n < 0 ? '-' : '';
    const abs = Math.abs(n);
    if (abs < 0.001) return `${sign}$${abs.toFixed(6)}`;
    if (abs < 0.1) return `${sign}$${abs.toFixed(4)}`;
    return `${sign}$${abs.toFixed(3)}`;
  }

  function formatDuration(ms) {
    const n = safeNum(ms);
    if (n >= 1000) return `${(n / 1000).toFixed(2)}s`;
    return `${Math.round(n)}ms`;
  }

  function formatTimeShort(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? String(iso).slice(0, 19) : d.toLocaleString();
  }

  function kpiMini(label, value, sub = '', colorClass = '') {
    return `
      <div class="kpi-card-mini">
        <div class="kpi-label">${esc(label)}</div>
        <div class="kpi-value ${esc(colorClass)}">${esc(value)}</div>
        ${sub ? `<div class="kpi-sub">${esc(sub)}</div>` : ''}
      </div>`;
  }

  function extractTemplateVarsLocal(text) {
    const src = String(text || '');
    const re = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_.-]*)\s*\}\}/g;
    const seen = new Set();
    const out = [];
    let m;
    while ((m = re.exec(src)) !== null) {
      if (!seen.has(m[1])) {
        seen.add(m[1]);
        out.push(m[1]);
      }
    }
    return out;
  }

  // ==========================================================================
  // 1. Knowledge Base / FTS5 Hybrid RAG (#view-knowledge)
  // ==========================================================================
  const kbState = {
    stats: null,
    documents: [],
    lastResults: null,
  };

  function renderKbStats() {
    const kpiBox = document.getElementById('kb-kpis');
    const badge = document.getElementById('kb-fts-badge');
    const colSel = document.getElementById('kb-collection-filter');
    const s = kbState.stats || {};
    const ftsOn = Boolean(s.fts5Enabled);

    if (kpiBox) {
      kpiBox.innerHTML = [
        kpiMini('文档总数', safeNum(s.totalDocs), `${(s.collections || []).length} 个集合`),
        kpiMini('Chunk 分块数', safeNum(s.totalChunks), `${safeNum(s.totalChars).toLocaleString()} 字符`),
        kpiMini('估算总 Token', safeNum(s.totalTokensEst).toLocaleString(), 'CJK/ASCII 混合估算'),
        kpiMini(
          'FTS5 检索状态',
          ftsOn ? 'FTS5 ON' : 'LEXICAL',
          ftsOn ? 'BM25 + CJK 混合模式' : '降级词法扫描模式',
          ftsOn ? 'accent-cyan' : ''
        ),
      ].join('');
    }
    if (badge) {
      badge.textContent = ftsOn ? '⚡ FTS5 + BM25 已启用' : '词法降级模式';
      badge.className = ftsOn ? 'chip chip-ok' : 'chip chip-warn';
    }
    if (colSel) {
      const prev = colSel.value;
      const cols = (s.collections || []).map((c) => c.collection);
      colSel.innerHTML = [
        '<option value="">全部集合</option>',
        ...cols.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`),
      ].join('');
      if (prev && cols.includes(prev)) colSel.value = prev;
    }
  }

  function renderKbDocuments() {
    const box = document.getElementById('kb-docs-table');
    const countEl = document.getElementById('kb-docs-count');
    if (!box) return;
    const docs = kbState.documents || [];
    if (countEl) countEl.textContent = `${docs.length} 篇`;
    if (!docs.length) {
      box.innerHTML = '<div class="hint" style="margin:0">暂无已索引文档。点击「⚡ 索引当前工作区」或「+ 录入文档」开始构建知识库。</div>';
      return;
    }
    const rows = docs
      .map(
        (d) => `
        <tr>
          <td>
            <div style="font-weight:700">${esc(d.title || d.id)}</div>
            ${d.sourcePath ? `<div class="list-row-sub mono">${esc(d.sourcePath)}</div>` : ''}
          </td>
          <td><span class="chip chip-indigo">${esc(d.collection || 'default')}</span></td>
          <td class="mono">${safeNum(d.chunkCount)}</td>
          <td class="mono">${safeNum(d.charCount).toLocaleString()}</td>
          <td class="mono" style="font-size:11px;color:var(--muted)">${esc(formatTimeShort(d.updatedAt))}</td>
          <td>
            <div class="row-actions">
              <button type="button" class="btn btn-soft btn-xs" data-action="kb-view-doc" data-id="${esc(d.id)}">查看分块</button>
              <button type="button" class="btn btn-danger btn-xs" data-action="kb-del-doc" data-id="${esc(d.id)}">删除</button>
            </div>
          </td>
        </tr>`
      )
      .join('');
    box.innerHTML = `
      <table class="data-table">
        <thead>
          <tr><th>标题 / 路径</th><th>集合</th><th>Chunks</th><th>字符数</th><th>更新时间</th><th>操作</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>`;
  }

  function renderKbSearchResults(results) {
    const box = document.getElementById('kb-search-results');
    if (!box) return;
    if (!Array.isArray(results) || !results.length) {
      box.innerHTML = '<div class="hint" style="margin:0">未命中相关分块，请尝试换用更简洁的中英文关键词。</div>';
      return;
    }
    box.innerHTML = results
      .map(
        (r) => `
        <div class="kb-chunk-card">
          <div class="kb-chunk-head">
            <div style="min-width:0;flex:1">
              <div class="kb-chunk-title">${esc(r.title || r.docId)}</div>
              ${r.heading ? `<div class="kb-chunk-heading">§ ${esc(r.heading)}</div>` : ''}
            </div>
            <span class="kb-score-badge">BM25 ${safeNum(r.score).toFixed(3)}</span>
          </div>
          <div class="kb-chunk-snippet">${esc(r.snippet || r.content || '')}</div>
          <div class="row-actions" style="justify-content:space-between; margin-top:auto;">
            <div class="row-actions" style="gap:5px;">
              <span class="chip">${esc(r.collection || 'default')}</span>
              <span class="chip chip-cyan">~${safeNum(r.tokenEst)} tok</span>
            </div>
            <button type="button" class="btn btn-soft btn-xs" data-action="kb-view-doc" data-id="${esc(r.docId)}">检视原文</button>
          </div>
        </div>`
      )
      .join('');
  }

  async function loadKnowledge() {
    const colEl = document.getElementById('kb-collection-filter');
    const col = colEl?.value || '';
    const qs = col ? `?collection=${encodeURIComponent(col)}` : '';
    const [statsRes, docsRes] = await Promise.all([
      api('/api/v1/knowledge/stats'),
      api(`/api/v1/knowledge/documents${qs}`),
    ]);
    kbState.stats = statsRes.stats || null;
    const cols = (kbState.stats?.collections || []).map((c) => c.collection);
    if (col && !cols.includes(col)) {
      if (colEl) colEl.value = '';
      const allDocsRes = await api('/api/v1/knowledge/documents');
      kbState.documents = allDocsRes.documents || [];
    } else {
      kbState.documents = docsRes.documents || [];
    }
    renderKbStats();
    renderKbDocuments();
  }

  async function indexWorkspaceKnowledge() {
    const btn = document.getElementById('btn-kb-index-ws');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ 索引中...';
    }
    try {
      const res = await api('/api/v1/knowledge/index-workspace', { method: 'POST', body: { collection: 'workspace' } });
      const r = res.result || {};
      showToast(`索引完成：新增/更新 ${safeNum(r.indexed)} 篇，跳过 ${safeNum(r.skipped)} 篇，清理 ${safeNum(r.removed)} 篇`);
      await loadKnowledge();
    } catch (err) {
      showToast(`索引失败：${err?.message || err}`, true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '⚡ 索引当前工作区';
      }
    }
  }

  async function runKbSearch() {
    const query = document.getElementById('kb-search-input')?.value.trim() || '';
    if (!query) return showToast('请输入检索关键词', true);
    const collection = document.getElementById('kb-collection-filter')?.value || null;
    const topK = safeNum(document.getElementById('kb-search-topk')?.value, 8);
    try {
      const res = await api('/api/v1/knowledge/search', {
        method: 'POST',
        body: { query, collection, topK },
      });
      kbState.lastResults = res.results || [];
      renderKbSearchResults(kbState.lastResults);
    } catch (err) {
      showToast(err?.message || '检索失败', true);
    }
  }

  async function runKbRetrievePreview() {
    const query = document.getElementById('kb-search-input')?.value.trim() || '';
    if (!query) return showToast('请先输入检索问题', true);
    const collection = document.getElementById('kb-collection-filter')?.value || null;
    const topK = safeNum(document.getElementById('kb-search-topk')?.value, 5);
    try {
      const res = await api('/api/v1/knowledge/retrieve', {
        method: 'POST',
        body: { query, collection, topK, maxChars: 6000 },
      });
      const ctx = res.context || {};
      const sourcesHtml = (ctx.sources || [])
        .map(
          (s) =>
            `<span class="chip chip-cyan">${esc(s.title)}${s.heading ? ` · ${esc(s.heading)}` : ''} (${safeNum(s.score).toFixed(2)})</span>`
        )
        .join(' ');
      openModal({
        title: `RAG 上下文注入预览（~${safeNum(ctx.totalTokensEst)} tokens）`,
        size: 'lg',
        bodyHtml: `
          <div style="margin-bottom:10px;display:flex;flex-wrap:wrap;gap:6px;">${sourcesHtml || '<span class="hint" style="margin:0">无命中来源</span>'}</div>
          <pre class="code-box" style="max-height:55vh;overflow:auto;">${esc(ctx.text || '(空)')}</pre>`,
        buttons: [{ label: '关闭', className: 'btn-soft', onClick: (close) => close() }],
      });
    } catch (err) {
      showToast(err?.message || '预览失败', true);
    }
  }

  function openKbIngestModal() {
    openModal({
      title: '录入知识库文档',
      size: 'lg',
      bodyHtml: `
        <div class="form-grid" style="margin-bottom:10px;">
          <div class="field" style="margin-bottom:0">
            <label>文档标题</label>
            <input id="kb-modal-title" class="input" placeholder="如：系统架构设计规范 v7" />
          </div>
          <div class="field" style="margin-bottom:0">
            <label>Collection 集合</label>
            <input id="kb-modal-col" class="input" value="default" placeholder="default / docs / runbook" />
          </div>
        </div>
        <div class="field" style="margin-top:10px;">
          <label>标签（逗号分隔，可选）</label>
          <input id="kb-modal-tags" class="input" placeholder="architecture, security, api" />
        </div>
        <div class="field">
          <label>正文内容（支持 Markdown / 代码 / 纯文本）</label>
          <textarea id="kb-modal-content" class="input mono" rows="10" placeholder="粘贴需要分块索引的文档正文..."></textarea>
        </div>`,
      buttons: [
        { label: '取消', className: 'btn-soft', onClick: (close) => close() },
        {
          label: '确认录入并分块',
          className: 'btn-glow',
          onClick: async (close) => {
            const title = document.getElementById('kb-modal-title')?.value.trim();
            const collection = document.getElementById('kb-modal-col')?.value.trim() || 'default';
            const tagsRaw = document.getElementById('kb-modal-tags')?.value || '';
            const content = document.getElementById('kb-modal-content')?.value || '';
            if (!content.trim()) return showToast('正文内容不能为空', true);
            const tags = tagsRaw
              .split(/[,，]/)
              .map((t) => t.trim())
              .filter(Boolean);
            const res = await api('/api/v1/knowledge/documents', {
              method: 'POST',
              body: { title: title || 'Untitled', collection, tags, content },
            });
            showToast(res.skipped ? '内容未变化，已通过 SHA-256 去重跳过' : `已录入：${res.doc?.title} (${safeNum(res.doc?.chunkCount)} chunks)`);
            close();
            await loadKnowledge();
          },
        },
      ],
    });
  }

  async function openKbDocModal(docId) {
    try {
      const res = await api(`/api/v1/knowledge/documents/${encodeURIComponent(docId)}`);
      const doc = res.doc;
      if (!doc) return showToast('文档不存在', true);
      const chunksHtml = (doc.chunks || [])
        .map(
          (c) => `
          <details class="bb-entry" ${c.chunkIndex === 0 ? 'open' : ''}>
            <summary>
              <span>#${safeNum(c.chunkIndex)} ${esc(c.heading || '(无标题段落)')}</span>
              <span class="chip chip-cyan">~${safeNum(c.tokenEst)} tok · ${safeNum(c.charCount)} chars</span>
            </summary>
            <pre class="code-box" style="margin-top:8px;max-height:240px;overflow:auto;">${esc(c.content || '')}</pre>
          </details>`
        )
        .join('');
      openModal({
        title: `📄 ${doc.title || doc.id}`,
        size: 'lg',
        bodyHtml: `
          <div class="row-actions" style="margin-bottom:10px;flex-wrap:wrap;">
            <span class="chip chip-indigo">${esc(doc.collection || 'default')}</span>
            <span class="chip">${safeNum(doc.chunkCount)} Chunks</span>
            ${doc.sourcePath ? `<span class="chip mono">${esc(doc.sourcePath)}</span>` : ''}
          </div>
          <div class="list-stack" style="max-height:58vh;overflow-y:auto;">${chunksHtml || '<div class="hint">无分块记录。</div>'}</div>`,
        buttons: [{ label: '关闭', className: 'btn-soft', onClick: (close) => close() }],
      });
    } catch (err) {
      showToast(err?.message || '读取文档失败', true);
    }
  }

  document.getElementById('btn-kb-refresh')?.addEventListener('click', () => loadKnowledge().catch((e) => showToast(e.message, true)));
  document.getElementById('btn-kb-index-ws')?.addEventListener('click', indexWorkspaceKnowledge);
  document.getElementById('btn-kb-add-doc')?.addEventListener('click', openKbIngestModal);
  document.getElementById('btn-kb-search')?.addEventListener('click', runKbSearch);
  document.getElementById('btn-kb-retrieve')?.addEventListener('click', runKbRetrievePreview);
  document.getElementById('kb-collection-filter')?.addEventListener('change', () => loadKnowledge().catch((e) => showToast(e.message, true)));
  document.getElementById('kb-search-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runKbSearch();
  });

  document.getElementById('view-knowledge')?.addEventListener('click', async (e) => {
    const viewBtn = e.target.closest('[data-action="kb-view-doc"]');
    if (viewBtn) {
      await openKbDocModal(viewBtn.dataset.id);
      return;
    }
    const delBtn = e.target.closest('[data-action="kb-del-doc"]');
    if (delBtn) {
      try {
        await api(`/api/v1/knowledge/documents/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
        showToast('文档已删除');
        await loadKnowledge();
      } catch (err) {
        showToast(err?.message || '删除失败', true);
      }
    }
  });

  registerView('knowledge', () => loadKnowledge().catch((e) => showToast(e.message, true)));

  // ==========================================================================
  // 2. Long-Term Memory (#view-memory)
  // ==========================================================================
  const memState = {
    stats: null,
    items: [],
    kind: 'all',
    recallMode: false,
  };

  function renderMemStats() {
    const kpiBox = document.getElementById('mem-kpis');
    const badge = document.getElementById('mem-fts-badge');
    const s = memState.stats || {};
    const ftsOn = Boolean(s.fts5Enabled);
    if (kpiBox) {
      kpiBox.innerHTML = [
        kpiMini('总记忆条数', safeNum(s.total), '跨会话持久化'),
        kpiMini('置顶记忆', safeNum(s.pinned), '高优先级常驻注入', 'accent-cyan'),
        kpiMini('累计召回次数', safeNum(s.totalAccesses), 'access_count 合计'),
        kpiMini(
          'FTS5 状态',
          ftsOn ? 'FTS5 ON' : 'FALLBACK',
          ftsOn ? 'BM25 + 衰减排序' : '词法/CJK 混合召回',
          ftsOn ? 'accent-cyan' : ''
        ),
      ].join('');
    }
    if (badge) {
      badge.textContent = ftsOn ? '⚡ FTS5 混合召回' : '词法混合召回';
      badge.className = ftsOn ? 'chip chip-ok' : 'chip chip-warn';
    }
  }

  function renderMemCards() {
    const grid = document.getElementById('mem-cards-grid');
    const badge = document.getElementById('mem-count-badge');
    const titleEl = document.getElementById('mem-list-title');
    if (!grid) return;
    const list = memState.items || [];
    if (badge) badge.textContent = `${list.length} 条`;
    if (titleEl) titleEl.textContent = memState.recallMode ? '⚡ Hybrid Recall 召回排序结果' : '记忆条目';

    if (!list.length) {
      grid.innerHTML = '<div class="hint" style="margin:0">未找到匹配的长期记忆。</div>';
      return;
    }

    grid.innerHTML = list
      .map((m) => {
        const imp = Math.round(Math.min(1, Math.max(0, safeNum(m.importance, 0.6))) * 100);
        const tags = Array.isArray(m.tags) ? m.tags : [];
        const recallVal = m.recallScore ?? m.score;
        const scoreBadge =
          recallVal !== undefined && memState.recallMode
            ? `<span class="kb-score-badge">score ${safeNum(recallVal).toFixed(3)}</span>`
            : '';
        const safeKind = String(m.kind || 'fact').replace(/[^a-z0-9_-]/gi, '') || 'fact';
        return `
          <div class="mem-card ${m.pinned ? 'pinned' : ''}">
            <div class="mem-card-head">
              <div class="mem-card-title">${m.pinned ? '📌 ' : ''}${esc(m.title || '')}</div>
              ${scoreBadge}
            </div>
            <div class="mem-card-meta">
              <span class="mem-kind-pill ${safeKind}">${esc(m.kind || 'fact')}</span>
              <span class="chip">${esc(m.scope || 'global')}</span>
              <span title="重要度 ${imp}%">重要 ${imp}% <span class="mem-imp-bar"><span style="width:${imp}%"></span></span></span>
              <span>召回 ${safeNum(m.accessCount)} 次</span>
            </div>
            <div class="mem-card-body">${esc(m.content || '')}</div>
            ${tags.length ? `<div class="row-actions" style="flex-wrap:wrap;gap:4px;">${tags.map((t) => `<span class="chip">#${esc(t)}</span>`).join('')}</div>` : ''}
            <div class="row-actions" style="margin-top:auto;justify-content:space-between;">
              <span class="list-row-sub">${esc(formatTimeShort(m.updatedAt))}</span>
              <div class="row-actions" style="gap:4px;">
                <button type="button" class="btn btn-soft btn-xs" data-action="mem-pin" data-id="${esc(m.id)}" data-pinned="${m.pinned ? '1' : '0'}">${m.pinned ? '取消置顶' : '📌 置顶'}</button>
                <button type="button" class="btn btn-soft btn-xs" data-action="mem-edit" data-id="${esc(m.id)}">编辑</button>
                <button type="button" class="btn btn-danger btn-xs" data-action="mem-del" data-id="${esc(m.id)}">删除</button>
              </div>
            </div>
          </div>`;
      })
      .join('');
  }

  async function loadMemories() {
    const scope = document.getElementById('mem-scope-filter')?.value.trim() || '';
    const pinnedOnly = Boolean(document.getElementById('mem-pinned-only')?.checked);
    const params = new URLSearchParams();
    if (scope) params.set('scope', scope);
    if (memState.kind && memState.kind !== 'all') params.set('kind', memState.kind);
    if (pinnedOnly) params.set('pinnedOnly', 'true');
    const qs = params.toString() ? `?${params.toString()}` : '';

    const [statsRes, listRes] = await Promise.all([
      api('/api/v1/memories/stats'),
      api(`/api/v1/memories${qs}`),
    ]);
    memState.stats = statsRes.stats || null;
    memState.items = listRes.memories || [];
    memState.recallMode = false;
    document.getElementById('btn-mem-clear-recall')?.classList.add('hidden');
    renderMemStats();
    renderMemCards();
  }

  async function runMemRecall() {
    const query = document.getElementById('mem-recall-input')?.value.trim() || '';
    if (!query) return showToast('请输入召回测试 Query', true);
    const scope = document.getElementById('mem-scope-filter')?.value.trim() || null;
    const kinds = memState.kind && memState.kind !== 'all' ? [memState.kind] : null;
    try {
      const res = await api('/api/v1/memories/recall', {
        method: 'POST',
        body: { query, scope, kinds, topK: 12, includePinned: true },
      });
      memState.items = res.memories || [];
      memState.recallMode = true;
      document.getElementById('btn-mem-clear-recall')?.classList.remove('hidden');
      renderMemCards();
      showToast(`召回完成，命中 ${memState.items.length} 条记忆`);
    } catch (err) {
      showToast(err?.message || '召回失败', true);
    }
  }

  async function extractMemoriesFromSession() {
    const sessionId = state.currentSessionId || document.getElementById('global-session-select')?.value;
    if (!sessionId) return showToast('请先选择一个会话', true);
    const btn = document.getElementById('btn-mem-extract');
    if (btn) btn.disabled = true;
    try {
      const scope = document.getElementById('mem-scope-filter')?.value.trim() || 'global';
      const res = await api('/api/v1/memories/extract', {
        method: 'POST',
        body: { sessionId, maxMemories: 6, scope },
      });
      const r = res.result || {};
      showToast(`已从会话提炼：新增 ${safeNum(r.createdCount)} 条，合并更新 ${safeNum(r.updatedCount)} 条`);
      await loadMemories();
    } catch (err) {
      showToast(`提炼失败：${err?.message || err}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function openMemoryModal(existing = null) {
    const isEdit = Boolean(existing);
    const tagsStr = Array.isArray(existing?.tags) ? existing.tags.join(', ') : '';
    const impVal = existing ? safeNum(existing.importance, 0.7) : 0.7;
    openModal({
      title: isEdit ? `编辑记忆：${existing.title}` : '新建长期记忆',
      bodyHtml: `
        <div class="form-grid" style="margin-bottom:10px;">
          <div class="field" style="margin-bottom:0">
            <label>类别 (kind)</label>
            <select id="mem-modal-kind" class="input">
              ${['preference', 'fact', 'decision', 'lesson', 'snippet']
                .map((k) => `<option value="${k}" ${(existing?.kind || 'fact') === k ? 'selected' : ''}>${k}</option>`)
                .join('')}
            </select>
          </div>
          <div class="field" style="margin-bottom:0">
            <label>Scope 作用域</label>
            <input id="mem-modal-scope" class="input" value="${esc(existing?.scope || 'global')}" />
          </div>
        </div>
        <div class="field">
          <label>标题</label>
          <input id="mem-modal-title" class="input" value="${esc(existing?.title || '')}" placeholder="简洁概括该条记忆..." />
        </div>
        <div class="field">
          <label>内容</label>
          <textarea id="mem-modal-content" class="input" rows="5" placeholder="详细记录偏好、结论、踩坑经验或常用代码片段...">${esc(existing?.content || '')}</textarea>
        </div>
        <div class="form-grid">
          <div class="field" style="margin-bottom:0">
            <label>标签（逗号分隔）</label>
            <input id="mem-modal-tags" class="input" value="${esc(tagsStr)}" placeholder="security, sqlite, convention" />
          </div>
          <div class="field" style="margin-bottom:0">
            <label>重要度 (0.0 ~ 1.0)</label>
            <input id="mem-modal-imp" class="input" type="number" step="0.05" min="0" max="1" value="${esc(impVal)}" />
          </div>
        </div>
        <label class="toggle-chip" style="margin-top:10px;display:inline-flex;">
          <input id="mem-modal-pinned" type="checkbox" ${existing?.pinned ? 'checked' : ''} /> 📌 置顶记忆（始终优先注入上下文）
        </label>`,
      buttons: [
        { label: '取消', className: 'btn-soft', onClick: (close) => close() },
        {
          label: isEdit ? '保存更新' : '创建记忆',
          className: 'btn-glow',
          onClick: async (close) => {
            const payload = {
              kind: document.getElementById('mem-modal-kind')?.value || 'fact',
              scope: document.getElementById('mem-modal-scope')?.value.trim() || 'global',
              title: document.getElementById('mem-modal-title')?.value.trim(),
              content: document.getElementById('mem-modal-content')?.value.trim(),
              tags: (document.getElementById('mem-modal-tags')?.value || '')
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter(Boolean),
              importance: safeNum(document.getElementById('mem-modal-imp')?.value, 0.7),
              pinned: Boolean(document.getElementById('mem-modal-pinned')?.checked),
            };
            if (!payload.title || !payload.content) return showToast('标题和内容均为必填', true);
            if (isEdit) {
              await api(`/api/v1/memories/${encodeURIComponent(existing.id)}`, { method: 'PATCH', body: payload });
              showToast('记忆已更新');
            } else {
              await api('/api/v1/memories', { method: 'POST', body: payload });
              showToast('记忆已保存');
            }
            close();
            await loadMemories();
          },
        },
      ],
    });
  }

  document.getElementById('btn-mem-refresh')?.addEventListener('click', () => loadMemories().catch((e) => showToast(e.message, true)));
  document.getElementById('btn-mem-extract')?.addEventListener('click', extractMemoriesFromSession);
  document.getElementById('btn-mem-new')?.addEventListener('click', () => openMemoryModal(null));
  document.getElementById('btn-mem-recall')?.addEventListener('click', runMemRecall);
  document.getElementById('btn-mem-clear-recall')?.addEventListener('click', () => loadMemories().catch((e) => showToast(e.message, true)));
  document.getElementById('mem-pinned-only')?.addEventListener('change', () => loadMemories().catch((e) => showToast(e.message, true)));
  document.getElementById('mem-scope-filter')?.addEventListener('change', () => loadMemories().catch((e) => showToast(e.message, true)));
  document.getElementById('mem-recall-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runMemRecall();
  });

  document.getElementById('mem-kind-pills')?.addEventListener('click', (e) => {
    const pill = e.target.closest('[data-mem-kind]');
    if (!pill) return;
    memState.kind = pill.dataset.memKind || 'all';
    document.querySelectorAll('#mem-kind-pills .preset-chip').forEach((b) => {
      b.classList.toggle('active', b === pill);
    });
    loadMemories().catch((err) => showToast(err.message, true));
  });

  document.getElementById('mem-cards-grid')?.addEventListener('click', async (e) => {
    const pinBtn = e.target.closest('[data-action="mem-pin"]');
    if (pinBtn) {
      try {
        const nextPinned = pinBtn.dataset.pinned !== '1';
        await api(`/api/v1/memories/${encodeURIComponent(pinBtn.dataset.id)}/pin`, {
          method: 'POST',
          body: { pinned: nextPinned },
        });
        await loadMemories();
      } catch (err) {
        showToast(err?.message || '置顶切换失败', true);
      }
      return;
    }
    const editBtn = e.target.closest('[data-action="mem-edit"]');
    if (editBtn) {
      const target = memState.items.find((m) => m.id === editBtn.dataset.id);
      if (target) openMemoryModal(target);
      return;
    }
    const delBtn = e.target.closest('[data-action="mem-del"]');
    if (delBtn) {
      try {
        await api(`/api/v1/memories/${encodeURIComponent(delBtn.dataset.id)}`, { method: 'DELETE' });
        showToast('记忆已删除');
        await loadMemories();
      } catch (err) {
        showToast(err?.message || '删除失败', true);
      }
    }
  });

  registerView('memory', () => loadMemories().catch((e) => showToast(e.message, true)));

  // ==========================================================================
  // 3. Prompt Studio & A/B Test (#view-prompts)
  // ==========================================================================
  const psState = {
    templates: [],
    selectedId: null,
    detail: null, // full template with versions
    selectedVersion: null,
    varValues: {},
  };
  let psSelectSeq = 0;

  function populateAbModels() {
    const modelSel = document.getElementById('ps-ab-model');
    const judgeSel = document.getElementById('ps-ab-judge');
    const models = state.models || [];
    if (modelSel && models.length && (!modelSel.querySelector('optgroup') || modelSel.options.length === 0)) {
      const prev = modelSel.value;
      modelSel.innerHTML = models
        .map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.id)}</option>`)
        .join('');
      if (prev && models.some((m) => m.id === prev)) modelSel.value = prev;
    }
    if (judgeSel) {
      const prev = judgeSel.value;
      judgeSel.innerHTML = [
        '<option value="">启发式自动评分</option>',
        ...models.map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.id)}</option>`),
      ].join('');
      if (prev && models.some((m) => m.id === prev)) judgeSel.value = prev;
    }
  }

  function renderPsTemplateList() {
    const box = document.getElementById('ps-template-list');
    if (!box) return;
    if (!psState.templates.length) {
      box.innerHTML = '<div class="hint" style="margin:0">暂无 Prompt 模板。</div>';
      return;
    }
    box.innerHTML = psState.templates
      .map(
        (t) => `
        <div class="ps-tpl-item ${psState.selectedId === t.id ? 'active' : ''}" data-action="ps-pick-tpl" data-id="${esc(t.id)}">
          <div class="ps-tpl-name">
            <span>${esc(t.name || t.slug)}</span>
            <span class="chip ${t.isBuiltin ? 'chip-cyan' : 'chip-indigo'}">v${safeNum(t.activeVersion, 1)}</span>
          </div>
          <div class="ps-tpl-sub">${esc(t.category || 'general')} · ${safeNum(t.versionCount, 1)} 版本${t.isBuiltin ? ' · 内置' : ' · 自定义'}</div>
        </div>`
      )
      .join('');
  }

  function renderPsVarsForm() {
    const box = document.getElementById('ps-vars-form');
    const badge = document.getElementById('ps-vars-badge');
    const sysText = document.getElementById('ps-system-editor')?.value || '';
    const usrText = document.getElementById('ps-user-editor')?.value || '';
    const vars = extractTemplateVarsLocal(`${sysText}\n${usrText}`);
    if (badge) badge.textContent = `${vars.length} 变量`;
    if (!box) return;
    if (!vars.length) {
      box.innerHTML = '<div class="hint" style="margin:0">当前版本无 {{var}} 变量占位符。</div>';
      return;
    }
    box.innerHTML = vars
      .map(
        (v) => `
        <div class="field" style="margin-bottom:0">
          <label class="mono">{{${esc(v)}}}</label>
          <input class="input input-sm ps-var-input" data-var="${esc(v)}" value="${esc(psState.varValues[v] ?? '')}" placeholder="输入 ${esc(v)} 的值..." />
        </div>`
      )
      .join('');
  }

  function collectPsVars() {
    const out = {};
    document.querySelectorAll('.ps-var-input').forEach((inp) => {
      const k = inp.dataset.var;
      if (k) {
        psState.varValues[k] = inp.value;
        if (inp.value !== '') out[k] = inp.value;
      }
    });
    return out;
  }

  function renderPsDetail() {
    const t = psState.detail;
    const titleEl = document.getElementById('ps-tpl-title');
    const metaEl = document.getElementById('ps-tpl-meta');
    const descEl = document.getElementById('ps-tpl-desc');
    const verSel = document.getElementById('ps-version-select');
    const delBtn = document.getElementById('btn-ps-del-tpl');
    const sysEl = document.getElementById('ps-system-editor');
    const usrEl = document.getElementById('ps-user-editor');
    const diffA = document.getElementById('ps-diff-a');
    const diffB = document.getElementById('ps-diff-b');
    const abA = document.getElementById('ps-ab-a');
    const abB = document.getElementById('ps-ab-b');

    if (!t) {
      if (titleEl) titleEl.textContent = '选择一个 Prompt 模板';
      if (metaEl) metaEl.textContent = '-';
      if (delBtn) delBtn.classList.add('hidden');
      return;
    }

    const versions = t.versions || [];
    const targetVerNum =
      psState.selectedVersion !== null && versions.some((v) => v.version === psState.selectedVersion)
        ? psState.selectedVersion
        : t.activeVersion;
    psState.selectedVersion = targetVerNum;
    const curVer = versions.find((v) => v.version === targetVerNum) || versions[versions.length - 1];

    if (titleEl) titleEl.textContent = t.name || t.slug;
    if (metaEl) metaEl.textContent = `${t.slug} · 激活 v${safeNum(t.activeVersion, 1)}${t.isBuiltin ? ' · 内置' : ''}`;
    if (descEl) descEl.textContent = t.description || '无描述。';
    if (delBtn) delBtn.classList.toggle('hidden', Boolean(t.isBuiltin));

    const optsHtml = versions
      .map(
        (v) =>
          `<option value="${safeNum(v.version)}">v${safeNum(v.version)}${v.version === t.activeVersion ? ' ★' : ''}${v.notes ? ` · ${esc(String(v.notes).slice(0, 22))}` : ''}</option>`
      )
      .join('');
    if (verSel) {
      verSel.innerHTML = optsHtml;
      verSel.value = String(targetVerNum);
    }

    const shortOpts = versions.map((v) => `<option value="${safeNum(v.version)}">v${safeNum(v.version)}${v.version === t.activeVersion ? ' ★' : ''}</option>`).join('');
    [diffA, diffB, abA, abB].forEach((sel) => {
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = shortOpts;
      if (prev && versions.some((v) => String(v.version) === prev)) {
        sel.value = prev;
      }
    });
    if (versions.length >= 2) {
      if (diffA && (!diffA.value || diffA.value === diffB?.value)) diffA.value = String(versions[0].version);
      if (diffB && (!diffB.value || diffB.value === diffA?.value)) diffB.value = String(versions[versions.length - 1].version);
      if (abA && (!abA.value || abA.value === abB?.value)) abA.value = String(versions[0].version);
      if (abB && (!abB.value || abB.value === abA?.value)) abB.value = String(versions[versions.length - 1].version);
    }

    if (sysEl) sysEl.value = curVer?.systemPrompt || '';
    if (usrEl) usrEl.value = curVer?.userTemplate || '';
    renderPsVarsForm();
  }

  async function selectPsTemplate(id) {
    const seq = ++psSelectSeq;
    psState.selectedId = id;
    psState.selectedVersion = null;
    const renderOut = document.getElementById('ps-render-output');
    const diffOut = document.getElementById('ps-diff-output');
    const abOut = document.getElementById('ps-ab-output');
    if (renderOut) renderOut.innerHTML = '';
    if (diffOut) {
      diffOut.innerHTML = '<div class="hint" style="margin:0">至少需要 2 个版本才能对比差异（可在上方修改后点击「+ 保存新版本」）。</div>';
    }
    if (abOut) abOut.innerHTML = '';
    renderPsTemplateList();
    const res = await api(`/api/v1/prompts/${encodeURIComponent(id)}`);
    if (seq !== psSelectSeq) return;
    psState.detail = res.template || null;
    renderPsDetail();
  }

  async function loadPrompts() {
    populateAbModels();
    const res = await api('/api/v1/prompts');
    psState.templates = res.templates || [];
    if (!psState.selectedId || !psState.templates.some((t) => t.id === psState.selectedId)) {
      psState.selectedId = psState.templates[0]?.id || null;
    }
    renderPsTemplateList();
    if (psState.selectedId) {
      await selectPsTemplate(psState.selectedId);
    }
  }

  function renderDiffBlock(title, diffObj) {
    const lines = diffObj?.lines || [];
    const body = lines.length
      ? lines
          .map((l) => {
            const type = l.type === 'add' ? 'add' : l.type === 'del' ? 'del' : 'same';
            const sig = type === 'add' ? '+' : type === 'del' ? '-' : ' ';
            return `<div class="ps-diff-line ${type}"><span class="ps-diff-sig">${sig}</span><span>${esc(l.text ?? '')}</span></div>`;
          })
          .join('')
      : '<div class="ps-diff-line same"><span>(空)</span></div>';
    return `
      <div class="ps-diff-block">
        <div class="ps-diff-head">
          <span>${esc(title)}</span>
          <span class="row-actions" style="gap:6px;">
            <span class="chip chip-ok">+${safeNum(diffObj?.added)}</span>
            <span class="chip chip-danger">-${safeNum(diffObj?.removed)}</span>
            <span class="chip">${safeNum(diffObj?.unchanged)} 未变</span>
          </span>
        </div>
        <div class="ps-diff-lines">${body}</div>
      </div>`;
  }

  async function runPsDiff() {
    if (!psState.selectedId) return;
    const vA = document.getElementById('ps-diff-a')?.value;
    const vB = document.getElementById('ps-diff-b')?.value;
    if (!vA || !vB) return showToast('请选择两个版本进行对比', true);
    const out = document.getElementById('ps-diff-output');
    try {
      const res = await api(
        `/api/v1/prompts/${encodeURIComponent(psState.selectedId)}/diff?versionA=${encodeURIComponent(vA)}&versionB=${encodeURIComponent(vB)}`
      );
      const d = res.diff || {};
      if (out) {
        out.innerHTML = [
          renderDiffBlock(`System Prompt (v${safeNum(d.versionA)} → v${safeNum(d.versionB)})`, d.systemDiff),
          renderDiffBlock(`User Template (v${safeNum(d.versionA)} → v${safeNum(d.versionB)})`, d.userDiff),
        ].join('');
      }
    } catch (err) {
      showToast(err?.message || 'Diff 失败', true);
    }
  }

  async function runPsRender() {
    if (!psState.selectedId) return;
    const vars = collectPsVars();
    const version = safeNum(document.getElementById('ps-version-select')?.value, psState.selectedVersion);
    const out = document.getElementById('ps-render-output');
    try {
      const res = await api(`/api/v1/prompts/${encodeURIComponent(psState.selectedId)}/render`, {
        method: 'POST',
        body: { version, vars, strict: false },
      });
      const r = res.rendered || {};
      const missingNote =
        Array.isArray(r.missingVariables) && r.missingVariables.length
          ? `<div class="chip chip-warn" style="grid-column:1/-1;margin-bottom:4px;">缺失变量：${esc(r.missingVariables.join(', '))}</div>`
          : '';
      if (out) {
        out.innerHTML = `
          ${missingNote}
          <div>
            <div class="hint" style="margin:0 0 4px 0;">System Prompt (v${safeNum(r.version)})</div>
            <div class="ps-render-box">${esc(r.systemPrompt || '')}</div>
          </div>
          <div>
            <div class="hint" style="margin:0 0 4px 0;">User Prompt (v${safeNum(r.version)})</div>
            <div class="ps-render-box">${esc(r.userPrompt || '')}</div>
          </div>`;
      }
    } catch (err) {
      showToast(err?.message || '渲染失败', true);
    }
  }

  async function runPsAbTest() {
    if (!psState.selectedId) return;
    const versionA = safeNum(document.getElementById('ps-ab-a')?.value);
    const versionB = safeNum(document.getElementById('ps-ab-b')?.value);
    const modelId = document.getElementById('ps-ab-model')?.value || null;
    const judgeModelId = document.getElementById('ps-ab-judge')?.value || null;
    const vars = collectPsVars();
    const btn = document.getElementById('btn-ps-run-ab');
    const out = document.getElementById('ps-ab-output');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ 试跑中...';
    }
    if (out) out.innerHTML = '<div class="hint">正在并发调用版本 A 与版本 B，请稍候...</div>';
    try {
      const res = await api(`/api/v1/prompts/${encodeURIComponent(psState.selectedId)}/ab-test`, {
        method: 'POST',
        body: { versionA, versionB, modelId, judgeModelId, vars },
      });
      const ab = res.abTest || {};
      const a = ab.versionA || {};
      const b = ab.versionB || {};
      const winner = ab.winner || 'tie';
      const ch = getChanForModel(ab.modelId || modelId || '');
      const deltaCost = safeNum(ab.deltaCostUsd);
      const deltaLat = safeNum(ab.deltaLatencyMs);

      const renderCard = (label, data, isWin) => `
        <div class="ab-card ${isWin ? 'winner' : ''}">
          <div class="ab-card-head">
            <div class="row-actions" style="gap:6px;">
              <strong>版本 ${label} (v${safeNum(data.version)})</strong>
              ${isWin ? '<span class="chip chip-ok">🏆 Winner</span>' : winner === 'tie' ? '<span class="chip chip-cyan">平局</span>' : ''}
            </div>
            <div class="ab-score">${safeNum(data.score).toFixed(1)}<span style="font-size:11px;color:var(--muted)"> pts</span></div>
          </div>
          <div class="row-actions" style="flex-wrap:wrap;gap:5px;font-size:11px;font-family:var(--mono);">
            <span class="chip">${esc(data.mode || 'ok')}</span>
            <span class="chip chip-cyan">${formatDuration(data.latencyMs)}</span>
            <span class="chip">${formatCost(data.costUsd)}</span>
            <span class="chip">cache ${(safeNum(data.cacheHitRate) * 100).toFixed(0)}%</span>
            <span class="chip">启发 ${safeNum(data.heuristicScore).toFixed(1)}</span>
            ${data.judgeScore !== null && data.judgeScore !== undefined ? `<span class="chip chip-indigo">Judge ${safeNum(data.judgeScore).toFixed(1)}</span>` : ''}
          </div>
          <div class="ab-output md-body">${renderMarkdown(data.content || '')}</div>
        </div>`;

      if (out) {
        out.innerHTML = `
          <div class="glass-card" style="padding:10px 12px;margin-bottom:8px;">
            <div class="row-actions" style="justify-content:space-between;flex-wrap:wrap;">
              <div class="row-actions" style="gap:8px;">
                <img src="${esc(getAvatar(ch))}" class="mini-av" style="width:26px;height:26px;border-color:${esc(ch.color)}" alt="" />
                <strong>${esc(ab.modelId || '')}</strong>
                <span class="chip chip-indigo">${esc(ab.judgeMode || 'heuristic')}</span>
              </div>
              <div class="row-actions" style="font-family:var(--mono);font-size:11.5px;">
                <span class="chip">ΔCost ${deltaCost >= 0 ? '+' : ''}${formatCost(deltaCost)}</span>
                <span class="chip">ΔLatency ${deltaLat >= 0 ? '+' : ''}${Math.round(deltaLat)}ms</span>
              </div>
            </div>
            <div class="hint" style="margin:6px 0 0 0;">${esc(ab.rationale || '')}</div>
          </div>
          <div class="ab-grid">
            ${renderCard('A', a, winner === 'A')}
            ${renderCard('B', b, winner === 'B')}
          </div>`;
      }
      showToast(`A/B 试跑完成！胜出：${winner === 'tie' ? '平局' : `版本 ${winner}`}`);
    } catch (err) {
      if (out) out.innerHTML = `<div class="hint" style="color:var(--danger)">${esc(err?.message || '试跑失败')}</div>`;
      showToast(err?.message || 'A/B 试跑失败', true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '⚔️ 开跑 A/B';
      }
    }
  }

  function openNewTemplateModal() {
    openModal({
      title: '新建 Prompt 模板',
      size: 'lg',
      bodyHtml: `
        <div class="form-grid" style="margin-bottom:10px;">
          <div class="field" style="margin-bottom:0">
            <label>模板名称</label>
            <input id="ps-new-name" class="input" placeholder="如：SQL 慢查询优化师" />
          </div>
          <div class="field" style="margin-bottom:0">
            <label>分类 (category)</label>
            <input id="ps-new-cat" class="input" value="general" placeholder="architecture / security / code-review" />
          </div>
        </div>
        <div class="field">
          <label>描述</label>
          <input id="ps-new-desc" class="input" placeholder="简述适用场景..." />
        </div>
        <div class="field">
          <label>System Prompt</label>
          <textarea id="ps-new-sys" class="input mono" rows="5" placeholder="你是一位资深数据库性能专家..."></textarea>
        </div>
        <div class="field">
          <label>User Template（支持 {{var}}）</label>
          <textarea id="ps-new-usr" class="input mono" rows="4" placeholder="请优化以下 SQL：\n{{sql}}"></textarea>
        </div>`,
      buttons: [
        { label: '取消', className: 'btn-soft', onClick: (close) => close() },
        {
          label: '创建模板',
          className: 'btn-glow',
          onClick: async (close) => {
            const name = document.getElementById('ps-new-name')?.value.trim();
            if (!name) return showToast('请填写模板名称', true);
            const res = await api('/api/v1/prompts', {
              method: 'POST',
              body: {
                name,
                category: document.getElementById('ps-new-cat')?.value.trim() || 'general',
                description: document.getElementById('ps-new-desc')?.value.trim() || '',
                systemPrompt: document.getElementById('ps-new-sys')?.value || '',
                userTemplate: document.getElementById('ps-new-usr')?.value || '',
              },
            });
            showToast(`已创建模板：${res.template?.name}`);
            psState.selectedId = res.template?.id || null;
            close();
            await loadPrompts();
          },
        },
      ],
    });
  }

  document.getElementById('btn-ps-new-tpl')?.addEventListener('click', openNewTemplateModal);
  document.getElementById('ps-template-list')?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-action="ps-pick-tpl"]');
    if (!item) return;
    selectPsTemplate(item.dataset.id).catch((err) => showToast(err.message, true));
  });
  document.getElementById('ps-version-select')?.addEventListener('change', (e) => {
    psState.selectedVersion = safeNum(e.target.value);
    renderPsDetail();
  });
  document.getElementById('ps-system-editor')?.addEventListener('input', renderPsVarsForm);
  document.getElementById('ps-user-editor')?.addEventListener('input', renderPsVarsForm);

  document.getElementById('btn-ps-save-ver')?.addEventListener('click', async () => {
    if (!psState.selectedId) return;
    try {
      const res = await api(`/api/v1/prompts/${encodeURIComponent(psState.selectedId)}/versions`, {
        method: 'POST',
        body: {
          systemPrompt: document.getElementById('ps-system-editor')?.value || '',
          userTemplate: document.getElementById('ps-user-editor')?.value || '',
          notes: document.getElementById('ps-ver-notes')?.value.trim() || '',
          activate: true,
        },
      });
      if (document.getElementById('ps-ver-notes')) document.getElementById('ps-ver-notes').value = '';
      psState.selectedVersion = res.version?.version ?? null;
      showToast(`已保存并激活新版本 v${safeNum(res.version?.version)}`);
      await loadPrompts();
    } catch (err) {
      showToast(err?.message || '保存版本失败', true);
    }
  });

  document.getElementById('btn-ps-activate')?.addEventListener('click', async () => {
    if (!psState.selectedId) return;
    const version = safeNum(document.getElementById('ps-version-select')?.value);
    try {
      await api(`/api/v1/prompts/${encodeURIComponent(psState.selectedId)}/activate`, {
        method: 'POST',
        body: { version },
      });
      showToast(`已将 v${version} 设为激活版本`);
      await loadPrompts();
    } catch (err) {
      showToast(err?.message || '激活失败', true);
    }
  });

  document.getElementById('btn-ps-del-tpl')?.addEventListener('click', async () => {
    if (!psState.selectedId) return;
    try {
      await api(`/api/v1/prompts/${encodeURIComponent(psState.selectedId)}`, { method: 'DELETE' });
      showToast('自定义模板已删除');
      psState.selectedId = null;
      psState.detail = null;
      await loadPrompts();
    } catch (err) {
      showToast(err?.message || '删除失败', true);
    }
  });

  document.getElementById('ps-tool-tabs')?.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-ps-tab]');
    if (!tab) return;
    const target = tab.dataset.psTab;
    document.querySelectorAll('#ps-tool-tabs .seg-tab').forEach((b) => b.classList.toggle('active', b === tab));
    ['render', 'diff', 'ab'].forEach((name) => {
      const pane = document.getElementById(`ps-pane-${name}`);
      if (pane) pane.classList.toggle('hidden', name !== target);
    });
    if (target === 'diff' && (psState.detail?.versions?.length || 0) >= 2) runPsDiff();
  });

  document.getElementById('btn-ps-render')?.addEventListener('click', runPsRender);
  document.getElementById('btn-ps-run-diff')?.addEventListener('click', runPsDiff);
  document.getElementById('btn-ps-run-ab')?.addEventListener('click', runPsAbTest);

  registerView('prompts', () => loadPrompts().catch((e) => showToast(e.message, true)));

  // ==========================================================================
  // 4. Code Intelligence & Interactive SVG Dependency Graph (#view-code-intel)
  // ==========================================================================
  const ciState = {
    scan: null,
  };

  const DIR_PALETTE = [
    '#6366f1',
    '#22d3ee',
    '#34d399',
    '#f59e0b',
    '#f472b6',
    '#a78bfa',
    '#38bdf8',
    '#fb923c',
  ];

  function colorForDir(dir, dirIndexMap) {
    const key = dir || '.';
    if (!dirIndexMap.has(key)) dirIndexMap.set(key, dirIndexMap.size);
    return DIR_PALETTE[dirIndexMap.get(key) % DIR_PALETTE.length];
  }

  function renderCodeIntelKpis(scan) {
    const box = document.getElementById('ci-kpis');
    const ts = document.getElementById('ci-scanned-at');
    const s = scan?.stats || {};
    if (ts) ts.textContent = scan?.scannedAt ? `扫描于 ${formatTimeShort(scan.scannedAt)}` : '未扫描';
    if (!box) return;
    box.innerHTML = [
      kpiMini('文件数', safeNum(s.totalFiles), Object.entries(s.byLanguage || {}).map(([k, v]) => `${k}:${v}`).join(' ') || '-'),
      kpiMini('代码行 / 总行', safeNum(s.totalCodeLines).toLocaleString(), `总计 ${safeNum(s.totalLines).toLocaleString()} 行`),
      kpiMini('符号数', safeNum(s.totalSymbols), 'function/class/const'),
      kpiMini('导出数', safeNum(s.totalExports), 'ESM / CJS / Py'),
      kpiMini('依赖边', safeNum(s.totalEdges), '内部模块有向边'),
      kpiMini(
        '循环依赖',
        safeNum(s.cycleCount),
        safeNum(s.cycleCount) === 0 ? 'DAG 无环健康' : '需排查解耦',
        safeNum(s.cycleCount) > 0 ? 'danger' : 'accent-cyan'
      ),
    ].join('');
  }

  function renderCodeIntelGraph(scan) {
    const box = document.getElementById('ci-graph-box');
    if (!box) return;
    const nodes = scan?.graph?.nodes || [];
    const edges = scan?.graph?.edges || [];
    if (!nodes.length) {
      box.innerHTML = '<div class="hint" style="margin:0">未发现可分析的源码文件。</div>';
      return;
    }

    // Group nodes into columns by directory so architecture layers read left-to-right cleanly
    const groupsMap = new Map();
    for (const n of nodes) {
      const dir = n.dir || '.';
      if (!groupsMap.has(dir)) groupsMap.set(dir, []);
      groupsMap.get(dir).push(n);
    }
    const groups = [...groupsMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const dirIndexMap = new Map();
    groups.forEach(([d]) => colorForDir(d, dirIndexMap));

    const maxRows = Math.max(...groups.map(([, list]) => list.length), 1);
    const colGap = 210;
    const rowGap = 58;
    const padX = 115;
    const padY = 54;
    const width = Math.max(760, padX * 2 + Math.max(0, groups.length - 1) * colGap);
    const height = Math.max(360, padY * 2 + Math.max(0, maxRows - 1) * rowGap);

    const maxHot = Math.max(...nodes.map((n) => safeNum(n.hotspotScore, 1)), 1);
    const pos = new Map();
    const cycleSet = new Set(nodes.filter((n) => n.isCycle).map((n) => n.id));

    const headerLabels = [];
    groups.forEach(([dir, list], cIdx) => {
      const x = groups.length === 1 ? width / 2 : padX + cIdx * colGap;
      const colColor = colorForDir(dir, dirIndexMap);
      headerLabels.push(
        `<text x="${x}" y="24" text-anchor="middle" fill="${esc(colColor)}" font-size="11" font-weight="700">${esc(dir)} (${list.length})</text>`
      );
      list.sort((a, b) => safeNum(b.hotspotScore) - safeNum(a.hotspotScore));
      const totalH = (list.length - 1) * rowGap;
      const startY = (height - totalH) / 2 + 12;
      list.forEach((n, rIdx) => {
        const y = startY + rIdx * rowGap;
        const r = 10 + Math.round((safeNum(n.hotspotScore) / maxHot) * 10);
        pos.set(n.id, { x, y, r, color: colColor, node: n });
      });
    });

    const edgeSvgs = edges
      .map((e) => {
        const src = pos.get(e.from);
        const dst = pos.get(e.to);
        if (!src || !dst) return '';
        const isCycleEdge = cycleSet.has(e.from) && cycleSet.has(e.to);
        const dx = dst.x - src.x;
        const cx1 = src.x + (Math.abs(dx) < 10 ? 48 : dx * 0.45);
        const cx2 = dst.x - (Math.abs(dx) < 10 ? -48 : dx * 0.45);
        let vx = dst.x - cx2;
        let vy = 0;
        let vlen = Math.hypot(vx, vy);
        if (vlen < 1e-3) {
          vx = dst.x - src.x;
          vy = dst.y - src.y;
          vlen = Math.hypot(vx, vy) || 1;
        }
        const trim = dst.r + 3;
        const tx = dst.x - (vx / vlen) * trim;
        const ty = dst.y - (vy / vlen) * trim;
        const stroke = isCycleEdge ? '#f87171' : 'rgba(148,163,224,0.34)';
        const marker = isCycleEdge ? 'url(#ci-arrow-red)' : 'url(#ci-arrow)';
        return `<path d="M ${src.x} ${src.y} C ${cx1} ${src.y}, ${cx2} ${dst.y}, ${tx} ${ty}" fill="none" stroke="${stroke}" stroke-width="${isCycleEdge ? 2 : 1.15}" marker-end="${marker}"/>`;
      })
      .join('');

    const nodeSvgs = [...pos.values()]
      .map(({ x, y, r, color, node }) => {
        const base = String(node.path || node.id).split('/').pop() || node.id;
        const stroke = node.isCycle ? '#f87171' : color;
        const pulse = node.isCycle ? 'ci-node-cycle' : '';
        return `
          <g class="ci-node" data-action="ci-open-file" data-path="${esc(node.path)}">
            <title>${esc(node.path)} | 行数:${safeNum(node.lines)} | 复杂度:${safeNum(node.complexity)} | 热度:${safeNum(node.hotspotScore)}</title>
            <circle cx="${x}" cy="${y}" r="${r}" fill="var(--glass-strong)" stroke="${esc(stroke)}" stroke-width="${node.isCycle ? 3 : 2}" class="${pulse}"/>
            <circle cx="${x}" cy="${y}" r="${Math.max(4, Math.round(r * 0.4))}" fill="${esc(stroke)}" opacity="0.85"/>
            <text x="${x}" y="${y + r + 13}" text-anchor="middle" fill="var(--text)" font-size="10" font-weight="600">${esc(base.slice(0, 22))}</text>
          </g>`;
      })
      .join('');

    box.innerHTML = `
      <svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <marker id="ci-arrow" markerWidth="6" markerHeight="5" refX="6" refY="2.5" orient="auto">
            <polygon points="0 0, 6 2.5, 0 5" fill="rgba(148,163,224,0.55)" />
          </marker>
          <marker id="ci-arrow-red" markerWidth="7" markerHeight="5" refX="6" refY="2.5" orient="auto">
            <polygon points="0 0, 7 2.5, 0 5" fill="#f87171" />
          </marker>
        </defs>
        ${headerLabels.join('')}
        ${edgeSvgs}
        ${nodeSvgs}
      </svg>`;
  }

  function renderCodeIntelSidePanels(scan) {
    const hotBox = document.getElementById('ci-hotspots-list');
    const hotCount = document.getElementById('ci-hotspots-count');
    const cycBox = document.getElementById('ci-cycles-list');
    const cycBadge = document.getElementById('ci-cycles-badge');

    const hotspots = scan?.hotspots || [];
    const cycles = scan?.cycles || [];

    if (hotCount) hotCount.textContent = String(hotspots.length);
    if (hotBox) {
      hotBox.innerHTML = hotspots.length
        ? hotspots
            .slice(0, 15)
            .map(
              (h) => `
              <div class="ci-hotspot-row ${h.isCycle ? 'is-cycle' : ''}" data-action="ci-open-file" data-path="${esc(h.path)}">
                <div class="row-actions" style="justify-content:space-between;">
                  <strong class="mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(h.path)}</strong>
                  <span class="chip ${h.isCycle ? 'chip-danger' : 'chip-indigo'}">${safeNum(h.hotspotScore).toFixed(1)}</span>
                </div>
                <div class="swarm-agent-meta">${safeNum(h.lines)}L · cx=${safeNum(h.complexity)} · in=${safeNum(h.inDegree)} · out=${safeNum(h.outDegree)}${h.isCycle ? ' · ♻CYCLE' : ''}</div>
              </div>`
            )
            .join('')
        : '<div class="hint" style="margin:0">暂无热点文件。</div>';
    }

    if (cycBadge) {
      cycBadge.textContent = `${cycles.length} 环`;
      cycBadge.className = cycles.length ? 'chip chip-danger' : 'chip chip-ok';
    }
    if (cycBox) {
      cycBox.innerHTML = cycles.length
        ? cycles.slice(0, 20).map((c) => `<div class="ci-cycle-item">${c.map((p) => esc(p)).join(' → ')}</div>`).join('')
        : '<div class="obs-anom-ok">✅ 未检测到循环依赖，模块依赖图呈健康 DAG。</div>';
    }
  }

  async function openCodeIntelFileModal(relPath) {
    if (!relPath) return;
    try {
      const res = await api(`/api/v1/code-intel/file?path=${encodeURIComponent(relPath)}`);
      const f = res.file;
      if (!f) return showToast('未找到文件索引', true);
      const importsHtml = (f.imports || [])
        .map((imp) => `<div class="list-row-sub mono">${esc(imp.specifier || imp.raw || '')}${imp.resolved ? ` → <strong>${esc(imp.resolved)}</strong>` : ''}</div>`)
        .join('');
      const byHtml = (f.importedBy || []).map((p) => `<span class="chip mono">${esc(p)}</span>`).join(' ');
      const expHtml = (f.exports || []).map((x) => `<span class="chip chip-cyan mono">${esc(typeof x === 'string' ? x : x?.name || '')}</span>`).join(' ');
      const symHtml = (f.symbols || [])
        .slice(0, 50)
        .map((s) => `<tr><td class="mono"><strong>${esc(s.name)}</strong></td><td><span class="chip">${esc(s.kind)}</span></td><td class="mono">L${safeNum(s.line)}</td><td>${s.exported ? '✓' : '-'}</td></tr>`)
        .join('');
      openModal({
        title: `📄 ${f.path}`,
        size: 'lg',
        bodyHtml: `
          <div class="row-actions" style="flex-wrap:wrap;margin-bottom:10px;">
            <span class="chip chip-indigo">${esc(f.language)}</span>
            <span class="chip">代码行 ${safeNum(f.metrics?.codeLines)} / ${safeNum(f.metrics?.lines)}</span>
            <span class="chip">复杂度 ${safeNum(f.metrics?.complexityScore)}</span>
            <span class="chip chip-cyan">热度 ${safeNum(f.hotspotScore)}</span>
            ${f.isCycle ? '<span class="chip chip-danger">♻ 循环依赖</span>' : ''}
          </div>
          <div class="two-col" style="margin-bottom:12px;">
            <div class="glass-card" style="padding:10px;">
              <strong style="font-size:12px;">Imports (${(f.imports || []).length})</strong>
              <div style="margin-top:6px;max-height:130px;overflow-y:auto;">${importsHtml || '<div class="hint" style="margin:0">无</div>'}</div>
            </div>
            <div class="glass-card" style="padding:10px;">
              <strong style="font-size:12px;">Imported By (${(f.importedBy || []).length})</strong>
              <div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:4px;max-height:130px;overflow-y:auto;">${byHtml || '<div class="hint" style="margin:0">无</div>'}</div>
            </div>
          </div>
          <div style="margin-bottom:10px;">
            <strong style="font-size:12px;">Exports (${(f.exports || []).length})</strong>
            <div style="margin-top:5px;display:flex;flex-wrap:wrap;gap:4px;">${expHtml || '<span class="hint" style="margin:0">无</span>'}</div>
          </div>
          <div class="table-wrap" style="max-height:220px;overflow-y:auto;">
            <table class="data-table"><thead><tr><th>符号</th><th>类型</th><th>行号</th><th>导出</th></tr></thead><tbody>${symHtml || '<tr><td colspan="4">无符号</td></tr>'}</tbody></table>
          </div>`,
        buttons: [{ label: '关闭', className: 'btn-soft', onClick: (close) => close() }],
      });
    } catch (err) {
      showToast(err?.message || '读取文件摘要失败', true);
    }
  }

  async function runSymbolSearch() {
    const q = document.getElementById('ci-symbol-query')?.value.trim() || '';
    const kind = document.getElementById('ci-symbol-kind')?.value || '';
    const table = document.getElementById('ci-symbols-table');
    const countEl = document.getElementById('ci-symbols-count');
    try {
      const qs = new URLSearchParams({ q, ...(kind ? { kind } : {}), limit: '50' });
      const res = await api(`/api/v1/code-intel/symbols?${qs.toString()}`);
      const syms = res.symbols || [];
      if (countEl) countEl.textContent = `${syms.length} 结果`;
      if (!table) return;
      if (!syms.length) {
        table.innerHTML = '<div class="hint" style="margin:0">未找到匹配符号。</div>';
        return;
      }
      table.innerHTML = `
        <table class="data-table">
          <thead><tr><th>符号名</th><th>类型</th><th>文件</th><th>行号</th><th>导出</th></tr></thead>
          <tbody>
            ${syms
              .map(
                (s) => `
              <tr class="obs-trace-row" data-action="ci-open-file" data-path="${esc(s.file)}">
                <td class="mono"><strong>${esc(s.name)}</strong></td>
                <td><span class="chip">${esc(s.kind)}</span></td>
                <td class="mono">${esc(s.file)}</td>
                <td class="mono">L${safeNum(s.line)}</td>
                <td>${s.exported ? '<span class="chip chip-ok">export</span>' : '-'}</td>
              </tr>`
              )
              .join('')}
          </tbody>
        </table>`;
    } catch (err) {
      showToast(err?.message || '符号检索失败', true);
    }
  }

  async function loadCodeIntel(force = false) {
    const btn = document.getElementById('btn-ci-rescan');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ 扫描中...';
    }
    try {
      const res = await api(`/api/v1/code-intel/scan${force ? '?force=true' : ''}`);
      ciState.scan = res.scan || null;
      renderCodeIntelKpis(ciState.scan);
      renderCodeIntelGraph(ciState.scan);
      renderCodeIntelSidePanels(ciState.scan);
      if (force) showToast(`重新扫描完成：${safeNum(ciState.scan?.stats?.totalFiles)} 个文件，${safeNum(ciState.scan?.stats?.cycleCount)} 个循环依赖`);
    } catch (err) {
      showToast(err?.message || '代码扫描失败', true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '↻ 重新扫描';
      }
    }
  }

  document.getElementById('btn-ci-rescan')?.addEventListener('click', () => loadCodeIntel(true));
  document.getElementById('btn-ci-export-md')?.addEventListener('click', () => downloadReport('/api/v1/exports/code-intel?format=markdown', 'code-intel-report.md'));
  document.getElementById('btn-ci-export-html')?.addEventListener('click', () => downloadReport('/api/v1/exports/code-intel?format=html', 'code-intel-report.html'));
  document.getElementById('btn-ci-symbol-search')?.addEventListener('click', runSymbolSearch);
  document.getElementById('ci-symbol-query')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') runSymbolSearch();
  });
  document.getElementById('view-code-intel')?.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action="ci-open-file"]');
    if (target) openCodeIntelFileModal(target.dataset.path);
  });

  registerView('code-intel', () => loadCodeIntel(false));

  // ==========================================================================
  // 5. Observability Waterfall & Anomaly Card (inside #view-analytics)
  //    NOTE: Observed via MutationObserver so we DO NOT overwrite v6-modules.js's
  //    registerView('analytics', loadDiagnostics)!
  // ==========================================================================
  async function loadObservability() {
    const windowHours = safeNum(document.getElementById('obs-window-select')?.value, 24);
    try {
      const [metricsRes, anomRes, tracesRes] = await Promise.all([
        api(`/api/v1/observability/metrics?windowHours=${encodeURIComponent(windowHours)}`),
        api(`/api/v1/observability/anomalies?windowHours=${encodeURIComponent(windowHours)}`),
        api('/api/v1/observability/traces?limit=30'),
      ]);
      renderObsMetrics(metricsRes.metrics || {});
      renderObsAnomalies(anomRes.anomalies || []);
      renderObsTraces(tracesRes.traces || []);
    } catch (err) {
      showToast(`可观测性数据加载失败：${err?.message || err}`, true);
    }
  }

  function renderObsMetrics(m) {
    const box = document.getElementById('obs-kpis');
    if (!box) return;
    const lat = m.latency || {};
    const errPct = (safeNum(m.errorRate) * 100).toFixed(1);
    const cachePct = (safeNum(m.cacheHitRate) * 100).toFixed(1);
    box.innerHTML = [
      kpiMini('Total Spans', safeNum(m.totalSpans), `窗口 ${safeNum(m.windowHours, 24)}h`),
      kpiMini('Error Rate', `${errPct}%`, safeNum(m.errorRate) > 0.15 ? '偏高需关注' : '运行健康', safeNum(m.errorRate) > 0.15 ? 'danger' : ''),
      kpiMini('Cache Hit Rate', `${cachePct}%`, `${safeNum(m.totalTokens).toLocaleString()} tokens`, 'accent-cyan'),
      kpiMini('p50 · p95 · p99 延迟', `${formatDuration(lat.p95)}`, `p50 ${formatDuration(lat.p50)} · p99 ${formatDuration(lat.p99)}`),
      kpiMini('Total Cost', formatCost(m.totalCostUsd), `max ${formatDuration(lat.max)}`),
    ].join('');
  }

  function renderObsAnomalies(anomalies) {
    const box = document.getElementById('obs-anomalies');
    if (!box) return;
    if (!anomalies.length) {
      box.innerHTML = '<div class="obs-anom-ok">✅ 当前时间窗口内未检测到成本尖峰、错误率飙升、慢延迟或前缀缓存命中下降。</div>';
      return;
    }
    box.innerHTML = anomalies
      .map(
        (a) => `
        <div class="obs-anom-card ${esc(a.severity === 'critical' ? 'critical' : 'warning')}">
          <div>
            <strong>${a.severity === 'critical' ? '🚨' : '⚠️'} ${esc(a.title || a.kind)}</strong>
            <div style="font-size:11.5px;opacity:0.92;margin-top:2px;">${esc(a.detail || '')}</div>
          </div>
          <span class="chip">${esc(a.kind || 'anomaly')}</span>
        </div>`
      )
      .join('');
  }

  function renderObsTraces(traces) {
    const box = document.getElementById('obs-traces-wrap');
    if (!box) return;
    if (!traces.length) {
      box.innerHTML = '<div class="hint" style="margin:0">暂无 Trace 链路记录。执行协同任务、Swarm 或 Eval 后将自动采集 OTel Span。</div>';
      return;
    }
    box.innerHTML = `
      <table class="data-table">
        <thead>
          <tr><th>Trace / Root Span</th><th>状态</th><th>Spans</th><th>总耗时</th><th>Tokens</th><th>成本</th><th>时间</th></tr>
        </thead>
        <tbody>
          ${traces
            .map(
              (t) => `
            <tr class="obs-trace-row" data-action="obs-open-trace" data-trace-id="${esc(t.traceId)}">
              <td>
                <div style="font-weight:700">${esc(t.rootName || 'trace')}</div>
                <div class="list-row-sub mono">${esc(t.traceId)}${(t.models || []).length ? ` · ${esc((t.models || []).slice(0, 2).join(', '))}` : ''}</div>
              </td>
              <td><span class="status-pill ${esc(t.status === 'error' ? 'failed' : t.status === 'running' ? 'running' : 'completed')}">${esc(t.status || 'ok')}</span></td>
              <td class="mono">${safeNum(t.spanCount)}</td>
              <td class="mono">${formatDuration(t.totalDurationMs)}</td>
              <td class="mono">${safeNum(t.totalInputTokens)}/${safeNum(t.totalOutputTokens)}</td>
              <td class="mono">${formatCost(t.totalCostUsd)}</td>
              <td class="mono" style="font-size:11px;color:var(--muted)">${esc(formatTimeShort(t.startedAt))}</td>
            </tr>`
            )
            .join('')}
        </tbody>
      </table>`;
  }

  async function openTraceWaterfallModal(traceId) {
    if (!traceId) return;
    try {
      const res = await api(`/api/v1/observability/traces/${encodeURIComponent(traceId)}`);
      const spans = res.spans || [];
      if (!spans.length) return showToast('该 Trace 暂无 Span 数据', true);
      const totalSpanMs = Math.max(
        ...spans.map((s) => safeNum(s.relativeStartMs) + Math.max(1, safeNum(s.durationMs))),
        1
      );
      const rowsHtml = spans
        .map((s) => {
          const leftPct = Math.min(99, (safeNum(s.relativeStartMs) / totalSpanMs) * 100);
          const widthPct = Math.max(1.2, Math.min(100 - leftPct, (Math.max(1, safeNum(s.durationMs)) / totalSpanMs) * 100));
          const kind = String(s.kind || 'internal').toLowerCase();
          const safeKind = kind.replace(/[^a-z0-9_-]/gi, '') || 'internal';
          const isErr = s.status === 'error' || s.status === 'failed' || Boolean(s.errorMessage);
          const padLeft = Math.min(safeNum(s.depth) * 14, 70);
          const tip = `${s.name} | kind=${kind} | start=+${safeNum(s.relativeStartMs)}ms | dur=${safeNum(s.durationMs)}ms | cost=${formatCost(s.costUsd)}${s.errorMessage ? ` | err=${s.errorMessage}` : ''}`;
          return `
            <div class="wf-span-row ${isErr ? 'error' : ''}" title="${esc(tip)}">
              <div class="wf-span-label" style="padding-left:${padLeft}px;">
                <span class="chip">${esc(kind)}</span>
                <span style="overflow:hidden;text-overflow:ellipsis;">${esc(s.name || s.spanId)}</span>
              </div>
              <div class="wf-bar-track">
                <div class="wf-bar kind-${safeKind} ${isErr ? 'is-error' : ''}" style="left:${leftPct.toFixed(2)}%;width:${widthPct.toFixed(2)}%;"></div>
              </div>
              <div class="wf-span-dur">${formatDuration(s.durationMs)}</div>
            </div>`;
        })
        .join('');

      openModal({
        title: `📡 Trace Waterfall · ${traceId}`,
        size: 'lg',
        bodyHtml: `
          <div class="row-actions" style="justify-content:space-between;margin-bottom:10px;flex-wrap:wrap;">
            <span class="chip chip-cyan">${spans.length} Spans · 总跨度 ${formatDuration(totalSpanMs)}</span>
            <div class="row-actions" style="gap:5px;font-size:10.5px;">
              <span class="chip">llm</span><span class="chip">tool</span><span class="chip">agent</span><span class="chip">swarm</span><span class="chip chip-danger">error</span>
            </div>
          </div>
          <div class="wf-waterfall">
            <div class="wf-axis">
              <span>Span Hierarchy</span>
              <div class="wf-axis-ticks"><span>0ms</span><span>${formatDuration(totalSpanMs / 2)}</span><span>${formatDuration(totalSpanMs)}</span></div>
              <span style="text-align:right">Duration</span>
            </div>
            ${rowsHtml}
          </div>`,
        buttons: [
          {
            label: '⬇ 导出此 Trace OTLP',
            className: 'btn-soft',
            onClick: () => downloadReport(`/api/v1/observability/export-otlp?traceId=${encodeURIComponent(traceId)}`, `trace-${traceId}.otlp.json`),
          },
          { label: '关闭', className: 'btn-glow', onClick: (close) => close() },
        ],
      });
    } catch (err) {
      showToast(err?.message || '读取 Waterfall 失败', true);
    }
  }

  function exportOtlpJson() {
    downloadReport('/api/v1/observability/export-otlp?limit=500', `omniagent-otlp-${new Date().toISOString().slice(0, 10)}.json`);
  }

  document.getElementById('btn-obs-refresh')?.addEventListener('click', loadObservability);
  document.getElementById('obs-window-select')?.addEventListener('change', loadObservability);
  document.getElementById('btn-obs-export-otlp')?.addEventListener('click', exportOtlpJson);
  document.getElementById('btn-obs-prune')?.addEventListener('click', async () => {
    try {
      const res = await api('/api/v1/observability/prune', { method: 'POST', body: { maxDays: 30 } });
      showToast(`已清理 ${safeNum(res.result?.pruned ?? res.result?.deleted ?? 0)} 条过期 Span`);
      await loadObservability();
    } catch (err) {
      showToast(err?.message || '清理失败', true);
    }
  });
  document.getElementById('obs-traces-wrap')?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-action="obs-open-trace"]');
    if (row) openTraceWaterfallModal(row.dataset.traceId);
  });

  // Watch #view-analytics activation cleanly without overwriting v6 loadDiagnostics
  const analyticsViewEl = document.getElementById('view-analytics');
  if (analyticsViewEl) {
    let wasActive = analyticsViewEl.classList.contains('active');
    if (wasActive) loadObservability();
    const obs = new MutationObserver(() => {
      const isActive = analyticsViewEl.classList.contains('active');
      if (isActive && !wasActive) loadObservability();
      wasActive = isActive;
    });
    obs.observe(analyticsViewEl, { attributes: true, attributeFilter: ['class'] });
  }

  // ==========================================================================
  // 6. Wire Swarm & Eval One-Click Report Exports
  // ==========================================================================
  document.getElementById('btn-swarm-export-md')?.addEventListener('click', () => {
    const id = document.getElementById('swarm-history-select')?.value;
    if (!id) return showToast('请先选择一条 Swarm 运行记录', true);
    downloadReport(`/api/v1/exports/swarm/${encodeURIComponent(id)}?format=markdown`, `swarm-${id}.md`);
  });
  document.getElementById('btn-swarm-export-html')?.addEventListener('click', () => {
    const id = document.getElementById('swarm-history-select')?.value;
    if (!id) return showToast('请先选择一条 Swarm 运行记录', true);
    downloadReport(`/api/v1/exports/swarm/${encodeURIComponent(id)}?format=html`, `swarm-${id}.html`);
  });
  document.getElementById('btn-eval-export-md')?.addEventListener('click', () => {
    const id = document.getElementById('eval-history-select')?.value;
    if (!id) return showToast('请先选择一条 Eval 评测记录', true);
    downloadReport(`/api/v1/exports/eval/${encodeURIComponent(id)}?format=markdown`, `eval-${id}.md`);
  });
  document.getElementById('btn-eval-export-html')?.addEventListener('click', () => {
    const id = document.getElementById('eval-history-select')?.value;
    if (!id) return showToast('请先选择一条 Eval 评测记录', true);
    downloadReport(`/api/v1/exports/eval/${encodeURIComponent(id)}?format=html`, `eval-${id}.html`);
  });
})();
