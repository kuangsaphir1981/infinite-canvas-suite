const state = {
  styles: [],
  selected: null,
  uploadedPath: null,
  kind: 'all',
  group: '',
  prompt: '',
  promptMode: null,
  activeJob: null,
  activePrompt: null,
  activeAnalyze: null,
  analysis: null,
  resultFiles: [],
  models: [],
  lbIndex: 0,
  workflowTimer: null,
  resourceTimer: null,
};

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function highlight(text, kw) {
  const safe = escapeHtml(text);
  if (!kw) return safe;
  const re = new RegExp('(' + kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi');
  return safe.replace(re, '<mark>$1</mark>');
}

const $ = (id) => document.getElementById(id);

function modeLabel(mode) {
  return { lineart: '线稿保形', style: '风格重绘', compose: '构图参考', none: '不传图' }[mode] || mode || '未知';
}

let prevRefMode = $('refMode') ? $('refMode').value : null;

function syncRefMode() {
  const mode = $('refMode').value;
  const use = $('useReference');
  const box = $('refModeBox');
  const denoiseBox = $('denoiseBox');
  const hint = $('refHint');
  const slider = $('denoise');
  // 线稿保形：强度上限 0.75。超过这个值会把歪头/双拳等结构冲掉，看起来像文生图。
  slider.max = mode === 'lineart' ? '0.75' : '0.95';
  if (mode === 'lineart' && parseFloat(slider.value) > 0.75) slider.value = '0.72';
  $('denoiseVal').textContent = Number(slider.value).toFixed(2);
  if (mode === 'none') {
    use.checked = false;
    box.classList.add('off');
    denoiseBox.hidden = true;
    hint.textContent = '不传参考图，完全按主题与画风从零生成。';
  } else {
    use.checked = true;
    box.classList.remove('off');
    denoiseBox.hidden = mode === 'compose';
    hint.textContent = mode === 'lineart'
      ? '线稿保形：本地抽黑白结构线稿 → 上传为图生图底图，并在 prompt 末尾钉死结构锁（头部角度、五官、双拳位置、绳结、衣褶）；重绘强度建议 ≤0.75，25 步更稳。'
      : mode === 'style'
        ? '风格重绘：直接重绘原图，速度快，但人物脸和特征可能改变。'
        : '构图参考保留原图人物与构图，最像原图；风格指令可能被原图压过去（旧行为）。';
  }
  updateModelSelection();
  updateRunStatus();

  // Prompt 是按生成时的垫图模式写的；切换模式后必须重生成，否则会拿 FLUX 参考图 prompt
  // 去喂 Qwen 线稿，模型会照着文字凭空画漩涡眼/额头标记。
  if (prevRefMode && prevRefMode !== mode && state.prompt) {
    const warn = $('promptModeWarn');
    if (warn) {
      warn.hidden = false;
      warn.textContent = `⚠ 当前 Prompt 是按「${modeLabel(prevRefMode)}」生成的，已切换到「${modeLabel(mode)}」。`
        + (state.promptMode ? '正在自动重新生成…' : '若为手写 Prompt，请确认内容与当前模式一致。');
    }
    if (state.promptMode && state.promptMode !== mode && !state.activePrompt && !state.activeJob) {
      setTimeout(() => {
        if ($('refMode').value === mode && state.promptMode && state.promptMode !== mode) makePrompt();
      }, 250);
    }
  }
  prevRefMode = mode;
}

function updateRunStatus() {
  const box = $('runStatus');
  if (!box) return;
  const mode = $('refMode').value;
  const names = {
    lineart: '线稿保形（结构锁定）', style: '风格重绘（可能换脸）',
    compose: '构图参考（最像原图）', none: '不传图 · 纯文生图',
  };
  const m = state.models.find(x => x.id === $('modelSelect').value);
  const img = state.uploadedPath ? state.uploadedPath.split(/[\\/]/).pop() : '未上传';
  const d = Number($('denoise').value);
  box.textContent = `模式：${names[mode] || mode} · 模型：${m ? m.name : '自动'} · 参考图：${img} · 强度：${d.toFixed(2)}`
    + (mode === 'lineart' ? ' · 图生图底图=本地线稿 · 结构锁已启用' : '');
  box.classList.toggle('warn', mode === 'none' || mode === 'style' || !state.uploadedPath || (mode === 'lineart' && d > 0.75));
}

function bestModelForMode(mode) {
  const installed = state.models.filter(m => m.installed);
  let pool = installed;
  if (mode === 'lineart' || mode === 'style') pool = installed.filter(m => m.img2img);
  else if (mode === 'compose') pool = installed.filter(m => m.references > 0);
  return pool.find(m => m.family === 'qwenimage') || pool.find(m => m.recommended) || pool[0] || null;
}

function updateModelSelection() {
  const sel = $('modelSelect');
  if (!sel || !state.models.length) return;
  const mode = $('refMode').value;
  const cur = state.models.find(m => m.id === sel.value);
  const capable = cur && cur.installed && (
    mode === 'none' || (mode === 'compose' ? cur.references > 0 : cur.img2img));
  if (!capable) {
    const best = bestModelForMode(mode);
    if (best) sel.value = best.id;
  }
  const m = state.models.find(x => x.id === sel.value);
  if (!m) return;
  const bits = [];
  bits.push(m.name);
  if (m.img2img) bits.push('图生图');
  if (m.references) bits.push('参考图×' + m.references);
  if (m.steps) bits.push(m.steps + '步');
  if (m.fits_vram === 'knapp') bits.push('显存偏紧');
  $('modelHint').textContent = '当前模型：' + bits.join(' · ') +
    '。模型清单实时来自 NVAI-open，后端会按垫图模式自动纠正能力不匹配的选项。';
}

async function loadModels(force = false) {
  const hint = $('modelHint');
  if (force) hint.textContent = '正在从 NVAI 刷新模型清单…';
  try {
    const d = await api('/api/models' + (force ? '?refresh=1' : ''));
    if (d.error) throw new Error(d.error);
    state.models = d.models || [];
    const sel = $('modelSelect');
    const prev = sel.value;
    sel.innerHTML = state.models.map(m => {
      const tags = [];
      if (m.img2img) tags.push('图生图');
      if (m.references) tags.push('参考图');
      if (m.recommended) tags.push('推荐');
      if (m.fits_vram === 'knapp') tags.push('显存紧');
      return `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}${tags.length ? ' · ' + tags.join('/') : ''}</option>`;
    }).join('');
    if (prev && state.models.some(m => m.id === prev)) sel.value = prev;
    else if (d.default_model && state.models.some(m => m.id === d.default_model)) sel.value = d.default_model;
    updateModelSelection();
    updateRunStatus();
    if (!force) hint.textContent = `已从 NVAI 读取 ${d.count} 个可用文生图模型，画幅将按所选模型的原生分辨率自动匹配。`;
  } catch (e) {
    hint.textContent = `读取模型失败：${e.message}。请确认 NVAI 已启动，或点「刷新模型」重试。`;
  }
}

async function api(path, options) {
  const r = await fetch(path, options);
  return r.json();
}

function fmtDuration(sec) {
  if (sec == null || sec < 0) return '';
  sec = Math.round(sec);
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  return `${Math.floor(sec / 3600)} 小时 ${Math.floor((sec % 3600) / 60)} 分`;
}

function thumbData() {
  return window.handrawThumbnails || {};
}

async function loadStyles() {
  const groups = await api('/api/groups');
  const sel = $('groupFilter');
  Object.entries(groups.groups).forEach(([code, name]) => {
    const o = document.createElement('option');
    o.value = code;
    o.textContent = `${code} · ${name}`;
    sel.appendChild(o);
  });
  await renderStyles();
  checkHealth();
}

function filteredStyles() {
  const kw = $('searchBox').value.trim().toLowerCase();
  return state.styles.filter(s => {
    if (state.kind === 'ink' && !s.is_ink) return false;
    if (state.kind === 'cn' && !s.is_cn) return false;
    if (state.group && s.group !== state.group) return false;
    if (kw && !(`${s.number} ${s.generation_name} ${s.reference} ${s.traits} ${s.group_name}`.toLowerCase().includes(kw))) return false;
    return true;
  });
}

function renderStyles() {
  const kw = $('searchBox').value.trim();
  const list = filteredStyles();
  $('styleCount').textContent = `${list.length} 种`;
  const grid = $('styleGrid');
  $('searchClear').hidden = !kw;
  $('searchHint').textContent = kw ? `匹配 ${list.length}` : '';
  if (!list.length) {
    grid.innerHTML = '<div class="empty">没有匹配的画风，换个关键词试试</div>';
    return;
  }
  const thumbs = thumbData();
  grid.innerHTML = list.map(s => {
    const key = `individual/${s.group}/${s.number}.webp`;
    const src = thumbs[key] || thumbs[Object.keys(thumbs).find(k => k.includes(s.number))] || '';
    const sel = state.selected === s.number ? ' selected' : '';
    const ink = s.is_ink ? ' ink' : '';
    return `<div class="style-card${sel}${ink}" data-num="${s.number}" title="${escapeHtml(s.traits)}">
      ${src ? `<img src="${src}" loading="lazy" alt="${escapeHtml(s.generation_name)}">` : '<div class="empty" style="height:110px">无缩略图</div>'}
      <div class="num">${highlight(s.number, kw)}</div>
      <div class="name">${highlight(s.generation_name, kw)}</div>
    </div>`;
  }).join('');
  grid.querySelectorAll('.style-card').forEach(card => {
    card.addEventListener('click', () => selectStyle(card.dataset.num));
  });
}

function selectStyle(num) {
  state.selected = num;
  const s = state.styles.find(x => x.number === num);
  const el = $('selectedStyle');
  el.classList.add('has');
  el.innerHTML = `<b>${escapeHtml(s.number)} · ${escapeHtml(s.generation_name)}</b><br><span style="font-size:11px">${escapeHtml(s.reference)} — ${escapeHtml(s.traits.slice(0, 90))}${s.traits.length > 90 ? '…' : ''}</span>`;
  $('btnPrompt').disabled = false;
  renderStyles();
  $('promptText').value = '';
  $('btnGenerate').disabled = true;
  // 已有图片解读结果 + 上传图时，展示「结合画风生成主题」按钮
  updateThemeSuggest();
}

function updateThemeSuggest() {
  const box = $('themeSuggest');
  if (!box) return;
  if (state.analysis && state.selected && state.uploadedPath) {
    box.hidden = false;
    box.querySelector('span').textContent =
      `已选 ${state.selected}，可让大模型结合图片解读生成画面主题`;
  } else {
    box.hidden = true;
  }
}

async function checkHealth() {
  try {
    const h = await api('/api/health');
    $('dotStrata').className = 'dot ' + (h.strata ? 'on' : 'off');
    $('dotNvai').className = 'dot ' + (h.nvae ? 'on' : 'off');
    $('dotWatchdog').className = 'dot ' + (h.watchdog ? 'on' : 'off');
  } catch (e) { /* ignore */ }
}

function bindEvents() {
  document.querySelectorAll('.chip').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.chip').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      state.kind = btn.dataset.kind;
      renderStyles();
    });
  });
  $('groupFilter').addEventListener('change', e => { state.group = e.target.value; renderStyles(); });
  $('searchBox').addEventListener('input', () => renderStyles());
  $('searchBox').addEventListener('keydown', e => {
    if (e.key === 'Escape') { $('searchBox').value = ''; renderStyles(); }
  });
  $('searchClear').addEventListener('click', () => {
    $('searchBox').value = ''; renderStyles(); $('searchBox').focus();
  });
  $('btnAnalyze').addEventListener('click', analyzeImage);
  $('btnMakeTheme').addEventListener('click', makeTheme);
  $('refMode').addEventListener('change', syncRefMode);
  $('promptText').addEventListener('input', () => {
    // 用户手工编辑后不再视为"按某模式自动生成"，后端不再做模式匹配拦截。
    state.promptMode = null;
    state.prompt = $('promptText').value;
    if ($('promptModeWarn')) $('promptModeWarn').hidden = true;
  });
  $('btnRefreshModels').addEventListener('click', () => loadModels(true));
  // useReference 仅为状态指示灯，不再是第二数据源；唯一开关是 refMode。
  $('denoise').addEventListener('input', () => {
    $('denoiseVal').textContent = Number($('denoise').value).toFixed(2);
    updateRunStatus();
  });
  syncRefMode();
  bindResultEvents();

  const dz = $('dropzone');
  dz.addEventListener('click', () => $('fileInput').click());
  dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('drag'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('drag'));
  dz.addEventListener('drop', e => {
    e.preventDefault(); dz.classList.remove('drag');
    if (e.dataTransfer.files[0]) uploadFile(e.dataTransfer.files[0]);
  });
  $('fileInput').addEventListener('change', e => { if (e.target.files[0]) uploadFile(e.target.files[0]); });

  $('btnPrompt').addEventListener('click', makePrompt);
  $('btnGenerate').addEventListener('click', generate);
  $('btnCancelJob').addEventListener('click', cancelActive);
  $('btnSettings').addEventListener('click', openSettings);
  $('btnResources').addEventListener('click', openResources);
  $('saveSettings').addEventListener('click', saveSettings);
  document.querySelectorAll('[data-close]').forEach(b => {
    b.addEventListener('click', () => closeDrawer(b.dataset.close));
  });
  document.querySelectorAll('.svc-btns button').forEach(b => {
    b.addEventListener('click', () => runService(b.dataset.service, b.dataset.action));
  });
  $('btnReset').addEventListener('click', resetAll);
  $('procBody').addEventListener('click', e => {
    const btn = e.target.closest('button[data-pid]');
    if (btn) killProcess(Number(btn.dataset.pid), btn.dataset.name);
  });
}

