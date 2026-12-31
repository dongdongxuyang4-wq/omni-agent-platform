(() => {
  const UI = window.OmniUI;
  if (!UI) return;

  const {
    state,
    AI_CHANS,
    esc,
    safeNum,
    renderMarkdown,
    api,
    showToast,
    openModal,
    switchView,
    setMascotQuote,
    bootstrapData,
    getChanForModel,
    getAvatar,
    registerView,
    onSSE,
  } = UI;

  // ==========================================================================
  // 1. Swarm 协同指挥板 (#view-swarm)
  // ==========================================================================
  const swarmState = {
    presets: [],
    selectedPresetId: 'full-stack-architecture',
    history: [],
    activeId: null,
    detail: null, // { swarm, nodes, blackboard, messages, artifacts }
    msgTopic: 'all',
    pollTimer: null,
    sseRefreshTimer: null,
  };

  function getSwarmStatusPill(status) {
    const s = String(status || 'queued').toLowerCase();
    return `<span class="status-pill ${esc(s)}">${esc(s)}</span>`;
  }

  function renderSwarmPresets() {
    const box = document.getElementById('swarm-presets');
    if (!box) return;
    if (!swarmState.presets.length) {
      box.innerHTML = '<span class="hint" style="margin:0">暂无预设。</span>';
      return;
    }
    box.innerHTML = swarmState.presets
      .map(
        (p) =>
          `<button type="button" class="preset-chip ${swarmState.selectedPresetId === p.id ? 'active' : ''}" data-action="pick-swarm-preset" data-id="${esc(p.id)}" title="${esc(p.description || '')}">${esc(p.name || p.id)}</button>`
      )
      .join('');
  }

  function renderSwarmHistory() {
    const sel = document.getElementById('swarm-history-select');
    if (!sel) return;
    if (!swarmState.history.length) {
      sel.innerHTML = '<option value="">暂无历史 Swarm</option>';
      return;
    }
    sel.innerHTML = swarmState.history
      .map((h) => `<option value="${esc(h.id)}">${esc(h.name || h.id)} [${esc(h.status || '')}]</option>`)
      .join('');
    if (swarmState.activeId && swarmState.history.some((h) => h.id === swarmState.activeId)) {
      sel.value = swarmState.activeId;
    }
  }

  function computeDagLayers(nodes, edges) {
    const nodeMap = new Map();
    const inDeg = new Map();
    const adj = new Map();
    for (const n of nodes) {
      nodeMap.set(n.id, n);
      inDeg.set(n.id, 0);
      adj.set(n.id, []);
    }
    for (const e of edges) {
      if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
      adj.get(e.from).push(e.to);
      inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
    }
    const depth = new Map();
    const queue = [];
    for (const [id, deg] of inDeg.entries()) {
      if (deg === 0) {
        depth.set(id, 0);
        queue.push(id);
      }
    }
    let idx = 0;
    while (idx < queue.length) {
      const u = queue[idx++];
      const du = depth.get(u) || 0;
      for (const v of adj.get(u) || []) {
        depth.set(v, Math.max(depth.get(v) || 0, du + 1));
        inDeg.set(v, (inDeg.get(v) || 0) - 1);
        if (inDeg.get(v) === 0) queue.push(v);
      }
    }
    const layers = new Map();
    for (const n of nodes) {
      const d = depth.has(n.id) ? depth.get(n.id) : 0;
      if (!layers.has(d)) layers.set(d, []);
      layers.get(d).push(n);
    }
    return [...layers.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list);
  }

  function extractSwarmGraph(detail) {
    if (detail?.nodes?.length) {
      const nodes = detail.nodes;
      const dagEdges = detail.swarm?.dag?.edges;
      const edges = Array.isArray(dagEdges) && dagEdges.length
        ? dagEdges
        : nodes.flatMap((n) => (Array.isArray(n.deps) ? n.deps.map((dep) => ({ from: dep, to: n.id })) : []));
      return { nodes, edges, isPreview: false };
    }
    const preset = swarmState.presets.find((p) => p.id === swarmState.selectedPresetId);
    if (preset?.nodes?.length) {
      const nodes = preset.nodes.map((n) => ({
        id: n.id,
        label: n.label || n.id,
        role: n.role || 'agent',
        modelId: n.preferredModelId || n.modelId || 'deepseek/deepseek-v4',
        deps: n.deps || [],
        status: 'preview',
        durationMs: 0,
        costUsd: 0,
      }));
      const edges = Array.isArray(preset.edges) && preset.edges.length
        ? preset.edges
        : nodes.flatMap((n) => (Array.isArray(n.deps) ? n.deps.map((dep) => ({ from: dep, to: n.id })) : []));
      return { nodes, edges, isPreview: true };
    }
    return { nodes: [], edges: [], isPreview: true };
  }

  function renderSwarmDAG() {
    const box = document.getElementById('swarm-dag-box');
    if (!box) return;
    const { nodes, edges, isPreview } = extractSwarmGraph(swarmState.detail);
    if (!nodes.length) {
      box.innerHTML = '<div class="hint" style="margin:0">选择预设或启动 Swarm 后绘制交互式 DAG 拓扑图。</div>';
      return;
    }

    const layers = computeDagLayers(nodes, edges);
    const maxColCount = Math.max(...layers.map((l) => l.length), 1);
    const nodeW = 222;
    const nodeH = 70;
    const colGap = 58;
    const rowGap = 24;
    const padX = 28;
    const padY = 26;

    const width = Math.max(660, padX * 2 + layers.length * nodeW + (layers.length - 1) * colGap);
    const height = Math.max(250, padY * 2 + maxColCount * nodeH + (maxColCount - 1) * rowGap);

    const pos = new Map();
    layers.forEach((col, cIdx) => {
      const x = padX + cIdx * (nodeW + colGap);
      const totalH = col.length * nodeH + (col.length - 1) * rowGap;
      const startY = (height - totalH) / 2;
      col.forEach((n, rIdx) => {
        pos.set(n.id, { x, y: startY + rIdx * (nodeH + rowGap), node: n });
      });
    });

    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    let defs = `<defs>
      <marker id="swarm-arrow" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
        <polygon points="0 0, 8 3, 0 6" fill="rgba(148,163,224,0.75)" />
      </marker>
      <marker id="swarm-arrow-active" markerWidth="8" markerHeight="6" refX="7" refY="3" orient="auto">
        <polygon points="0 0, 8 3, 0 6" fill="#22d3ee" />
      </marker>
      <filter id="swarm-glow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="3" result="blur"/>
        <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
      </filter>`;

    const edgePaths = edges
      .map((e) => {
        const src = pos.get(e.from);
        const dst = pos.get(e.to);
        if (!src || !dst) return '';
        const x1 = src.x + nodeW;
        const y1 = src.y + nodeH / 2;
        const x2 = dst.x - 2;
        const y2 = dst.y + nodeH / 2;
        const mx = (x1 + x2) / 2;
        const dstStatus = String(nodeById.get(e.to)?.status || '').toLowerCase();
        const srcStatus = String(nodeById.get(e.from)?.status || '').toLowerCase();
        const isActive = dstStatus === 'running' || (srcStatus === 'completed' && dstStatus === 'queued');
        const isDone = srcStatus === 'completed' && dstStatus === 'completed';
        const stroke = isActive ? '#22d3ee' : isDone ? '#34d399' : 'rgba(148,163,224,0.45)';
        const marker = isActive ? 'url(#swarm-arrow-active)' : 'url(#swarm-arrow)';
        return `<path d="M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" fill="none" stroke="${stroke}" stroke-width="${isActive ? 2.4 : 1.7}" marker-end="${marker}" class="${isActive ? 'swarm-edge-active' : ''}"/>`;
      })
      .join('');

    const nodeSvgs = nodes
      .map((n, idx) => {
        const p = pos.get(n.id);
        if (!p) return '';
        const ch = getChanForModel(n.modelId);
        const st = String(n.status || 'queued').toLowerCase();
        const ringColor =
          st === 'running' ? '#22d3ee'
            : st === 'completed' ? '#34d399'
              : st === 'failed' ? '#f87171'
                : st === 'aborted' || st === 'skipped' ? '#fbbf24'
                  : ch.color;
        const cx = p.x + 28;
        const cy = p.y + nodeH / 2;
        defs += `<clipPath id="swarm-clip-${idx}"><circle cx="${cx}" cy="${cy}" r="18"/></clipPath>`;
        const shortModel = String(n.modelId || '').split('/')[1] || n.modelId || '';
        const subText = isPreview
          ? `${shortModel} · 预设预览`
          : `${shortModel} · ${safeNum(n.durationMs)}ms · $${safeNum(n.costUsd).toFixed(4)}`;
        const filterAttr = st === 'running' ? 'filter="url(#swarm-glow)"' : '';
        const pulseCls = st === 'running' ? 'swarm-node-pulse' : '';
        return `
          <g class="swarm-node" data-action="inspect-swarm-node" data-id="${esc(n.id)}">
            <rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="14" fill="var(--glass-strong)" stroke="${esc(ringColor)}" stroke-width="${st === 'running' ? 2.5 : 1.7}" class="${pulseCls}" ${filterAttr}/>
            <image href="${esc(getAvatar(ch))}" x="${cx - 18}" y="${cy - 18}" width="36" height="36" clip-path="url(#swarm-clip-${idx})" preserveAspectRatio="xMidYMid slice"/>
            <circle cx="${cx}" cy="${cy}" r="18.5" fill="none" stroke="${esc(ringColor)}" stroke-width="1.8"/>
            <text x="${p.x + 54}" y="${p.y + 22}" fill="var(--text)" font-size="11.5" font-weight="750">${esc(String(n.label || n.id).slice(0, 14))}</text>
            <text x="${p.x + 54}" y="${p.y + 39}" fill="${esc(ringColor)}" font-size="9.5" font-weight="700">${esc(String(n.role || '').toUpperCase())} · ${esc(st.toUpperCase())}</text>
            <text x="${p.x + 54}" y="${p.y + 55}" fill="var(--muted)" font-size="9">${esc(subText.slice(0, 32))}</text>
          </g>`;
      })
      .join('');
    defs += '</defs>';

    box.innerHTML = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">${defs}${edgePaths}${nodeSvgs}</svg>`;
  }

  function renderSwarmAgents() {
    const grid = document.getElementById('swarm-agents-grid');
    const countEl = document.getElementById('swarm-nodes-count');
    if (!grid) return;
    const nodes = swarmState.detail?.nodes || [];
    if (countEl) countEl.textContent = `${nodes.length} 节点`;
    if (!nodes.length) {
      grid.innerHTML = '<div class="hint" style="margin:0">暂无活跃节点，启动 Swarm 后展示各智能体实时指标。</div>';
      return;
    }
    grid.innerHTML = nodes
      .map((n) => {
        const ch = getChanForModel(n.modelId);
        const st = String(n.status || 'queued').toLowerCase();
        const canRetry = st === 'failed' || st === 'aborted' || st === 'completed' || st === 'skipped';
        const canAbort = st === 'running' || st === 'queued';
        return `
          <div class="swarm-agent-card" style="--node-color:${esc(ch.color)}" data-action="inspect-swarm-node" data-id="${esc(n.id)}">
            <div class="swarm-agent-head">
              <img src="${esc(getAvatar(ch))}" class="mini-av" style="border-color:${esc(ch.color)}" alt="${esc(ch.name)}" />
              <div style="min-width:0;flex:1;">
                <div style="font-weight:700;font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(n.label || n.id)}</div>
                <div class="swarm-agent-meta">${esc(n.modelId)}</div>
              </div>
              ${getSwarmStatusPill(st)}
            </div>
            <div class="swarm-agent-meta">
              role=${esc(n.role)} · tries=${safeNum(n.attempts)}/${safeNum(n.maxRetries, 1)} · ${safeNum(n.durationMs)}ms · $${safeNum(n.costUsd).toFixed(5)}
            </div>
            <div class="swarm-agent-meta">
              tokens=${safeNum(n.inputTokens)}/${safeNum(n.outputTokens)} (cache ${safeNum(n.cachedTokens)})
            </div>
            <div class="row-actions" style="margin-top:2px;">
              ${canRetry ? `<button type="button" class="btn btn-soft btn-xs" data-action="retry-swarm-node" data-id="${esc(n.id)}">↻ 重试</button>` : ''}
              ${canAbort ? `<button type="button" class="btn btn-danger btn-xs" data-action="abort-swarm-node" data-id="${esc(n.id)}">■ 中止</button>` : ''}
            </div>
          </div>`;
      })
      .join('');
  }

  function renderSwarmBlackboard() {
    const box = document.getElementById('swarm-blackboard');
    const countEl = document.getElementById('swarm-bb-count');
    if (!box) return;
    const bb = swarmState.detail?.blackboard || swarmState.detail?.swarm?.blackboard || {};
    const artifacts = swarmState.detail?.artifacts || swarmState.detail?.swarm?.artifacts || [];
    const bbEntries = bb && typeof bb === 'object' ? Object.entries(bb) : [];
    if (countEl) countEl.textContent = `${bbEntries.length} 条 / ${artifacts.length} 产物`;

    if (!bbEntries.length && !artifacts.length) {
      box.innerHTML = '<div class="hint" style="margin:0">黑板与 Artifacts 暂为空。</div>';
      return;
    }

    const parts = [];
    for (const [key, entry] of bbEntries) {
      const isStructured = entry && typeof entry === 'object' && ('value' in entry || 'version' in entry || 'author' in entry);
      const val = isStructured ? entry.value : entry;
      const version = isStructured && entry.version !== undefined ? `v${safeNum(entry.version, 1)}` : '';
      const author = isStructured && entry.author ? entry.author : '';
      const pretty = typeof val === 'string' ? renderMarkdown(val) : `<pre class="code-box">${esc(JSON.stringify(val, null, 2))}</pre>`;
      parts.push(`
        <details class="bb-entry">
          <summary>
            <span class="mono">🔑 ${esc(key)}</span>
            <span class="row-actions" style="gap:4px;">
              ${author ? `<span class="chip">${esc(author)}</span>` : ''}
              ${version ? `<span class="chip chip-cyan">${esc(version)}</span>` : ''}
            </span>
          </summary>
          <div class="md-body" style="margin-top:8px;">${pretty}</div>
        </details>`);
    }

    for (const art of artifacts) {
      const title = art.title || art.key || art.id || 'Artifact';
      const content = art.content ?? art.value ?? art;
      const body = typeof content === 'string' ? renderMarkdown(content) : `<pre class="code-box">${esc(JSON.stringify(content, null, 2))}</pre>`;
      parts.push(`
        <details class="bb-entry">
          <summary>
            <span>📄 ${esc(title)}</span>
            <span class="chip chip-ok">${esc(art.author || art.type || 'artifact')}</span>
          </summary>
          <div class="md-body" style="margin-top:8px;">${body}</div>
        </details>`);
    }

    box.innerHTML = parts.join('');
  }

  function renderSwarmMessages() {
    const box = document.getElementById('swarm-messages');
    const filtersBox = document.getElementById('swarm-msg-filters');
    const countEl = document.getElementById('swarm-msg-count');
    if (!box) return;
    const messages = swarmState.detail?.messages || [];
    if (countEl) countEl.textContent = `${messages.length} 条`;

    const topics = ['all', ...new Set(messages.map((m) => String(m.topic || 'finding')))];
    if (!topics.includes(swarmState.msgTopic)) swarmState.msgTopic = 'all';
    if (filtersBox) {
      filtersBox.innerHTML = topics
        .map(
          (t) =>
            `<button type="button" class="preset-chip ${swarmState.msgTopic === t ? 'active' : ''}" data-action="filter-swarm-topic" data-topic="${esc(t)}">${t === 'all' ? '全部' : esc(t)}</button>`
        )
        .join('');
    }

    const filtered = swarmState.msgTopic === 'all' ? messages : messages.filter((m) => String(m.topic || 'finding') === swarmState.msgTopic);
    if (!filtered.length) {
      box.innerHTML = '<div class="hint" style="margin:0">暂无符合筛选条件的消息。</div>';
      return;
    }

    box.innerHTML = filtered
      .slice(-80)
      .reverse()
      .map((m) => {
        const fromNode = swarmState.detail?.nodes?.find((n) => n.id === m.fromNode);
        const ch = getChanForModel(fromNode?.modelId || m.fromNode || '');
        const payloadText =
          typeof m.payload === 'string'
            ? m.payload
            : m.payload?.summary || JSON.stringify(m.payload ?? {}, null, 2);
        return `
          <div class="msg-bubble" style="--msg-color:${esc(ch.color)}">
            <div class="msg-bubble-head">
              <span class="msg-route">
                <img src="${esc(getAvatar(ch))}" style="width:18px;height:18px;border-radius:50%;object-fit:cover" alt="" />
                ${esc(m.fromNode || 'system')} → ${esc(m.toNode || '*')}
              </span>
              <span class="row-actions" style="gap:4px;">
                <span class="chip chip-cyan">${esc(m.topic || 'finding')}</span>
                <span class="swarm-agent-meta">${esc(m.createdAt ? new Date(m.createdAt).toLocaleTimeString() : '')}</span>
              </span>
            </div>
            <div class="msg-payload">${esc(payloadText)}</div>
          </div>`;
      })
      .join('');
  }

  function renderSwarmHeader() {
    const chip = document.getElementById('swarm-status-chip');
    const abortBtn = document.getElementById('btn-swarm-abort');
    const strip = document.getElementById('swarm-summary-strip');
    const sw = swarmState.detail?.swarm;
    if (!sw) {
      if (chip) chip.textContent = '预览/待命';
      if (abortBtn) abortBtn.classList.add('hidden');
      if (strip) strip.innerHTML = '<span class="hint" style="margin:0">选择预设并输入目标后启动 Swarm 并行编排。</span>';
      return;
    }
    const st = String(sw.status || 'running').toLowerCase();
    const isRunning = st === 'running' || st === 'queued';
    if (chip) chip.textContent = st.toUpperCase();
    if (abortBtn) abortBtn.classList.toggle('hidden', !isRunning);
    if (strip) {
      strip.innerHTML = `
        ${getSwarmStatusPill(st)}
        <span class="chip chip-indigo">${esc(sw.name || sw.id)}</span>
        <span class="chip mono">$${safeNum(sw.spentUsd).toFixed(4)} / $${safeNum(sw.budgetUsd, 2).toFixed(2)}</span>
        <span class="chip">并发 ${safeNum(sw.maxConcurrency, 3)}</span>
        <span class="hint" style="margin:0">${esc(String(sw.goal || '').slice(0, 70))}</span>`;
    }
  }

  function renderSwarmAll() {
    renderSwarmPresets();
    renderSwarmHistory();
    renderSwarmHeader();
    renderSwarmDAG();
    renderSwarmAgents();
    renderSwarmBlackboard();
    renderSwarmMessages();
  }

  function syncSwarmPolling() {
    clearInterval(swarmState.pollTimer);
    swarmState.pollTimer = null;
    const st = String(swarmState.detail?.swarm?.status || '').toLowerCase();
    if (swarmState.activeId && (st === 'running' || st === 'queued') && state.view === 'swarm') {
      swarmState.pollTimer = setInterval(() => {
        if (state.view !== 'swarm') {
          clearInterval(swarmState.pollTimer);
          swarmState.pollTimer = null;
          return;
        }
        loadSwarmDetail(swarmState.activeId).catch(() => {});
      }, 2500);
    }
  }

  async function loadSwarmDetail(swarmId) {
    if (!swarmId) return;
    const res = await api(`/api/v1/swarms/${encodeURIComponent(swarmId)}`);
    swarmState.activeId = swarmId;
    swarmState.detail = res;
    if (res?.swarm) {
      const idx = swarmState.history.findIndex((h) => h.id === swarmId);
      if (idx >= 0) swarmState.history[idx] = { ...swarmState.history[idx], ...res.swarm };
      else swarmState.history.unshift(res.swarm);
    }
    renderSwarmAll();
    syncSwarmPolling();
  }

  async function loadSwarmView() {
    const [presetsRes, listRes] = await Promise.all([
      api('/api/v1/swarms/presets').catch(() => ({ presets: [] })),
      api('/api/v1/swarms').catch(() => ({ swarms: [] })),
    ]);
    swarmState.presets = presetsRes.presets || [];
    swarmState.history = listRes.swarms || [];
    if (!swarmState.selectedPresetId && swarmState.presets.length) {
      swarmState.selectedPresetId = swarmState.presets[0].id;
    }
    if (!swarmState.activeId && swarmState.history.length) {
      swarmState.activeId = swarmState.history[0].id;
    }
    if (swarmState.activeId) {
      await loadSwarmDetail(swarmState.activeId).catch(() => renderSwarmAll());
    } else {
      renderSwarmAll();
    }
  }

  function openSwarmNodeModal(nodeId) {
    const detailNode = swarmState.detail?.nodes?.find((n) => n.id === nodeId);
    if (!detailNode) {
      const preset = swarmState.presets.find((p) => p.id === swarmState.selectedPresetId);
      const pn = preset?.nodes?.find((n) => n.id === nodeId);
      if (!pn) return;
      const ch = getChanForModel(pn.preferredModelId || pn.modelId);
      return openModal({
        title: `预设节点 · ${pn.label || pn.id}`,
        bodyHtml: `
          <div style="display:flex;align-items:center;gap:10px;">
            <img src="${esc(getAvatar(ch))}" style="width:46px;height:46px;border-radius:12px;object-fit:cover;border:2px solid ${esc(ch.color)}" alt="" />
            <div><strong>${esc(ch.name)}</strong> <span class="chip">${esc(pn.role)}</span><div class="list-row-sub mono">${esc(pn.preferredModelId || pn.modelId || '')}</div></div>
          </div>
          <div class="md-body">${renderMarkdown(pn.prompt || '启动 Swarm 后将执行此节点。')}</div>`,
        buttons: [{ label: '关闭', className: 'btn-glow', onClick: (c) => c() }],
      });
    }

    const ch = getChanForModel(detailNode.modelId);
    const modelOptions = state.models
      .map((m) => `<option value="${esc(m.id)}" ${m.id === detailNode.modelId ? 'selected' : ''}>${esc(m.displayName || m.id)} (${esc(m.id)})</option>`)
      .join('');
    const buttons = [{ label: '关闭', onClick: (c) => c() }];
    const st = String(detailNode.status || '').toLowerCase();
    if (st === 'running' || st === 'queued') {
      buttons.push({
        label: '■ 中止此节点',
        className: 'btn-danger',
        onClick: async (c) => {
          await api(`/api/v1/swarms/${encodeURIComponent(swarmState.activeId)}/nodes/${encodeURIComponent(detailNode.id)}/abort`, {
            method: 'POST',
            body: {},
          });
          showToast(`已发送节点中止信号：${detailNode.id}`);
          c();
          await loadSwarmDetail(swarmState.activeId);
        },
      });
    }
    buttons.push({
      label: '↻ 重试节点',
      className: 'btn-glow',
      onClick: async (c) => {
        const overrideModel = document.getElementById('m-swarm-retry-model')?.value || undefined;
        await api(`/api/v1/swarms/${encodeURIComponent(swarmState.activeId)}/nodes/${encodeURIComponent(detailNode.id)}/retry`, {
          method: 'POST',
          body: overrideModel ? { modelId: overrideModel } : {},
        });
        showToast(`已触发节点重试：${detailNode.id}`);
        c();
        await loadSwarmDetail(swarmState.activeId);
      },
    });

    openModal({
      title: `Swarm 节点 · ${detailNode.label || detailNode.id}`,
      size: 'lg',
      bodyHtml: `
        <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
          <img src="${esc(getAvatar(ch))}" style="width:52px;height:52px;border-radius:14px;object-fit:cover;border:2px solid ${esc(ch.color)}" alt="${esc(ch.name)}" />
          <div style="flex:1;min-width:200px;">
            <div class="row-actions"><strong>${esc(ch.name)}</strong> ${getSwarmStatusPill(st)} <span class="chip">${esc(detailNode.role)}</span></div>
            <div class="list-row-sub mono">${esc(detailNode.modelId)} · ${safeNum(detailNode.durationMs)}ms · $${safeNum(detailNode.costUsd).toFixed(5)} · tokens ${safeNum(detailNode.inputTokens)}/${safeNum(detailNode.outputTokens)} (cache ${safeNum(detailNode.cachedTokens)})</div>
          </div>
        </div>
        ${detailNode.errorMessage ? `<div class="code-box" style="border-color:var(--danger);color:var(--danger);">${esc(detailNode.errorMessage)}</div>` : ''}
        <div class="field">
          <label>重试时可选切换模型</label>
          <select id="m-swarm-retry-model" class="input">${modelOptions}</select>
        </div>
        <div class="field">
          <label>节点输出</label>
          <div class="code-box md-body" style="max-height:360px;">${renderMarkdown(detailNode.outputText || '（暂无输出）')}</div>
        </div>`,
      buttons,
    });
  }

  // Swarm event bindings (100% delegated)
  document.getElementById('swarm-presets')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="pick-swarm-preset"]');
    if (!btn) return;
    swarmState.selectedPresetId = btn.dataset.id;
    // Preview preset DAG when switching preset before starting
    swarmState.detail = null;
    swarmState.activeId = null;
    renderSwarmAll();
  });

  document.getElementById('swarm-history-select')?.addEventListener('change', async (e) => {
    const id = e.target.value;
    if (!id) return;
    try {
      await loadSwarmDetail(id);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('btn-swarm-refresh')?.addEventListener('click', () => {
    loadSwarmView().catch((err) => showToast(err.message, true));
  });

  document.getElementById('btn-swarm-start')?.addEventListener('click', async () => {
    const goal = document.getElementById('swarm-goal')?.value.trim();
    if (!goal) return showToast('请输入 Swarm 协同目标 (Goal)', true);
    const preset = swarmState.presets.find((p) => p.id === swarmState.selectedPresetId);
    const btn = document.getElementById('btn-swarm-start');
    btn.disabled = true;
    try {
      const res = await api('/api/v1/swarms', {
        method: 'POST',
        body: {
          sessionId: state.currentSessionId || undefined,
          presetId: swarmState.selectedPresetId || undefined,
          name: preset ? `${preset.name}` : '自定义 Swarm',
          goal,
          maxConcurrency: safeNum(document.getElementById('swarm-concurrency')?.value, 3),
          budgetUsd: safeNum(document.getElementById('swarm-budget')?.value, 2),
          async: true,
        },
      });
      swarmState.activeId = res.swarm?.id || null;
      swarmState.detail = res;
      if (res.swarm) {
        swarmState.history = [res.swarm, ...swarmState.history.filter((h) => h.id !== res.swarm.id)];
      }
      setMascotQuote('「Swarm 并行小队已出击！分层 DAG 正在全速协同推进~」');
      showToast(`Swarm 已启动：${res.swarm?.id || ''}`);
      renderSwarmAll();
      syncSwarmPolling();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('btn-swarm-abort')?.addEventListener('click', async () => {
    if (!swarmState.activeId) return;
    try {
      await api(`/api/v1/swarms/${encodeURIComponent(swarmState.activeId)}/abort`, { method: 'POST', body: {} });
      showToast('已中止 Swarm');
      await loadSwarmDetail(swarmState.activeId);
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('swarm-dag-box')?.addEventListener('click', (e) => {
    const node = e.target.closest('[data-action="inspect-swarm-node"]');
    if (node) openSwarmNodeModal(node.dataset.id);
  });

  document.getElementById('swarm-agents-grid')?.addEventListener('click', async (e) => {
    const retryBtn = e.target.closest('[data-action="retry-swarm-node"]');
    if (retryBtn && swarmState.activeId) {
      e.stopPropagation();
      try {
        await api(`/api/v1/swarms/${encodeURIComponent(swarmState.activeId)}/nodes/${encodeURIComponent(retryBtn.dataset.id)}/retry`, {
          method: 'POST',
          body: {},
        });
        showToast(`节点 ${retryBtn.dataset.id} 重试中`);
        await loadSwarmDetail(swarmState.activeId);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }
    const abortBtn = e.target.closest('[data-action="abort-swarm-node"]');
    if (abortBtn && swarmState.activeId) {
      e.stopPropagation();
      try {
        await api(`/api/v1/swarms/${encodeURIComponent(swarmState.activeId)}/nodes/${encodeURIComponent(abortBtn.dataset.id)}/abort`, {
          method: 'POST',
          body: {},
        });
        showToast(`节点 ${abortBtn.dataset.id} 已请求中止`);
        await loadSwarmDetail(swarmState.activeId);
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }
    const card = e.target.closest('[data-action="inspect-swarm-node"]');
    if (card) openSwarmNodeModal(card.dataset.id);
  });

  document.getElementById('swarm-msg-filters')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="filter-swarm-topic"]');
    if (!btn) return;
    swarmState.msgTopic = btn.dataset.topic || 'all';
    renderSwarmMessages();
  });

  onSSE('swarm', (payload) => {
    const swId = payload?.swarmId || payload?.id || payload?.swarm?.id;
    if (swId && swarmState.activeId && swId !== swarmState.activeId) return;
    if (state.view !== 'swarm') return;
    clearTimeout(swarmState.sseRefreshTimer);
    swarmState.sseRefreshTimer = setTimeout(() => {
      if (swId || swarmState.activeId) {
        loadSwarmDetail(swId || swarmState.activeId).catch(() => {});
      }
    }, 180);
  });

  registerView('swarm', loadSwarmView);

  // ==========================================================================
  // 2. Eval 模型竞技场 (#view-evals)
  // ==========================================================================
  const evalState = {
    suites: [],
    runs: [],
    activeRunId: null,
    detail: null, // { run, results, leaderboard }
    sortKey: 'arenaRank',
    sortAsc: true,
    selectedModels: new Set(),
    caseModelFilter: '',
    caseStatusFilter: '',
    pollTimer: null,
    sseRefreshTimer: null,
  };

  function renderEvalSuites() {
    const sel = document.getElementById('eval-suite-select');
    const delBtn = document.getElementById('btn-eval-del-suite');
    if (!sel) return;
    const prev = sel.value;
    sel.innerHTML = evalState.suites.length
      ? evalState.suites
          .map(
            (s) =>
              `<option value="${esc(s.id)}">${esc(s.name)} (${safeNum(s.cases?.length)} 题 · ${esc(s.category || 'general')}${s.isBuiltin ? '' : ' · 自定义'})</option>`
          )
          .join('')
      : '<option value="">暂无套件</option>';
    if (prev && evalState.suites.some((s) => s.id === prev)) sel.value = prev;
    const cur = evalState.suites.find((s) => s.id === sel.value);
    if (delBtn) delBtn.disabled = !cur || Boolean(cur.isBuiltin);
  }

  function renderEvalRuns() {
    const sel = document.getElementById('eval-history-select');
    if (!sel) return;
    if (!evalState.runs.length) {
      sel.innerHTML = '<option value="">暂无历史评测</option>';
      return;
    }
    sel.innerHTML = evalState.runs
      .map(
        (r) =>
          `<option value="${esc(r.id)}">${esc(r.suiteName || r.suiteId)} · ${safeNum(r.completedCells)}/${safeNum(r.totalCells)} [${esc(r.status)}]</option>`
      )
      .join('');
    if (evalState.activeRunId && evalState.runs.some((r) => r.id === evalState.activeRunId)) {
      sel.value = evalState.activeRunId;
    }
  }

  function renderEvalModelMatrix() {
    const box = document.getElementById('eval-model-matrix');
    if (!box) return;
    if (!evalState.selectedModels.size && state.models.length) {
      for (const m of state.models.slice(0, 3)) evalState.selectedModels.add(m.id);
    }
    const apiModels = state.models.filter((m) => !m.isBridge);
    const bridgeModels = state.models.filter((m) => m.isBridge);
    const renderChip = (m) => {
      const ch = getChanForModel(m.id);
      const checked = evalState.selectedModels.has(m.id) ? 'checked' : '';
      return `
        <label class="eval-model-chip" title="${esc(m.id)}">
          <input type="checkbox" value="${esc(m.id)}" ${checked} />
          <img src="${esc(getAvatar(ch))}" alt="${esc(ch.name)}" />
          <span>${esc(m.displayName || m.id)}</span>
        </label>`;
    };
    box.innerHTML =
      `<div class="eval-model-group"><span class="eval-model-group-label">API 模型</span>${apiModels.map(renderChip).join('') || '<span class="hint" style="margin:0">无</span>'}</div>` +
      (bridgeModels.length
        ? `<div class="eval-model-group"><span class="eval-model-group-label">CLI 桥接</span>${bridgeModels.map(renderChip).join('')}</div>`
        : '');
  }

  function renderEvalProgress() {
    const run = evalState.detail?.run;
    const bar = document.getElementById('eval-progress-bar');
    const txt = document.getElementById('eval-progress-text');
    const chip = document.getElementById('eval-status-chip');
    const abortBtn = document.getElementById('btn-eval-abort');
    if (!run) {
      if (bar) bar.style.width = '0%';
      if (txt) txt.textContent = '0 / 0 完成';
      if (chip) chip.textContent = '待命';
      if (abortBtn) abortBtn.classList.add('hidden');
      return;
    }
    const total = Math.max(safeNum(run.totalCells), 1);
    const done = safeNum(run.completedCells);
    const pct = Math.min(100, Math.round((done / total) * 100));
    const st = String(run.status || 'running').toLowerCase();
    if (bar) bar.style.width = `${pct}%`;
    if (txt) txt.textContent = `${done} / ${safeNum(run.totalCells)} 完成 (${pct}%) · $${safeNum(run.totalCostUsd).toFixed(4)}`;
    if (chip) chip.textContent = st.toUpperCase();
    if (abortBtn) abortBtn.classList.toggle('hidden', st !== 'running' && st !== 'queued');
  }

  function getActiveLeaderboard() {
    return evalState.detail?.leaderboard || [];
  }

  function renderEvalLeaderboard() {
    const box = document.getElementById('eval-leaderboard');
    if (!box) return;
    const raw = [...getActiveLeaderboard()];
    if (!raw.length) {
      box.innerHTML = '<div class="hint" style="margin:0">暂无评测排行榜数据。</div>';
      return;
    }

    const key = evalState.sortKey;
    const dir = evalState.sortAsc ? 1 : -1;
    raw.sort((a, b) => {
      const av = safeNum(a[key], key === 'avgScore' || key === 'passRate' ? -1 : Number.MAX_SAFE_INTEGER);
      const bv = safeNum(b[key], key === 'avgScore' || key === 'passRate' ? -1 : Number.MAX_SAFE_INTEGER);
      return (av - bv) * dir;
    });

    const sortArrow = (k) => (evalState.sortKey === k ? (evalState.sortAsc ? ' ▲' : ' ▼') : '');
    const medal = (r) => (r === 1 ? '🥇' : r === 2 ? '🥈' : r === 3 ? '🥉' : `#${safeNum(r)}`);

    box.innerHTML = `
      <table>
        <thead>
          <tr>
            <th class="eval-th-sort" data-action="sort-eval" data-key="arenaRank">排名${sortArrow('arenaRank')}</th>
            <th>模型 / AI 娘</th>
            <th class="eval-th-sort" data-action="sort-eval" data-key="avgScore">得分${sortArrow('avgScore')}</th>
            <th class="eval-th-sort" data-action="sort-eval" data-key="passRate">通过率${sortArrow('passRate')}</th>
            <th class="eval-th-sort" data-action="sort-eval" data-key="p50LatencyMs">P50 延迟${sortArrow('p50LatencyMs')}</th>
            <th class="eval-th-sort" data-action="sort-eval" data-key="avgCostUsd">均成本${sortArrow('avgCostUsd')}</th>
          </tr>
        </thead>
        <tbody>
          ${raw
            .map((row) => {
              const ch = getChanForModel(row.modelId);
              const passPct = safeNum(row.passRate);
              return `
                <tr data-action="filter-eval-model" data-model="${esc(row.modelId)}" style="cursor:pointer;">
                  <td><strong>${medal(safeNum(row.arenaRank))}</strong></td>
                  <td>
                    <div style="display:flex;align-items:center;gap:7px;">
                      <img src="${esc(getAvatar(ch))}" style="width:24px;height:24px;border-radius:50%;object-fit:cover;border:1.5px solid ${esc(ch.color)}" alt="" />
                      <div>
                        <div class="mono" style="font-weight:700;font-size:11.5px;">${esc(row.modelId)}</div>
                        <div class="row-actions" style="gap:4px;">
                          <span class="list-row-sub">${esc(ch.name)}</span>
                          ${row.paretoOptimal ? '<span class="pareto-badge">★ Pareto</span>' : ''}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td><strong>${safeNum(row.avgScore).toFixed(1)}</strong></td>
                  <td>${passPct.toFixed(0)}%</td>
                  <td class="mono">${safeNum(row.p50LatencyMs)}ms</td>
                  <td class="mono">$${safeNum(row.avgCostUsd).toFixed(5)}</td>
                </tr>`;
            })
            .join('')}
        </tbody>
      </table>`;
  }

  function renderEvalParetoChart() {
    const box = document.getElementById('eval-pareto-chart');
    if (!box) return;
    const rows = getActiveLeaderboard();
    if (!rows.length) {
      box.innerHTML = '<div class="hint" style="margin:0">运行评测后绘制 Pareto 散点图。</div>';
      return;
    }

    const W = 480;
    const H = 260;
    const padL = 44;
    const padR = 24;
    const padT = 22;
    const padB = 38;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const getLat = (r) => safeNum(r.p50LatencyMs ?? r.avgLatencyMs, 0);
    const maxLat = Math.max(...rows.map(getLat), 100);
    const xOf = (lat) => padL + (Math.max(0, lat) / (maxLat * 1.12)) * plotW;
    const yOf = (score) => padT + (1 - Math.max(0, Math.min(100, score)) / 100) * plotH;

    // Grid lines
    const yTicks = [0, 25, 50, 75, 100];
    const gridSvg = yTicks
      .map((t) => {
        const y = yOf(t);
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(148,163,224,0.18)" stroke-dasharray="3 3"/><text x="${padL - 8}" y="${y + 4}" fill="var(--muted)" font-size="10" text-anchor="end">${t}</text>`;
      })
      .join('');

    const xMid = Math.round(maxLat / 2);
    const xAxisSvg = `
      <line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="rgba(148,163,224,0.4)"/>
      <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${H - padB}" stroke="rgba(148,163,224,0.4)"/>
      <text x="${padL}" y="${H - padB + 16}" fill="var(--muted)" font-size="9.5" text-anchor="middle">0ms</text>
      <text x="${xOf(xMid)}" y="${H - padB + 16}" fill="var(--muted)" font-size="9.5" text-anchor="middle">${xMid}ms</text>
      <text x="${W - padR}" y="${H - padB + 16}" fill="var(--muted)" font-size="9.5" text-anchor="end">${Math.round(maxLat)}ms</text>
      <text x="${padL + plotW / 2}" y="${H - 6}" fill="var(--muted)" font-size="10" font-weight="600" text-anchor="middle">P50 延迟 (ms) ← 越左越快</text>
      <text x="12" y="${padT + plotH / 2}" fill="var(--muted)" font-size="10" font-weight="600" text-anchor="middle" transform="rotate(-90 12 ${padT + plotH / 2})">得分 (0-100)</text>`;

    // Pareto frontier dashed cyan curve
    const frontier = rows
      .filter((r) => r.paretoOptimal)
      .sort((a, b) => getLat(a) - getLat(b));
    const frontierSvg = frontier.length >= 2
      ? `<path d="${frontier.map((r, i) => `${i === 0 ? 'M' : 'L'} ${xOf(getLat(r))} ${yOf(safeNum(r.avgScore))}`).join(' ')}" fill="none" stroke="#22d3ee" stroke-width="2" stroke-dasharray="5 4" opacity="0.85"/>`
      : '';

    const placedLabels = [];
    const dotsSvg = rows
      .map((r, idx) => {
        const ch = getChanForModel(r.modelId);
        const cx = xOf(getLat(r));
        const cy = yOf(safeNum(r.avgScore));
        const isSelected = evalState.caseModelFilter === r.modelId;
        let lx = cx;
        let ly = cy - 12;
        let anchor = 'middle';
        if (cx < padL + 42) anchor = 'start';
        else if (cx > W - padR - 42) anchor = 'end';
        // Simple collision avoidance so tightly clustered points stay legible
        for (const prev of placedLabels) {
          if (Math.abs(prev.x - lx) < 48 && Math.abs(prev.y - ly) < 13) {
            ly = prev.y + 13;
            lx = prev.x + (idx % 2 === 0 ? 18 : 0);
          }
        }
        ly = Math.max(padT + 10, Math.min(H - padB - 6, ly));
        placedLabels.push({ x: lx, y: ly });
        return `
          <g class="pareto-point" data-idx="${idx}">
            <circle cx="${cx}" cy="${cy}" r="${isSelected ? 10 : r.paretoOptimal ? 8.5 : 7}" fill="${esc(ch.color)}" fill-opacity="0.9" stroke="${isSelected ? '#fff' : r.paretoOptimal ? '#22d3ee' : 'var(--bg)'}" stroke-width="${isSelected || r.paretoOptimal ? 2.4 : 1.5}" class="pareto-dot" data-action="pareto-click" data-model="${esc(r.modelId)}"/>
            <text x="${lx}" y="${ly}" fill="var(--text)" font-size="9.5" font-weight="700" text-anchor="${anchor}">${esc(ch.name.slice(0, 5))}</text>
          </g>`;
      })
      .join('');

    box.innerHTML = `<svg width="100%" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">${gridSvg}${xAxisSvg}${frontierSvg}${dotsSvg}</svg>`;
  }

  function renderEvalCases() {
    const box = document.getElementById('eval-cases-list');
    const modelSel = document.getElementById('eval-case-model-filter');
    if (!box) return;
    const results = evalState.detail?.results || [];

    if (modelSel) {
      const models = [...new Set(results.map((r) => r.modelId))];
      modelSel.innerHTML =
        '<option value="">全部模型</option>' +
        models.map((m) => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
      if (evalState.caseModelFilter && models.includes(evalState.caseModelFilter)) {
        modelSel.value = evalState.caseModelFilter;
      }
    }

    const filtered = results.filter((r) => {
      if (evalState.caseModelFilter && r.modelId !== evalState.caseModelFilter) return false;
      if (evalState.caseStatusFilter === 'pass' && !r.passed) return false;
      if (evalState.caseStatusFilter === 'fail' && r.passed) return false;
      return true;
    });

    if (!filtered.length) {
      box.innerHTML = '<div class="hint" style="margin:0">暂无符合筛选条件的评测用例结果。</div>';
      return;
    }

    const suite = evalState.suites.find((s) => s.id === evalState.detail?.run?.suiteId);
    const caseMap = new Map((suite?.cases || []).map((c) => [c.id, c]));

    box.innerHTML = filtered
      .map((r) => {
        const ch = getChanForModel(r.modelId);
        const cdef = caseMap.get(r.caseId);
        const assertions = Array.isArray(r.assertions) ? r.assertions : [];
        const rationale = r.judgeRationale
          ? (typeof r.judgeRationale === 'string'
              ? r.judgeRationale
              : r.judgeRationale.rationale || r.judgeRationale.summary || JSON.stringify(r.judgeRationale, null, 2))
          : '';
        return `
          <details class="eval-case-card">
            <summary>
              <div class="row-actions" style="gap:7px;">
                <img src="${esc(getAvatar(ch))}" style="width:22px;height:22px;border-radius:50%;object-fit:cover;border:1.5px solid ${esc(ch.color)}" alt="" />
                <strong>${esc(cdef?.title || r.caseId)}</strong>
                <span class="chip chip-cyan mono">${esc(r.modelId)}</span>
                <span class="status-pill ${r.passed ? 'passed' : 'failed'}">${r.passed ? 'PASS' : 'FAIL'}</span>
              </div>
              <div class="row-actions" style="gap:8px;">
                <span class="chip">综合 ${safeNum(r.finalScore).toFixed(1)}</span>
                <span class="list-row-sub mono">确定性 ${safeNum(r.deterministicScore).toFixed(0)}${r.judgeScore !== null && r.judgeScore !== undefined ? ` · Judge ${safeNum(r.judgeScore).toFixed(0)}` : ''} · ${safeNum(r.latencyMs)}ms · $${safeNum(r.costUsd).toFixed(5)}</span>
              </div>
            </summary>
            <div class="eval-case-body">
              ${cdef?.prompt ? `<div><div class="list-row-sub"><strong>题目 Prompt：</strong></div><pre class="code-box" style="max-height:130px;">${esc(cdef.prompt)}</pre></div>` : ''}
              <div><div class="list-row-sub"><strong>模型输出：</strong></div><div class="code-box md-body" style="max-height:220px;">${renderMarkdown(r.outputText || r.errorMessage || '（无输出）')}</div></div>
              ${assertions.length ? `<div class="row-actions">${assertions.map((a) => `<span class="assert-pill ${a.passed ? 'ok' : 'fail'}" title="${esc(a.detail || '')}">${a.passed ? '✓' : '✕'} ${esc(a.label || a.type)}</span>`).join('')}</div>` : ''}
              ${rationale ? `<div><div class="list-row-sub"><strong>⚖ Judge 评语：</strong></div><pre class="code-box" style="max-height:150px;">${esc(rationale)}</pre></div>` : ''}
            </div>
          </details>`;
      })
      .join('');
  }

  function renderEvalAll() {
    renderEvalSuites();
    renderEvalRuns();
    renderEvalModelMatrix();
    renderEvalProgress();
    renderEvalLeaderboard();
    renderEvalParetoChart();
    renderEvalCases();
  }

  function syncEvalPolling() {
    clearInterval(evalState.pollTimer);
    evalState.pollTimer = null;
    const st = String(evalState.detail?.run?.status || '').toLowerCase();
    if (evalState.activeRunId && (st === 'running' || st === 'queued') && state.view === 'evals') {
      evalState.pollTimer = setInterval(() => {
        if (state.view !== 'evals') {
          clearInterval(evalState.pollTimer);
          evalState.pollTimer = null;
          return;
        }
        loadEvalRunDetail(evalState.activeRunId).catch(() => {});
      }, 2200);
    }
  }

  async function loadEvalRunDetail(runId) {
    if (!runId) return;
    const res = await api(`/api/v1/evals/runs/${encodeURIComponent(runId)}`);
    evalState.activeRunId = runId;
    evalState.detail = res;
    if (res?.run) {
      const idx = evalState.runs.findIndex((h) => h.id === runId);
      if (idx >= 0) evalState.runs[idx] = { ...evalState.runs[idx], ...res.run };
      else evalState.runs.unshift(res.run);
    }
    const lbScope = document.getElementById('eval-lb-scope');
    if (lbScope) lbScope.textContent = '当前运行';
    renderEvalAll();
    syncEvalPolling();
  }

  async function loadEvalsView() {
    const [suitesRes, runsRes] = await Promise.all([
      api('/api/v1/evals/suites').catch(() => ({ suites: [] })),
      api('/api/v1/evals/runs').catch(() => ({ runs: [] })),
    ]);
    evalState.suites = suitesRes.suites || [];
    evalState.runs = runsRes.runs || [];
    if (!evalState.activeRunId && evalState.runs.length) {
      evalState.activeRunId = evalState.runs[0].id;
    }
    if (evalState.activeRunId) {
      await loadEvalRunDetail(evalState.activeRunId).catch(() => renderEvalAll());
    } else {
      const lbRes = await api('/api/v1/evals/leaderboard').catch(() => ({ leaderboard: [] }));
      evalState.detail = { run: null, results: [], leaderboard: lbRes.leaderboard || [] };
      const lbScope = document.getElementById('eval-lb-scope');
      if (lbScope) lbScope.textContent = '全局榜单';
      renderEvalAll();
    }
  }

  function openNewSuiteModal() {
    const sampleCases = JSON.stringify(
      [
        {
          id: 'case-1',
          title: '示例：简洁实现防抖函数',
          prompt: '请用原生 JS 实现一个支持 leading/cancel 的 debounce 函数，并说明边界条件。',
          role: 'coder',
          category: 'coding',
          rubric: '包含 clearTimeout、this/args 透传、cancel 方法。',
          assertions: [
            { type: 'contains', value: 'clearTimeout', label: '清理定时器', weight: 2 },
            { type: 'min_length', value: 80, label: '内容完整', weight: 1 },
          ],
        },
      ],
      null,
      2
    );
    openModal({
      title: '+ 新建自定义 Eval 评测套件',
      size: 'lg',
      bodyHtml: `
        <div class="form-grid three">
          <div class="field"><label>套件名称</label><input id="m-suite-name" class="input" placeholder="如：前端安全专项评测" /></div>
          <div class="field"><label>类别</label><select id="m-suite-cat" class="input"><option value="coding">coding</option><option value="reasoning">reasoning</option><option value="tool-use">tool-use</option><option value="general">general</option></select></div>
          <div class="field"><label>描述</label><input id="m-suite-desc" class="input" placeholder="简要描述评估目标" /></div>
        </div>
        <div class="field">
          <label>测试用例 JSON 数组 (cases)</label>
          <textarea id="m-suite-cases" class="input mono" rows="12">${esc(sampleCases)}</textarea>
        </div>`,
      buttons: [
        { label: '取消', onClick: (c) => c() },
        {
          label: '保存套件',
          className: 'btn-glow',
          onClick: async (c) => {
            const name = document.getElementById('m-suite-name').value.trim();
            if (!name) return showToast('请填写套件名称', true);
            const cases = JSON.parse(document.getElementById('m-suite-cases').value);
            if (!Array.isArray(cases) || !cases.length) return showToast('cases 必须是非空数组', true);
            const res = await api('/api/v1/evals/suites', {
              method: 'POST',
              body: {
                name,
                category: document.getElementById('m-suite-cat').value,
                description: document.getElementById('m-suite-desc').value.trim(),
                cases,
              },
            });
            c();
            showToast(`已创建评测套件：${res.suite?.name || name}`);
            await loadEvalsView();
            const sel = document.getElementById('eval-suite-select');
            if (sel && res.suite?.id) sel.value = res.suite.id;
            renderEvalSuites();
          },
        },
      ],
    });
  }

  function openEvalCompareModal() {
    const modelOpts = state.models
      .map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.id)} (${esc(m.id)})</option>`)
      .join('');
    const suiteId = document.getElementById('eval-suite-select')?.value || '';
    openModal({
      title: '⇄ 两模型 Head-to-Head 对比',
      size: 'lg',
      bodyHtml: `
        <div class="form-grid" style="grid-template-columns:1fr 1fr auto;align-items:end;">
          <div class="field" style="margin-bottom:0"><label>模型 A</label><select id="m-cmp-a" class="input">${modelOpts}</select></div>
          <div class="field" style="margin-bottom:0"><label>模型 B</label><select id="m-cmp-b" class="input">${modelOpts}</select></div>
          <button type="button" id="m-cmp-run" class="btn btn-glow btn-sm">开始对比</button>
        </div>
        <div id="m-cmp-result" class="hint" style="margin-top:10px;">选择两个已有评测数据的模型后点击对比。</div>`,
      buttons: [{ label: '关闭', className: 'btn-soft', onClick: (c) => c() }],
    });
    const selB = document.getElementById('m-cmp-b');
    if (selB && state.models.length > 1) selB.selectedIndex = 1;
    document.getElementById('m-cmp-run')?.addEventListener('click', async () => {
      const a = document.getElementById('m-cmp-a').value;
      const b = document.getElementById('m-cmp-b').value;
      const out = document.getElementById('m-cmp-result');
      out.textContent = '对比加载中...';
      try {
        const q = new URLSearchParams({ modelA: a, modelB: b });
        if (suiteId) q.set('suiteId', suiteId);
        const res = await api(`/api/v1/evals/compare?${q}`);
        out.innerHTML = `<pre class="code-box" style="max-height:360px;">${esc(JSON.stringify(res.comparison || res, null, 2))}</pre>`;
      } catch (err) {
        out.textContent = `对比失败：${err.message}`;
      }
    });
  }

  // Eval event bindings (100% delegated)
  document.getElementById('eval-suite-select')?.addEventListener('change', () => {
    const sel = document.getElementById('eval-suite-select');
    const delBtn = document.getElementById('btn-eval-del-suite');
    const cur = evalState.suites.find((s) => s.id === sel.value);
    if (delBtn) delBtn.disabled = !cur || Boolean(cur.isBuiltin);
  });
  document.getElementById('btn-eval-new-suite')?.addEventListener('click', openNewSuiteModal);
  document.getElementById('btn-eval-del-suite')?.addEventListener('click', async () => {
    const id = document.getElementById('eval-suite-select')?.value;
    if (!id) return;
    try {
      await api(`/api/v1/evals/suites/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast('已删除自定义评测套件');
      await loadEvalsView();
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('btn-eval-compare')?.addEventListener('click', openEvalCompareModal);
  document.getElementById('btn-eval-refresh')?.addEventListener('click', () => {
    loadEvalsView().catch((err) => showToast(err.message, true));
  });
  document.getElementById('eval-history-select')?.addEventListener('change', async (e) => {
    const id = e.target.value;
    if (!id) return;
    try {
      await loadEvalRunDetail(id);
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('eval-model-matrix')?.addEventListener('change', (e) => {
    const inp = e.target.closest('input[type="checkbox"]');
    if (!inp) return;
    if (inp.checked) evalState.selectedModels.add(inp.value);
    else evalState.selectedModels.delete(inp.value);
  });
  document.getElementById('btn-eval-start')?.addEventListener('click', async () => {
    const suiteId = document.getElementById('eval-suite-select')?.value;
    const modelIds = [...evalState.selectedModels];
    if (!suiteId) return showToast('请选择评测套件', true);
    if (!modelIds.length) return showToast('请至少勾选 1 个参赛模型', true);
    const btn = document.getElementById('btn-eval-start');
    btn.disabled = true;
    try {
      const res = await api('/api/v1/evals/runs', {
        method: 'POST',
        body: {
          suiteId,
          modelIds,
          judgeModelId: document.getElementById('eval-judge-select')?.value || undefined,
          maxConcurrency: safeNum(document.getElementById('eval-concurrency')?.value, 3),
          sessionId: state.currentSessionId || undefined,
          budgetUsd: safeNum(document.getElementById('eval-budget')?.value, 2),
          async: true,
        },
      });
      evalState.activeRunId = res.run?.id || null;
      evalState.detail = res;
      if (res.run) evalState.runs = [res.run, ...evalState.runs.filter((r) => r.id !== res.run.id)];
      showToast('竞技评测已启动！');
      renderEvalAll();
      syncEvalPolling();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('btn-eval-abort')?.addEventListener('click', async () => {
    if (!evalState.activeRunId) return;
    try {
      await api(`/api/v1/evals/runs/${encodeURIComponent(evalState.activeRunId)}/abort`, { method: 'POST', body: {} });
      showToast('已中止评测运行');
      await loadEvalRunDetail(evalState.activeRunId);
    } catch (err) {
      showToast(err.message, true);
    }
  });
  document.getElementById('eval-leaderboard')?.addEventListener('click', (e) => {
    const th = e.target.closest('[data-action="sort-eval"]');
    if (th) {
      const k = th.dataset.key;
      if (evalState.sortKey === k) evalState.sortAsc = !evalState.sortAsc;
      else {
        evalState.sortKey = k;
        evalState.sortAsc = k === 'arenaRank' || k === 'p50LatencyMs' || k === 'avgCostUsd';
      }
      renderEvalLeaderboard();
      return;
    }
    const row = e.target.closest('[data-action="filter-eval-model"]');
    if (row) {
      evalState.caseModelFilter = evalState.caseModelFilter === row.dataset.model ? '' : row.dataset.model;
      renderEvalParetoChart();
      renderEvalCases();
    }
  });

  // Pareto hover tooltip & click filter
  document.getElementById('eval-pareto-chart')?.addEventListener('mousemove', (e) => {
    const tip = document.getElementById('eval-pareto-tooltip');
    const pt = e.target.closest('.pareto-point');
    if (!tip) return;
    if (!pt) {
      tip.classList.add('hidden');
      return;
    }
    const row = getActiveLeaderboard()[Number(pt.dataset.idx)];
    if (!row) return;
    const ch = getChanForModel(row.modelId);
    const wrap = tip.parentElement.getBoundingClientRect();
    tip.innerHTML = `<strong>${esc(ch.name)}</strong><div class="mono">${esc(row.modelId)}</div><div>得分: <strong>${safeNum(row.avgScore).toFixed(1)}</strong> · 通过: ${safeNum(row.passRate).toFixed(0)}%</div><div>P50: ${safeNum(row.p50LatencyMs)}ms · 均成本: $${safeNum(row.avgCostUsd).toFixed(5)}</div>${row.paretoOptimal ? '<div style="color:var(--accent-2);font-weight:700;">★ Pareto 最优前沿</div>' : ''}`;
    tip.style.left = `${Math.min(wrap.width - 210, Math.max(8, e.clientX - wrap.left + 12))}px`;
    tip.style.top = `${Math.max(8, e.clientY - wrap.top - 12)}px`;
    tip.classList.remove('hidden');
  });
  document.getElementById('eval-pareto-chart')?.addEventListener('mouseleave', () => {
    document.getElementById('eval-pareto-tooltip')?.classList.add('hidden');
  });
  document.getElementById('eval-pareto-chart')?.addEventListener('click', (e) => {
    const dot = e.target.closest('[data-action="pareto-click"]');
    if (!dot) return;
    evalState.caseModelFilter = evalState.caseModelFilter === dot.dataset.model ? '' : dot.dataset.model;
    renderEvalParetoChart();
    renderEvalCases();
  });

  document.getElementById('eval-case-model-filter')?.addEventListener('change', (e) => {
    evalState.caseModelFilter = e.target.value;
    renderEvalParetoChart();
    renderEvalCases();
  });
  document.getElementById('eval-case-status-filter')?.addEventListener('change', (e) => {
    evalState.caseStatusFilter = e.target.value;
    renderEvalCases();
  });

  onSSE('eval', (payload) => {
    const runId = payload?.runId || payload?.id || payload?.run?.id;
    if (runId && evalState.activeRunId && runId !== evalState.activeRunId) return;
    if (state.view !== 'evals') return;
    clearTimeout(evalState.sseRefreshTimer);
    evalState.sseRefreshTimer = setTimeout(() => {
      if (runId || evalState.activeRunId) {
        loadEvalRunDetail(runId || evalState.activeRunId).catch(() => {});
      }
    }, 200);
  });

  registerView('evals', loadEvalsView);

  // ==========================================================================
  // 3. Trajectory v6 Upgrade (Visual Rail + Lineage + Run Diff)
  // ==========================================================================
  const trajState = {
    mode: 'timeline',
    group: 'all',
  };

  function matchTrajGroup(eventType, group) {
    if (group === 'all') return true;
    const t = String(eventType || '').toLowerCase();
    if (group === 'model_call') return t.includes('model_call') || t.includes('model_handoff');
    if (group === 'tool_call') return t.includes('tool_call') || t.includes('tool_result');
    if (group === 'subagent') return t.includes('subagent');
    if (group === 'bridge') return t.includes('bridge');
    if (group === 'plan_diff') return t.includes('plan') || t.includes('diff');
    if (group === 'checkpoint') return t.includes('checkpoint') || t.includes('context_compact');
    if (group === 'swarm_eval') return t.includes('swarm') || t.includes('eval');
    return true;
  }

  function populateDiffSelects() {
    const left = document.getElementById('traj-diff-left');
    const right = document.getElementById('traj-diff-right');
    if (!left || !right) return;
    const prevL = left.value;
    const prevR = right.value;
    const opts = state.sessions
      .map((s) => `<option value="${esc(s.id)}">${esc(s.title)} [${esc(s.status)}]</option>`)
      .join('');
    left.innerHTML = opts || '<option value="">无会话</option>';
    right.innerHTML = opts || '<option value="">无会话</option>';
    if (prevL && state.sessions.some((s) => s.id === prevL)) left.value = prevL;
    else if (state.currentSessionId) left.value = state.currentSessionId;
    if (prevR && state.sessions.some((s) => s.id === prevR)) right.value = prevR;
    else if (state.sessions.length > 1) {
      const other = state.sessions.find((s) => s.id !== left.value);
      if (other) right.value = other.id;
    }
  }

  function flattenLineageTree(node, depth = 0, out = []) {
    if (!node) return out;
    out.push({ id: node.id || node.sessionId, title: node.title || node.id, depth });
    const kids = node.children || node.forks || [];
    for (const k of kids) flattenLineageTree(k, depth + 1, out);
    return out;
  }

  async function loadTrajectoryV6() {
    populateDiffSelects();
    if (!state.currentSessionId) {
      const box = document.getElementById('trajectory-list');
      if (box) box.innerHTML = '<div class="hint">请先选择或创建会话。</div>';
      return;
    }

    // Load lineage strip
    const lineageEl = document.getElementById('traj-lineage-strip');
    if (lineageEl) {
      try {
        const lin = await api(`/api/v1/sessions/${encodeURIComponent(state.currentSessionId)}/lineage`);
        const nodes = Array.isArray(lin.tree) ? lin.tree : flattenLineageTree(lin.tree);
        if (nodes.length > 1) {
          lineageEl.classList.remove('hidden');
          lineageEl.innerHTML =
            '<span style="color:var(--muted);font-weight:700;">🌿 会话谱系:</span>' +
            nodes
              .map(
                (n) =>
                  `<button type="button" class="preset-chip ${n.id === state.currentSessionId ? 'active' : ''}" data-action="jump-session" data-id="${esc(n.id)}">${n.depth ? '↳ ' : ''}${esc(n.title || n.id)}</button>`
              )
              .join('');
        } else {
          lineageEl.classList.add('hidden');
        }
      } catch {
        lineageEl.classList.add('hidden');
      }
    }

    if (trajState.mode === 'diff') return;

    const search = document.getElementById('traj-search')?.value.trim().toLowerCase() || '';
    const exactType = document.getElementById('traj-filter')?.value || '';
    let timeline = [];
    try {
      const res = await api(`/api/v1/sessions/${encodeURIComponent(state.currentSessionId)}/timeline`);
      timeline = res.timeline || [];
    } catch {
      const params = new URLSearchParams();
      if (search) params.set('search', search);
      if (exactType) params.set('eventType', exactType);
      const fallback = await api(`/api/v1/sessions/${encodeURIComponent(state.currentSessionId)}/trajectory?${params}`);
      timeline = fallback.events || [];
    }

    const box = document.getElementById('trajectory-list');
    if (!box) return;

    let cumCost = 0;
    let cumTokens = 0;
    const enriched = timeline.map((e) => {
      cumCost += safeNum(e.costUsd);
      cumTokens += safeNum(e.inputTokens) + safeNum(e.outputTokens);
      return { ...e, _cumCost: cumCost, _cumTokens: cumTokens };
    });

    const filtered = enriched.filter((e) => {
      if (!matchTrajGroup(e.eventType, trajState.group)) return false;
      if (exactType && e.eventType !== exactType) return false;
      if (search) {
        const hay = `${e.eventType || ''} ${e.modelId || ''} ${e.actor || ''} ${e.summary || ''} ${JSON.stringify(e.payload || {})}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    box.innerHTML = filtered.length
      ? filtered
          .map((e) => {
            const ch = getChanForModel(e.modelId || '');
            const hasPayload = e.payload && (typeof e.payload === 'string' ? e.payload.length : Object.keys(e.payload).length);
            return `
              <div class="traj-item traj-node" style="--dot-color:${esc(ch.color)}">
                <span class="traj-dot"></span>
                <div style="display:flex;gap:10px;align-items:flex-start;min-width:0;flex:1;">
                  <img src="${esc(getAvatar(ch))}" class="mini-av" style="border-color:${esc(ch.color)};margin-top:2px" alt="" />
                  <div style="min-width:0;flex:1;">
                    <div class="traj-summary">
                      <span class="chip">${esc(e.eventType)}</span>
                      ${e.modelId ? `<span class="chip chip-cyan mono">${esc(e.modelId)}</span>` : ''}
                      <strong>#${esc(e.id)}</strong> ${esc(e.summary)}
                    </div>
                    <div class="traj-meta">
                      actor=${esc(e.actor || 'system')} · ${esc(e.createdAt ? new Date(e.createdAt).toLocaleTimeString() : '')} · tokens=${safeNum(e.inputTokens)}/${safeNum(e.outputTokens)} (cache ${safeNum(e.cachedTokens)}) · $${safeNum(e.costUsd).toFixed(5)} · 累计 $${safeNum(e.cumCostUsd ?? e.cumulativeCostUsd ?? e._cumCost).toFixed(5)} / ${safeNum(e.cumContextTokens ?? e.cumulativeTokens ?? e._cumTokens)} tok
                    </div>
                    ${hasPayload ? `<details class="traj-payload"><summary>查看 JSON Payload</summary><pre class="code-box">${esc(typeof e.payload === 'string' ? e.payload : JSON.stringify(e.payload, null, 2))}</pre></details>` : ''}
                  </div>
                </div>
                <button type="button" class="btn btn-soft btn-xs" data-action="v6-fork-event" data-event-id="${esc(e.id)}">⑂ 从此步分叉</button>
              </div>`;
          })
          .join('')
      : '<div class="hint">无匹配轨迹事件。</div>';
  }

  function openV6ForkModal(eventId) {
    if (!state.currentSessionId) return showToast('请先选择会话', true);
    const modelChips = Object.values(AI_CHANS)
      .filter((c) => state.models.some((m) => m.id === c.defaultModel))
      .map(
        (c) =>
          `<button type="button" class="btn btn-soft btn-xs" data-model="${esc(c.defaultModel)}"><img src="${esc(getAvatar(c))}" style="width:16px;height:16px;border-radius:50%;vertical-align:middle;margin-right:4px" alt=""/>${esc(c.name)}</button>`
      )
      .join('');
    openModal({
      title: `⑂ 从轨迹事件 #${eventId} 分叉并切换 AI 娘`,
      bodyHtml: `
        <div class="field">
          <label>选择分支会话的新主控模型</label>
          <select id="m-v6-fork-model" class="input">${state.models.map((m) => `<option value="${esc(m.id)}">${esc(m.displayName || m.id)} (${esc(m.id)})</option>`).join('')}</select>
        </div>
        <div class="hint">一键选定 AI 娘：</div>
        <div class="row-actions" id="m-v6-fork-chans">${modelChips}</div>`,
      buttons: [
        { label: '取消', onClick: (c) => c() },
        {
          label: '创建分叉',
          className: 'btn-glow',
          onClick: async (c) => {
            const newModelId = document.getElementById('m-v6-fork-model').value;
            const res = await api(`/api/v1/sessions/${encodeURIComponent(state.currentSessionId)}/fork`, {
              method: 'POST',
              body: { eventId, newModelId },
            });
            c();
            showToast(`已创建分叉 ${res.sessionId}`);
            state.currentSessionId = res.sessionId;
            await bootstrapData();
            switchView('orchestrator');
          },
        },
      ],
    });
    document.getElementById('m-v6-fork-chans')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-model]');
      const sel = document.getElementById('m-v6-fork-model');
      if (b && sel) sel.value = b.dataset.model;
    });
  }

  async function runTrajectoryDiff() {
    const leftId = document.getElementById('traj-diff-left')?.value;
    const rightId = document.getElementById('traj-diff-right')?.value;
    if (!leftId || !rightId) return showToast('请选择左右两个会话进行对比', true);
    const kpiBox = document.getElementById('traj-diff-kpis');
    const viewer = document.getElementById('traj-diff-viewer');
    if (viewer) viewer.innerHTML = '<div class="run-progress"><span></span></div>';
    try {
      const res = await api('/api/v1/trajectories/diff', {
        method: 'POST',
        body: { leftSessionId: leftId, rightSessionId: rightId },
      });
      const diff = res.diff || res;
      const d = diff.metricsDelta || diff.deltas || diff.summary || {};
      const fmtSign = (v, suffix = '', digits = 0) => {
        const n = safeNum(v);
        return `${n > 0 ? '+' : ''}${digits ? n.toFixed(digits) : n}${suffix}`;
      };
      const fmtCostDelta = (v) => {
        const n = safeNum(v);
        const sign = n > 0 ? '+' : n < 0 ? '-' : '';
        return `${sign}$${Math.abs(n).toFixed(5)}`;
      };
      const tokensDelta =
        d.inputTokensDelta !== undefined || d.outputTokensDelta !== undefined
          ? safeNum(d.inputTokensDelta) + safeNum(d.outputTokensDelta)
          : (d.tokensDelta ?? d.tokens ?? d.deltaTokens);
      if (kpiBox) {
        kpiBox.innerHTML = `
          <div class="kpi-card-big"><span>Δ Cost</span><strong class="mono">${fmtCostDelta(d.costUsdDelta ?? d.costUsd ?? d.deltaCostUsd)}</strong></div>
          <div class="kpi-card-big"><span>Δ Tokens</span><strong class="mono">${fmtSign(tokensDelta)}</strong></div>
          <div class="kpi-card-big"><span>Δ Duration</span><strong class="mono">${fmtSign(d.durationMsDelta ?? d.durationMs ?? d.deltaDurationMs, 'ms')}</strong></div>
          <div class="kpi-card-big"><span>Δ Steps</span><strong class="mono">${fmtSign(d.stepCountDelta ?? d.steps ?? d.deltaSteps)}</strong></div>`;
      }
      const rows = diff.alignedEvents || diff.steps || diff.aligned || diff.entries || [];
      if (!rows.length) {
        if (viewer) viewer.innerHTML = `<pre class="code-box">${esc(JSON.stringify(diff, null, 2))}</pre>`;
        return;
      }
      const statusMap = {
        only_right: 'added',
        only_left: 'removed',
        modified: 'changed',
      };
      if (viewer) {
        viewer.innerHTML = rows
          .map((row) => {
            const rawSt = String(row.status || row.kind || 'same').toLowerCase();
            const st = (statusMap[rawSt] || rawSt).replace(/[^a-z0-9_-]/g, '') || 'same';
            const l = row.left;
            const r = row.right;
            const fmtCell = (item) =>
              item
                ? `<div><span class="chip">${esc(item.eventType || '')}</span> ${item.modelId ? `<span class="chip chip-cyan mono">${esc(item.modelId)}</span>` : ''}</div><div style="margin-top:3px;">${esc(item.summary || '')}</div><div class="swarm-agent-meta">$${safeNum(item.costUsd).toFixed(5)} · ${safeNum(item.inputTokens) + safeNum(item.outputTokens)} tok</div>`
                : '<span class="hint" style="margin:0">— (无)</span>';
            return `
              <div class="traj-diff-row ${st}">
                <div><span class="status-pill ${st === 'added' ? 'completed' : st === 'removed' ? 'failed' : st === 'changed' ? 'aborted' : ''}">${esc(st)}</span></div>
                <div class="traj-diff-cell">${fmtCell(l)}</div>
                <div class="traj-diff-cell">${fmtCell(r)}</div>
              </div>`;
          })
          .join('');
      }
    } catch (err) {
      if (viewer) viewer.innerHTML = `<div class="hint">${esc(err.message)}</div>`;
      showToast(err.message, true);
    }
  }

  document.getElementById('traj-mode-tabs')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-traj-mode]');
    if (!btn) return;
    trajState.mode = btn.dataset.trajMode;
    document.querySelectorAll('#traj-mode-tabs .seg-tab').forEach((b) => b.classList.toggle('active', b.dataset.trajMode === trajState.mode));
    document.getElementById('traj-pane-timeline')?.classList.toggle('hidden', trajState.mode !== 'timeline');
    document.getElementById('traj-pane-diff')?.classList.toggle('hidden', trajState.mode !== 'diff');
    if (trajState.mode === 'diff') populateDiffSelects();
    else loadTrajectoryV6().catch((err) => showToast(err.message, true));
  });

  document.getElementById('traj-type-pills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-traj-group]');
    if (!btn) return;
    trajState.group = btn.dataset.trajGroup || 'all';
    document.querySelectorAll('#traj-type-pills .preset-chip').forEach((p) => p.classList.toggle('active', p.dataset.trajGroup === trajState.group));
    loadTrajectoryV6().catch((err) => showToast(err.message, true));
  });

  document.getElementById('traj-lineage-strip')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-action="jump-session"]');
    if (!btn) return;
    state.currentSessionId = btn.dataset.id;
    await bootstrapData();
    await loadTrajectoryV6();
  });

  document.getElementById('trajectory-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action="v6-fork-event"]');
    if (btn) openV6ForkModal(Number(btn.dataset.eventId));
  });

  document.getElementById('btn-traj-diff')?.addEventListener('click', runTrajectoryDiff);

  onSSE('trajectory', (data) => {
    if (state.view === 'trajectory' && trajState.mode === 'timeline' && data?.sessionId === state.currentSessionId) {
      loadTrajectoryV6().catch(() => {});
    }
  });

  registerView('trajectory', loadTrajectoryV6);

  // ==========================================================================
  // 4. Diagnostics & Circuit Breaker Card (inside #view-analytics)
  // ==========================================================================
  async function loadDiagnostics() {
    const badge = document.getElementById('diag-health-badge');
    const strip = document.getElementById('diag-health-strip');
    const grid = document.getElementById('diag-circuits-grid');
    if (!grid) return;

    const [healthRes, circuitsRes] = await Promise.all([
      api('/api/v1/diagnostics/health').catch((err) => ({ ok: false, error: err.message })),
      api('/api/v1/diagnostics/circuits').catch(() => ({ circuits: [] })),
    ]);

    const rawCircuits = circuitsRes.circuits;
    const circuits = Array.isArray(rawCircuits)
      ? rawCircuits
      : rawCircuits?.targets && typeof rawCircuits.targets === 'object'
        ? Object.entries(rawCircuits.targets).map(([id, info]) => ({
            ...(info && typeof info === 'object' ? info : {}),
            targetId: info?.targetId || info?.id || id,
          }))
        : [];
    const policy = !Array.isArray(rawCircuits) && rawCircuits?.policy && typeof rawCircuits.policy === 'object'
      ? rawCircuits.policy
      : null;

    if (badge) {
      const ok = healthRes.ok !== false && healthRes.status !== 'degraded';
      badge.textContent = ok ? '健康 (OK)' : '警告';
      badge.className = `chip ${ok ? 'chip-ok' : 'chip-warn'}`;
    }
    if (strip) {
      const uptime = healthRes.uptimeSec !== undefined ? `${safeNum(healthRes.uptimeSec)}s` : '';
      const rssVal = healthRes.memoryMb?.rss ?? healthRes.memory?.rssMb;
      const mem = rssVal !== undefined ? ` · RSS ${safeNum(rssVal).toFixed(1)}MB` : '';
      const policyStr = policy?.failureThreshold !== undefined ? ` · 阈值 ${safeNum(policy.failureThreshold)}` : '';
      strip.textContent = healthRes.error
        ? `诊断接口提示：${healthRes.error}`
        : `运行状态正常${uptime ? ` · Uptime ${uptime}` : ''}${mem} · 已监控 ${circuits.length} 个熔断目标${policyStr}`;
    }

    if (!circuits.length) {
      grid.innerHTML = '<div class="hint" style="margin:0">暂无熔断器记录（模型/桥接调用后将自动创建监控）。</div>';
      return;
    }

    grid.innerHTML = circuits
      .map((c) => {
        const st = String(c.state || 'closed').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'closed';
        const targetId = c.targetId || c.id || '';
        const ch = getChanForModel(targetId);
        const failCount = c.recentFailures ?? c.totalFailure ?? c.failures ?? c.failureCount;
        return `
          <div class="circuit-card">
            <div class="run-node-head">
              <div style="display:flex;align-items:center;gap:7px;">
                <img src="${esc(getAvatar(ch))}" style="width:22px;height:22px;border-radius:50%;object-fit:cover;border:1.5px solid ${esc(ch.color)}" alt="" />
                <strong class="mono" style="font-size:11.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(targetId)}</strong>
              </div>
              <span class="circuit-badge ${st}">${esc(st.toUpperCase())}</span>
            </div>
            <div class="swarm-agent-meta">EWMA ${safeNum(c.ewmaLatencyMs ?? c.latencyMs).toFixed(0)}ms · 失败 ${safeNum(failCount)} 次</div>
            <div class="row-actions" style="margin-top:2px;">
              <button type="button" class="btn btn-soft btn-xs" data-action="circuit-reset" data-id="${esc(targetId)}">↺ Reset</button>
              <button type="button" class="btn btn-danger btn-xs" data-action="circuit-trip" data-id="${esc(targetId)}">⚡ Trip</button>
            </div>
          </div>`;
      })
      .join('');
  }

  document.getElementById('btn-diag-refresh')?.addEventListener('click', () => {
    loadDiagnostics().catch((err) => showToast(err.message, true));
  });

  document.getElementById('btn-diag-doctor')?.addEventListener('click', async () => {
    const out = document.getElementById('diag-doctor-results');
    const btn = document.getElementById('btn-diag-doctor');
    if (btn) btn.disabled = true;
    try {
      const res = await api('/api/v1/diagnostics/doctor', { method: 'POST', body: {} });
      const checks = res.checks || [];
      if (out) {
        out.classList.remove('hidden');
        out.innerHTML = checks.length
          ? checks
              .map((ck) => {
                const st = String(ck.status || (ck.ok ? 'pass' : 'fail')).toLowerCase();
                const pillCls = st === 'pass' || st === 'ok' ? 'completed' : st === 'warn' ? 'aborted' : 'failed';
                return `
                  <div class="doctor-row">
                    <div>
                      <strong>${esc(ck.name || ck.id || 'check')}</strong>
                      <div class="list-row-sub">${esc(ck.message || ck.detail || '')}</div>
                    </div>
                    <span class="status-pill ${pillCls}">${esc(st.toUpperCase())}</span>
                  </div>`;
              })
              .join('')
          : `<div class="hint" style="margin:0">${res.ok ? '全部体检项通过！' : '体检完成，无明细。'}</div>`;
      }
      showToast(res.ok ? '🩺 健康体检通过！' : '🩺 健康体检发现待关注项', !res.ok);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('diag-circuits-grid')?.addEventListener('click', async (e) => {
    const resetBtn = e.target.closest('[data-action="circuit-reset"]');
    if (resetBtn) {
      try {
        await api(`/api/v1/diagnostics/circuits/${encodeURIComponent(resetBtn.dataset.id)}/reset`, { method: 'POST', body: {} });
        showToast(`已重置熔断器：${resetBtn.dataset.id}`);
        await loadDiagnostics();
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }
    const tripBtn = e.target.closest('[data-action="circuit-trip"]');
    if (tripBtn) {
      try {
        await api(`/api/v1/diagnostics/circuits/${encodeURIComponent(tripBtn.dataset.id)}/trip`, { method: 'POST', body: {} });
        showToast(`已手动熔断：${tripBtn.dataset.id}`);
        await loadDiagnostics();
      } catch (err) {
        showToast(err.message, true);
      }
    }
  });

  registerView('analytics', loadDiagnostics);
})();
