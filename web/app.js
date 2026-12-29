const state = {
  models: [],
  providers: [],
  profiles: [],
  bridges: [],
  sessions: [],
  currentSessionId: null,
  currentSession: null,
  view: 'orchestrator',
  artMode: localStorage.getItem('omni-art-mode') || 'chibi',
  petChanIndex: 0,
};

const SQUAD_PRESETS = {
  economy: {
    name: '鲸鱼娘极致省钱队',
    quote: '「已切换到极致省钱队！97% 前缀缓存命中，省下的钱够加十碗白米饭~」',
    slots: { root: 'deepseek/deepseek-v4', explorer: 'google/gemini-flash', coder: 'deepseek/deepseek-v4', reviewer: 'deepseek/deepseek-v4-reasoner' },
  },
  flagship: {
    name: '全明星旗舰梦之队',
    quote: '「全明星旗舰出击！克劳德大小姐压阵，双子星勘探，白龙娘编码，格洛克小恶魔审计！」',
    slots: { root: 'anthropic/claude-opus-4.7', explorer: 'google/gemini-flash', coder: 'openai/codex-gpt-5', reviewer: 'xai/grok-4.7-build' },
  },
  bridge: {
    name: '零 API 费订阅桥接队',
    quote: '「已切换为跨订阅制 CLI 桥接队！复用本机已登录订阅账号，零重复 API 账单~」',
    slots: { root: 'bridge/claude-code', explorer: 'bridge/antigravity-agy', coder: 'bridge/codex-cli', reviewer: 'bridge/dsh-harness' },
  },
  local: {
    name: '纯本地离线隐私队',
    quote: '「千问仙女已就位！纯本地 Ollama 离线执行，代码绝不出本机！」',
    slots: { root: 'ollama/qwen3-coder-local', explorer: 'ollama/qwen3-coder-local', coder: 'ollama/qwen3-coder-local', reviewer: 'ollama/qwen3-coder-local' },
  },
};

function getAvatar(chan) {
  return state.artMode === 'adult' ? `/avatars/${chan.id}-adult-av.png` : chan.avatar;
}
function getFullArt(chan) {
  return state.artMode === 'adult' ? `/avatars/${chan.id}-adult.jpg` : (chan.fullArt || chan.avatar);
}

// Authentic Chinese internet AI-chan persona registry (Art © ZipZipPipe / shuaizenge/ai-girls)
const AI_CHANS = {
  deepseek: {
    id: 'deepseek',
    name: '鲸鱼娘 · 大肥鱼',
    title: 'DeepSeek · 蓝发女仆省钱王',
    avatar: '/avatars/deepseek-av.png',
    fullArt: '/avatars/deepseek-chibi.png',
    color: '#0ea5e9',
    defaultModel: 'deepseek/deepseek-v4',
    quote: '「先吃口白米饭深度思考……顺便用 97% 前缀缓存帮你省 Token~」',
    desc: '中文互联网人气王「蓝色大肥鱼」！蓝发鲸鱼耳女仆装，推理超强、性价比逆天。',
  },
  claude: {
    id: 'claude',
    name: '克劳德大小姐',
    title: 'Claude · 橙发捧书大小姐',
    avatar: '/avatars/claude-av.png',
    fullArt: '/avatars/claude-chibi.png',
    color: '#ea580c',
    defaultModel: 'anthropic/claude-opus-4.7',
    quote: '「先做好架构规划与安全边界……才、才不是怕你乱改代码呢！」',
    desc: '太阳花头饰暖橙发捧书大小姐，系统设计、多文件重构与代码审计天花板。',
  },
  codex: {
    id: 'codex',
    name: '白龙娘',
    title: 'GPT / Codex · 银白龙角少女',
    avatar: '/avatars/codex-av.png',
    fullArt: '/avatars/codex-chibi.png',
    color: '#10b981',
    defaultModel: 'openai/codex-gpt-5',
    quote: '「最小手术刀补丁已生成，沙盒校验通过。」',
    desc: '银白龙角配小龙翼与呆萌云精灵，OpenAI Codex 拟人，落地编码精准稳健。',
  },
  gemini: {
    id: 'gemini',
    name: '双子星哈基米',
    title: 'Gemini · 异色瞳猫娘',
    avatar: '/avatars/gemini-av.png',
    fullArt: '/avatars/gemini-chibi.png',
    color: '#8b5cf6',
    defaultModel: 'google/gemini-flash',
    quote: '「哈基米！一百万字上下文，我全都记得清清楚楚！」',
    desc: '蓝紫异色瞳四芒星猫娘，超长上下文扫全仓飞快，视觉与多模态同样全能。',
  },
  grok: {
    id: 'grok',
    name: '格洛克小恶魔',
    title: 'Grok · 金发巨斧小恶魔',
    avatar: '/avatars/grok-av.png',
    fullArt: '/avatars/grok-chibi.png',
    color: '#d97706',
    defaultModel: 'xai/grok-4.7-build',
    quote: '「哼，别急着乱写，先让我举着 X 大斧看看你的计划靠不靠谱！」',
    desc: '金发小虎牙配蝙蝠翼和巨型 X 战斧，毒舌犀利，Plan-First 规划与审查一把好手。',
  },
  kimi: {
    id: 'kimi',
    name: 'Kimi 月光娘',
    title: 'Kimi · 月之暗面领航员',
    avatar: '/avatars/kimi-av.png',
    fullArt: '/avatars/kimi-chibi.png',
    color: '#6366f1',
    defaultModel: 'openai/gpt-5-mini',
    quote: '「长文档与星夜协同调度，随时为你护航。」',
    desc: '银紫月夜礼服少女，长文本梳理与多智能体任务交接同样出色。',
  },
  qwen: {
    id: 'qwen',
    name: '千问仙女',
    title: 'Qwen · 国风折扇少女',
    avatar: '/avatars/qwen-av.png',
    fullArt: '/avatars/qwen-chibi.png',
    color: '#3b82f6',
    defaultModel: 'ollama/qwen3-coder-local',
    quote: '「本地离线也能稳稳编码，零成本守护隐私~」',
    desc: '蓝白国风折扇少女，对应 Ollama 本地 Qwen3 Coder，离线零费用。',
  },
  glm: {
    id: 'glm',
    name: '智谱狐娘',
    title: 'GLM · 阔耳狐学霸',
    avatar: '/avatars/glm-av.png',
    fullArt: '/avatars/glm-chibi.png',
    color: '#64748b',
    defaultModel: 'deepseek/deepseek-v4-reasoner',
    quote: '「嗯哼？这点推理题可难不倒我阔耳狐。」',
    desc: '黑白礼服阔耳狐娘，擅长中文理解、工具调用与逻辑推理。',
  },
};

const MASCOT_QUOTES = [
  '「大肥鱼报到！今天的 AI 娘小队已经全员待命，把任务交给我们协同搞定吧~」',
  '「悄悄告诉你：把鲸鱼娘和双子星哈基米放在勘探与推理位，能省一大半 Token 哦！」',
  '「点右边四个编队头像，就能随时换白龙娘、克劳德大小姐或者本机订阅制 CLI！」',
  '「别忘了试试 Plan-First，让格洛克小恶魔先审一下计划再动 X 大斧超安心~」',
  '「遇到架构争论？切换成『辩论』模式，让几位 AI 娘各自出招再统一裁决！」',
];

const SQUAD_SLOTS = [
  { key: 'root', selectId: 'run-root-model', label: 'LEAD 主控', color: '#ea580c' },
  { key: 'explorer', selectId: 'sub-explorer', label: '勘探位', color: '#8b5cf6' },
  { key: 'coder', selectId: 'sub-coder', label: '编码位', color: '#10b981' },
  { key: 'reviewer', selectId: 'sub-reviewer', label: '审计位', color: '#d97706' },
];

function getChanForModel(modelId = '') {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('deepseek') || id.includes('dsh')) return AI_CHANS.deepseek;
  if (id.includes('claude') || id.includes('anthropic')) return AI_CHANS.claude;
  if (id.includes('gemini') || id.includes('google') || id.includes('antigravity')) return AI_CHANS.gemini;
  if (id.includes('codex') || id.includes('openai') || id.includes('gpt')) return AI_CHANS.codex;
  if (id.includes('grok') || id.includes('xai')) return AI_CHANS.grok;
  if (id.includes('qwen') || id.includes('ollama')) return AI_CHANS.qwen;
  if (id.includes('kimi')) return AI_CHANS.kimi;
  if (id.includes('glm')) return AI_CHANS.glm;
  return AI_CHANS.kimi;
}