function closeDrawer(id) {
  $(id).hidden = true;
  if (id === 'resourceDrawer' && state.resourceTimer) {
    clearInterval(state.resourceTimer);
    state.resourceTimer = null;
  }
}

async function uploadFile(file) {
  const fd = new FormData();
  fd.append('file', file);
  const d = await api('/api/upload', { method: 'POST', body: fd });
  if (d.error) { alert('上传失败: ' + d.error); return; }
  state.uploadedPath = d.path;
  state.analysis = null;
  // 上传新图时自动恢复结构锁定，避免停留在「不传图」而静默变成文生图
  if ($('refMode').value === 'none') {
    $('refMode').value = 'lineart';
    syncRefMode();
  }
  updateRunStatus();
  const img = $('previewImg');
  img.src = URL.createObjectURL(file);
  img.hidden = false;
  document.querySelector('.dz-inner').hidden = true;
  $('btnAnalyze').disabled = false;
  $('analyzeResult').hidden = true;
  updateThemeSuggest();
}

/* ------------------------------ AI 图片解读 ------------------------------ */

async function analyzeImage() {
  if (!state.uploadedPath) return alert('请先上传参考图');
  const btn = $('btnAnalyze');
  btn.disabled = true;
  btn.textContent = '✦ 正在看图分析…（约 20-60 秒）';
  const box = $('analyzeResult');
  box.hidden = false;
  box.innerHTML = '<p class="busy">大模型正在仔细观察图片，识别人物、姿态、配色并匹配画风…</p>';
  try {
    const d = await api('/api/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'analyze', image: state.uploadedPath }),
    });
    if (d.error) throw new Error(d.error);
    state.activeAnalyze = d.analyze_job_id;
    startWorkflowPolling();
    pollAnalyze(d.analyze_job_id, 'analyze');
  } catch (e) {
    alert('图片解读失败: ' + e.message);
    btn.disabled = false;
    btn.textContent = '✦ AI 解读图片 · 分析人物与推荐画风';
  }
}