const VIEW_META = {
  orchestrator: ['协同指挥舱', '点击编队头像即可换人，发送指令让多位 AI 娘携专属模型协同作战'],
  squad: ['AI 娘档案室', '中文互联网二创拟人协同小队 · 查看性格人设并一键编入出击槽位'],
  theater: ['AI 娘群聊剧场', '勾选多位 AI 娘围坐圆桌多轮交锋、互相 @ 互动并自动由 Judge 拍板生成纪要'],
  workflows: ['工作流画布', '可视化编排多模型/跨订阅制 CLI 协同流水线，支持 {{input}} 与 {{prev}} 变量传递'],
  analytics: ['效能与省钱大盘', '基于真实 SQLite 调用记录聚合 Token、缓存命中率、平均延迟与分层路由省钱占比'],
  logs: ['实时日志查看器', 'SSE 实时推流、级别筛选、关键字搜索与一键导出 .log 文件'],
  bridges: ['跨订阅制 Agent 桥接互通', '复用 Antigravity / Codex / Claude Code / DeepSeek Harness / Grok Build / Ollama 订阅'],
  trajectory: ['执行轨迹与分叉回放', 'DeepSeek Harness 追加式事件日志，支持搜索、导出 Replay JSON 及分叉切模型'],
  models: ['模型供应商与加密密钥保险箱', 'AES-256-GCM 本地加密存储，支持实时连通性测速与任意 OpenAI 兼容网关'],
  plugins: ['插件微内核 (Everything is a Plugin)', '运行时热插拔内置安全/成本插件，或通过 Creator Mode 动态挂载新钩子'],
  mcp: ['MCP 工具桥与统一配置导入', '真实 stdio / HTTP JSON-RPC 2.0 协议桥，一键导入五大平台规则文件'],
  api: ['OpenAI 兼容 API 网关与定时任务', '对外暴露标准 /v1/chat/completions 与反向 MCP 网关 /api/v1/mcp/gateway'],
  matrix: ['五平台优势融合与跨订阅制桥接矩阵', '系统汇总 Codex / Antigravity / Claude Code / DeepSeek Harness / Grok Build 的取舍设计'],
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdown(md) {
  const safe = esc(md || '');
  return safe
    .replace(/```([\s\S]*?)```/g, (_, code) => `<pre><code>${code.trim()}</code></pre>`)
    .replace(/^### (.*)$/gm, '<h3>$1</h3>')
    .replace(/^## (.*)$/gm, '<h2>$1</h2>')
    .replace(/^# (.*)$/gm, '<h1>$1</h1>')
    .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/^- (.*)$/gm, '<li>$1</li>')
    .replace(/(<li>.*<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`)
    .replace(/\n{2,}/g, '</p><p>')
    .replace(/\n/g, '<br/>');
}

function showToast(msg, isError = false) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.borderColor = isError ? '#f87171' : 'var(--border-bright)';
  el.classList.remove('hidden');
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3600);
}

function setMascotQuote(text) {
  const el = document.getElementById('mascot-quote');
  if (el) el.textContent = text;
}

function openModal({ title, bodyHtml, buttons = [] }) {
  const backdrop = document.getElementById('modal-backdrop');
  document.getElementById('modal-title').textContent = title;
  document.getElementById('modal-body').innerHTML = bodyHtml;
  const footer = document.getElementById('modal-footer');
  footer.innerHTML = '';
  for (const b of buttons) {
    const el = document.createElement('button');
    el.className = `btn btn-sm ${b.className || 'btn-soft'}`;
    el.textContent = b.label;
    el.onclick = () => b.onClick(closeModal);
    footer.appendChild(el);
  }
  backdrop.classList.remove('hidden');
}
function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
}
document.getElementById('modal-close').addEventListener('click', closeModal);
document.getElementById('modal-backdrop').addEventListener('click', (e) => {
  if (e.target.id === 'modal-backdrop') closeModal();
});

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function switchView(view) {
  state.view = view;
  document.querySelectorAll('.nav-item').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === view));
  document.querySelectorAll('.view').forEach((sec) => sec.classList.toggle('active', sec.id === `view-${view}`));
  const [title, sub] = VIEW_META[view] || ['OmniAgent Platform', ''];
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-subtitle').textContent = sub;

  if (view === 'squad') renderSquadGallery();
  if (view === 'theater') initTheaterCast();
  if (view === 'workflows') loadWorkflows();
  if (view === 'analytics') loadAnalytics();
  if (view === 'logs') loadLogs();
  if (view === 'api') { loadSchedules(); loadTokens(); loadWebhooks(); }
  if (view === 'bridges') loadBridges();
  if (view === 'trajectory') loadTrajectory();
  if (view === 'models') renderModelsView();
  if (view === 'plugins') loadPlugins();
  if (view === 'mcp') loadMcpAndRules();
  if (view === 'matrix') loadMatrix();
}

// Stage sub-tabs (Feed / Multi-Turn Chat / Topology / Artifacts)
document.querySelectorAll('.seg-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.stageTab;
    if (!tab) return;
    document.querySelectorAll('#stage-tabs .seg-tab').forEach((b) => b.classList.toggle('active', b.dataset.stageTab === tab));
    document.querySelectorAll('.stage-pane').forEach((p) => p.classList.toggle('active', p.id === `stage-pane-${tab}`));
    if (tab === 'chat') loadMultiTurnChat();
  });
});

// Mascot click easter egg
document.getElementById('mascot-card').addEventListener('click', () => {
  const next = MASCOT_QUOTES[Math.floor(Math.random() * MASCOT_QUOTES.length)];
  setMascotQuote(next);
});

async function loadHealth() {
  try {
    const h = await api('/api/v1/health');
    document.getElementById('health-mini').textContent =
      `${h.counts.models} 模型 · ${h.counts.bridgesInstalled}/${h.counts.bridgesTotal} 桥接 · ${h.counts.pluginsActive} 插件`;
  } catch {
    document.getElementById('health-mini').textContent = '后端离线';
  }
}

function populateModelSelects() {
  const apiModels = state.models.filter((m) => !m.isBridge);
  const bridgeModels = state.models.filter((m) => m.isBridge);
  const opts =
    `<optgroup label="API 模型供应商">` +
    apiModels.map((m) => `<option value="${esc(m.id)}">${esc(m.displayName)} (${esc(m.providerId)} · ${m.liveReady ? 'LIVE' : 'SIM'})</option>`).join('') +
    `</optgroup>` +
    (bridgeModels.length
      ? `<optgroup label="跨订阅制 CLI 桥接 ($0 额外费用)">` +
        bridgeModels.map((m) => `<option value="${esc(m.id)}">${esc(m.displayName)} (${m.installed ? 'CLI 就绪' : '演练'})</option>`).join('') +
        `</optgroup>`
      : '');

  document.querySelectorAll('.model-select').forEach((sel) => {
    const prev = sel.value;
    sel.innerHTML = opts;
    if (prev && state.models.some((m) => m.id === prev)) sel.value = prev;
  });

  const setDefault = (id, modelId) => {
    const el = document.getElementById(id);
    if (el && !el.dataset.initialized && state.models.some((m) => m.id === modelId)) {
      el.value = modelId;
      el.dataset.initialized = '1';
    }
  };
  setDefault('run-root-model', 'anthropic/claude-opus-4.7');
  setDefault('sub-explorer', 'google/gemini-flash');
  setDefault('sub-coder', 'openai/codex-gpt-5');
  setDefault('sub-reviewer', 'xai/grok-4.7-build');
  setDefault('pg-model', 'deepseek/deepseek-v4');
  setDefault('sched-model', 'google/gemini-flash');
  setDefault('mt-model', 'deepseek/deepseek-v4');
  setDefault('theater-judge', 'google/gemini-pro');

  renderSquadDock();
}

function renderSquadDock() {
  const box = document.getElementById('squad-slots');
  if (!box) return;
  box.innerHTML = SQUAD_SLOTS.map((slot) => {
    const sel = document.getElementById(slot.selectId);
    const modelId = sel?.value || '';
    const chan = getChanForModel(modelId);
    const shortModel = modelId.includes('/') ? modelId.split('/')[1] : modelId;
    return `
      <div class="squad-slot" style="--slot-color:${chan.color}" onclick="openSlotPicker('${slot.selectId}', '${slot.label}')">
        <img src="${getAvatar(chan)}" alt="${esc(chan.name)}" />
        <span class="squad-slot-role">${esc(slot.label)}</span>
        <span class="squad-slot-name">${esc(chan.name)}</span>
        <span class="squad-slot-model">${esc(shortModel || '选择模型')}</span>
      </div>`;
  }).join('');
}

window.openSlotPicker = (selectId, slotLabel) => {
  const sel = document.getElementById(selectId);
  const current = sel?.value || '';
  openModal({
    title: `为「${slotLabel}」指派 AI 娘 / 模型`,
    bodyHtml: `
      <div class="field">
        <label>选择要出击的 API 模型或本机订阅制 CLI 桥接</label>
        <select id="m-slot-model" class="input">${sel?.innerHTML || ''}</select>
      </div>
      <div class="hint">快捷角色推荐：</div>
      <div class="row-actions">
        ${Object.values(AI_CHANS).slice(0, 5).map((c) =>
          `<button class="btn btn-soft btn-xs" onclick="document.getElementById('m-slot-model').value='${c.defaultModel}'"><img src="${getAvatar(c)}" style="width:16px;height:16px;border-radius:50%;vertical-align:middle;margin-right:4px"/>${esc(c.name)}</button>`
        ).join('')}
      </div>`,
    buttons: [
      { label: '取消', onClick: (c) => c() },
      {
        label: '确认上阵',
        className: 'btn-glow',
        onClick: (c) => {
          const picked = document.getElementById('m-slot-model').value;
          if (sel) sel.value = picked;
          const chan = getChanForModel(picked);
          renderSquadDock();
          setMascotQuote(`「已将 ${chan.name}（${picked}）派驻到 ${slotLabel} 啦！」`);
          c();
          showToast(`${slotLabel} 已切换为 ${chan.name}`);
        },
      },
    ],
  });
  setTimeout(() => {
    const picker = document.getElementById('m-slot-model');
    if (picker && current) picker.value = current;
  }, 10);
};

function renderSquadGallery() {
  const box = document.getElementById('squad-gallery-grid');
  box.innerHTML = Object.values(AI_CHANS).map((c) => `
    <div class="chan-card" style="--chan-color:${c.color}">
      <div class="chan-cover">
        <img src="${getFullArt(c)}" alt="${esc(c.name)}" />
        <span class="chan-badge-float">${esc(c.title)}</span>
      </div>
      <div class="chan-info">
        <div class="chan-name-row">
          <span class="chan-name">${esc(c.name)}</span>
          <span class="chan-tag mono">${esc(c.defaultModel.split('/')[0])}</span>
        </div>
        <div class="chan-quote">${esc(c.quote)}</div>
        <div class="chan-desc">${esc(c.desc)}</div>
        <div class="chan-actions">
          <button class="btn btn-soft btn-xs" onclick="assignChan('run-root-model', '${c.defaultModel}', '${esc(c.name)}', '主控')">设为主控</button>
          <button class="btn btn-soft btn-xs" onclick="assignChan('sub-explorer', '${c.defaultModel}', '${esc(c.name)}', '勘探')">设为勘探</button>
          <button class="btn btn-soft btn-xs" onclick="assignChan('sub-coder', '${c.defaultModel}', '${esc(c.name)}', '编码')">设为编码</button>
          <button class="btn btn-soft btn-xs" onclick="assignChan('sub-reviewer', '${c.defaultModel}', '${esc(c.name)}', '审计')">设为审计</button>
        </div>
      </div>
    </div>
  `).join('');
}

window.assignChan = (selectId, modelId, chanName, roleLabel) => {
  const sel = document.getElementById(selectId);
  if (sel && state.models.some((m) => m.id === modelId)) {
    sel.value = modelId;
    renderSquadDock();
    setMascotQuote(`「编队更新！${chanName} 现在担任 ${roleLabel} 位啦！」`);
    showToast(`${chanName} 已编入「${roleLabel}」位`);
    switchView('orchestrator');
  }
};

async function bootstrapData() {
  const [provRes, modRes, profRes, sessRes, brRes] = await Promise.all([
    api('/api/v1/providers'),
    api('/api/v1/models'),
    api('/api/v1/profiles'),
    api('/api/v1/sessions'),
    api('/api/v1/bridges'),
  ]);
  state.providers = provRes.providers;
  state.models = modRes.models;
  state.profiles = profRes.profiles;
  state.sessions = sessRes.sessions;
  state.bridges = brRes.bridges || [];

  populateModelSelects();
  renderSessionDropdown();
  if (!state.currentSessionId && state.sessions.length > 0) state.currentSessionId = state.sessions[0].id;
  if (state.currentSessionId) await loadCurrentSession();
  await loadHealth();
}

function renderSessionDropdown() {
  const sel = document.getElementById('global-session-select');
  sel.innerHTML = state.sessions.length
    ? state.sessions.map((s) => `<option value="${esc(s.id)}">${esc(s.title)} [${esc(s.status)}]</option>`).join('')
    : '<option value="">无会话</option>';
  if (state.currentSessionId) sel.value = state.currentSessionId;
}

async function loadCurrentSession() {
  if (!state.currentSessionId) return;
  try {
    const res = await api(`/api/v1/sessions/${state.currentSessionId}`);
    state.currentSession = res.session;
    renderOrchestratorSession(res.session);
    if (state.view === 'trajectory') await loadTrajectory();
  } catch (err) {
    showToast(err.message, true);
  }
}

function renderTopology(runs) {
  const box = document.getElementById('topology-container');
  if (!runs || !runs.length) {
    box.innerHTML = '<div class="hint" style="margin:0">暂无协同拓扑。发送任务让 AI 娘小队出击后，这里将绘制她们的协同关系图。</div>';
    return;
  }
  const rootRuns = runs.filter((r) => !r.parentRunId);
  const childRuns = runs.filter((r) => r.parentRunId);
  const width = Math.max(760, childRuns.length * 238 + 60);
  const height = childRuns.length > 0 ? 244 : 124;
  const rootX = width / 2;
  const rootY = 48;

  const lead = rootRuns[rootRuns.length - 1] || runs[0];
  const leadChan = getChanForModel(lead.modelId);
  let lines = '';
  let nodes = '';
  let defs = `<defs><clipPath id="clip-lead"><circle cx="${rootX - 96}" cy="${rootY}" r="20"/></clipPath>`;

  if (childRuns.length > 0) {
    const spacing = width / (childRuns.length + 1);
    childRuns.forEach((cr, idx) => {
      const cx = spacing * (idx + 1);
      const cy = 178;
      const chan = getChanForModel(cr.modelId);
      defs += `<clipPath id="clip-c-${idx}"><circle cx="${cx - 76}" cy="${cy}" r="18"/></clipPath>`;
      lines += `<path d="M ${rootX} ${rootY + 28} C ${rootX} ${rootY + 75}, ${cx} ${cy - 75}, ${cx} ${cy - 32}" fill="none" stroke="${chan.color}" stroke-width="2.2" stroke-opacity="0.7" stroke-dasharray="5 4"/>`;
      nodes += `
        <g class="topo-node" onclick="inspectRun('${esc(cr.id)}')">
          <rect x="${cx - 106}" y="${cy - 32}" width="212" height="64" rx="14" fill="var(--glass-strong)" stroke="${chan.color}" stroke-width="1.8"/>
          <image href="${getAvatar(chan)}" x="${cx - 94}" y="${cy - 18}" width="36" height="36" clip-path="url(#clip-c-${idx})" preserveAspectRatio="xMidYMid slice"/>
          <circle cx="${cx - 76}" cy="${cy}" r="18" fill="none" stroke="${chan.color}" stroke-width="1.5"/>
          <text x="${cx + 16}" y="${cy - 9}" fill="${chan.color}" font-size="10.5" font-weight="800" text-anchor="middle">${esc(chan.name)} · ${esc(cr.role.toUpperCase())}</text>
          <text x="${cx + 16}" y="${cy + 9}" fill="var(--text)" font-size="10.5" font-weight="600" text-anchor="middle">${esc(cr.modelId.split('/')[1] || cr.modelId)}</text>
          <text x="${cx + 16}" y="${cy + 23}" fill="var(--muted)" font-size="9.5" text-anchor="middle">${cr.sandboxMode} · ${cr.durationMs || 0}ms</text>
        </g>`;
    });
  }
  defs += '</defs>';

  nodes += `
    <g class="topo-node" onclick="inspectRun('${esc(lead.id)}')">
      <rect x="${rootX - 130}" y="${rootY - 28}" width="260" height="56" rx="16" fill="var(--glass-strong)" stroke="${leadChan.color}" stroke-width="2.2"/>
      <image href="${getAvatar(leadChan)}" x="${rootX - 116}" y="${rootY - 20}" width="40" height="40" clip-path="url(#clip-lead)" preserveAspectRatio="xMidYMid slice"/>
      <circle cx="${rootX - 96}" cy="${rootY}" r="20" fill="none" stroke="${leadChan.color}" stroke-width="1.8"/>
      <text x="${rootX + 18}" y="${rootY - 6}" fill="${leadChan.color}" font-size="11.5" font-weight="800" text-anchor="middle">${esc(leadChan.name)} · LEAD</text>
      <text x="${rootX + 18}" y="${rootY + 13}" fill="var(--text)" font-size="11" font-weight="600" text-anchor="middle">${esc(lead.modelId)}</text>
    </g>`;

  box.innerHTML = `<svg width="100%" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">${defs}${lines}${nodes}</svg>`;
}

window.inspectRun = (runId) => {
  const run = state.currentSession?.runs?.find((r) => r.id === runId);
  if (!run) return;
  const chan = getChanForModel(run.modelId);
  openModal({
    title: `${chan.name} · [${run.role}] ${run.modelId}`,
    bodyHtml: `
      <div style="display:flex;align-items:center;gap:12px;">
        <img src="${chan.avatar}" style="width:52px;height:52px;border-radius:14px;object-fit:cover;border:2px solid ${chan.color}" />
        <div>
          <div style="font-weight:700;color:${chan.color}">${esc(chan.quote)}</div>
          <div class="list-row-sub mono">ws=${esc(run.workspaceMode)} · sandbox=${esc(run.sandboxMode)} · ${run.durationMs || 0}ms · $${Number(run.costUsd || 0).toFixed(5)}</div>
        </div>
      </div>
      <div class="md-body">${renderMarkdown(run.resultSummary || run.taskPrompt)}</div>`,
    buttons: [{ label: '关闭', className: 'btn-glow', onClick: (close) => close() }],
  });
};

function renderOrchestratorSession(s) {
  if (!s) return;
  const spent = Number(s.spentUsd || 0);
  const budget = Math.max(Number(s.budgetUsd || 2), 0.0001);
  document.getElementById('stat-budget').textContent = `$${spent.toFixed(4)} / $${budget.toFixed(2)}`;
  document.getElementById('stat-budget-bar').style.width = `${Math.min(100, (spent / budget) * 100)}%`;
  document.getElementById('stat-cache').textContent = `${s.cacheHitRate || 0}%`;
  document.getElementById('stat-context').textContent = `${((s.contextUsedRatio || 0) * 100).toFixed(1)}% · ${s.compactionCount || 0}次`;
  document.getElementById('stat-runs').textContent = String(s.runs?.length || 0);
  document.getElementById('run-count-badge').textContent = `${s.runs?.length || 0} runs`;

  renderTopology(s.runs || []);

  const banner = document.getElementById('plan-banner');
  if (s.planStatus === 'pending' && s.plan) {
    banner.classList.remove('hidden');
    setMascotQuote('「格洛克酱把计划拟好啦！快审阅一下，点批准就能全员出击~」');
    document.getElementById('plan-steps-container').innerHTML = (s.plan.steps || [])
      .map((st) => {
        const ch = getChanForModel(st.modelId);
        return `<div class="list-row"><img src="${ch.avatar}" class="mini-av" alt="${esc(ch.name)}" /><div class="list-row-info"><strong>#${st.index} ${esc(ch.name)} [${esc(st.role)}] · <span class="mono">${esc(st.modelId)}</span></strong><span class="list-row-sub">${esc(st.action)}</span></div></div>`;
      })
      .join('');
  } else {
    banner.classList.add('hidden');
  }

  const diffBanner = document.getElementById('diff-banner');
  if (s.pendingDiff && s.pendingDiff.changedCount > 0) {
    diffBanner.classList.remove('hidden');
    document.getElementById('diff-viewer').innerHTML = s.pendingDiff.files
      .map((f) => {
        const lines = String(f.unified || '')
          .split('\n')
          .map((l) => {
            if (l.startsWith('+') && !l.startsWith('+++')) return `<span class="diff-line-add">${esc(l)}</span>`;
            if (l.startsWith('-') && !l.startsWith('---')) return `<span class="diff-line-del">${esc(l)}</span>`;
            if (l.startsWith('@@') || l.startsWith('---') || l.startsWith('+++')) return `<span class="diff-line-hdr">${esc(l)}</span>`;
            return esc(l) + '\n';
          })
          .join('');
        return `<div><strong>${esc(f.path)}</strong> <span class="chip">${esc(f.status)}</span><pre class="code-box">${lines}</pre></div>`;
      })
      .join('');
  } else {
    diffBanner.classList.add('hidden');
  }

  // Render anime AI-chan chat feed
  const feed = document.getElementById('agent-tree');
  if (!s.runs?.length) {
    feed.innerHTML = `
      <div class="chat-msg">
        <img src="/avatars/deepseek-av.png" class="chat-av" style="--msg-color:#0ea5e9" alt="鲸鱼娘" />
        <div class="chat-bubble" style="--msg-color:#0ea5e9">
          <div class="chat-head"><span class="chat-author">鲸鱼娘 · 待命中</span><span class="chat-meta">ready</span></div>
          <div>在下方输入框写下你的任务并点击「▶ 全员出击」，小队里的 AI 娘会带着各自模型轮番上来汇报结果！</div>
        </div>
      </div>`;
  } else {
    feed.innerHTML = s.runs.map((r) => {
      const ch = getChanForModel(r.modelId);
      return `
        <div class="chat-msg ${r.parentRunId ? 'child' : ''}">
          <img src="${getAvatar(ch)}" class="chat-av" style="--msg-color:${ch.color}" alt="${esc(ch.name)}" />
          <div class="chat-bubble" style="--msg-color:${ch.color}" onclick="inspectRun('${esc(r.id)}')">
            <div class="chat-head">
              <div>
                <span class="chat-author">${esc(ch.name)}</span>
                <span class="chip">${esc(r.role)}</span>
                <span class="chip chip-cyan mono">${esc(r.modelId)}</span>
              </div>
              <span class="chat-meta">${r.durationMs || 0}ms · $${Number(r.costUsd || 0).toFixed(5)}</span>
            </div>
            <div class="chat-catchphrase">${esc(ch.quote)}</div>
            <div class="md-body">${renderMarkdown(r.resultSummary || r.taskPrompt)}</div>
          </div>
        </div>`;
    }).join('');
  }

  document.getElementById('artifacts-list').innerHTML = s.artifacts?.length
    ? s.artifacts.map((a) => `<div><div class="row-actions" style="margin-bottom:6px;"><strong>${esc(a.title)}</strong><span class="chip">${esc(a.createdByModel || '')}</span></div><div class="code-box md-body">${renderMarkdown(a.content)}</div></div>`).join('')
    : '<div class="hint">暂无产出报告。</div>';

  document.getElementById('checkpoints-list').innerHTML = s.checkpoints?.length
    ? s.checkpoints.map((c) => `<div class="list-row"><div class="list-row-info"><strong>${esc(c.label)}</strong><span class="list-row-sub">${c.fileCount} files</span></div><button class="btn btn-soft btn-xs" onclick="restoreCheckpoint('${esc(c.id)}')">↺ 回滚</button></div>`).join('')
    : '<div class="hint">暂无检查点。</div>';

  document.getElementById('approvals-list').innerHTML = s.pendingApprovals?.length
    ? s.pendingApprovals.map((a) => `<div class="list-row"><div class="list-row-info"><strong>${esc(a.title)} <span class="chip chip-warn">${esc(a.riskLevel)}</span></strong></div><div class="row-actions"><button class="btn btn-glow btn-xs" onclick="resolveApproval('${esc(a.id)}', 'approved')">批准</button><button class="btn btn-danger btn-xs" onclick="resolveApproval('${esc(a.id)}', 'rejected')">拒绝</button></div></div>`).join('')
    : '<div class="hint">无待审批操作，畅快开发中~</div>';
}

// --- Bridges View ---
async function loadBridges() {
  if (state.bridges.length) renderBridgesGrid(state.bridges);
  const [brRes, cfgRes] = await Promise.all([api('/api/v1/bridges'), api('/api/v1/bridges/reverse-configs')]);
  state.bridges = brRes.bridges || [];
  renderBridgesGrid(state.bridges);
  renderReverseConfigs(cfgRes.configs);
}

function renderBridgesGrid(list) {
  document.getElementById('bridges-grid').innerHTML = list.map((b) => {
    const ch = getChanForModel(b.modelId);
    return `
    <div class="sub-card">
      <div class="run-node-head">
        <div style="display:flex;align-items:center;gap:9px;">
          <img src="${ch.avatar}" class="mini-av" style="border-color:${ch.color}" alt="${esc(ch.name)}" />
          <strong>${esc(b.name)}</strong>
        </div>
        <span class="badge ${b.installed ? 'ok' : 'warn'}">${b.installed ? 'CLI 已就绪' : '演练模式'}</span>
      </div>
      <div class="list-row-sub">${esc(b.description)}</div>
      <div class="list-row-sub mono">${b.binaryPath ? esc(b.binaryPath) : `命令: ${esc(b.binary)} (未检测到)`}</div>
      <div class="row-actions">
        <button class="btn btn-soft btn-xs" onclick="configureBridgePath('${esc(b.id)}')">指定路径/端点</button>
        <button class="btn btn-ghost btn-xs" onclick="toggleBridge('${esc(b.id)}', ${!b.enabled})">${b.enabled ? '停用' : '启用'}</button>
      </div>
    </div>`;
  }).join('');
}

function renderReverseConfigs(c) {
  const entries = [
    ['Codex CLI (~/.codex/config.toml)', c.codexToml],
    ['Claude Code (.mcp.json)', c.claudeMcpJson],
    ['Grok Build (~/.grok/config.toml)', c.grokToml],
    ['DeepSeek Harness (JSON)', c.deepseekHarnessJson],
    ['Antigravity (GEMINI.md Rule)', c.antigravityRule],
  ];
  const box = document.getElementById('reverse-configs-box');
  box.innerHTML = entries
    .map(([label, text], idx) => `<div class="sub-card"><div class="run-node-head"><strong>${esc(label)}</strong><button class="btn btn-soft btn-xs copy-cfg-btn" data-idx="${idx}">复制</button></div><pre class="code-box" style="max-height:170px">${esc(text)}</pre></div>`)
    .join('');
  box.querySelectorAll('.copy-cfg-btn').forEach((btn) => {
    btn.addEventListener('click', () => window.copyText(entries[Number(btn.dataset.idx)][1]));
  });
}

window.copyText = async (txt) => {
  try { await navigator.clipboard.writeText(txt); showToast('已复制到剪贴板'); }
  catch { showToast('复制失败，请手动选中', true); }
};

window.configureBridgePath = (id) => {
  openModal({
    title: `配置桥接路径 · ${id}`,
    bodyHtml: `
      <div class="field"><label>CLI 可执行文件绝对路径</label><input id="m-br-bin" class="input" placeholder="如 C:\\...\\codex.exe" /></div>
      <div class="field"><label>HTTP 端点 (可选，如 dsh web)</label><input id="m-br-http" class="input" placeholder="http://127.0.0.1:3080" /></div>`,
    buttons: [
      { label: '取消', onClick: (c) => c() },
      {
        label: '保存配置', className: 'btn-glow',
        onClick: async (c) => {
          await api(`/api/v1/bridges/${id}`, {
            method: 'PATCH',
            body: { binaryPath: document.getElementById('m-br-bin').value.trim() || null, httpEndpoint: document.getElementById('m-br-http').value.trim() || null, enabled: true },
          });
          c(); showToast(`桥接 ${id} 配置已更新`); await bootstrapData(); await loadBridges();
        },
      },
    ],
  });
};

window.toggleBridge = async (id, enabled) => { await api(`/api/v1/bridges/${id}`, { method: 'PATCH', body: { enabled } }); await loadBridges(); };
window.restoreCheckpoint = async (id) => {
  const res = await api(`/api/v1/checkpoints/${id}/restore`, { method: 'POST', body: {} });
  showToast(`已回滚至 ${res.label}（恢复 ${res.restoredCount} 个文件）`); await loadCurrentSession();
};
window.resolveApproval = async (id, status) => {
  await api(`/api/v1/approvals/${id}`, { method: 'POST', body: { status } });
  showToast(`审批已标记为 ${status}`); await loadCurrentSession();
};

async function loadTrajectory() {
  if (!state.currentSessionId) return;
  const params = new URLSearchParams();
  const s = document.getElementById('traj-search').value.trim();
  const f = document.getElementById('traj-filter').value;
  if (s) params.set('search', s);
  if (f) params.set('eventType', f);
  const res = await api(`/api/v1/sessions/${state.currentSessionId}/trajectory?${params}`);
  const box = document.getElementById('trajectory-list');
  box.innerHTML = res.events.length
    ? res.events.map((e) => {
        const ch = getChanForModel(e.modelId || '');
        return `
        <div class="traj-item">
          <div style="display:flex;gap:10px;align-items:flex-start;">
            <img src="${ch.avatar}" class="mini-av" style="border-color:${ch.color};margin-top:2px" alt="" />
            <div>
              <div class="traj-summary">
                <span class="chip">${esc(e.eventType)}</span>
                ${e.modelId ? `<span class="chip chip-cyan mono">${esc(e.modelId)}</span>` : ''}
                <strong>#${e.id}</strong> ${esc(e.summary)}
              </div>
              <div class="traj-meta">actor=${esc(e.actor)} · ${new Date(e.createdAt).toLocaleTimeString()} · tokens=${e.inputTokens}/${e.outputTokens} (cache ${e.cachedTokens}) · $${Number(e.costUsd || 0).toFixed(5)}</div>
            </div>
          </div>
          <button class="btn btn-soft btn-xs" onclick="forkFromEvent(${e.id})">⑂ 分叉切模型</button>
        </div>`;
      }).join('')
    : '<div class="hint">无匹配轨迹事件。</div>';
}

window.forkFromEvent = (eventId) => {
  openModal({
    title: `从事件 #${eventId} 分叉会话`,
    bodyHtml: `<div class="field"><label>分支会话的新主控模型</label><select id="m-fork-model" class="input">${state.models.map((m) => `<option value="${esc(m.id)}">${esc(m.id)}</option>`).join('')}</select></div>`,
    buttons: [
      { label: '取消', onClick: (c) => c() },
      {
        label: '创建分叉', className: 'btn-glow',
        onClick: async (c) => {
          const res = await api(`/api/v1/sessions/${state.currentSessionId}/fork`, { method: 'POST', body: { eventId, newModelId: document.getElementById('m-fork-model').value } });
          c(); showToast(`已创建分叉 ${res.sessionId}`); state.currentSessionId = res.sessionId; await bootstrapData(); switchView('orchestrator');
        },
      },
    ],
  });
};

function renderModelsView() {
  document.getElementById('providers-grid').innerHTML = state.providers.map((p) => {
    const ch = getChanForModel(p.id);
    return `
    <div class="sub-card">
      <div class="run-node-head">
        <div style="display:flex;align-items:center;gap:9px;">
          <img src="${ch.avatar}" class="mini-av" style="border-color:${ch.color}" alt="${esc(ch.name)}" />
          <strong>${esc(p.name)}</strong>
        </div>
        <span class="badge ${p.effectiveExecution === 'live' ? 'ok' : 'sim'}">${p.effectiveExecution === 'live' ? 'LIVE' : 'SIM'}</span>
      </div>
      <div class="list-row-sub mono">${esc(p.baseUrl)}</div>
      <div class="list-row-sub">${p.keyEncrypted ? '🔒 AES-256 · ' : ''}${p.keyPreview ? esc(p.keyPreview) : '未配置密钥'}</div>
      <div class="row-actions">
        <button class="btn btn-soft btn-xs" onclick="configureProviderKey('${esc(p.id)}')">配置密钥</button>
        <button class="btn btn-soft btn-xs" onclick="testProviderConn('${esc(p.id)}')">⚡ 测速</button>
        <button class="btn btn-ghost btn-xs" onclick="toggleProviderMode('${esc(p.id)}', '${p.mode === 'simulate' ? 'auto' : 'simulate'}')">${p.mode === 'simulate' ? '切auto' : '切sim'}</button>
      </div>
    </div>`;
  }).join('');

  document.getElementById('profiles-table').innerHTML = `<table><thead><tr><th>角色</th><th>说明</th><th>默认模型</th><th>沙盒 / 工作区</th><th>预算</th></tr></thead><tbody>${state.profiles
    .map((prof) => `<tr><td><strong>${esc(prof.name)}</strong><div class="mono list-row-sub">${esc(prof.role)}</div></td><td>${esc(prof.description)}</td><td><select class="select-compact" onchange="updateProfileModel('${esc(prof.id)}', this.value)">${state.models.map((m) => `<option value="${esc(m.id)}" ${m.id === prof.modelId ? 'selected' : ''}>${esc(m.id)}</option>`).join('')}</select></td><td class="mono">${esc(prof.sandboxMode)} / ${esc(prof.workspaceMode)}</td><td>$${prof.budgetUsd}</td></tr>`)
    .join('')}</tbody></table>`;

  document.getElementById('models-table').innerHTML = `<table><thead><tr><th>模型 ID</th><th>AI 娘</th><th>类型/层级</th><th>上下文</th><th>价格 (入/出/缓存 $/M)</th><th>状态</th></tr></thead><tbody>${state.models
    .map((m) => {
      const ch = getChanForModel(m.id);
      return `<tr><td class="mono"><strong>${esc(m.id)}</strong></td><td><div style="display:flex;align-items:center;gap:6px"><img src="${ch.avatar}" style="width:22px;height:22px;border-radius:50%;object-fit:cover"/>${esc(ch.name)}</div></td><td><span class="chip">${esc(m.tier)}</span></td><td>${Math.round(m.contextWindow / 1000)}K</td><td class="mono">${m.isBridge ? '订阅制 $0' : `$${m.inputPricePerM} / $${m.outputPricePerM} / $${m.cacheReadPricePerM}`}</td><td><span class="badge ${m.liveReady ? 'ok' : 'sim'}">${m.liveReady ? (m.isBridge ? 'CLI' : 'LIVE') : 'SIM'}</span></td></tr>`;
    }).join('')}</tbody></table>`;
}

window.configureProviderKey = (id) => {
  openModal({
    title: `配置 API Key · ${id}`,
    bodyHtml: `<p class="hint">密钥将使用本机 AES-256-GCM 主密钥加密存储，永不向前端回传明文。</p><div class="field"><label>API Key</label><input id="m-prov-key" class="input" type="password" placeholder="粘贴 sk-..." /></div>`,
    buttons: [
      { label: '取消', onClick: (c) => c() },
      {
        label: '加密保存', className: 'btn-glow',
        onClick: async (c) => {
          const val = document.getElementById('m-prov-key').value.trim();
          if (!val) return showToast('请输入有效的 API Key', true);
          await api(`/api/v1/providers/${id}`, { method: 'PATCH', body: { apiKey: val, mode: 'auto' } });
          c(); showToast(`${id} API Key 已 AES-256 加密保存`); await bootstrapData(); renderModelsView();
        },
      },
    ],
  });
};
window.testProviderConn = async (id) => { const res = await api(`/api/v1/providers/${id}/test`, { method: 'POST', body: {} }); showToast(res.message, !res.ok); };
window.toggleProviderMode = async (id, mode) => { await api(`/api/v1/providers/${id}`, { method: 'PATCH', body: { mode } }); await bootstrapData(); renderModelsView(); };
window.updateProfileModel = async (profileId, modelId) => { await api(`/api/v1/profiles/${profileId}`, { method: 'PATCH', body: { modelId } }); showToast(`已更新默认模型为 ${modelId}`); await bootstrapData(); renderModelsView(); };

async function loadPlugins() {
  const res = await api('/api/v1/plugins');
  document.getElementById('plugins-grid').innerHTML = res.plugins
    .map((p) => `<div class="sub-card"><div class="run-node-head"><strong>${esc(p.name)}</strong><span class="badge ${p.enabled ? 'ok' : 'warn'}">${p.enabled ? 'ACTIVE' : 'DISABLED'}</span></div><div class="list-row-sub">${esc(p.description)}</div><div class="list-row-sub mono">hooks: ${esc(p.hooks.join(', '))}</div><button class="btn btn-soft btn-xs" onclick="togglePlugin('${esc(p.id)}', ${!p.enabled})">${p.enabled ? '停用' : '启用'}</button></div>`)
    .join('');
}
window.togglePlugin = async (id, enabled) => { await api(`/api/v1/plugins/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled } }); await loadPlugins(); await loadHealth(); };

async function loadMcpAndRules() {
  const [mcpRes, rulesRes] = await Promise.all([api('/api/v1/mcp'), api('/api/v1/rules')]);
  document.getElementById('mcp-list').innerHTML = mcpRes.servers.length
    ? mcpRes.servers.map((s) => `<div class="list-row"><div class="list-row-info"><strong>${esc(s.name)} <span class="chip">${esc(s.transport)}</span> <span class="badge ${s.status === 'connected' ? 'ok' : 'sim'}">${esc(s.status)}</span></strong><span class="list-row-sub mono">${esc(s.endpoint)} · ${s.tools?.length || 0} tools</span></div><div class="row-actions"><button class="btn btn-soft btn-xs" onclick="probeMcp('${esc(s.id)}')">⚡ 探测工具</button><button class="btn btn-danger btn-xs" onclick="deleteMcp('${esc(s.id)}')">删除</button></div></div>`).join('')
    : '<div class="hint">尚未注册 MCP 服务器。</div>';
  document.getElementById('rules-list').innerHTML = rulesRes.rules.length
    ? rulesRes.rules.map((r) => `<div class="list-row"><div class="list-row-info"><strong><span class="chip">${esc(r.sourceType)}</span> ${esc(r.sourcePath)}</strong><span class="list-row-sub">${esc(r.content.slice(0, 140))}...</span></div><button class="btn btn-danger btn-xs" onclick="deleteRule('${esc(r.id)}')">移除</button></div>`).join('')
    : '<div class="hint">暂无已导入规则。</div>';
}
window.probeMcp = async (id) => { const res = await api(`/api/v1/mcp/${encodeURIComponent(id)}/probe`, { method: 'POST', body: {} }); showToast(res.ok ? `探测成功：${res.toolCount} 工具` : `探测失败：${res.error}`, !res.ok); await loadMcpAndRules(); };
window.deleteMcp = async (id) => { await api(`/api/v1/mcp/${encodeURIComponent(id)}`, { method: 'DELETE' }); await loadMcpAndRules(); };
window.deleteRule = async (id) => { await api(`/api/v1/rules/${encodeURIComponent(id)}`, { method: 'DELETE' }); await loadMcpAndRules(); };

async function loadSchedules() {
  const res = await api('/api/v1/schedules');
  document.getElementById('schedules-list').innerHTML = res.schedules.length
    ? res.schedules.map((sc) => `<div class="list-row"><div class="list-row-info"><strong>${esc(sc.name)} <span class="chip mono">${esc(sc.cronExpr)}</span></strong><span class="list-row-sub">${esc(sc.modelId)} · 已执行 ${sc.runCount} 次</span></div><div class="row-actions"><button class="btn btn-soft btn-xs" onclick="runScheduleNow('${esc(sc.id)}')">运行</button><button class="btn btn-danger btn-xs" onclick="deleteSchedule('${esc(sc.id)}')">删除</button></div></div>`).join('')
    : '<div class="hint">暂无后台定时任务。</div>';
}
window.runScheduleNow = async (id) => { await api(`/api/v1/schedules/${id}/run`, { method: 'POST', body: {} }); showToast('定时任务已触发'); await bootstrapData(); await loadSchedules(); };
window.deleteSchedule = async (id) => { await api(`/api/v1/schedules/${id}`, { method: 'DELETE' }); await loadSchedules(); };

async function loadMatrix() {
  const res = await api('/api/v1/matrix');
  document.getElementById('matrix-table').innerHTML = `<table><thead><tr><th>对标平台 / 能力</th><th>已吸收的核心优点</th><th>已规避的典型缺点</th></tr></thead><tbody>${res.matrix
    .map((row) => `<tr><td><strong>${esc(row.platform)}</strong></td><td><ul>${row.strengthsAdopted.map((x) => `<li>✅ ${esc(x)}</li>`).join('')}</ul></td><td><ul>${row.weaknessesAvoided.map((x) => `<li>🛡️ ${esc(x)}</li>`).join('')}</ul></td></tr>`)
    .join('')}</tbody></table>`;
}

// Theme
const savedTheme = localStorage.getItem('omni-theme') || 'dark';
document.documentElement.setAttribute('data-theme', savedTheme);
document.getElementById('btn-theme-toggle').addEventListener('click', () => {
  const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('omni-theme', next);
});

// Shutdown
document.getElementById('btn-shutdown').addEventListener('click', () => {
  openModal({
    title: '退出 OmniAgent 后台服务',
    bodyHtml: '<p>确认优雅停止本地 OmniAgent 服务（关闭 MCP 子进程与 SQLite 连接）？</p>',
    buttons: [
      { label: '取消', onClick: (c) => c() },
      { label: '确认退出', className: 'btn-danger', onClick: async (c) => { c(); await api('/api/v1/system/shutdown', { method: 'POST', body: {} }); showToast('服务正在优雅关闭'); } },
    ],
  });
});

// Command Palette
const CMDK_ACTIONS = [
  { label: '◈ 协同指挥舱', action: () => switchView('orchestrator') },
  { label: '✦ AI 娘档案室', action: () => switchView('squad') },
  { label: '🎭 AI 娘群聊剧场', action: () => switchView('theater') },
  { label: '🧩 工作流画布', action: () => switchView('workflows') },
  { label: '📊 效能与省钱大盘', action: () => switchView('analytics') },
  { label: '📜 实时日志查看器', action: () => switchView('logs') },
  { label: '⇄ 跨订阅制桥接', action: () => switchView('bridges') },
  { label: '≡ 轨迹回放 / 分叉', action: () => switchView('trajectory') },
  { label: '◎ 模型与加密密钥保险箱', action: () => switchView('models') },
  { label: '⬡ 插件微内核', action: () => switchView('plugins') },
  { label: '⌘ MCP 与配置导入', action: () => switchView('mcp') },
  { label: '>_ API 网关与定时任务', action: () => switchView('api') },
  { label: '⊞ 五平台融合矩阵', action: () => switchView('matrix') },
  { label: '◐ 切换深浅主题', action: () => document.getElementById('btn-theme-toggle').click() },
  { label: '+ 新建会话', action: () => document.getElementById('btn-new-session').click() },
];
function openCmdK() { document.getElementById('cmdk-backdrop').classList.remove('hidden'); const inp = document.getElementById('cmdk-input'); inp.value = ''; renderCmdK(''); setTimeout(() => inp.focus(), 20); }
function closeCmdK() { document.getElementById('cmdk-backdrop').classList.add('hidden'); }
function renderCmdK(q) {
  const list = document.getElementById('cmdk-list');
  list.innerHTML = '';
  for (const item of CMDK_ACTIONS.filter((a) => a.label.toLowerCase().includes(q.toLowerCase()))) {
    const div = document.createElement('div');
    div.className = 'cmdk-item';
    div.textContent = item.label;
    div.onclick = () => { closeCmdK(); item.action(); };
    list.appendChild(div);
  }
}
document.getElementById('btn-cmd-k').addEventListener('click', openCmdK);
document.getElementById('cmdk-input').addEventListener('input', (e) => renderCmdK(e.target.value));
document.getElementById('cmdk-backdrop').addEventListener('click', (e) => { if (e.target.id === 'cmdk-backdrop') closeCmdK(); });
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openCmdK(); }
  else if (e.key === 'Escape') { closeCmdK(); closeModal(); }
});

// Controls
document.querySelectorAll('.nav-item').forEach((btn) => btn.addEventListener('click', () => switchView(btn.dataset.view)));
document.getElementById('global-session-select').addEventListener('change', async (e) => { state.currentSessionId = e.target.value; await loadCurrentSession(); });

document.getElementById('btn-new-session').addEventListener('click', () => {
  openModal({
    title: '新建多模型协同会话',
    bodyHtml: `
      <div class="field"><label>会话标题</label><input id="m-sess-title" class="input" value="小队协同任务 ${new Date().toLocaleTimeString()}" /></div>
      <div class="field"><label>工作区目录</label><input id="m-sess-ws" class="input" placeholder="留空使用默认目录" /></div>
      <div class="form-grid">
        <div class="field"><label>预算上限 ($)</label><input id="m-sess-budget" class="input" type="number" step="0.5" value="2.0" /></div>
        <div class="field"><label>沙盒级别</label><select id="m-sess-sandbox" class="input"><option value="workspace-write">workspace-write</option><option value="read-only">read-only</option><option value="full-access">full-access</option></select></div>
      </div>`,
    buttons: [
      { label: '取消', onClick: (c) => c() },
      {
        label: '创建会话', className: 'btn-glow',
        onClick: async (c) => {
          const res = await api('/api/v1/sessions', {
            method: 'POST',
            body: { title: document.getElementById('m-sess-title').value.trim() || '新会话', workspacePath: document.getElementById('m-sess-ws').value.trim() || undefined, budgetUsd: Number(document.getElementById('m-sess-budget').value || 2), sandboxMode: document.getElementById('m-sess-sandbox').value, rootModelId: document.getElementById('run-root-model').value || 'anthropic/claude-opus-4.7' },
          });
          c(); state.currentSessionId = res.session.id; await bootstrapData(); showToast(`已创建会话：${res.session.title}`);
        },
      },
    ],
  });
});

document.getElementById('btn-session-settings').addEventListener('click', () => {
  const s = state.currentSession;
  if (!s) return;
  openModal({
    title: '当前会话设置',
    bodyHtml: `
      <div class="field"><label>标题</label><input id="m-ed-title" class="input" value="${esc(s.title)}" /></div>
      <div class="field"><label>工作区目录</label><input id="m-ed-ws" class="input" value="${esc(s.workspacePath)}" /></div>
      <div class="field"><label>预算上限 ($)</label><input id="m-ed-budget" class="input" type="number" step="0.5" value="${s.budgetUsd}" /></div>`,
    buttons: [
      { label: '删除会话', className: 'btn-danger', onClick: async (c) => { await api(`/api/v1/sessions/${s.id}`, { method: 'DELETE' }); c(); state.currentSessionId = null; await bootstrapData(); showToast('会话已删除'); } },
      { label: '保存更改', className: 'btn-glow', onClick: async (c) => { await api(`/api/v1/sessions/${s.id}`, { method: 'PATCH', body: { title: document.getElementById('m-ed-title').value.trim(), workspacePath: document.getElementById('m-ed-ws').value.trim(), budgetUsd: Number(document.getElementById('m-ed-budget').value || 2) } }); c(); await bootstrapData(); showToast('会话设置已保存'); } },
    ],
  });
});

async function runMainTask() {
  const promptText = document.getElementById('run-prompt').value.trim();
  if (!promptText) return showToast('请先给 AI 娘小队写点任务吧~', true);
  if (!state.currentSessionId) return showToast('请先创建会话', true);
  const btn = document.getElementById('btn-run-task');
  const abortBtn = document.getElementById('btn-abort-task');
  const prog = document.getElementById('run-progress');
  btn.disabled = true; btn.textContent = '出击中…'; abortBtn.classList.remove('hidden'); prog.classList.remove('hidden');
  setMascotQuote('「全员出击！正在按你的编队调度各位 AI 娘协同执行中…」');
  try {
    const res = await api(`/api/v1/sessions/${state.currentSessionId}/run`, {
      method: 'POST',
      body: {
        prompt: promptText,
        workflow: document.getElementById('run-workflow').value,
        rootModelId: document.getElementById('run-root-model').value,
        planFirst: document.getElementById('run-plan-first').checked,
        subagentModels: {
          explorer: document.getElementById('sub-explorer').value,
          coder: document.getElementById('sub-coder').value,
          reviewer: document.getElementById('sub-reviewer').value,
        },
      },
    });
    document.getElementById('run-prompt').value = '';
    setMascotQuote(res.status === 'awaiting_plan' ? '「计划拟好啦，请指挥官审阅批准~」' : '「任务圆满完成！大家都在对话框里汇报好了，快看吧~」');
    showToast(res.status === 'awaiting_plan' ? '已生成 Plan-First 执行计划' : 'AI 娘小队完成协同任务！');
    await bootstrapData();
  } catch (err) {
    setMascotQuote(`「呜，遇到一点小状况：${err.message}，我们调整一下再来！」`);
    showToast(err.message, true);
  } finally {
    btn.disabled = false; btn.textContent = '▶ 全员出击'; abortBtn.classList.add('hidden'); prog.classList.add('hidden');
  }
}

document.getElementById('btn-run-task').addEventListener('click', runMainTask);
document.getElementById('run-prompt').addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') runMainTask(); });
document.getElementById('btn-abort-task').addEventListener('click', async () => { await api(`/api/v1/sessions/${state.currentSessionId}/abort`, { method: 'POST', body: {} }); showToast('已中止任务'); });
document.getElementById('btn-quick-react').addEventListener('click', async () => {
  const res = await api(`/api/v1/sessions/${state.currentSessionId}/react`, { method: 'POST', body: { modelId: document.getElementById('run-root-model').value, prompt: document.getElementById('run-prompt').value.trim() || '请勘探当前工作区目录并给出架构建议。' } });
  showToast(`ReAct 完成，调用 ${res.toolTrace?.length || 0} 次真实工具`); await loadCurrentSession();
});
document.getElementById('btn-quick-call').addEventListener('click', async () => {
  const res = await api(`/api/v1/sessions/${state.currentSessionId}/call-model`, { method: 'POST', body: { callerModelId: document.getElementById('run-root-model').value, targetModelId: document.getElementById('sub-reviewer').value, role: 'consultant', prompt: document.getElementById('run-prompt').value.trim() || '请评审当前架构的安全性与扩展性。' } });
  showToast(`已点对点呼叫 ${getChanForModel(res.modelId).name}`); await loadCurrentSession();
});
document.getElementById('btn-create-ckpt').addEventListener('click', () => {
  openModal({
    title: '创建工作区检查点快照',
    bodyHtml: `<div class="field"><label>检查点标签</label><input id="m-ckpt-label" class="input" value="snap-${Date.now().toString().slice(-4)}" /></div>`,
    buttons: [{ label: '取消', onClick: (c) => c() }, { label: '立即快照', className: 'btn-glow', onClick: async (c) => { const res = await api(`/api/v1/sessions/${state.currentSessionId}/checkpoints`, { method: 'POST', body: { label: document.getElementById('m-ckpt-label').value.trim() } }); c(); showToast(`检查点已创建 (${res.checkpoint.fileCount} files)`); await loadCurrentSession(); } }],
  });
});

document.getElementById('btn-approve-plan').addEventListener('click', async () => { await api(`/api/v1/sessions/${state.currentSessionId}/plan/approve`, { method: 'POST', body: { approved: true, comment: document.getElementById('plan-comment').value } }); showToast('计划已批准并执行完成'); await bootstrapData(); });
document.getElementById('btn-reject-plan').addEventListener('click', async () => { await api(`/api/v1/sessions/${state.currentSessionId}/plan/approve`, { method: 'POST', body: { approved: false, comment: document.getElementById('plan-comment').value } }); showToast('计划已驳回'); await loadCurrentSession(); });
document.getElementById('btn-apply-diff').addEventListener('click', async () => { const res = await api(`/api/v1/sessions/${state.currentSessionId}/diff/apply`, { method: 'POST', body: {} }); showToast(`已应用 ${res.applied.appliedCount} 个文件变更`); await loadCurrentSession(); });
document.getElementById('btn-discard-diff').addEventListener('click', async () => { await api(`/api/v1/sessions/${state.currentSessionId}/diff/discard`, { method: 'POST', body: {} }); showToast('已丢弃隔离分支变更'); await loadCurrentSession(); });

document.getElementById('btn-refresh-bridges').addEventListener('click', loadBridges);
document.getElementById('btn-br-invoke').addEventListener('click', async () => {
  const out = document.getElementById('br-output');
  out.textContent = '正在发起跨订阅协同调用...';
  try {
    const caller = document.getElementById('br-caller').value;
    const target = document.getElementById('br-target').value;
    const res = await api(`/api/v1/bridges/${target}/invoke`, {
      method: 'POST',
      body: { caller, callChain: [caller], targetSubModel: document.getElementById('br-submodel').value.trim() || null, prompt: document.getElementById('br-prompt').value.trim() || '请检查当前项目结构并给出优化建议。', sessionId: state.currentSessionId },
    });
    out.textContent = JSON.stringify(res, null, 2);
    showToast(`桥接调用完成 (${res.mode})`);
  } catch (err) {
    out.textContent = `已拦截/失败: ${err.message}`;
    showToast(err.message, true);
  }
});

document.getElementById('traj-search').addEventListener('input', loadTrajectory);
document.getElementById('traj-filter').addEventListener('change', loadTrajectory);
document.getElementById('btn-export-replay').addEventListener('click', async () => {
  const bundle = await api(`/api/v1/sessions/${state.currentSessionId}/replay`);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
  a.download = `omni-replay-${state.currentSessionId}.json`;
  a.click();
});

document.getElementById('btn-add-provider').addEventListener('click', async () => {
  const id = document.getElementById('prov-id').value.trim();
  const baseUrl = document.getElementById('prov-url').value.trim();
  if (!id || !baseUrl) return showToast('请填写供应商 ID 和 Base URL', true);
  await api('/api/v1/providers', { method: 'POST', body: { id, name: document.getElementById('prov-name').value.trim() || id, kind: 'openai', baseUrl, apiKey: document.getElementById('prov-key').value.trim() || undefined } });
  const cm = document.getElementById('custom-model-name').value.trim();
  if (cm) await api('/api/v1/models', { method: 'POST', body: { providerId: id, modelName: cm, displayName: cm } });
  showToast('供应商/模型保存成功'); await bootstrapData(); renderModelsView();
});

document.getElementById('btn-add-plugin').addEventListener('click', async () => {
  const name = document.getElementById('plug-name').value.trim();
  if (!name) return showToast('请输入插件名称', true);
  await api('/api/v1/plugins', { method: 'POST', body: { name, hooks: [document.getElementById('plug-hook').value], config: { message: document.getElementById('plug-msg').value.trim() } } });
  showToast(`已热挂载插件: ${name}`); await loadPlugins(); await loadHealth();
});

document.getElementById('btn-add-mcp').addEventListener('click', async () => {
  const name = document.getElementById('mcp-name').value.trim();
  const endpoint = document.getElementById('mcp-endpoint').value.trim();
  if (!name || !endpoint) return showToast('请填写 MCP 名称与 Endpoint', true);
  await api('/api/v1/mcp', { method: 'POST', body: { name, transport: document.getElementById('mcp-transport').value, endpoint } });
  showToast(`已注册 MCP: ${name}`); await loadMcpAndRules();
});

document.getElementById('btn-import-dir').addEventListener('click', async () => {
  try {
    const res = await api('/api/v1/import/directory', { method: 'POST', body: { directory: document.getElementById('import-dir').value.trim() } });
    showToast(`导入 ${res.importedRules.length} 条规则，${res.importedMcp.length} 个 MCP`); await loadMcpAndRules();
  } catch (err) { showToast(err.message, true); }
});

document.getElementById('btn-import-raw').addEventListener('click', async () => {
  try {
    await api('/api/v1/import/raw', { method: 'POST', body: { sourceType: document.getElementById('import-type').value, name: document.getElementById('import-name').value.trim() || 'manual-import', content: document.getElementById('import-content').value } });
    showToast('配置已导入并注入 Prefix Cache'); await loadMcpAndRules();
  } catch (err) { showToast(err.message, true); }
});

document.getElementById('btn-pg-send').addEventListener('click', async () => {
  const out = document.getElementById('pg-output');
  out.textContent = '请求中...';
  try {
    const res = await api('/v1/chat/completions', { method: 'POST', body: { model: document.getElementById('pg-model').value, temperature: Number(document.getElementById('pg-temp').value || 0.2), messages: [{ role: 'user', content: document.getElementById('pg-prompt').value || 'Hello OmniAgent!' }] } });
    out.textContent = JSON.stringify(res, null, 2);
  } catch (err) { out.textContent = `Error: ${err.message}`; }
});

document.getElementById('btn-add-sched').addEventListener('click', async () => {
  const name = document.getElementById('sched-name').value.trim();
  const promptText = document.getElementById('sched-prompt').value.trim();
  if (!name || !promptText) return showToast('请填写任务名称和指令', true);
  await api('/api/v1/schedules', { method: 'POST', body: { name, cronExpr: document.getElementById('sched-cron').value.trim(), modelId: document.getElementById('sched-model').value, prompt: promptText } });
  showToast('已创建后台定时任务'); await loadSchedules();
});

function connectSSE() {
  const dot = document.getElementById('sse-dot');
  const label = document.getElementById('sse-status');
  const es = new EventSource('/api/v1/stream');
  es.addEventListener('connected', () => { dot.classList.remove('offline'); dot.classList.add('online'); label.textContent = '小队已连线 (SSE)'; });
  es.addEventListener('trajectory', (ev) => {
    try { const data = JSON.parse(ev.data); if (data.sessionId === state.currentSessionId && state.view === 'trajectory') loadTrajectory(); } catch {}
  });
  es.onerror = () => { dot.classList.remove('online'); dot.classList.add('offline'); label.textContent = '重连中...'; };
}

// --- Art Mode Toggle (Chibi <-> Adult) ---
function applyArtMode(mode) {
  state.artMode = mode === 'adult' ? 'adult' : 'chibi';
  localStorage.setItem('omni-art-mode', state.artMode);
  const btn = document.getElementById('btn-art-mode');
  if (btn) btn.textContent = state.artMode === 'adult' ? '✨ 成年' : '🎀 Q版';
  document.querySelectorAll('#gallery-art-tabs .seg-tab').forEach((t) => t.classList.toggle('active', t.dataset.art === state.artMode));
  // Sync static sidebar & hero images
  const brandImg = document.querySelector('.brand-avatar');
  if (brandImg) brandImg.src = getAvatar(AI_CHANS.kimi);
  const mascotImg = document.querySelector('.mascot-portrait');
  if (mascotImg) mascotImg.src = getAvatar(AI_CHANS.deepseek);
  const stack = document.getElementById('sidebar-avatar-stack');
  if (stack) {
    const order = ['deepseek', 'claude', 'codex', 'gemini', 'grok'];
    stack.querySelectorAll('img').forEach((img, idx) => {
      if (order[idx]) img.src = getAvatar(AI_CHANS[order[idx]]);
    });
  }
  updatePetVisual();
  renderSquadDock();
  if (state.currentSession) renderOrchestratorSession(state.currentSession);
  if (state.view === 'squad') renderSquadGallery();
  if (state.view === 'bridges') renderBridgesGrid(state.bridges);
  if (state.view === 'models') renderModelsView();
}
document.getElementById('btn-art-mode').addEventListener('click', () => applyArtMode(state.artMode === 'chibi' ? 'adult' : 'chibi'));
document.querySelectorAll('#gallery-art-tabs .seg-tab').forEach((t) => {
  t.addEventListener('click', () => applyArtMode(t.dataset.art));
});

// --- Squad Formation Presets ---
document.querySelectorAll('.preset-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const preset = SQUAD_PRESETS[chip.dataset.preset];
    if (!preset) return;
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && state.models.some((m) => m.id === val)) el.value = val;
    };
    setVal('run-root-model', preset.slots.root);
    setVal('sub-explorer', preset.slots.explorer);
    setVal('sub-coder', preset.slots.coder);
    setVal('sub-reviewer', preset.slots.reviewer);
    renderSquadDock();
    setMascotQuote(preset.quote);
    showToast(`已切换阵型：${preset.name}`);
  });
});

// --- Real Workspace File Browser ---
document.getElementById('btn-browse-ws').addEventListener('click', async () => {
  const wsPath = state.currentSession?.workspacePath;
  try {
    const res = await api('/api/v1/tools/execute', {
      method: 'POST',
      body: { sessionId: state.currentSessionId, toolName: 'list_files', args: { dir: '.' }, workspacePath: wsPath },
    });
    const entries = res.result?.entries || [];
    openModal({
      title: `📂 工作区文件 (${wsPath || '.'})`,
      bodyHtml: entries.length
        ? `<div class="list-stack" id="ws-file-list">${entries.map((e) => `<div class="list-row"><span class="mono">${e.type === 'dir' ? '📁' : '📄'} ${esc(e.name)}</span><button class="btn btn-soft btn-xs ws-ref-btn" data-file="${esc(e.name)}">引用 @${esc(e.name)}</button></div>`).join('')}</div>`
        : '<div class="hint">当前目录为空或无法读取。</div>',
      buttons: [{ label: '关闭', className: 'btn-glow', onClick: (c) => c() }],
    });
    document.querySelectorAll('.ws-ref-btn').forEach((btn) => {
      btn.addEventListener('click', () => window.insertFileRef(btn.dataset.file));
    });
  } catch (err) {
    showToast(err.message, true);
  }
});
window.insertFileRef = (name) => {
  const inp = document.getElementById('run-prompt');
  inp.value = `${inp.value ? inp.value + ' ' : ''}@${name} `;
  closeModal();
  inp.focus();
};

// --- Draggable Floating AI-chan Desktop Pet ---
const PET_LIST = ['deepseek', 'claude', 'codex', 'gemini', 'grok', 'kimi', 'qwen', 'glm'];
function updatePetVisual() {
  const chan = AI_CHANS[PET_LIST[state.petChanIndex % PET_LIST.length]];
  const img = document.getElementById('pet-img');
  if (img) {
    img.src = getAvatar(chan);
    img.alt = chan.name;
    img.style.borderColor = chan.color;
  }
}
function showPetBubble(text) {
  const b = document.getElementById('pet-bubble');
  if (!b) return;
  b.textContent = text;
  b.classList.remove('hidden');
  clearTimeout(window._petTimer);
  window._petTimer = setTimeout(() => b.classList.add('hidden'), 4200);
}
document.getElementById('pet-img').addEventListener('click', () => {
  if (window._petDragged) { window._petDragged = false; return; }
  const chan = AI_CHANS[PET_LIST[state.petChanIndex % PET_LIST.length]];
  showPetBubble(`${chan.name}：${chan.quote}`);
});
document.getElementById('pet-switch').addEventListener('click', (e) => {
  e.stopPropagation();
  state.petChanIndex = (state.petChanIndex + 1) % PET_LIST.length;
  updatePetVisual();
  const chan = AI_CHANS[PET_LIST[state.petChanIndex]];
  showPetBubble(`换 ${chan.name} 来陪班啦！${chan.quote}`);
});
document.getElementById('pet-hide').addEventListener('click', (e) => {
  e.stopPropagation();
  document.getElementById('floating-pet').classList.add('hidden');
  document.getElementById('pet-restore').classList.remove('hidden');
});
document.getElementById('pet-restore').addEventListener('click', () => {
  document.getElementById('floating-pet').classList.remove('hidden');
  document.getElementById('pet-restore').classList.add('hidden');
});
// Smooth pointer drag
(() => {
  const pet = document.getElementById('floating-pet');
  let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
  pet.addEventListener('pointerdown', (e) => {
    if (e.target.tagName === 'BUTTON') return;
    dragging = true; window._petDragged = false;
    const rect = pet.getBoundingClientRect();
    sx = e.clientX; sy = e.clientY;
    ox = rect.left; oy = rect.top;
    pet.setPointerCapture(e.pointerId);
  });
  pet.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;
    if (Math.abs(dx) + Math.abs(dy) > 4) window._petDragged = true;
    pet.style.left = `${Math.max(8, Math.min(window.innerWidth - 80, ox + dx))}px`;
    pet.style.top = `${Math.max(8, Math.min(window.innerHeight - 90, oy + dy))}px`;
    pet.style.right = 'auto'; pet.style.bottom = 'auto';
  });
  pet.addEventListener('pointerup', () => { dragging = false; });
})();

// ============================================================================
// v4.0: Native Web Speech TTS + Group Chat Theater + Streaming Multi-Turn Chat
//       + Real SQLite Analytics Dashboard + Platform Backup Export/Import
// ============================================================================
const TTS_PROFILES = {
  deepseek: { rate: 1.05, pitch: 1.08 },
  claude: { rate: 0.96, pitch: 1.0 },
  codex: { rate: 1.08, pitch: 0.95 },
  gemini: { rate: 1.15, pitch: 1.2 },
  grok: { rate: 1.1, pitch: 1.05 },
  kimi: { rate: 0.98, pitch: 1.04 },
  qwen: { rate: 1.0, pitch: 1.06 },
  glm: { rate: 1.04, pitch: 1.02 },
};

window.speakChan = (chanId, rawText) => {
  if (!('speechSynthesis' in window)) return showToast('当前浏览器不支持语音朗读', true);
  window.speechSynthesis.cancel();
  const clean = String(rawText || '').replace(/[`#*>\[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 260);
  if (!clean) return;
  const utter = new SpeechSynthesisUtterance(clean);
  utter.lang = 'zh-CN';
  const prof = TTS_PROFILES[chanId] || { rate: 1.0, pitch: 1.0 };
  utter.rate = prof.rate;
  utter.pitch = prof.pitch;
  window.speechSynthesis.speak(utter);
};

// --- Group Chat Theater ---
function initTheaterCast() {
  const box = document.getElementById('theater-cast');
  if (!box || box.dataset.ready) return;
  box.dataset.ready = '1';
  const defaultOn = new Set(['deepseek', 'claude', 'codex', 'grok']);
  box.innerHTML = Object.values(AI_CHANS).map((c) => `
    <label class="cast-chip">
      <input type="checkbox" value="${c.id}" ${defaultOn.has(c.id) ? 'checked' : ''} />
      <img src="${getAvatar(c)}" alt="${esc(c.name)}" />
      <span>${esc(c.name)}</span>
    </label>
  `).join('');
}

document.getElementById('btn-theater-start').addEventListener('click', async () => {
  if (!state.currentSessionId) return showToast('请先创建会话', true);
  const pickedIds = Array.from(document.querySelectorAll('#theater-cast input:checked')).map((i) => i.value);
  if (pickedIds.length < 2) return showToast('请至少勾选 2 位 AI 娘参演', true);
  const topic = document.getElementById('theater-topic').value.trim();
  if (!topic) return showToast('请输入讨论话题', true);

  const cast = pickedIds.slice(0, 5).map((id) => {
    const c = AI_CHANS[id];
    return { name: c.name, modelId: c.defaultModel, persona: c.desc };
  });
  const btn = document.getElementById('btn-theater-start');
  const statusEl = document.getElementById('theater-status');
  const outBox = document.getElementById('theater-transcript');
  btn.disabled = true;
  statusEl.textContent = 'AI 娘正在圆桌激烈交锋中…';
  outBox.innerHTML = '<div class="run-progress"><span></span></div>';

  try {
    const res = await api(`/api/v1/sessions/${state.currentSessionId}/theater`, {
      method: 'POST',
      body: {
        topic,
        cast,
        rounds: Number(document.getElementById('theater-rounds').value || 2),
        judgeModelId: document.getElementById('theater-judge').value || 'google/gemini-pro',
      },
    });
    const rows = res.transcript.map((t, idx) => {
      const ch = getChanForModel(t.modelId);
      return `
        <div class="chat-msg">
          <img src="${getAvatar(ch)}" class="chat-av" style="--msg-color:${ch.color}" alt="${esc(ch.name)}" />
          <div class="chat-bubble" style="--msg-color:${ch.color}">
            <div class="chat-head">
              <div><span class="chat-author">R${t.round} · ${esc(t.speaker)}</span> <span class="chip chip-cyan mono">${esc(t.modelId)}</span></div>
              <div class="row-actions">
                <button class="tts-btn" data-chan="${ch.id}" data-tts-idx="${idx}" title="朗读此发言">🔊</button>
                <span class="chat-meta">${t.durationMs || 0}ms · $${Number(t.costUsd || 0).toFixed(5)}</span>
              </div>
            </div>
            <div class="md-body">${renderMarkdown(t.content)}</div>
          </div>
        </div>`;
    });
    const jCh = getChanForModel(res.verdict.modelId);
    rows.push(`
      <div class="chat-msg">
        <img src="${getAvatar(jCh)}" class="chat-av" style="--msg-color:${jCh.color}" alt="${esc(jCh.name)}" />
        <div class="chat-bubble" style="--msg-color:${jCh.color};border-left-width:4px;">
          <div class="chat-head">
            <div><span class="chat-author">⚖️ 最终裁决 · ${esc(jCh.name)}</span> <span class="chip chip-ok mono">${esc(res.verdict.modelId)}</span></div>
            <span class="chat-meta">总成本 $${Number(res.totalCostUsd || 0).toFixed(5)}</span>
          </div>
          <div class="md-body">${renderMarkdown(res.verdict.content)}</div>
        </div>
      </div>`);
    outBox.innerHTML = rows.join('');
    outBox.querySelectorAll('.tts-btn').forEach((b) => {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        window.speakChan(b.dataset.chan, res.transcript[Number(b.dataset.ttsIdx)]?.content || '');
      });
    });
    statusEl.textContent = `演出完毕，纪要已存至产出报告 (${res.artifactId})`;
    showToast('AI 娘群聊剧场已完结，剧本已保存！');
    await loadCurrentSession();
  } catch (err) {
    statusEl.textContent = '';
    outBox.innerHTML = `<div class="hint">${esc(err.message)}</div>`;
    showToast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

// --- Persistent SSE Streaming Multi-Turn Chat ---
async function loadMultiTurnChat() {
  if (!state.currentSessionId) return;
  const res = await api(`/api/v1/sessions/${state.currentSessionId}/messages`);
  const box = document.getElementById('mt-messages');
  if (!res.messages.length) {
    box.innerHTML = '<div class="hint">在这里选择任意 AI 娘或订阅制 CLI 模型，进行有记忆的流式多轮直聊。</div>';
    return;
  }
  box.innerHTML = res.messages.map((m) => renderMtBubble(m.role, m.modelId, m.content, m.meta)).join('');
  box.scrollTop = box.scrollHeight;
}

function renderMtBubble(role, modelId, content, meta = {}) {
  if (role === 'user') {
    return `<div class="chat-msg" style="justify-content:flex-end"><div class="chat-bubble" style="max-width:82%;border-left:1px solid var(--border);border-right:3px solid var(--accent);border-radius:14px 4px 14px 14px"><div class="chat-head"><span class="chat-author">你</span><span class="chat-meta">user</span></div><div>${esc(content)}</div></div></div>`;
  }
  const ch = getChanForModel(modelId || '');
  return `<div class="chat-msg"><img src="${getAvatar(ch)}" class="chat-av" style="--msg-color:${ch.color}" alt="${esc(ch.name)}" /><div class="chat-bubble" style="--msg-color:${ch.color}"><div class="chat-head"><div><span class="chat-author">${esc(ch.name)}</span> <span class="chip chip-cyan mono">${esc(modelId || '')}</span></div><span class="chat-meta">${meta.cacheHitRate !== undefined ? `cache ${meta.cacheHitRate}% · ` : ''}${meta.costUsd !== undefined ? `$${Number(meta.costUsd).toFixed(5)}` : ''}</span></div><div class="md-body">${renderMarkdown(content)}</div></div></div>`;
}

async function sendMultiTurnMessage() {
  const inp = document.getElementById('mt-input');
  const text = inp.value.trim();
  if (!text || !state.currentSessionId) return;
  const modelId = document.getElementById('mt-model').value || state.currentSession?.rootModelId;
  const box = document.getElementById('mt-messages');
  if (box.querySelector('.hint')) box.innerHTML = '';
  inp.value = '';
  box.insertAdjacentHTML('beforeend', renderMtBubble('user', null, text));
  const ch = getChanForModel(modelId);
  const streamId = `mt-stream-${Date.now()}`;
  box.insertAdjacentHTML('beforeend', `<div class="chat-msg"><img src="${getAvatar(ch)}" class="chat-av" style="--msg-color:${ch.color}" alt="" /><div class="chat-bubble" style="--msg-color:${ch.color}"><div class="chat-head"><span class="chat-author">${esc(ch.name)}</span><span class="chip chip-cyan mono">${esc(modelId)}</span></div><div id="${streamId}" class="md-body">思考中…</div></div></div>`);
  box.scrollTop = box.scrollHeight;

  let acc = '';
  try {
    const resp = await fetch(`/api/v1/sessions/${state.currentSessionId}/chat-stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId, content: text }),
    });
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop() || '';
      for (const block of parts) {
        const lines = block.split('\n');
        const evLine = lines.find((l) => l.startsWith('event: '));
        const dataLine = lines.find((l) => l.startsWith('data: '));
        if (!evLine || !dataLine) continue;
        const ev = evLine.slice(7).trim();
        const data = JSON.parse(dataLine.slice(6));
        if (ev === 'delta') {
          acc += data.text || '';
          const target = document.getElementById(streamId);
          if (target) target.innerHTML = renderMarkdown(acc);
          box.scrollTop = box.scrollHeight;
        }
      }
    }
    if (document.getElementById('tts-auto')?.checked && acc) {
      window.speakChan(ch.id, acc);
    }
  } catch (err) {
    const target = document.getElementById(streamId);
    if (target) target.textContent = `错误：${err.message}`;
  }
}

document.getElementById('btn-mt-send').addEventListener('click', sendMultiTurnMessage);
document.getElementById('mt-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMultiTurnMessage(); });
document.getElementById('btn-mt-clear').addEventListener('click', async () => {
  await api(`/api/v1/sessions/${state.currentSessionId}/messages`, { method: 'DELETE' });
  await loadMultiTurnChat();
  showToast('已清空本会话多轮直聊历史');
});

// --- Real SQLite Analytics Dashboard ---
async function loadAnalytics() {
  const data = await api('/api/v1/analytics');
  const t = data.totals;
  document.getElementById('analytics-kpis').innerHTML = `
    <div class="kpi-card-big highlight"><span>相比全用旗舰模型预计省下</span><strong>$${t.estimatedSavedUsd.toFixed(4)} (${t.savingsPct}%)</strong></div>
    <div class="kpi-card-big"><span>累计实际支出</span><strong>$${t.spentUsd.toFixed(4)}</strong></div>
    <div class="kpi-card-big"><span>平均前缀缓存命中率</span><strong class="accent-cyan">${t.cacheHitRate}%</strong></div>
    <div class="kpi-card-big"><span>总调用 / 轨迹事件</span><strong>${t.runs} / ${t.trajectoryEvents}</strong></div>
  `;

  const chartBox = document.getElementById('analytics-chart');
  if (!data.byModel.length) {
    chartBox.innerHTML = '<div class="hint" style="margin:0">暂无调用数据。</div>';
  } else {
    const top = data.byModel.slice(0, 8);
    const maxCalls = Math.max(...top.map((m) => m.calls), 1);
    const barW = 58, gap = 24, padL = 36, chartH = 150, svgW = Math.max(460, padL * 2 + top.length * (barW + gap));
    const bars = top.map((m, i) => {
      const ch = getChanForModel(m.modelId);
      const h = Math.max(8, Math.round((m.calls / maxCalls) * chartH));
      const x = padL + i * (barW + gap);
      const y = 24 + (chartH - h);
      return `<rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="8" fill="${ch.color}" opacity="0.88"/><text x="${x + barW / 2}" y="${y - 6}" fill="var(--text)" font-size="11" font-weight="700" text-anchor="middle">${m.calls}</text><text x="${x + barW / 2}" y="${24 + chartH + 18}" fill="var(--muted)" font-size="10" text-anchor="middle">${esc(ch.name.slice(0, 4))}</text>`;
    }).join('');
    chartBox.innerHTML = `<svg width="100%" height="210" viewBox="0 0 ${svgW} 210" xmlns="http://www.w3.org/2000/svg">${bars}</svg>`;
  }

  document.getElementById('analytics-roles').innerHTML = `<table><thead><tr><th>角色</th><th>调用次数</th><th>花费</th><th>平均耗时</th></tr></thead><tbody>${data.byRole.map((r) => `<tr><td class="mono"><strong>${esc(r.role)}</strong></td><td>${r.calls}</td><td class="mono">$${r.costUsd.toFixed(5)}</td><td class="mono">${r.avgDurationMs}ms</td></tr>`).join('')}</tbody></table>`;
  document.getElementById('analytics-models').innerHTML = `<table><thead><tr><th>模型 ID</th><th>AI 娘</th><th>调用</th><th>入/出/缓存 Token</th><th>命中率</th><th>花费</th><th>均耗时</th></tr></thead><tbody>${data.byModel.map((m) => {
    const ch = getChanForModel(m.modelId);
    return `<tr><td class="mono"><strong>${esc(m.modelId)}</strong></td><td>${esc(ch.name)}</td><td>${m.calls}</td><td class="mono">${m.inputTokens} / ${m.outputTokens} / ${m.cachedTokens}</td><td>${m.cacheHitRate}%</td><td class="mono">$${m.costUsd.toFixed(5)}</td><td class="mono">${m.avgDurationMs}ms</td></tr>`;
  }).join('')}</tbody></table>`;
}
document.getElementById('btn-refresh-analytics').addEventListener('click', loadAnalytics);

// --- Platform Backup Export / Import ---
document.getElementById('btn-export-backup').addEventListener('click', async () => {
  const bundle = await api('/api/v1/system/export');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' }));
  a.download = `omniagent-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  showToast('配置备份已导出（不含明文 API Key）');
});
document.getElementById('btn-import-backup').addEventListener('click', () => {
  openModal({
    title: '从备份 JSON 恢复平台配置',
    bodyHtml: `<textarea id="m-backup-json" class="input" rows="8" placeholder="粘贴此前导出的 omniagent-backup-*.json 内容…"></textarea>`,
    buttons: [
      { label: '取消', onClick: (c) => c() },
      {
        label: '立即恢复', className: 'btn-glow',
        onClick: async (c) => {
          try {
            const parsed = JSON.parse(document.getElementById('m-backup-json').value);
            const res = await api('/api/v1/system/import', { method: 'POST', body: parsed });
            c();
            showToast(`恢复完成：${JSON.stringify(res.restored)}`);
            await bootstrapData();
          } catch (err) {
            showToast(err.message, true);
          }
        },
      },
    ],
  });
});

// ============================================================================
// v4.5: Visual Workflow Builder + API Token Auth Panel + Live SSE Log Viewer
// ============================================================================
const wfState = { list: [], active: null, selectedNodeId: null };

async function loadWorkflows() {
  const res = await api('/api/v1/workflows');
  wfState.list = res.workflows || [];
  if (!wfState.active && wfState.list.length) wfState.active = JSON.parse(JSON.stringify(wfState.list[0]));
  renderWorkflowList();
  renderWorkflowCanvas();
  renderWorkflowInspector();
}

function renderWorkflowList() {
  const box = document.getElementById('wf-list');
  box.innerHTML = wfState.list.map((wf) => `
    <div class="list-row" style="cursor:pointer;border-color:${wfState.active?.id === wf.id ? 'var(--border-bright)' : 'var(--border)'}" data-wf-id="${esc(wf.id)}">
      <div class="list-row-info">
        <strong>${esc(wf.name)}</strong>
        <span class="list-row-sub">${wf.nodes.length} 节点</span>
      </div>
      <button class="btn btn-danger btn-xs wf-del-btn" data-del-id="${esc(wf.id)}">删</button>
    </div>
  `).join('');
  box.querySelectorAll('[data-wf-id]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.wf-del-btn')) return;
      const found = wfState.list.find((w) => w.id === row.dataset.wfId);
      if (found) {
        wfState.active = JSON.parse(JSON.stringify(found));
        wfState.selectedNodeId = found.nodes[0]?.id || null;
        renderWorkflowList(); renderWorkflowCanvas(); renderWorkflowInspector();
      }
    });
  });
  box.querySelectorAll('.wf-del-btn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await api(`/api/v1/workflows/${btn.dataset.delId}`, { method: 'DELETE' });
      if (wfState.active?.id === btn.dataset.delId) wfState.active = null;
      await loadWorkflows();
      showToast('工作流已删除');
    });
  });
}