function pollAnalyze(id, mode) {
  const timer = setInterval(async () => {
    try {
      const a = await api('/api/analyze?id=' + id);
      await pollWorkflowOnce();
      if (a.status === 'done') {
        clearInterval(timer);
        state.activeAnalyze = null;
        setTimeout(pollWorkflowOnce, 400);
        if (mode === 'theme') {
          $('themeInput').value = a.theme || '';
          $('btnMakeTheme').textContent = '✓ 已生成，可手动修改主题';
          setTimeout(() => { $('btnMakeTheme').textContent = '✦ 结合画风生成主题'; }, 4000);
        } else {
          state.analysis = a.result;
          renderAnalyze(a.result);
          $('btnAnalyze').disabled = false;
          $('btnAnalyze').textContent = '✦ 重新解读图片';
          updateThemeSuggest();
        }
      } else if (['error', 'cancelled', 'timeout'].includes(a.status)) {
        clearInterval(timer);
        state.activeAnalyze = null;
        setTimeout(pollWorkflowOnce, 400);
        alert('分析失败: ' + (a.error || a.status));
        $('btnAnalyze').disabled = false;
        $('btnAnalyze').textContent = '✦ AI 解读图片 · 分析人物与推荐画风';
      }
    } catch (e) { /* keep polling */ }
  }, 1500);
}