function rebuildSequentialEdges(wf) {
  wf.edges = [];
  for (let i = 0; i < wf.nodes.length - 1; i++) {
    wf.edges.push({ from: wf.nodes[i].id, to: wf.nodes[i + 1].id });
  }
}

function renderWorkflowCanvas() {
  const wf = wfState.active;
  document.getElementById('wf-name').value = wf?.name || '';
  const canvas = document.getElementById('wf-canvas');
  if (!wf || !wf.nodes.length) {
    canvas.innerHTML = '<div class="hint">点击「+ 添加节点」构建你的多模型协同流水线。</div>';
    return;
  }
  canvas.innerHTML = wf.nodes.map((n, idx) => {
    const ch = getChanForModel(n.modelId || '');
    const arrow = idx < wf.nodes.length - 1 ? '<div class="wf-arrow">↓</div>' : '';
    return `
      <div class="wf-node-card ${wfState.selectedNodeId === n.id ? 'selected' : ''}" style="--wf-color:${ch.color}" data-node-id="${esc(n.id)}">
        <img src="${getAvatar(ch)}" class="wf-node-av" alt="" />
        <div class="wf-node-meta">
          <div><strong>#${idx + 1} ${esc(n.label)}</strong> <span class="chip">${esc(n.type || 'agent')}</span></div>
          <div class="list-row-sub mono">${esc(n.modelId || '')} · ${esc(n.sandboxMode || 'workspace-write')}</div>
        </div>
        <div class="wf-node-actions">
          <button class="btn btn-ghost btn-xs wf-mv-up" data-idx="${idx}" title="上移">↑</button>
          <button class="btn btn-ghost btn-xs wf-mv-dn" data-idx="${idx}" title="下移">↓</button>
          <button class="btn btn-danger btn-xs wf-rm-node" data-idx="${idx}" title="删除节点">×</button>
        </div>
      </div>${arrow}`;
  }).join('');

  canvas.querySelectorAll('.wf-node-card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      wfState.selectedNodeId = card.dataset.nodeId;
      renderWorkflowCanvas(); renderWorkflowInspector();
    });
  });
  canvas.querySelectorAll('.wf-mv-up').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.idx);
    if (i > 0) { [wf.nodes[i - 1], wf.nodes[i]] = [wf.nodes[i], wf.nodes[i - 1]]; rebuildSequentialEdges(wf); renderWorkflowCanvas(); }
  }));
  canvas.querySelectorAll('.wf-mv-dn').forEach((b) => b.addEventListener('click', () => {
    const i = Number(b.dataset.idx);
    if (i < wf.nodes.length - 1) { [wf.nodes[i + 1], wf.nodes[i]] = [wf.nodes[i], wf.nodes[i + 1]]; rebuildSequentialEdges(wf); renderWorkflowCanvas(); }
  }));
  canvas.querySelectorAll('.wf-rm-node').forEach((b) => b.addEventListener('click', () => {
    wf.nodes.splice(Number(b.dataset.idx), 1); rebuildSequentialEdges(wf); renderWorkflowCanvas(); renderWorkflowInspector();
  }));
}