function renderAnalyze(r) {
  const box = $('analyzeResult');
  if (!r) { box.hidden = true; return; }
  const recs = (r.recommend || []).map(x =>
    `<span class="rec" data-num="${escapeHtml(x.number)}" title="${escapeHtml(x.name)}">${escapeHtml(x.number)} ${escapeHtml(x.name)}</span>`).join('');
  const identity = r.identity || '';
  const signature = (r.signature || []).join('、');
  box.innerHTML = `
    <h4>✦ 图片解读结果</h4>
    <div class="identity-box">
      <label for="identityInput"><b>🎯 角色身份</b> <small>认出角色即自动填写，可手动改；出图时会作为最高优先级锁定人物</small></label>
      <input type="text" id="identityInput" value="${escapeHtml(identity)}" placeholder="例如：蒙奇·D·路飞 / Monkey D. Luffy / 海贼王 One Piece（认不出留空）">
      <label for="signatureInput" style="margin-top:6px"><b>标志特征</b> <small>发型/帽子/衣服颜色/伤疤等，务必具体</small></label>
      <input type="text" id="signatureInput" value="${escapeHtml(signature)}" placeholder="例如：白色蓬松卷发、无草帽、白色开襟背心、左脸颊伤疤">
    </div>
    <p><b>画面描述：</b>${escapeHtml(r.description || '—')}</p>
    <p><b>人物特点：</b>${(r.traits || []).map(escapeHtml).join(' · ') || '—'}</p>
    <p><b>美术建议：</b>${escapeHtml(r.advice || '—')}</p>
    <p><b>推荐画风：</b>${recs || '—'}<br><small style="color:var(--muted)">点标签即可选中该画风</small></p>`;
  box.querySelectorAll('.rec').forEach(el => {
    el.addEventListener('click', () => selectStyle(el.dataset.num));
  });
  const syncIdentity = () => {
    state.analysis = state.analysis || {};
    state.analysis.identity = $('identityInput').value.trim();
    state.analysis.signature = $('signatureInput').value.split(/[、,，]/).map(s => s.trim()).filter(Boolean);
  };
  $('identityInput').addEventListener('input', syncIdentity);
  $('signatureInput').addEventListener('input', syncIdentity);
  syncIdentity();
  box.hidden = false;
}

async function makeTheme() {
  if (!state.analysis) return alert('请先点「AI 解读图片」');
  if (!state.selected) return alert('请先在左侧选一个画风');
  const btn = $('btnMakeTheme');
  btn.disabled = true;
  btn.textContent = '✦ 正在生成主题…';
  try {
    const d = await api('/api/analyze', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'theme', analysis: state.analysis, style: state.selected,
        extra: $('extraInput').value.trim(), ratio: $('ratioSelect').value,
      }),
    });
    if (d.error) throw new Error(d.error);
    state.activeAnalyze = d.analyze_job_id;
    startWorkflowPolling();
    pollAnalyze(d.analyze_job_id, 'theme');
  } catch (e) {
    alert('生成主题失败: ' + e.message);
  } finally {
    btn.disabled = false;
  }
}

/* ------------------------------ 工作流进度 ------------------------------ */

function startWorkflowPolling() {
  if (state.workflowTimer) return;
  state.workflowTimer = setInterval(pollWorkflowOnce, 1500);
  pollWorkflowOnce();
}

async function pollWorkflowOnce() {
  try {
    renderWorkflow(await api('/api/workflow'));
  } catch (e) { /* ignore */ }
}