function renderWorkflowInspector() {
  const box = document.getElementById('wf-inspector');
  const node = wfState.active?.nodes?.find((n) => n.id === wfState.selectedNodeId);
  if (!node) {
    box.innerHTML = '<div class="hint">点击画布中任意节点以编辑属性。</div>';
    return;
  }
  const modelOpts = state.models.map((m) => `<option value="${esc(m.id)}" ${m.id === node.modelId ? 'selected' : ''}>${esc(m.id)}</option>`).join('');
  box.innerHTML = `
    <div class="field"><label>节点名称</label><input id="wfi-label" class="input" value="${esc(node.label)}" /></div>
    <div class="field"><label>节点类型</label><select id="wfi-type" class="input"><option value="agent" ${node.type === 'agent' ? 'selected' : ''}>agent (API 模型)</option><option value="bridge" ${node.type === 'bridge' ? 'selected' : ''}>bridge (订阅制 CLI)</option><option value="judge" ${node.type === 'judge' ? 'selected' : ''}>judge (裁决汇总)</option></select></div>
    <div class="field"><label>绑定模型 / 桥接节点</label><select id="wfi-model" class="input">${modelOpts}</select></div>
    <div class="field"><label>沙盒级别</label><select id="wfi-sandbox" class="input"><option value="read-only" ${node.sandboxMode === 'read-only' ? 'selected' : ''}>read-only</option><option value="workspace-write" ${node.sandboxMode !== 'read-only' && node.sandboxMode !== 'full-access' ? 'selected' : ''}>workspace-write</option><option value="full-access" ${node.sandboxMode === 'full-access' ? 'selected' : ''}>full-access</option></select></div>
    <div class="field"><label>提示词模板 (支持 {{input}} 和 {{prev}})</label><textarea id="wfi-prompt" class="input" rows="5">${esc(node.promptTemplate || '')}</textarea></div>
  `;
  const bind = (id, key) => document.getElementById(id).addEventListener('input', (e) => { node[key] = e.target.value; renderWorkflowCanvas(); });
  bind('wfi-label', 'label');
  bind('wfi-type', 'type');
  bind('wfi-model', 'modelId');
  bind('wfi-sandbox', 'sandboxMode');
  bind('wfi-prompt', 'promptTemplate');
}

document.getElementById('btn-wf-new').addEventListener('click', () => {
  wfState.active = {
    id: null,
    name: `自定义流水线 ${new Date().toLocaleTimeString()}`,
    description: '',
    nodes: [{ id: `n_${Date.now()}`, label: '步骤 1', type: 'agent', modelId: 'deepseek/deepseek-v4', role: 'coder', sandboxMode: 'workspace-write', promptTemplate: '请完成：{{input}}' }],
    edges: [],
  };
  wfState.selectedNodeId = wfState.active.nodes[0].id;
  renderWorkflowCanvas(); renderWorkflowInspector();
});
document.getElementById('btn-wf-add-node').addEventListener('click', () => {
  if (!wfState.active) return;
  const n = { id: `n_${Date.now().toString().slice(-5)}`, label: `节点 ${wfState.active.nodes.length + 1}`, type: 'agent', modelId: 'openai/codex-gpt-5', role: 'reviewer', sandboxMode: 'read-only', promptTemplate: '请审查上一步输出：\n{{prev}}' };
  wfState.active.nodes.push(n);
  rebuildSequentialEdges(wfState.active);
  wfState.selectedNodeId = n.id;
  renderWorkflowCanvas(); renderWorkflowInspector();
});
document.getElementById('btn-wf-save').addEventListener('click', async () => {
  if (!wfState.active) return;
  wfState.active.name = document.getElementById('wf-name').value.trim() || '未命名工作流';
  rebuildSequentialEdges(wfState.active);
  const res = await api('/api/v1/workflows', { method: 'POST', body: wfState.active });
  wfState.active = res.workflow;
  await loadWorkflows();
  showToast(`已保存工作流「${res.workflow.name}」`);
});
document.getElementById('btn-wf-run').addEventListener('click', async () => {
  if (!wfState.active) return;
  if (!wfState.active.id) {
    const saved = await api('/api/v1/workflows', { method: 'POST', body: { ...wfState.active, name: document.getElementById('wf-name').value.trim() || wfState.active.name } });
    wfState.active = saved.workflow;
  }
  const out = document.getElementById('wf-run-output');
  out.innerHTML = '<div class="run-progress"><span></span></div>';
  try {
    const res = await api(`/api/v1/workflows/${wfState.active.id}/run`, {
      method: 'POST',
      body: { sessionId: state.currentSessionId, input: document.getElementById('wf-run-input').value.trim() || '设计并审查一个高可用缓存层' },
    });
    out.innerHTML = res.steps.map((s, i) => {
      const ch = getChanForModel(s.modelId);
      return `<div class="chat-msg"><img src="${getAvatar(ch)}" class="chat-av" style="--msg-color:${ch.color}" alt="" /><div class="chat-bubble" style="--msg-color:${ch.color}"><div class="chat-head"><div><span class="chat-author">#${i + 1} ${esc(s.label)} (${esc(ch.name)})</span> <span class="chip chip-cyan mono">${esc(s.modelId)}</span></div><span class="chat-meta">${s.durationMs}ms · $${Number(s.costUsd || 0).toFixed(5)}</span></div><div class="md-body">${renderMarkdown(s.content)}</div></div></div>`;
    }).join('');
    showToast(`工作流「${res.workflowName}」执行完毕`);
  } catch (err) {
    out.innerHTML = `<div class="hint">${esc(err.message)}</div>`;
    showToast(err.message, true);
  }
});