function renderWorkflow(w) {
  const panel = $('workflowPanel');
  panel.classList.toggle('error', !!w.error && !w.active);
  panel.classList.toggle('done', !w.active && !w.error && w.steps && w.steps.length > 0);

  const title = w.active
    ? (w.current || (w.steps && w.steps.some(s => s.status === 'running') ? '准备中…' : '排队中…'))
    : (w.error ? '已中止' : (w.steps && w.steps.length ? '已完成' : '待命'));
  $('wfCurrent').textContent = title;

  const eta = $('wfEta');
  if (w.error) {
    eta.textContent = w.error.startsWith('防卡死') ? '看门狗已介入' : '已中止';
  } else if (w.active && w.eta != null) {
    eta.textContent = `预计还需 ~${fmtDuration(w.eta)}`;
  } else if (!w.active && w.steps && w.steps.length) {
    eta.textContent = `总耗时 ${fmtDuration(w.elapsed)}`;
  } else {
    eta.textContent = '';
  }

  $('progressBar').style.width = `${w.active ? w.percent : (w.error ? w.percent : 100)}%`;

  const txt = $('progressText');
  if (w.error) txt.textContent = w.error;
  else if (w.active) txt.textContent = `已进行 ${fmtDuration(w.elapsed)} · ${w.current || '准备中'}`;
  else if (w.steps && w.steps.length) txt.textContent = `全部步骤完成，共 ${fmtDuration(w.elapsed)}`;
  else txt.textContent = '选择画风并开始后可查看每一步进度';

  const ico = { done: '✓', running: '●', error: '!', skipped: '–', pending: '○' };
  $('wfSteps').innerHTML = (w.steps || []).map(s => `
    <li class="${s.status}">
      <span class="ico">${ico[s.status] || '○'}</span>
      <span class="nm">${s.name}</span>
      <span class="t">${s.status === 'running' ? fmtDuration(s.elapsed) :
        (s.status === 'done' && s.duration != null ? fmtDuration(s.duration) : '')}</span>
      ${s.detail ? `<span class="d">${s.detail}</span>` : ''}
    </li>`).join('');

  $('btnCancelJob').hidden = !w.active || (!state.activeJob && !state.activePrompt);
}

async function cancelActive() {
  try {
    if (state.activeJob) {
      await api('/api/job/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.activeJob }),
      });
      state.activeJob = null;
    } else if (state.activePrompt) {
      await api('/api/prompt/cancel', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: state.activePrompt }),
      });
      state.activePrompt = null;
    }
    $('btnGenerate').disabled = false;
    $('btnPrompt').disabled = false;
    $('btnPrompt').textContent = '生成 Prompt';
    pollWorkflowOnce();
  } catch (e) { alert('取消失败: ' + e.message); }
}

/* ------------------------------ Prompt ------------------------------ */

async function makePrompt() {
  if (!state.selected) return alert('请先选择一个画风');
  const btn = $('btnPrompt');
  btn.disabled = true; btn.textContent = '生成中…';
  $('btnGenerate').disabled = true;
  startWorkflowPolling();
  try {
    const d = await api('/api/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        style: state.selected,
        theme: $('themeInput').value.trim() || '根据上传的参考图创作一幅画',
        extra: $('extraInput').value.trim(),
        ratio: $('ratioSelect').value,
        reference: $('refMode').value !== 'none' && !!state.uploadedPath,
        ref_mode: $('refMode').value,
        denoise: parseFloat($('denoise').value),
        mode: $('templateMode').checked ? 'template' : 'llm',
        identity: (state.analysis && state.analysis.identity) || '',
        signature: (state.analysis && state.analysis.signature) || [],
      })
    });
    if (d.error) throw new Error(d.error);
    state.activePrompt = d.prompt_job_id;
    pollPromptJob(d.prompt_job_id);
  } catch (e) {
    alert('Prompt 生成失败: ' + e.message);
    btn.disabled = false; btn.textContent = '生成 Prompt';
  }
}

function pollPromptJob(id) {
  const timer = setInterval(async () => {
    try {
      const p = await api('/api/prompt?id=' + id);
      await pollWorkflowOnce();
      if (p.status === 'done') {
        clearInterval(timer);
        if (state.activePrompt !== id) return;
        state.activePrompt = null;
        state.prompt = p.prompt;
        state.promptMode = $('refMode').value;
        $('promptText').value = p.prompt;
        if ($('promptModeWarn')) $('promptModeWarn').hidden = true;
        $('promptSource').textContent = p.source && p.source.startsWith('template')
          ? '模板生成' : 'Strata 大模型生成';
        $('btnGenerate').disabled = false;
        $('btnPrompt').disabled = false;
        $('btnPrompt').textContent = '生成 Prompt';
      } else if (['error', 'cancelled', 'timeout'].includes(p.status)) {
        clearInterval(timer);
        if (state.activePrompt !== id) return;
        state.activePrompt = null;
        alert('Prompt 失败: ' + (p.error || p.status));
        $('btnPrompt').disabled = false;
        $('btnPrompt').textContent = '生成 Prompt';
      }
    } catch (e) { /* keep polling */ }
  }, 1000);
}

/* ------------------------------ 出图 ------------------------------ */

async function generate() {
  const btn = $('btnGenerate');
  btn.disabled = true;
  const refMode = $('refMode').value;
  $('lineartBox').hidden = true;
  $('snapshotBox').hidden = true;
  startWorkflowPolling();
  try {
    const d = await api('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: $('promptText').value.trim(),
        prompt_ref_mode: state.promptMode || undefined,
        images: state.uploadedPath && refMode !== 'none' ? [state.uploadedPath] : [],
        ratio: $('ratioSelect').value,
        batch: parseInt($('batchSelect').value),
        use_llm: !$('templateMode').checked,
        ref_mode: refMode,
        denoise: parseFloat($('denoise').value),
        model: $('modelSelect').value || undefined,
      })
    });
    if (d.error) throw new Error(d.error);
    state.activeJob = d.job_id;
    pollJob(d.job_id);
  } catch (e) {
    alert('出图失败: ' + e.message);
    btn.disabled = false;
  }
}

function renderJobDiagnostics(j) {
  const snap = j.request_snapshot;
  if (snap && $('snapshotText')) {
    $('snapshotBox').hidden = false;
    $('snapshotText').textContent = JSON.stringify({
      ref_mode: snap.ref_mode,
      images: snap.images,
      image_sha12: snap.image_sha12,
      model: snap.model,
      requested_model: snap.requested_model,
      width: snap.width, height: snap.height,
      steps: snap.steps, denoise: snap.denoise,
      lineart: snap.lineart,
      lineart_error: snap.lineart_error,
      effective_generation: snap.effective_generation,
      prompt: snap.prompt,
    }, null, 2);
  }
  if (j.lineart_path && $('lineartImg')) {
    $('lineartBox').hidden = false;
    $('lineartImg').src = '/output/' + encodeURIComponent(j.lineart_path.split(/[\\/]/).pop());
    $('lineartMeta').textContent = (snap && snap.lineart && snap.lineart.method
      ? snap.lineart.method : '结构线稿')
      + ' · 结构锁已启用 · 强度 ' + (snap ? Number(snap.denoise).toFixed(2) : '—')
      + (snap && snap.effective_generation && snap.effective_generation.image_asset_id
        ? ' · 图生图底图已上传' : '');
  }
}