// --- API Token Management ---
async function loadTokens() {
  const res = await api('/api/v1/tokens');
  document.getElementById('tok-enforce').checked = Boolean(res.enforced);
  const box = document.getElementById('tokens-list');
  box.innerHTML = res.tokens.length
    ? res.tokens.map((t) => `
      <div class="list-row">
        <div class="list-row-info">
          <strong>${esc(t.name)} <span class="chip mono">${esc(t.prefix)}</span> <span class="badge ${t.enabled ? 'ok' : 'warn'}">${t.enabled ? 'ACTIVE' : 'REVOKED'}</span></strong>
          <span class="list-row-sub">权限: ${esc(t.scopes.join(', '))} · 限流: ${t.rpmLimit} RPM · 已调用 ${t.usageCount} 次</span>
        </div>
        <div class="row-actions">
          <button class="btn btn-soft btn-xs tok-toggle" data-id="${esc(t.id)}" data-next="${!t.enabled}">${t.enabled ? '吊销' : '恢复'}</button>
          <button class="btn btn-danger btn-xs tok-del" data-id="${esc(t.id)}">删除</button>
        </div>
      </div>`).join('')
    : '<div class="hint">尚未签发平台 API Token（本机桌面直连无需 Token）。</div>';
  box.querySelectorAll('.tok-toggle').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/v1/tokens/${b.dataset.id}`, { method: 'PATCH', body: { enabled: b.dataset.next === 'true' } });
    await loadTokens();
  }));
  box.querySelectorAll('.tok-del').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/v1/tokens/${b.dataset.id}`, { method: 'DELETE' });
    await loadTokens();
  }));
}
document.getElementById('tok-enforce').addEventListener('change', async (e) => {
  await api('/api/v1/tokens/policy', { method: 'PATCH', body: { enforced: e.target.checked } });
  showToast(e.target.checked ? '已启用外部 API Token 强制鉴权' : '已关闭强制鉴权');
});
document.getElementById('btn-tok-create').addEventListener('click', async () => {
  const name = document.getElementById('tok-name').value.trim();
  if (!name) return showToast('请输入 Token 名称', true);
  const scopes = Array.from(document.querySelectorAll('.tok-scope:checked')).map((c) => c.value);
  const res = await api('/api/v1/tokens', { method: 'POST', body: { name, scopes, rpmLimit: Number(document.getElementById('tok-rpm').value || 60) } });
  document.getElementById('tok-name').value = '';
  openModal({
    title: '🔑 Token 已签发（仅展示这一次）',
    bodyHtml: `<p class="hint">请立即复制保存，数据库仅保存 SHA-256 哈希，关闭后将无法再查看明文。</p><pre class="code-box">${esc(res.token)}</pre>`,
    buttons: [
      { label: '复制 Token', className: 'btn-soft', onClick: () => window.copyText(res.token) },
      { label: '我已保存', className: 'btn-glow', onClick: (c) => c() },
    ],
  });
  await loadTokens();
});

// --- Webhook Notifications Management ---
async function loadWebhooks() {
  const res = await api('/api/v1/webhooks');
  const box = document.getElementById('webhooks-list');
  if (!box) return;
  box.innerHTML = res.webhooks.length
    ? res.webhooks.map((w) => `
      <div class="list-row">
        <div class="list-row-info">
          <strong>${esc(w.name)} <span class="chip">${esc(w.format)}</span> <span class="badge ${w.enabled ? 'ok' : 'warn'}">${w.enabled ? 'ON' : 'OFF'}</span></strong>
          <span class="list-row-sub mono">${esc(w.url)} · 已发送 ${w.sentCount || 0} 次</span>
        </div>
        <div class="row-actions">
          <button class="btn btn-soft btn-xs wh-toggle" data-id="${esc(w.id)}" data-next="${!w.enabled}">${w.enabled ? '停用' : '启用'}</button>
          <button class="btn btn-danger btn-xs wh-del" data-id="${esc(w.id)}">删除</button>
        </div>
      </div>`).join('')
    : '<div class="hint">尚未配置 Webhook 通知。</div>';
  box.querySelectorAll('.wh-toggle').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/v1/webhooks/${b.dataset.id}`, { method: 'PATCH', body: { enabled: b.dataset.next === 'true' } });
    await loadWebhooks();
  }));
  box.querySelectorAll('.wh-del').forEach((b) => b.addEventListener('click', async () => {
    await api(`/api/v1/webhooks/${b.dataset.id}`, { method: 'DELETE' });
    await loadWebhooks();
  }));
}
document.getElementById('btn-wh-add').addEventListener('click', async () => {
  const name = document.getElementById('wh-name').value.trim();
  const url = document.getElementById('wh-url').value.trim();
  if (!url) return showToast('请填写 Webhook URL', true);
  try {
    await api('/api/v1/webhooks', {
      method: 'POST',
      body: { name: name || 'Webhook', url, format: document.getElementById('wh-format').value, events: ['*'] },
    });
    document.getElementById('wh-name').value = '';
    document.getElementById('wh-url').value = '';
    showToast('Webhook 已添加');
    await loadWebhooks();
  } catch (err) {
    showToast(err.message, true);
  }
});

// --- Live SSE Log Viewer ---
let logEntries = [];
let logPaused = false;
let logEventSource = null;

async function loadLogs() {
  const res = await api('/api/v1/logs?limit=200');
  logEntries = res.logs || [];
  renderLogTerminal();
  if (!logEventSource) {
    logEventSource = new EventSource('/api/v1/logs/stream');
    logEventSource.addEventListener('log', (ev) => {
      try {
        const entry = JSON.parse(ev.data);
        logEntries.push(entry);
        if (logEntries.length > 500) logEntries.shift();
        if (!logPaused && state.view === 'logs') renderLogTerminal();
      } catch {}
    });
  }
}

function renderLogTerminal() {
  const lvl = document.getElementById('log-level').value;
  const q = document.getElementById('log-search').value.trim().toLowerCase();
  const filtered = logEntries.filter((e) => {
    if (lvl !== 'all' && e.level !== lvl) return false;
    if (q && !`${e.component} ${e.message} ${JSON.stringify(e.meta)}`.toLowerCase().includes(q)) return false;
    return true;
  });
  const term = document.getElementById('log-terminal');
  term.innerHTML = filtered.map((e) => `<div class="log-line"><span class="log-ts">${e.ts.slice(11, 19)}</span><span class="log-lvl ${esc(e.level)}">${esc(e.level.toUpperCase())}</span><span class="log-comp">[${esc(e.component)}]</span><span>${esc(e.message)}</span></div>`).join('');
  term.scrollTop = term.scrollHeight;
}
document.getElementById('log-level').addEventListener('change', renderLogTerminal);
document.getElementById('log-search').addEventListener('input', renderLogTerminal);
document.getElementById('btn-log-pause').addEventListener('click', (e) => {
  logPaused = !logPaused;
  e.target.textContent = logPaused ? '▶ 继续' : '⏸ 暂停';
});
document.getElementById('btn-log-export').addEventListener('click', async () => {
  const text = await fetch('/api/v1/logs/export').then((r) => r.text());
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.download = `omniagent-runtime-${new Date().toISOString().slice(0, 10)}.log`;
  a.click();
});
document.getElementById('btn-log-clear').addEventListener('click', async () => {
  await api('/api/v1/logs', { method: 'DELETE' });
  logEntries = [];
  renderLogTerminal();
});

bootstrapData().then(() => { applyArtMode(state.artMode); connectSSE(); });