function pollJob(id) {
  const timer = setInterval(async () => {
    try {
      const j = await api('/api/job?id=' + id);
      renderJobDiagnostics(j);
      await pollWorkflowOnce();
      if (j.status === 'done') {
        clearInterval(timer);
        if (state.activeJob === id) state.activeJob = null;
        showResults(j.files || []);
        $('btnGenerate').disabled = false;
        // 滚动到工作区内的预览区（而非页面最底部），用户第一时间看到结果
        const rp = $('resultPreview');
        if (!rp.hidden) rp.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (['error', 'cancelled'].includes(j.status)) {
        clearInterval(timer);
        if (state.activeJob === id) state.activeJob = null;
        if (j.error) alert('出图失败: ' + j.error);
        $('btnGenerate').disabled = false;
      }
    } catch (e) { /* keep polling */ }
  }, 2500);
}

function resultUrl(f) {
  return '/output/' + encodeURIComponent(f.split(/[\\/]/).pop());
}

function showResults(files) {
  state.resultFiles = (files || []).filter(f => !f.startsWith('COPY_FAILED'));
  const good = state.resultFiles;
  if (!good.length) return;

  // ① 工作区内预览（第一时间看到）
  const rp = $('resultPreview');
  rp.hidden = false;
  $('rpHint').textContent = `${good.length} 张 · 点击看大图`;
  $('rpGrid').innerHTML = good.map((f, i) =>
    `<div class="rp-item" data-idx="${i}" title="点击查看大图"><img src="${resultUrl(f)}" alt="结果 ${i + 1}"></div>`
  ).join('');
  $('rpGrid').querySelectorAll('.rp-item').forEach(el => {
    el.addEventListener('click', () => openLightbox(Number(el.dataset.idx)));
  });

  // ② 页面底部结果区（大图 + 下载 + 重新生成）
  const sec = $('resultsSection');
  sec.hidden = false;
  $('resultGrid').innerHTML = good.map((f, i) => `
    <div class="result-card">
      <img src="${resultUrl(f)}" data-idx="${i}" alt="生成结果 ${i + 1}">
      <div class="meta">
        <span>${escapeHtml(f.split(/[\\/]/).pop())}</span>
        <span class="card-btns">
          <a href="${resultUrl(f)}" download>下载</a>
          <button class="ghost" data-idx="${i}" data-act="view">看大图</button>
          <button class="ghost" data-act="redo">↻</button>
        </span>
      </div>
    </div>`).join('');
  $('resultGrid').querySelectorAll('img[data-idx]').forEach(el => {
    el.addEventListener('click', () => openLightbox(Number(el.dataset.idx)));
  });
  $('resultGrid').querySelectorAll('button[data-act="view"]').forEach(el => {
    el.addEventListener('click', () => openLightbox(Number(el.dataset.idx)));
  });
}

/* ------------------------------ 大图灯箱 ------------------------------ */

function openLightbox(idx) {
  const files = state.resultFiles;
  if (!files.length) return;
  state.lbIndex = Math.max(0, Math.min(idx, files.length - 1));
  renderLightbox();
  const lb = $('lightbox');
  lb.hidden = false;
  lb.style.display = 'grid';  // 双保险：不依赖 CSS 缓存
}

function closeLightbox() {
  const lb = $('lightbox');
  lb.hidden = true;
  lb.style.display = 'none';  // 双保险：旧版缓存 CSS 也能关闭
  lb.querySelector('img').removeAttribute('src');
}

function renderLightbox() {
  const files = state.resultFiles;
  const f = files[state.lbIndex];
  $('lbImg').src = resultUrl(f);
  $('lbTitle').textContent = `生成结果 ${state.lbIndex + 1} / ${files.length}`;
  $('lbMeta').textContent = f.split(/[\\/]/).pop();
  $('lbPrev').disabled = files.length < 2;
  $('lbNext').disabled = files.length < 2;
}

function lbStep(delta) {
  const n = state.resultFiles.length;
  if (n < 2) return;
  state.lbIndex = (state.lbIndex + delta + n) % n;
  renderLightbox();
}

function redoGenerate() {
  closeLightbox();
  if (!state.selected && !$('promptText').value.trim()) {
    return alert('请先选画风并生成 prompt');
  }
  // 复用当前设置（prompt / 参考图 / 画幅 / 数量）重新出图
  generate();
}

function bindResultEvents() {
  $('lbClose').addEventListener('click', closeLightbox);
  $('lbBackdrop').addEventListener('click', closeLightbox);
  $('lbPrev').addEventListener('click', () => lbStep(-1));
  $('lbNext').addEventListener('click', () => lbStep(1));
  $('lbDownload').addEventListener('click', () => {
    const f = state.resultFiles[state.lbIndex];
    if (!f) return;
    const a = document.createElement('a');
    a.href = resultUrl(f);
    a.download = f.split(/[\\/]/).pop();
    document.body.appendChild(a);
    a.click();
    a.remove();
  });
  $('lbRedo').addEventListener('click', redoGenerate);
  $('btnRedo').addEventListener('click', redoGenerate);
  $('btnRedoBottom').addEventListener('click', redoGenerate);
  $('resultGrid').addEventListener('click', e => {
    if (e.target.closest('button[data-act="redo"]')) redoGenerate();
  });
  document.addEventListener('keydown', e => {
    if ($('lightbox').hidden) return;
    if (e.key === 'Escape') closeLightbox();
    else if (e.key === 'ArrowLeft') lbStep(-1);
    else if (e.key === 'ArrowRight') lbStep(1);
  });
}

/* ------------------------------ 资源监控 ------------------------------ */

function openResources() {
  $('resourceDrawer').hidden = false;
  refreshResources();
  if (state.resourceTimer) clearInterval(state.resourceTimer);
  state.resourceTimer = setInterval(refreshResources, 3000);
}

async function refreshResources() {
  try {
    const r = await api('/api/resources?force=1');
    const g = r.gpu;
    const pct = g.total_mb ? Math.round(100 * g.used_mb / g.total_mb) : 0;
    $('gpuCard').innerHTML = `
      <b>${g.name}</b> <span class="tag ${r.watchdog ? 'svc' : ''}">${r.watchdog ? '看门狗开启' : '看门狗关闭'}</span>
      <div class="gpu-meter"><span style="width:${pct}%"></span></div>
      <div class="gpu-stats"><span>显存 ${g.used_mb} / ${g.total_mb} MB（${pct}%）</span><span>GPU ${g.util}%</span></div>
      <div class="gpu-stats" style="margin-top:4px"><span>显存大户：${r.gpu_heavy.length ? r.gpu_heavy.map(x => x.pid + ':' + x.mb + 'MB').join('、') : '无'}</span><span>活动任务 ${r.jobs.active} / 写 Prompt ${r.jobs.prompts}</span></div>`;
    $('svcStrataDot').className = 'dot ' + (r.services.strata ? 'on' : 'off');
    $('svcNvaiDot').className = 'dot ' + (r.services.nvai ? 'on' : 'off');
    $('procCount').textContent = `${r.processes.length} / ${r.process_total}`;
    $('threadCount').textContent = `${r.thread_count} 个`;
    $('procBody').innerHTML = r.processes.map(p => {
      const tags = [];
      if (p.on_gpu) tags.push('<span class="tag gpu">显存</span>');
      if (p.is_nvai) tags.push('<span class="tag svc">NVAI</span>');
      if (p.is_strata) tags.push('<span class="tag svc">LLM</span>');
      if (p.is_self) tags.push('<span class="tag self">工作台</span>');
      const op = p.can_kill
        ? `<button data-pid="${p.pid}" data-name="${p.name}">结束</button>`
        : (p.protected ? '保护' : '—');
      return `<tr class="${p.on_gpu ? 'gpu' : ''}"><td>${p.pid}</td><td title="${p.name}">${p.name}</td>
        <td>${p.mem_mb} MB</td><td>${p.gpu_mem_mb ? p.gpu_mem_mb + ' MB' : '—'}</td>
        <td>${tags.join('') || '—'}</td><td>${op}</td></tr>`;
    }).join('');
    $('threadList').innerHTML = r.threads.map(t =>
      `<span>${t.name}${t.daemon ? ' · daemon' : ''}</span>`).join('');
    $('resUpdated').textContent = new Date().toLocaleTimeString('zh-CN');
  } catch (e) { /* ignore */ }
}

async function killProcess(pid, name) {
  if (!confirm(`确定要结束进程 ${name} (PID ${pid}) 吗？\n该进程正在占用资源，结束可能导致其未保存任务丢失。`)) return;
  try {
    const d = await api('/api/process/kill', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pid, name, tree: false }),
    });
    if (d.error) alert('清理失败: ' + d.error);
    else { $('svcMsg').textContent = d.message; refreshResources(); checkHealth(); }
  } catch (e) { alert('清理失败: ' + e.message); }
}

async function runService(service, action) {
  const label = `${service === 'strata' ? 'Strata' : 'NVAI'} ${action}`;
  if (!confirm(`确定要执行「${label}」吗？`)) return;
  try {
    const d = await api('/api/service', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service, action }),
    });
    if (d.error) return alert('操作失败: ' + d.error);
    $('svcMsg').textContent = `${label}：${d.message || '执行中…'}`;
    pollService(d.action_id);
  } catch (e) { alert('操作失败: ' + e.message); }
}

function pollService(aid) {
  const timer = setInterval(async () => {
    try {
      const s = await api('/api/service?id=' + aid);
      $('svcMsg').textContent = s.message || s.status;
      if (['done', 'error'].includes(s.status)) {
        clearInterval(timer);
        refreshResources();
        checkHealth();
      }
    } catch (e) { /* ignore */ }
  }, 2000);
}

async function resetAll() {
  if (!confirm('⚠️ 此操作会取消所有正在进行的任务、释放显存并重启 NVAI，确定继续吗？')) return;
  try {
    const d = await api('/api/service', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ service: 'reset' }),
    });
    if (d.error) return alert('操作失败: ' + d.error);
    $('svcMsg').textContent = '正在清空资源…';
    state.activeJob = null; state.activePrompt = null;
    $('btnGenerate').disabled = false;
    $('btnPrompt').disabled = false;
    pollService(d.action_id);
    pollWorkflowOnce();
  } catch (e) { alert('操作失败: ' + e.message); }
}

/* ------------------------------ 设置 ------------------------------ */

async function openSettings() {
  const cfg = await api('/api/config');
  $('cfgStrataBase').value = cfg.strata_base || '';
  $('cfgStrataKey').value = cfg.strata_key || '';
  $('cfgStrataModel').value = cfg.strata_model || '';
  $('cfgNvaiBase').value = cfg.nvae_base || '';
  $('cfgNegative').value = cfg.negative || '';
  $('cfgModel').value = cfg.default_model || 'flux3-klein-nvfp4';
  $('cfgWatchdog').checked = cfg.watchdog_enabled !== false;
  $('cfgStageTimeout').value = cfg.stage_timeout || 900;
  $('cfgUpsampleTimeout').value = cfg.upsample_timeout || 240;
  $('cfgPromptTimeout').value = cfg.prompt_timeout || 420;
  $('settingsDrawer').hidden = false;
}

async function saveSettings() {
  const cfg = await api('/api/config');
  cfg.strata_base = $('cfgStrataBase').value.trim();
  cfg.strata_key = $('cfgStrataKey').value.trim();
  cfg.strata_model = $('cfgStrataModel').value.trim();
  cfg.nvae_base = $('cfgNvaiBase').value.trim();
  cfg.negative = $('cfgNegative').value.trim();
  cfg.default_model = $('cfgModel').value;
  cfg.watchdog_enabled = $('cfgWatchdog').checked;
  cfg.stage_timeout = parseInt($('cfgStageTimeout').value) || 900;
  cfg.upsample_timeout = parseInt($('cfgUpsampleTimeout').value) || 240;
  cfg.prompt_timeout = parseInt($('cfgPromptTimeout').value) || 420;
  await api('/api/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) });
  $('settingsDrawer').hidden = true;
  checkHealth();
}

(async function init() {
  const script = document.createElement('script');
  script.src = '/data/thumbs.js';
  await new Promise(res => { script.onload = res; script.onerror = res; document.head.appendChild(script); });
  const all = await api('/api/styles');
  state.styles = all.styles;
  bindEvents();
  loadModels();
  await loadStyles();
  startWorkflowPolling();
  // 恢复最近一次成功结果（刷新页面后仍能预览；仅当当前没有进行中的任务）
  try {
    const recent = await api('/api/jobs/recent?limit=1');
    const job = recent.jobs && recent.jobs[0];
    if (job && job.files && job.files.length) {
      state.resultFiles = job.files.filter(f => !f.startsWith('COPY_FAILED'));
      if (state.resultFiles.length) {
        $('resultPreview').hidden = false;
        $('rpHint').textContent = `${state.resultFiles.length} 张 · 点击看大图（上次结果）`;
        $('rpGrid').innerHTML = state.resultFiles.map((f, i) =>
          `<div class="rp-item" data-idx="${i}" title="点击查看大图"><img src="${resultUrl(f)}" alt="结果 ${i + 1}"></div>`).join('');
        $('rpGrid').querySelectorAll('.rp-item').forEach(el => {
          el.addEventListener('click', () => openLightbox(Number(el.dataset.idx)));
        });
      }
    }
  } catch (e) { /* ignore */ }
  if (location.search.includes('resources=1')) openResources();
})();
