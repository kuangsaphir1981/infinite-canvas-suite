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
    // 就地生成卡片开着时同步刷新其模型下拉（标注随之重算）
    if ($('cvComposer') && !$('cvComposer').hidden) fillComposerModel();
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
  // 画布「◈ 当前垫图」徽标：上传的新垫图若已在画布上，徽标跟着走
  if (window.InkCanvas) InkCanvas.setRefMarker(d.path);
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

function generateToCanvas() {
  // 画布视图内的快速出图：完全复用当前设置，结果落回画布
  const mode = $('refMode').value;
  let hint = modeLabel(mode);
  if (mode !== 'none' && !state.uploadedPath) hint += ' · 但没有垫图，将纯文生图';
  $('cvGenHint').textContent = '当前设置：' + hint + ' · 画风 ' +
    (state.selected || '未选') + ' · ' + $('ratioSelect').value + ' · ' + $('batchSelect').value + ' 张';
  if (!($('promptText').value.trim())) {
    return alert('Prompt 为空：请先回工作台「生成 Prompt」，或直接在工作台文本框写一段。');
  }
  generate();
}

async function generate() {
  const btn = $('btnGenerate');
  btn.disabled = true;
  const refMode = $('refMode').value;
  $('lineartBox').hidden = true;
  $('snapshotBox').hidden = true;
  startWorkflowPolling();
  const inCanvas = document.body.dataset.view === 'canvas';
  // 画布「⇄ 合成组」：当前垫图配过对 → 伙伴图一起参与合成。
  // 线稿/风格单图模式装不下第二张参考，自动切「构图参考」让合成组生效（只影响本次请求，不改下拉框）。
  let effMode = refMode;
  let extraRefs = [], fromIds = [];
  if (inCanvas && state.uploadedPath && refMode !== 'none' && window.InkCanvas) {
    const refNode = InkCanvas.nodeByPath(state.uploadedPath);
    const partners = refNode ? InkCanvas.getPartnersOf(refNode.id) : [];
    // 合成组的第二张图（风格锚点）必须真正进 extra_refs，后端才会在 FLUX 3 双参考下
    // 注入「保第一张人物 / 只取第二张画风」编辑式指令。这里的去重避免锚点图被传两次。
    const seen = new Set([state.uploadedPath]);
    const extra = [];
    (partners || []).forEach(p => { if (p.path && !seen.has(p.path)) { seen.add(p.path); extra.push(p.path); } });
    if (extra.length) {
      extraRefs = extra.slice(0, 4);
      fromIds = [refNode.id].concat(partners.map(p => p.id)).slice(0, 6);
      if (refMode !== 'compose') {
        effMode = 'compose';
        $('cvGenHint').textContent = '合成组生效：以垫图人物为准，' + extra.length + ' 张伙伴图只提供画风（FLUX 3 保人换风）';
      } else {
        $('cvGenHint').textContent = '合成组生效：垫图保人 + ' + extra.length + ' 张伙伴图套画风';
      }
    }
  }
  try {
    const d = await api('/api/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: $('promptText').value.trim(),
        // 未自动切模式：沿用结构锁（state.promptMode）；自动切 compose 时不发送锁，
        // 让服务端按「手写 Prompt」放行（合成组是用户显式意图，模式切换是系统行为）
        prompt_ref_mode: effMode === refMode ? (state.promptMode || undefined) : undefined,
        images: state.uploadedPath && effMode !== 'none' ? [state.uploadedPath] : [],
        extra_refs: extraRefs,
        ratio: $('ratioSelect').value,
        batch: parseInt($('batchSelect').value),
        use_llm: !$('templateMode').checked,
        ref_mode: effMode,
        denoise: parseFloat($('denoise').value),
        model: $('modelSelect').value || undefined,
        // 再次运行/复制 Prompt 的原材料：主题与画风（prompt 本身后端快照已有）
        note: { theme: ($('themeInput').value || '').trim(), style: state.selected || '', from: 'work' },
      })
    });
    if (d.error) throw new Error(d.error);
    state.activeJob = d.job_id;
    // 画布视图：立即放一个进度占位节点，进度条同步到占位卡片上
    if (window.InkCanvas && inCanvas) {
      const sizes = { '1:1': [340, 340], '3:4': [330, 440], '4:3': [440, 330],
        '2:3': [320, 480], '3:2': [480, 320], '16:9': [480, 270], '9:16': [280, 500] };
      const [w, h] = sizes[$('ratioSelect').value] || [320, 480];
      InkCanvas.addPlaceholder({ jobId: d.job_id, w, h, label: '正在出图 · ' + modeLabel(effMode), from: fromIds,
        meta: { theme: ($('themeInput').value || '').trim(), style: state.selected || '', from: 'work' } });
    }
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
      // 画布占位节点：进度实时同步（画布未初始化时跳过）
      if (canvasReady && window.InkCanvas && InkCanvas.hasPlaceholder(id)) {
        const frac = typeof j.progress === 'number' ? j.progress : null;
        if (['queued', 'uploading', 'submitting', 'generating'].includes(j.status)) {
          InkCanvas.updatePlaceholder(id, { stage: j.stage || j.status, percent: frac });
        }
      }
      if (j.status === 'done') {
        clearInterval(timer);
        if (state.activeJob === id) state.activeJob = null;
        showResults(j.files || []);
        $('btnGenerate').disabled = false;
        // 画布上有占位就先落回画布（跨视图也清掉，防止残留假进度）
        const hadPh = canvasReady && window.InkCanvas && InkCanvas.hasPlaceholder(id);
        if (hadPh) InkCanvas.resolvePlaceholder(id, j.files || [], { snap: j.request_snapshot });
        // 工作台视图：没有落画布时才弹页面内预览
        if (document.body.dataset.view === 'work' && !hadPh) {
          const rp = $('resultPreview');
          if (!rp.hidden) rp.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } else if (['error', 'cancelled'].includes(j.status)) {
        clearInterval(timer);
        if (state.activeJob === id) state.activeJob = null;
        if (canvasReady && window.InkCanvas) InkCanvas.failPlaceholder(id, j.error || j.status);
        if (document.body.dataset.view !== 'canvas') {
          if (j.error) alert('出图失败: ' + j.error);
        }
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

  // ② 页面底部结果区（大图 + 下载 + 画布 + 重新生成）
  const sec = $('resultsSection');
  sec.hidden = false;
  $('resultGrid').innerHTML = good.map((f, i) => `
    <div class="result-card">
      <img src="${resultUrl(f)}" data-idx="${i}" alt="生成结果 ${i + 1}">
      <div class="meta">
        <span>${escapeHtml(f.split(/[\\/]/).pop())}</span>
        <span class="card-btns">
          <a href="${resultUrl(f)}" download>下载</a>
          <button class="ghost" data-idx="${i}" data-act="canvas">▦ 画布</button>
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
  $('resultGrid').querySelectorAll('button[data-act="canvas"]').forEach(el => {
    el.addEventListener('click', () => {
      if (!window.InkCanvas) return;
      switchView('canvas');
      const f = state.resultFiles[Number(el.dataset.idx)];
      const n = InkCanvas.addImageNode({ path: f });
      InkCanvas.focusNode(n.id);
    });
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

/* ------------------------------ 视图切换 & 无限画布 ------------------------------ */

let canvasReady = false;
let canvasSel = [];   // 最近一次画布选中（来自 ink:selection）
// 合成组「配对引导」的第一张节点 id 由 canvas.js 的 pairPick 状态持有（单一事实来源），
// app.js 通过 InkCanvas.pairPickActive() 读取，避免两端状态不同步。

function switchView(view) {
  document.body.dataset.view = view;
  $('btnViewWork').classList.toggle('active', view === 'work');
  $('btnViewCanvas').classList.toggle('active', view === 'canvas');
  // CSS 的 display 规则完全由 body[data-view] 控制；hidden 属性仅作双保险
  // （防止 JS 未跑/旧内核属性选择器异常时两个视图同时可见）
  const cv = $('canvasView');
  if (cv) cv.hidden = view !== 'canvas';
  if (view === 'canvas') {
    cv && (cv.hidden = false);   // 注意：hidden 会被 CSS display:grid 覆盖，这里显式清掉避免歧义
    if (window.InkCanvas) {
      if (!canvasReady) { InkCanvas.init(); canvasReady = true; }
      InkCanvas.onShow();
      InkCanvas.refreshAssets();
      // 「◈ 当前垫图」徽标随视图切换同步（画布重载后也能恢复）
      InkCanvas.setRefMarker(state.uploadedPath);
    }
  } else {
    if (!cv || !cv.hidden) {
      const c = $('cvComposer');
      if (c && !c.hidden) closeComposer();   // 切走时收起就地卡片
      const mp = $('cvMorePop');
      if (mp) mp.hidden = true;              // 「⋯ 更多」弹层同样收起
      if (window.InkCanvas && InkCanvas.editActive && InkCanvas.editActive()) InkCanvas.cancelEdit();   // 编辑层随视图收起
    }
    window.scrollTo(0, 0);
  }
}

function bindCanvasEvents() {
  $('btnViewWork').addEventListener('click', () => switchView('work'));
  $('btnViewCanvas').addEventListener('click', () => switchView('canvas'));
  $('btnAllToCanvas').addEventListener('click', () => {
    if (!window.InkCanvas) return;
    switchView('canvas');
    (state.resultFiles || []).forEach(f => InkCanvas.addImageNode({ path: f }));
    InkCanvas.fitAll(true);
  });
  $('cvGenerate').addEventListener('click', generateToCanvas);

  // 画布选中 → 节点操作条
  document.addEventListener('ink:selection', e => {
    canvasSel = (e.detail && e.detail.nodes) || [];
    const bar = $('cvNodeBar');
    if (!bar) return;
    bar.hidden = canvasSel.length === 0;
    $('cvSelCount').textContent = `已选 ${canvasSel.length} 个`;
    const oneImage = canvasSel.length === 1 && canvasSel[0].kind === 'image' && canvasSel[0].path;
    $('cvSetRef').disabled = !oneImage;
    $('cvCompose').disabled = !oneImage;
    if (!oneImage) closeComposer();
    // 合并为新图：选中 ≥2 张本机图片时启用
    const mergeable = canvasSel.filter(n => n.kind === 'image' && n.path).length;
    $('cvMerge').disabled = mergeable < 2;
    $('cvMerge').title = mergeable >= 2
      ? `已选 ${mergeable} 张：先把它们拖摆成想要的拼贴布局（摆放位置=拼合位置），再点本按钮合成一张新 PNG`
      : '选中 2 张以上图片可合并为新图（切分出的块挑选后拼回）';
    if (mergeable >= 2) $('cvGenHint').textContent = `▣ 已选 ${mergeable} 张图——拖动它们摆成想要的拼贴布局（摆放位置=拼合位置），然后点「▣ 合并为新图」合成一张新 PNG`;
    // 风格锚点按钮：单选图片可标记；已标记的显示「取消」态
    const anchorBtn = $('cvAnchorBtn');
    anchorBtn.disabled = !oneImage;
    anchorBtn.classList.toggle('on', oneImage && !!canvasSel[0].styleRef);
    anchorBtn.textContent = oneImage && canvasSel[0].styleRef ? '✧ 已锚定' : '✧ 风格锚点';
    // C 层角色锚点按钮态
    const roleBtn = $('cvRoleBtn');
    roleBtn.disabled = !oneImage;
    roleBtn.classList.toggle('on', oneImage && !!canvasSel[0].role);
    roleBtn.textContent = oneImage && canvasSel[0].role ? '🎯 已钉' : '🎯 角色锚点';
    // 节点编辑器流程按钮态（上游已选时在引导）
    const flowBtn = $('cvFlowBtn');
    flowBtn.classList.toggle('on', !!(window.InkCanvas && InkCanvas.flowPickActive()));
    // 局部微调贴回：选中图带 patchOf（重绘结果）时显示
    const pb = $('cvPasteBack');
    pb.hidden = !(oneImage && canvasSel[0].patchOf);
    refreshPairBtn();
    $('cvSetRef').title = oneImage
      ? '把这张图设为本次生成的垫图（切换到它并沿用当前垫图模式）'
      : '选中 1 张本机图片后可设为垫图';
  });
  $('cvSetRef').addEventListener('click', () => {
    const n = canvasSel[0];
    if (!n || !n.path) return;
    state.uploadedPath = n.path;
    state.analysis = null;
    if ($('refMode').value === 'none') $('refMode').value = 'lineart';
    syncRefMode();
    updateRunStatus();
    // 画布「◈ 当前垫图」徽标转移到这张图
    if (window.InkCanvas) InkCanvas.setRefMarker(n.path);
    // 工作台预览区同步显示这张垫图
    const img = $('previewImg');
    img.src = '/output/' + encodeURIComponent(n.path.split(/[\\/]/).pop());
    img.hidden = false;
    document.querySelector('.dz-inner').hidden = true;
    $('btnAnalyze').disabled = false;
    $('analyzeResult').hidden = true;
    $('cvGenHint').textContent = '垫图已切换为画布选中图：' + (n.label || '');
  });
  $('cvDel').addEventListener('click', () => window.InkCanvas && InkCanvas.deleteSelected());
  $('cvDup').addEventListener('click', () => window.InkCanvas && InkCanvas.duplicateSelected());
  $('cvDown').addEventListener('click', () => window.InkCanvas && InkCanvas.downloadSelected());
  // ▣ 合并为新图：多张图（含切分块）按画布上的实际排布合成一张新 PNG
  $('cvMerge').addEventListener('click', async () => {
    if (!window.InkCanvas) return;
    setGenHint('合并中：按画布排布以原生像素拼合…');
    const r = await InkCanvas.mergeSelected();
    if (r && r.error) setGenHint('合并失败：' + r.error);
    else if (r && r.ok) setGenHint(`已合并 ${r.count} 张 → 新图「${(r.path || '').split(/[\\/]/).pop()}」（摆放位置=拼合位置，来源已连线，可撤销）`);
  });
  $('cvCompose').addEventListener('click', () => {
    const n = canvasSel[0];
    if (n && n.kind === 'image') openComposer(n.id);
  });
  $('cvAnchorBtn').addEventListener('click', () => {
    const n = canvasSel[0];
    if (n && n.kind === 'image') window.InkCanvas && InkCanvas.toggleStyleAnchor(n.id);
  });

  /* ⋯ 更多 菜单：图片编辑族（裁剪/宫格/扩图）+ 生成元数据（再次运行/复制 Prompt）
   * 功能学自 Infinite-Canvas（其声明禁止复制代码），交互与实现全部自研。 */
  function hideMorePop() { const p = $('cvMorePop'); if (p) p.hidden = true; }
  $('cvMore').addEventListener('click', (e) => {
    e.stopPropagation();
    const pop = $('cvMorePop');
    if (!pop) return;
    if (!pop.hidden) { pop.hidden = true; return; }
    const n = canvasSel[0];
    const full = !!(n && n.kind === 'image' && n.path);
    ['cvCrop', 'cvGrid', 'cvOut', 'cvLocal'].forEach(id => { $(id).disabled = !full; });
    const hasGen = !!(full && InkCanvas.nodeById && (InkCanvas.nodeById(n.id) || {})._gen);
    $('cvRerun').disabled = !hasGen;
    $('cvCopyPrompt').disabled = !hasGen;
    let meta = '这张图还没有记录生成参数（旧图或上传图）';
    if (hasGen) {
      const g = (InkCanvas.nodeById(n.id) || {})._gen;
      const bits = [];
      if (g.snap) {
        bits.push(modeLabel(g.snap.ref_mode) + ' · ' + (g.snap.model || '自动') + ' · ' + (g.snap.ratio || '?') + ' · 强度 ' + Number(g.snap.denoise).toFixed(2));
      }
      if (g.raw && g.raw.style) bits.push('画风 ' + g.raw.style);
      else if (g.raw && g.raw.style === '') bits.push('画风 ∅跟随参考图');
      if (g.raw && g.raw.theme) bits.push('主题「' + g.raw.theme.slice(0, 24) + (g.raw.theme.length > 24 ? '…' : '') + '」');
      meta = '生成参数：' + (bits.join(' · ') || '（快照不完整）');
    }
    $('cvMoreMeta').textContent = meta;
    pop.hidden = false;
  });
  document.addEventListener('click', (e) => {
    const pop = $('cvMorePop');
    if (pop && !pop.hidden && !e.target.closest('.cv-more-pop') && !e.target.closest('#cvMore')) pop.hidden = true;
  });
  $('cvCrop').addEventListener('click', () => {
    const n = canvasSel[0]; hideMorePop();
    if (n && n.kind === 'image') InkCanvas.startCrop(n.id);
  });
  $('cvGrid').addEventListener('click', () => {
    const n = canvasSel[0]; hideMorePop();
    if (n && n.kind === 'image') InkCanvas.startGrid(n.id);
  });
  $('cvOut').addEventListener('click', () => {
    const n = canvasSel[0]; hideMorePop();
    if (n && n.kind === 'image') InkCanvas.startOutpaint(n.id);
  });
  $('cvLocal').addEventListener('click', () => {
    const n = canvasSel[0]; hideMorePop();
    if (n && n.kind === 'image') InkCanvas.startLocal(n.id);
  });
  // 局部微调贴回：把重绘结果羽化贴回原图
  $('cvPasteBack').addEventListener('click', async () => {
    const n = canvasSel[0];
    if (!n || !n.patchOf || !window.InkCanvas) return;
    setGenHint('正在把重绘结果羽化贴回原图…');
    try {
      const made = await InkCanvas.pasteBackPatch(n.id);
      setGenHint(made ? '◐ 已贴回原图：新图落在原图右侧，金色连线标注来源' : '贴回失败');
    } catch (e) { setGenHint('贴回失败：' + e.message); }
  });
  $('cvRerun').addEventListener('click', () => {
    const n = canvasSel[0]; hideMorePop();
    if (n) rerunNode(n.id);
  });
  $('cvCopyPrompt').addEventListener('click', async () => {
    const n = canvasSel[0]; hideMorePop();
    if (!n) return;
    const g = (InkCanvas.nodeById(n.id) || {})._gen;
    const p = g && g.snap && g.snap.prompt;
    if (!p) return setGenHint('这张图没有存 Prompt 记录');
    try { await navigator.clipboard.writeText(p); setGenHint('已复制完整 Prompt（' + p.length + ' 字）'); }
    catch (e) { setGenHint('复制失败：' + e.message); }
  });
  function setGenHint(msg) { $('cvGenHint').textContent = msg; }

  /* 再次运行：拿当初的元数据直接回放 /api/generate（LLM 已写好 Prompt，无需重跑） */
  async function rerunNode(nodeId) {
    const full = InkCanvas.nodeById(nodeId);
    const g = full && full._gen;
    if (!g || !g.snap || !g.snap.prompt) return setGenHint('这张图没有完整生成参数，无法再次运行');
    const snap = g.snap;
    // 引用的垫图节点可能已被删：过滤不存在的文件路径（服务端也会兜底）
    const keep = (arr) => (Array.isArray(arr) ? arr : []);
    const inCanvas = document.body.dataset.view === 'canvas';
    setGenHint('再次运行：' + modeLabel(snap.ref_mode) + ' · ' + (snap.model || '自动') + '…');
    try {
      const d = await api('/api/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: snap.prompt,
          // 快照里的 prompt 已是成品：不发送 prompt_ref_mode 锁（等同手写 Prompt 放行）
          images: keep(snap.images),
          extra_refs: keep(snap.extra_refs),
          ratio: snap.ratio, batch: Math.max(1, Math.min(8, snap.batch || 1)),
          use_llm: false,
          ref_mode: snap.ref_mode,
          denoise: snap.denoise_requested != null ? snap.denoise_requested : snap.denoise,
          model: snap.model || undefined,
          note: Object.assign({}, g.raw, { from: 'rerun', src_label: full.label || '' }),
        }),
      });
      if (d.error) throw new Error(d.error);
      if (inCanvas) {
        const sizes = { '1:1': [340, 340], '3:4': [330, 440], '4:3': [440, 330],
          '2:3': [320, 480], '3:2': [480, 320], '16:9': [480, 270], '9:16': [280, 500] };
        const [w, h] = sizes[snap.ratio] || [320, 480];
        InkCanvas.addPlaceholder({ jobId: d.job_id, w, h, label: '再次运行 · ' + (full.label || ''),
          x: full.x + full.w + 90, y: full.y, from: [nodeId],
          meta: Object.assign({}, g.raw, { from: 'rerun' }) });
      }
      pollJob(d.job_id);
    } catch (e) {
      setGenHint('再次运行失败：' + e.message);
    }
  }

  /* 扩图完成 → 自动为结果开 composer（NVAI 原生 outpaint 续画）。
   * openComposer 已识别节点的持久标记 _outpaint，自动设好：原图作底图、
   * 四边扩展量、实测钉死的编辑式 prompt；这里不覆盖它的模式/refs 状态。 */
  window.addEventListener('ink:outpainted', (e) => {
    const d = e.detail || {};
    if (!d.id || !window.InkCanvas) return;
    openComposer(d.id, { skipPair: true });
  });
  // 合成组按钮三态：引导中（picking）→ 高亮等待；已配对 → 「⇄ 已配对」；常规 → 「⇄ 合成组」。
  // 选中 1 张可用（进入引导），选中 2 张可用（直接配对/解除），其余禁用。
  function refreshPairBtn() {
    const pairBtn = $('cvPairBtn');
    if (!pairBtn) return;
    const picking = window.InkCanvas ? InkCanvas.pairPickActive() : null;
    const imgSel = canvasSel.filter(s => s.kind === 'image' && s.path);
    if (picking) {
      pairBtn.disabled = false;
      pairBtn.classList.add('on');
      pairBtn.textContent = '⇄ 再点一张图';
      pairBtn.title = '已选定第一张：现在点击画布上另一张图片即可完成 ⇄ 连线（再点本按钮或按 Esc 取消）';
      return;
    }
    pairBtn.disabled = imgSel.length === 0 || imgSel.length > 2;
    const twoImages = imgSel.length === 2;
    const alreadyPaired = twoImages && Array.isArray(imgSel[0].partners) && imgSel[0].partners.includes(imgSel[1].id);
    pairBtn.classList.toggle('on', alreadyPaired);
    pairBtn.textContent = alreadyPaired ? '⇄ 已配对' : '⇄ 合成组';
    pairBtn.title = twoImages
      ? (alreadyPaired ? '这两张图已配成合成组，点击解除配对' : '把这两张图配成合成组：出现 ⇄ 配对线，生成新图时两张一起参与合成')
      : (imgSel.length === 1 ? '点击本按钮选定第一张，再点另一张图即可完成合成组连线' : '选中 1~2 张图片后可配成合成组');
  }
  $('cvPairBtn').addEventListener('click', () => {
    if (!window.InkCanvas) return;
    const picking = InkCanvas.pairPickActive();
    const imgSel = canvasSel.filter(s => s.kind === 'image' && s.path);
    if (picking) {
      // 引导中再点本按钮 = 取消引导
      InkCanvas.cancelPairPick();
      $('cvGenHint').textContent = '已退出合成组配对引导';
      InkCanvas.refreshSelection();   // 按钮文案回到常规态
      return;
    }
    if (imgSel.length === 1) {
      // 只选了 1 张：进入配对引导，等待用户点击第二张图
      if (InkCanvas.startPairPick(imgSel[0].id)) {
        $('cvGenHint').textContent = '配对引导：已选定第一张，现在点击画布上另一张图片即可完成 ⇄ 连线（按 Esc 或再点本按钮取消）';
        InkCanvas.refreshSelection();
      }
      return;
    }
    if (imgSel.length === 2) {
      const linked = InkCanvas.linkPair(imgSel[0].id, imgSel[1].id);
      InkCanvas.cancelPairPick();
      // 按钮态由 linkPair 内部派发的 ink:selection 自动刷新；这里只给文字反馈
      $('cvGenHint').textContent = linked
        ? '两张图已配成合成组：出现 ⇄ 配对线，生成新图时两张一起参与合成'
        : '已解除这两张图的合成组配对（或配对数已达上限）';
      return;
    }
  });
  /* ---- C 层角色锚点：打开编辑弹窗（读现有值） ---- */
  function openRolePop() {
    if (!window.InkCanvas) return;
    const imgSel = canvasSel.filter(s => s.kind === 'image' && s.path);
    if (imgSel.length !== 1) return alert('请先选中一张图片，再设置角色锚点');
    roleTargetId = imgSel[0].id;
    const cur = InkCanvas.getRoleOf(roleTargetId) || {};
    $('cvRoleIdentity').value = cur.identity || '';
    $('cvRoleSig').value = (cur.signature || []).join('、');
    $('cvRoleNote').value = cur.note || '';
    $('cvRolePop').hidden = false;
  }
  let roleTargetId = null;
  $('cvRoleBtn').addEventListener('click', openRolePop);
  $('cvRoleClose').addEventListener('click', () => { $('cvRolePop').hidden = true; });
  $('cvRoleSave').addEventListener('click', () => {
    if (!roleTargetId || !window.InkCanvas) return;
    const identity = $('cvRoleIdentity').value.trim();
    const signature = $('cvRoleSig').value.trim();
    const note = $('cvRoleNote').value.trim();
    if (!identity) return alert('角色身份不能为空；要解除锚点请点「解除锚点」');
    InkCanvas.setRoleAnchor(roleTargetId, { identity, signature, note });
    $('cvRolePop').hidden = true;
    $('cvGenHint').textContent = '🎯 角色锚点已钉住：' + identity + '，之后就地生成会自动锁定身份，结果图回插画布';
  });
  $('cvRoleClear').addEventListener('click', () => {
    if (!roleTargetId || !window.InkCanvas) return;
    InkCanvas.setRoleAnchor(roleTargetId, null);
    $('cvRolePop').hidden = true;
    $('cvGenHint').textContent = '已解除该图的角色锚点';
  });

  /* ---- 节点编辑器：流程连线（先选上游，再点下游） ---- */
  $('cvFlowBtn').addEventListener('click', () => {
    if (!window.InkCanvas) return;
    const picking = InkCanvas.flowPickActive();
    const imgSel = canvasSel.filter(s => s.kind === 'image' && s.path);
    if (picking) { InkCanvas.cancelFlowPick(); $('cvGenHint').textContent = '已退出流程连线引导'; InkCanvas.refreshSelection(); return; }
    if (imgSel.length !== 1) return alert('流程连线：请只选中一张图作为上游，再点「🔗 连流程」，然后点击下游图');
    if (InkCanvas.startFlowPick(imgSel[0].id)) {
      $('cvGenHint').textContent = '流程引导：已选定上游图，现在点击画布上另一张图作为下游（下游生成时会自动把它当输入垫图）；按 Esc 或再点本按钮取消';
      InkCanvas.refreshSelection();
    }
  });

  function handleNodeClick(e) {
    const d = e.detail || {};
    if (!window.InkCanvas) return;
    // 流程引导优先：点击另一张图即建立有向边
    const flowPick = InkCanvas.flowPickActive();
    if (flowPick && d.kind === 'image' && d.id !== flowPick) {
      const linked = InkCanvas.linkFlow(flowPick, d.id);
      InkCanvas.cancelFlowPick();
      $('cvGenHint').textContent = linked
        ? '🔗 流程边已建立：下游图生成时会自动把上游图作为输入垫图'
        : '流程边已解除（或该下游输入已达上限）';
      return;
    }
    if (flowPick && d.kind === 'image' && d.id === flowPick) {
      $('cvGenHint').textContent = '流程引导：请点击另一张图作为下游';
      return;
    }
    const picking = InkCanvas.pairPickActive();
    if (picking && d.kind === 'image' && d.id !== picking) {
      // 配对引导中点击另一张图：直接完成连线，不打开就地生成卡片
      const linked = InkCanvas.linkPair(picking, d.id);
      InkCanvas.cancelPairPick();
      $('cvGenHint').textContent = linked
        ? '合成组已建立：⇄ 配对线出现，生成新图时两张一起参与合成'
        : '配对未生效（这两张图此前已配对，本次已解除）';
      return;
    }
    if (picking && d.kind === 'image' && d.id === picking) {
      $('cvGenHint').textContent = '配对引导：请点击图片之外的另一张图片（再点「⇄ 合成组」按钮可取消）';
      return;
    }
    if (d.kind === 'image') openComposer(d.id);
  }
  window.addEventListener('ink:nodeclick', handleNodeClick);
  window.addEventListener('ink:camera', positionComposer);
  $('cvCompClose').addEventListener('click', closeComposer);
  $('cvCompTpl').addEventListener('click', (e) => {
    e.stopPropagation();
    const p = $('cvCompTplPanel');
    if (!p) return;
    if (!p.hidden) { p.hidden = true; }
    else { renderTplPanel(); p.hidden = false; }
    positionComposer();   // 面板开合改变卡片高度，重新贴边定位
  });
  $('cvCompGo').addEventListener('click', composerGenerate);
  $('cvCompMode').addEventListener('change', syncCompMode);
  const pairFix = $('cvCompPairFix');
  if (pairFix) pairFix.addEventListener('click', () => {
    $('cvCompMode').value = 'compose';
    syncCompMode();
    setCompStatus('已切回合成组推荐：FLUX 3 双参考编辑式（保人换风）');
  });
  $('cvCompModel').addEventListener('change', updateCompModelHint);
  $('cvCompModelRefresh').addEventListener('click', async () => {
    $('cvCompModelRefresh').disabled = true;
    $('cvCompModelHint').textContent = '正在从 NVAI 刷新模型清单…';
    const before = state.models.length;
    await loadModels(true);   // 内部消化错误：失败时改写工作台 modelHint
    if (state.models.length) fillComposerModel();
    else $('cvCompModelHint').textContent = '刷新失败：请确认 NVAI 已启动（详见工作台「出图模型」旁的提示）。';
    $('cvCompModelRefresh').disabled = false;
  });
  $('cvCompDenoise').addEventListener('input', () => {
    $('cvCompDenoiseVal').textContent = parseFloat($('cvCompDenoise').value).toFixed(2);
  });
  $('cvCompTheme').addEventListener('keydown', e => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); composerGenerate(); }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (window.InkCanvas && InkCanvas.pairPickActive()) {
      InkCanvas.cancelPairPick();
      InkCanvas.refreshSelection();
      $('cvGenHint').textContent = '已退出合成组配对引导';
      return;
    }
    // 编辑模式（裁剪/宫格/扩图）：canvas.js 先按 Esc 收尾并打 _inkEditClosed 标记，
    // 两种情况都不该连带收 composer：①刚被 canvas.js 收掉（标记）②输入框里按 Esc（canvas.js 跳过，状态还在）
    if (e._inkEditClosed) return;
    if (window.InkCanvas && InkCanvas.editActive && InkCanvas.editActive()) return;
    if (!$('cvRolePop').hidden) { $('cvRolePop').hidden = true; return; }
    if (window.InkCanvas && InkCanvas.flowPickActive && InkCanvas.flowPickActive()) { InkCanvas.cancelFlowPick(); InkCanvas.refreshSelection(); $('cvGenHint').textContent = '已退出流程连线引导'; return; }
    const tp = $('cvCompTplPanel');
    if (tp && !tp.hidden) { tp.hidden = true; positionComposer(); return; }
    if (!($('cvMorePop') || {}).hidden) { hideMorePop(); return; }
    if (e.target && e.target.closest && e.target.closest('textarea, input, select')) return;   // 输入框里的 Esc 不关卡片
    if (!$('cvComposer').hidden) closeComposer();
  });
}

/* ------------------------------ 就地生成卡片（composer） ------------------------------
 * 借鉴 tigerowo/infinite-canvas3 的参考内容卡片交互：点画布图片 → 卡片贴着图片弹出，
 * 参考图芯片 + 主题输入 + 画风/模式/画幅/数量/强度 → 直接文生图或图生图，结果落回画布。
 * 结合本项目优势：372 画风全量下拉、垫图模式体系（线稿保形/风格重绘/构图参考）、
 * 本地 LLM 生成 prompt、服务端结构锁与强度硬上限。 */
// refs: {nodeId?, path, src, label, style?}；style=来自画布「风格锚点」，参与合成但不动主垫图模式
const comp = { anchorId: null, refs: [], job: null, promptJob: null };

/* 扩图续画默认主题（老板精修文案）：openComposer 预填与 prompt 拼装共用这一个常量 */
const COMP_OUTPAINT_THEME = '对当前图片进行自然外扩：识别四周的白色空白区域，只沿原画的构图、笔墨、留白与氛围向这些区域延展，'
  + '使新增内容与原画自然衔接，不出现拼接痕迹、边框、裁切或突兀过渡；'
  + '保持原图主体区域不被重绘、压缩或偏移，白色区域必须被真实填充为可继续观看的画面';

function openComposer(nodeId, opt) {
  opt = opt || {};
  const n = window.InkCanvas && InkCanvas.nodeById(nodeId);
  if (!n || n.kind !== 'image') return;
  // 扩图续画场景必须跳过合成组识别：扩图节点（_outpaint 持久标记）若被误判成合成组，
  // 会走 compose 软参考「保人换风」，把补白边主题覆盖掉、原图也不进底图 → 白边填不上。
  // 关键：用节点自身的持久标记判断，而非仅靠调用方 opt.skipPair——否则关掉卡片重开就失效。
  const isOutpaint = !!n._outpaint;
  comp.skipPair = !!opt.skipPair || isOutpaint;
  comp.outpaint = isOutpaint;
  comp.outpaintExt = isOutpaint ? (n._ext || null) : null;
  comp.anchorId = nodeId;
  // 扩图画布：底图用「原图」而非白边预览图；NVAI 原生 outpaint 会从原图四边扩展续画
  if (isOutpaint && n._srcPath) {
    comp.refs = [{ nodeId: n.id, path: n._srcPath, src: n.src, label: n.label || '' }];
  } else {
    comp.refs = (n.path && n.src) ? [{ nodeId: n.id, path: n.path, src: n.src, label: n.label || '' }] : [];
  }
  // 扩图画布：只认这张图本身，绝不并入风格锚点/伙伴（并入即触发合成组误判）
  if (!isOutpaint) {
    // 画布上的风格锚点自动并入本次合成（不含主图自身）
    (window.InkCanvas && InkCanvas.getStyleAnchors() || []).forEach(a => {
      if (a.id !== nodeId && comp.refs.length < 6) {
        comp.refs.push({ nodeId: a.id, path: a.path, src: a.src, label: a.label, style: true });
      }
    });
    // 主图的合成组伙伴自动并入（配过对 = 用户已声明「这两张要一起用」）
    (window.InkCanvas && InkCanvas.getPartnersOf(nodeId) || []).forEach(p => {
      if (p.id !== nodeId && !comp.refs.some(r => r.nodeId === p.id) && comp.refs.length < 6) {
        comp.refs.push({ nodeId: p.id, path: p.path, src: p.src, label: p.label });
      }
    });
    // 节点编辑器：流程上游节点自动并入（有向边 = 用户已声明「上游是下游的输入」）
    (window.InkCanvas && InkCanvas.getFlowInputs(nodeId) || []).forEach(p => {
      if (p.id !== nodeId && !comp.refs.some(r => r.nodeId === p.id) && comp.refs.length < 6) {
        comp.refs.push({ nodeId: p.id, path: p.path, src: p.src, label: p.label, flow: true });
      }
    });
  }
  // C 层角色锚点：本图自身 + 画布全局角色锚点，去重后带入 prompt 身份锁
  comp.roles = [];
  if (window.InkCanvas) {
    const seenRole = new Set();
    const own = InkCanvas.getRoleOf(nodeId);
    if (own && own.identity) { comp.roles.push({ ...own, id: nodeId }); seenRole.add(own.identity); }
    (InkCanvas.getRoleAnchors() || []).forEach(a => {
      if (a.role && a.role.identity && !seenRole.has(a.role.identity)) {
        comp.roles.push(a.role); seenRole.add(a.role.identity);
      }
    });
  }
  const card = $('cvComposer');
  card.hidden = false;
  InkCanvas.setComposerAnchor(nodeId);
  fillComposerSelects();
  // 合成组：打开即自动切「构图参考」，让 FLUX 3 双参考编辑式（保人换风）直接生效
  const isPair = compIsComposite();
  if (isOutpaint) {
    // 扩图续画：每次打开（含手动重开）都强制 img2img 低强度 + 补白主题，可靠复现
    $('cvCompMode').value = 'style';
    $('cvCompDenoise').value = '0.45';
    $('cvCompTheme').value = COMP_OUTPAINT_THEME;
    $('cvCompStyle').value = '';   // 续画不存在换画风：∅ 无强制画风
  } else if (isPair) {
    $('cvCompMode').value = 'compose';
    // 合成组：锚点图就是画风来源，默认「∅ 无强制画风」——
    // 365 画风库是文字指令注入，与锚点的参考图画风指令互相打架（锚点白设/画风混搭）
    $('cvCompStyle').value = '';
  }
  fillComposerModel();
  renderCompRefs();
  syncCompMode();
  if (isOutpaint) {
    $('cvCompDenoiseVal').textContent = '0.45';
    setCompStatus('扩图续画：FLUX 3 原生外扩——原图像素级保留，四边无缝延展（点开即已带好四边扩展量，直接生成）');
  } else {
    setCompStatus(isPair
      ? '合成组已生效：以垫图人物为准，风格锚点只取画风（FLUX 3 双参考编辑式）'
      : '');
  }
  positionComposer();
  $('cvCompTheme').focus();
}

function closeComposer() {
  $('cvComposer').hidden = true;
  const tp = $('cvCompTplPanel');
  if (tp) tp.hidden = true;   // 模板面板随卡片一起收起
  if (window.InkCanvas) InkCanvas.setComposerAnchor(null);
  comp.anchorId = null; comp.refs = []; comp.skipPair = false;
  comp.outpaint = false; comp.outpaintExt = null;
}

function fillComposerSelects() {
  const styleSel = $('cvCompStyle');
  // 首项「∅ 无强制画风」：画风完全交给参考图/锚点（合成组保人换风、扩图续画场景
  // 锚点本身就是画风来源，再选 FA-365 会与之打架）
  if (styleSel.options.length !== state.styles.length + 1 && state.styles.length) {
    styleSel.innerHTML = '<option value="">∅ 无强制画风（跟随参考图）</option>' + state.styles.map(s =>
      `<option value="${escapeHtml(s.number)}">${escapeHtml(s.number)} · ${escapeHtml(s.generation_name)}</option>`).join('');
  }
  if (state.selected) styleSel.value = state.selected;
  const ratioSel = $('cvCompRatio');
  if (!ratioSel.options.length) {
    ratioSel.innerHTML = Array.from($('ratioSelect').options)
      .map(o => `<option value="${o.value}">${o.textContent}</option>`).join('');
  }
  ratioSel.value = $('ratioSelect').value;
  $('cvCompBatch').value = $('batchSelect').value === '3' ? '3' : $('batchSelect').value;
  const dn = parseFloat($('denoise').value);
  $('cvCompDenoise').value = dn; $('cvCompDenoiseVal').textContent = dn.toFixed(2);
  $('cvCompMode').value = $('refMode').value;
}

function renderCompRefs() {
  const box = $('cvCompRef');
  box.innerHTML = comp.refs.map((r, i) => {
    const role = r.style ? '风格·只取画风' : (i === 0 ? '主垫图·保人' : '合成组·参考');
    const roleClass = r.style ? 'cr-role-style' : '';
    return `
    <div class="cr-chip${r.style ? ' cr-style' : ''}" title="${escapeHtml((r.label || ''))}（${escapeHtml(role)}）">
      <img src="${r.src}" alt="">
      <span class="cr-role ${roleClass}">${escapeHtml(role)}</span>
      <button class="cr-x" data-i="${i}" title="移除这张参考" type="button">✕</button>
    </div>`;
  }).join('') +
    `<button class="cr-add" id="cvCompAdd" title="添加本机图片作为额外参考" type="button">＋</button>`;
  box.querySelectorAll('.cr-x').forEach(b => b.addEventListener('click', () => {
    comp.refs.splice(parseInt(b.dataset.i), 1); renderCompRefs(); syncCompMode();
  }));
  box.querySelector('#cvCompAdd').addEventListener('click', () => {
    const fi = document.createElement('input');
    fi.type = 'file'; fi.accept = 'image/*'; fi.multiple = true;
    fi.onchange = async () => {
      for (const f of Array.from(fi.files || [])) {
        try {
          const fd = new FormData(); fd.append('file', f);
          const d = await api('/api/upload', { method: 'POST', body: fd });
          if (d.error) throw new Error(d.error);
          if (comp.refs.length < 4) {
            comp.refs.push({ path: d.path, src: '/output/' + encodeURIComponent(d.name || String(d.path).split(/[\\/]/).pop()), label: d.name || '' });
          }
        } catch (e) { setCompStatus('上传失败: ' + e.message, true); }
      }
      renderCompRefs(); syncCompMode();
    };
    fi.click();
  });
}

/* ---------------- 提示词模板库（学习 Infinite-Canvas 模板库设计，内容水墨向自研） ----------------
 * 分类模板卡 → 一键填入主题框；支持 [计数]/[总数] 占位符搭配循环出图；
 * 「＋存当前」把正在用的主题存成个人模板（localStorage，随画布存档独立）。 */
const TPL_CATS = [
  { name: '构图', items: [
    { t: '三分法构图', p: '画面主体位于三分线交点，前景、中景、远景层次分明，主次有序，视觉重心稳定' },
    { t: '大面积留白', p: '画面保留大面积空白（天头或一侧留白超过三分之一），以虚托实，空灵疏朗，无物处亦是画' },
    { t: '对角线构图', p: '主体沿对角线方向伸展，动势强烈，气脉贯通整幅画面' },
    { t: 'S形深远', p: '溪岸、小径或山势呈 S 形迂回延展，曲径通幽，层层推远，深远之境' },
    { t: '框景借景', p: '透过门洞、窗棂或树枝的缝隙望向主景，框景借景，景中有景' } ] },
  { name: '视角', items: [
    { t: '高远俯瞰', p: '自高处俯瞰群山屋舍，视野开阔，群山俯伏于脚下' },
    { t: '平远江岸', p: '平视远望，江面辽阔，对岸烟树朦胧，平远之境' },
    { t: '仰观飞瀑', p: '自谷底仰望飞瀑直下，绝壁高耸，气势逼人' },
    { t: '近景特写', p: '近景特写主体占据画面大半，纤毫毕现，背景虚化淡出' } ] },
  { name: '光影气氛', items: [
    { t: '晨雾初开', p: '清晨薄雾缭绕林间山头，雾气未散，光线柔和湿润，朦胧含混' },
    { t: '月夜清辉', p: '月色清辉洒落江面屋檐，夜色如水，明暗层次静谧克制' },
    { t: '雨后空明', p: '雨后山色空明，空气澄澈，枝叶湿润带水光，天边云隙透光' },
    { t: '雪意寒林', p: '冬日寒林积雪，天色灰白，寒气肃穆，枯枝负雪挺立' } ] },
  { name: '人物', items: [
    { t: '高士独坐', p: '高士独坐山石或亭中，衣纹简逸，神态萧散，人与自然两忘' },
    { t: '行旅小人', p: '行旅小人穿行山路桥头，人物极小而山川极大，寄身天地之间' },
    { t: '仕女闲趣', p: '仕女凭栏或执扇闲立，姿态娴静，衣带飘逸，神情含蓄' } ] },
  { name: '花鸟', items: [
    { t: '折枝特写', p: '折枝式构图，一枝花鸟自画边探入，枝干苍劲，花朵疏密得当' },
    { t: '寒禽枯枝', p: '一只禽鸟独立枯枝，羽毛蓬松瑟缩，枝梢微颤，荒寒之境' },
    { t: '荷塘清趣', p: '荷叶田田高低错落，荷花半开，水面空阔，清逸脱俗' } ] },
  { name: '山水', items: [
    { t: '烟云供养', p: '山间烟云流动，云断山腰，山体若隐若现，云气生姿' },
    { t: '溪山行旅', p: '主峰堂堂居中，溪桥行旅点缀其间，可居可游，山水大气' },
    { t: '寒江独钓', p: '空旷江面一叶扁舟独钓，远山一抹，极简空寂' } ] },
  { name: '循环·系列', items: [
    { t: '四季系列', p: '同一片山居庭院，春、夏、秋、冬四时之景依次变化', loop: true },
    { t: '计数系列', p: '[计数]枝寒梅斜插粗陶瓶中，瓶中小景渐次丰富', loop: true },
    { t: '晨昏渐进', p: '同一窗景从清晨到薄暮，光线由亮转暗，色调渐暖再转冷', loop: true } ] },
];
const TPL_LS = 'ink.userTpls.v1';

function loadUserTpls() {
  try { return JSON.parse(localStorage.getItem(TPL_LS) || '[]'); } catch (e) { return []; }
}
function saveUserTpls(list) {
  try { localStorage.setItem(TPL_LS, JSON.stringify(list.slice(0, 60))); } catch (e) { /* 满则止 */ }
}

function renderTplPanel() {
  const panel = $('cvCompTplPanel');
  if (!panel) return;
  const cats = TPL_CATS.slice();
  const user = loadUserTpls();
  if (user.length) cats.unshift({ name: '我的', items: user, user: true });
  const cur = panel.dataset.cat || cats[0].name;
  const cat = cats.find(c => c.name === cur) || cats[0];
  const chips = cats.map(c =>
    `<button type="button" class="ctp-tab${c.name === cur ? ' on' : ''}" data-cat="${escapeHtml(c.name)}">${escapeHtml(c.name)}</button>`).join('');
  const cards = cat.items.map((it, i) =>
    `<div class="ctp-card" data-i="${i}" title="${escapeHtml(it.p)}">
      <b>${escapeHtml(it.t)}</b>
      <span>${escapeHtml(it.p.slice(0, 40))}${it.p.length > 40 ? '…' : ''}</span>
      ${it.loop ? '<em class="ctp-loop">可配 [计数] 循环</em>' : ''}
      ${cat.user ? `<button type="button" class="ctp-del" data-del="${i}" title="删除这个个人模板">✕</button>` : ''}
    </div>`).join('');
  panel.innerHTML = `<div class="ctp-tabs">${chips}
      <button type="button" class="ctp-tab ctp-save" id="ctpSave" title="把当前主题框内容存为个人模板">＋ 存当前</button>
      <button type="button" class="ctp-tab ctp-close" id="ctpClose" title="收起模板库">▾</button></div>
    <div class="ctp-grid">${cards || '<div class="ctp-empty">（暂无模板）</div>'}</div>
    <div class="ctp-tip">点卡片即填入主题；主题里写 [计数]/[总数] 再选多张，即循环出图</div>`;
  panel.dataset.cat = cat.name;
  panel.dataset.items = JSON.stringify(cat.items);
  panel.querySelectorAll('.ctp-tab[data-cat]').forEach(b => b.addEventListener('click', () => {
    panel.dataset.cat = b.dataset.cat; renderTplPanel();
  }));
  panel.querySelectorAll('.ctp-card').forEach(card => card.addEventListener('click', (e) => {
    if (e.target.closest('.ctp-del')) return;
    const it = JSON.parse(panel.dataset.items || '[]')[parseInt(card.dataset.i)];
    if (!it) return;
    const ta = $('cvCompTheme');
    ta.value = ta.value.trim() ? ta.value.trim() + '，' + it.p : it.p;
    ta.focus();
    setCompStatus('已填入模板「' + it.t + '」');
  }));
  panel.querySelectorAll('.ctp-del').forEach(b => b.addEventListener('click', () => {
    const list = loadUserTpls();
    list.splice(parseInt(b.dataset.del), 1);
    saveUserTpls(list);
    renderTplPanel();
  }));
  panel.querySelector('#ctpSave').addEventListener('click', () => {
    const t = $('cvCompTheme').value.trim();
    if (!t) return setCompStatus('主题框是空的，没什么可保存', true);
    const list = loadUserTpls();
    list.unshift({ t: t.slice(0, 12) || '自定义', p: t, loop: /\[(计数|总数)\]/.test(t) });
    saveUserTpls(list);
    panel.dataset.cat = '我的';
    renderTplPanel();
    setCompStatus('已存为个人模板（「我的」分类）');
  });
  panel.querySelector('#ctpClose').addEventListener('click', () => { panel.hidden = true; positionComposer(); });
}

/* 当前 composer 是否处于「合成组保人换风」场景：
 * 主图配过对（_pair）或参考里含风格锚点 → 走 FLUX 3 双参考编辑式。 */
function compIsComposite() {
  if (comp.skipPair) return false;
  if (comp.refs.some(r => r.style)) return true;
  const anchor = comp.anchorId && window.InkCanvas ? InkCanvas.nodeById(comp.anchorId) : null;
  return !!(anchor && anchor._pair && anchor._pair.length && comp.refs.length >= 2);
}
/* 合成组徽条 + 强度建议：只反映状态，不强制改模式（用户手动切模式后徽条转警示）。 */
function syncCompPair() {
  const bar = $('cvCompPairBar'); if (!bar) return;
  const isPair = compIsComposite();
  const mode = $('cvCompMode').value;
  const on = isPair && mode === 'compose';
  bar.hidden = !isPair;
  bar.classList.toggle('warn', isPair && !on);
  $('cvCompPairText').textContent = on
    ? '合成组保人换风已生效 · 垫图人物锁定，锚点只取画风'
    : '合成组已就位 · 请切到「构图参考」启用保人换风';
  $('cvCompPairFix').hidden = on;
  if (on) {
    const dn = $('cvCompDenoise');
    if (parseFloat(dn.value) > 0.45) { dn.value = '0.45'; $('cvCompDenoiseVal').textContent = '0.45'; }
  }
}
function syncCompMode() {
  const mode = $('cvCompMode').value;
  const box = $('cvCompDenoiseBox');
  box.classList.toggle('show', mode !== 'none');
  const dn = $('cvCompDenoise');
  if (mode === 'lineart' || mode === 'style') dn.max = '0.75'; else dn.max = '0.95';
  if (parseFloat(dn.value) > parseFloat(dn.max)) dn.value = dn.max;
  $('cvCompDenoiseVal').textContent = parseFloat(dn.value).toFixed(2);
  syncCompPair();
  fillComposerModel();   // 模式变了，模型「是否推荐」标注随之重算
}

/* 就地生成卡片的模型选择：清单来自 NVAI，按当前垫图模式标注每个模型
 * 在本环境（已安装 + 显存 + 能力）下是否推荐。能力规则与后端 pick_model 一致：
 * 线稿保形/风格重绘需 img2img；构图参考需 references>0；不传图任意已安装模型。 */
function compModelCapable(m, mode) {
  if (mode === 'none') return true;
  if (mode === 'compose') return m.references > 0;
  return !!m.img2img;   // lineart / style
}
function compModelIsFlux3(m) {
  return /flux[\s_-]?3/i.test(String(m.name || '') + ' ' + String(m.id || '') + ' ' + String(m.family || ''));
}
// 纯文生图模型（如 MOSS-Image SFT）：既不支持图生图也不支持参考图，只有「不传图」模式能用。
function compModelTextOnly(m) {
  return !m.img2img && !(m.references > 0);
}
function compModelBest(mode) {
  const pool = state.models.filter(m => m.installed && compModelCapable(m, mode));
  // 合成组保人换风：实测 FLUX 3 双参考编辑式是唯一能锁住人物的路径，优先于「官方推荐」
  if (mode === 'compose' && compIsComposite()) {
    const flux = pool.find(m => compModelIsFlux3(m) && (m.references || 0) >= 2);
    if (flux) return flux;
  }
  return pool.find(m => m.recommended) || pool.find(m => m.family === 'qwenimage') || pool[0] || null;
}
function fillComposerModel() {
  const sel = $('cvCompModel');
  if (!sel) return;
  const mode = $('cvCompMode').value;
  if (!state.models.length) {
    sel.innerHTML = '<option value="">正在读取 NVAI 模型…</option>';
    $('cvCompModelHint').textContent = '模型清单还没拉取到：点 ↻ 从 NVAI 刷新（NVAI 未启动时会自动拉起）。';
    return;
  }
  const prev = sel.value;
  const isPair = mode === 'compose' && compIsComposite();
  const best = compModelBest(mode);
  sel.innerHTML = state.models.map(m => {
    const ok = compModelCapable(m, mode);
    const tags = [];
    if (!ok) tags.push(compModelTextOnly(m) ? '✖ 仅不传图可用' : '✖ 当前模式不可用');
    else if (isPair && best && m.id === best.id) tags.push('✔ 合成组首选');
    else tags.push(m.recommended ? '✔ 推荐' : '可用');
    if (m.references > 0) tags.push('参考图×' + m.references);
    if (m.img2img) tags.push('图生图');
    if (m.fits_vram === 'knapp') tags.push('显存紧');
    return `<option value="${escapeHtml(m.id)}">${escapeHtml(m.name)}${tags.length ? ' · ' + tags.join('/') : ''}</option>`;
  }).join('');
  // 合成组强制走最优（FLUX 3），否则保留用户已选（仍可用时），再退到本模式最优
  const keep = isPair ? null : state.models.find(m => m.id === prev && m.installed && compModelCapable(m, mode));
  sel.value = (keep || best || {}).id || '';
  updateCompModelHint();
}
function updateCompModelHint() {
  const el = $('cvCompModelHint');
  if (!el) return;
  const mode = $('cvCompMode').value;
  const m = state.models.find(x => x.id === $('cvCompModel').value);
  if (!m) { el.textContent = ''; return; }
  const modeName = { lineart: '线稿保形', style: '风格重绘', compose: '构图参考', none: '不传图·纯文生图' }[mode] || mode;
  const bits = [m.name];
  const isPairBest = mode === 'compose' && compIsComposite() && compModelBest(mode) && compModelBest(mode).id === m.id;
  if (isPairBest) bits.push('✔ 合成组首选：FLUX 3 双参考编辑式，保住垫图人物只换画风');
  else if (m.recommended) bits.push('NVAI 官方推荐');
  if (compModelCapable(m, mode)) bits.push('✔ 适配当前模式（' + modeName + '）');
  else if (compModelTextOnly(m)) bits.push('✖ 纯文生图模型：不支持垫图/参考图，仅在「不传图」模式可用；当前垫图模式会自动换模型');
  else bits.push('✖ 不适配当前模式：' + (mode === 'compose' ? '不支持参考图合成' : '不支持图生图') + '，生成时会自动换模型');
  if (m.img2img) bits.push('图生图');
  if (m.references > 0) bits.push('参考图最多×' + m.references);
  if (m.steps) bits.push(m.steps + '步');
  if (m.fits_vram === 'knapp') bits.push('显存偏紧（速度下降，偶发 OOM）');
  else if (m.vram_gb) bits.push('显存约 ' + m.vram_gb + 'GB');
  el.textContent = bits.join(' · ') + '。标注实时反映当前 NVAI 环境（已安装/显存/能力），选「✖」项时后端会自动改用本模式推荐模型。';
}

function setCompStatus(msg, isErr) {
  const el = $('cvCompStatus');
  el.textContent = msg || '';
  el.classList.toggle('err', !!isErr);
}

function positionComposer() {
  const card = $('cvComposer');
  if (!card || card.hidden || !window.InkCanvas) return;
  if (!comp.anchorId || !InkCanvas.nodeById(comp.anchorId)) { closeComposer(); return; }
  const r = InkCanvas.nodeScreenRect(comp.anchorId);
  const bs = InkCanvas.boardSize();
  if (!r) return;
  const W = 400, gap = 14, cardH = card.offsetHeight || 320;
  let left = r.right + gap, top = r.top;
  if (left + W > bs.w - 8) left = r.left - W - gap;          // 右侧放不下翻到左侧
  if (left < 8) { left = r.left; top = r.bottom + gap; }     // 两侧都不行放下方
  left = Math.max(8, Math.min(left, bs.w - W - 8));
  top = Math.max(8, Math.min(top, bs.h - cardH - 8));
  card.style.left = left + 'px';
  card.style.top = top + 'px';
}

async function composerGenerate() {
  if (comp.job || comp.promptJob) return;
  if (!window.InkCanvas || !canvasReady) return;
  const theme = $('cvCompTheme').value.trim();
  const mode0 = $('cvCompMode').value;
  // 风格锚点单独一组：参与合成但不顶替主垫图模式
  const styleAnchors = comp.refs.filter(r => r.style && r.path);
  const baseRefs = comp.refs.filter(r => r.path && !r.style).slice(0, 4);
  // 「不传图」模式下若有风格锚点，自动转「构图参考」让锚点真正注入
  const mode = (mode0 === 'none' && styleAnchors.length) ? 'compose' : mode0;
  let refs;
  if (mode === 'none') refs = [];
  else if (mode0 === 'none') refs = styleAnchors.slice(0, 3);          // 纯文生图 + 锚点：只以锚点为参考
  else refs = baseRefs.concat(mode === 'compose' ? styleAnchors : []).slice(0, 5);
  if (mode0 === 'none' && styleAnchors.length) {
    setCompStatus('检测到风格锚点：已自动切到「构图参考」，以锚点作为风格参考合成');
  } else if (styleAnchors.length && mode !== 'none' && mode !== 'compose') {
    setCompStatus('提示：风格锚点连线保留，但「' + modeLabel(mode) + '」模式下不注入风格参考（改用构图参考即可）');
  } else {
    setCompStatus('');
  }
  if (mode === 'none' || !refs.length) {
    if (!theme) return setCompStatus('纯文生图请先输入画面主题', true);
  }
  const styleNum = $('cvCompStyle').value;
  const isOutpaintJob0 = !!comp.outpaint && !!comp.outpaintExt;
  if (!styleNum) {
    // 「∅ 无强制画风」合法的前提是画风有图像来源：锚点 / 垫图 / 扩图底图。
    // 只有「不传图且无锚点」才真的缺画风来源，此时必须选一个 365 画风。
    const styleFromRefs = (mode !== 'none' && refs.length) || styleAnchors.length || isOutpaintJob0;
    if (!styleFromRefs) return setCompStatus('不传图且没有参考图时没有画风来源：请选一个画风，或先设风格锚点/垫图', true);
  } else if (styleAnchors.length && mode === 'compose') {
    // 锚点 + 365 画风双注入会互相争主导：提示但不阻止（用户可能就想混搭）
    setCompStatus('提示：365 画风与锚点画风会同时注入、互相争主导——以锚点为准请改选「∅ 无强制画风」');
  }
  const ratio = $('cvCompRatio').value;
  let batch = parseInt($('cvCompBatch').value);
  const denoise = parseFloat($('cvCompDenoise').value);
  let useTemplate = $('templateMode').checked;

  /* [计数]/[总数] 循环出图（学习 Infinite-Canvas 循环节点，自研重实现）：
   * 主题里写 [计数]/[总数]（如「[计数]枝寒梅」选6张），每轮把占位符换成
   * 1..n / n 再各生成 1 张。每轮都要按替换后的主题重写 Prompt，
   * 自动改用模板 Prompt（LLM 逐轮写太慢），并在状态里说明。 */
  const loopRe = /\[(计数|总数)\]/;
  const isLoop = loopRe.test(theme) && batch > 1;
  if (isLoop && !useTemplate) {
    useTemplate = true;
    setCompStatus('检测到 [计数]/[总数]：循环出图 ' + batch + ' 轮，自动改用模板 Prompt（更快更稳）');
  }
  $('cvCompGo').disabled = true;

  const sizes = { '1:1': [340, 340], '3:4': [330, 440], '4:3': [440, 330],
    '2:3': [320, 480], '3:2': [480, 320], '16:9': [480, 270], '9:16': [280, 500] };
  const [pw, ph] = sizes[ratio] || [320, 480];
  const fromIds = comp.refs.map(r => r.nodeId).filter(Boolean);
  const anchor = InkCanvas.nodeById(comp.anchorId);
  const anchorW = anchor ? anchor.w : 320;

  const subTheme = (t, i, total) => t.replace(/\[计数\]/g, String(i)).replace(/\[总数\]/g, String(total));
  const isOutpaintJob = !!comp.outpaint && !!comp.outpaintExt;
  const outpaintPrompt = 'Extend this image seamlessly beyond all four edges. Continue the exact same '
    + 'brushwork, ink texture, color washes, paper grain and composition into the newly added border '
    + 'areas. The original image in the center must remain pixel-for-pixel unchanged; paint ONLY the '
    + 'newly added outer border so it flows continuously from the existing edges with no seams, no '
    + 'frames and no white gaps. No text, no watermark.';
  const oneShot = async (themeThis, batchThis, roundLabel) => {
    const phNode = InkCanvas.addPlaceholder({
      w: pw, h: ph, label: roundLabel + ' · ' + modeLabel(mode),
      x: anchor ? anchor.x + anchorW + 90 : undefined,
      y: anchor ? anchor.y : undefined,
      from: fromIds,
      roleFrom: (comp.roles || []).map(r => r.id).filter(Boolean),   // C 层：结果图回插时关联角色锚点
      meta: { theme: themeThis, style: styleNum, from: 'composer' },   // 再次运行原材料
    });
    try {
      setCompStatus(isOutpaintJob ? 'AI 扩图续画中（原图保留 + 四边无缝延展）…' : (useTemplate ? '模板生成 Prompt…' : '大模型撰写 Prompt…'));
      updateComposerPh(phNode, '正在生成 Prompt…', 0.08);
      let prompt = null;
      if (isOutpaintJob) {
        // 扩图：用实测钉死的编辑式 prompt，绝不让 LLM/画风模板改写成「保人换风」或纯文生图
        prompt = outpaintPrompt + (themeThis && themeThis !== COMP_OUTPAINT_THEME
          ? ' ' + themeThis : '');
      } else {
        try {
          prompt = await runComposerPrompt(useTemplate ? 'template' : 'llm', mode, refs.length > 0, themeThis);
        } catch (e1) {
          if (useTemplate) throw e1;
          setCompStatus('大模型撰写失败（' + e1.message + '），自动改用模板 Prompt 继续', true);
          updateComposerPh(phNode, 'Prompt 降级为模板，继续出图…', 0.12);
          prompt = await runComposerPrompt('template', mode, refs.length > 0, themeThis);
        }
      }
      setCompStatus('出图中…结果会落在画布上');
      updateComposerPh(phNode, '正在出图…', 0.15);
      const reqBody = {
        prompt,
        prompt_ref_mode: isOutpaintJob ? 'outpaint' : mode,
        images: mode !== 'none' ? refs.map(r => r.path) : [],
        extra_refs: mode !== 'none' ? refs.slice(1).map(r => r.path) : [],
        ratio, batch: batchThis, use_llm: !useTemplate,
        ref_mode: isOutpaintJob ? 'outpaint' : mode, denoise,
        model: isOutpaintJob ? 'flux3-klein-nvfp4' : ($('cvCompModel').value || $('modelSelect').value || undefined),
        note: { theme: themeThis, style: styleNum, from: 'composer', outpaint: isOutpaintJob },
      };
      if (isOutpaintJob) reqBody.outpaint = comp.outpaintExt;   // [left, top, right, bottom] 原生像素
      const g = await api('/api/generate', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reqBody),
      });
      if (g.error) throw new Error(g.error);
      comp.job = g.job_id;
      // 占位已在画布上：把 jobId 挂上去，复用通用 pollJob 的进度/成图闭环
      InkCanvas.attachJob(phNode.id, g.job_id);
      pollJob(g.job_id);
      watchComposerJob(g.job_id);
    } catch (e) {
      // 本轮失败：占位节点标错，不再让假进度挂着
      InkCanvas.failPlaceholderById(phNode.id, e.message);
      throw e;
    }
  };

  try {
    if (!isLoop) {
      await oneShot(theme, batch, '就地生成');
    } else {
      // 循环：串行逐轮（NVAI 单卡并发会拖慢；并发模式暂不提供）
      for (let i = 1; i <= batch; i++) {
        comp.job = null;
        setCompStatus('循环出图 第 ' + i + '/' + batch + ' 轮：「' + subTheme(theme, i, batch).slice(0, 30) + '」');
        await oneShot(subTheme(theme, i, batch), 1, '循环 ' + i + '/' + batch);
      }
      setCompStatus('循环出图已提交 ' + batch + ' 轮，各自出图落画布');
    }
  } catch (e) {
    comp.promptJob = null;
    setCompStatus('失败: ' + e.message, true);
  } finally {
    $('cvCompGo').disabled = false;
  }
}

function updateComposerPh(phNode, stage, percent) {
  if (!phNode) return;
  InkCanvas.updatePlaceholder(phNode.id, { stage, percent });
}

function runComposerPrompt(kind, modeEff, hasRefs, themeOverride) {
  // 发起一次 prompt 任务并等待结果（llm 或 template）；modeEff 是生效的垫图模式
  // themeOverride：循环出图传入本轮替换后的主题（缺省用输入框现值）
  const theme2 = (themeOverride != null ? themeOverride : $('cvCompTheme').value.trim());
  const denoise2 = parseFloat($('cvCompDenoise').value);
  // C 层角色锚点：把画布上钉住的角色身份/标志注入 prompt 身份锁（后端 llm/template 均已支持）
  const roles = (comp.roles || []);
  const identity2 = roles.map(r => r.identity).filter(Boolean).join(' / ');
  const signature2 = [];
  const noteBits = [];
  roles.forEach(r => {
    (r.signature || []).forEach(s => { if (s && signature2.indexOf(s) < 0) signature2.push(s); });
    if (r.note) noteBits.push(r.note);
  });
  return (async () => {
    const d = await api('/api/prompt', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        style: $('cvCompStyle').value,
        theme: theme2 || (hasRefs ? '根据上传的参考图创作一幅画' : ''),
        extra: noteBits.join('；'), ratio: $('cvCompRatio').value,
        reference: modeEff !== 'none' && hasRefs,
        ref_mode: modeEff, denoise: denoise2,
        mode: kind,
        identity: identity2, signature: signature2,
      }),
    });
    if (d.error) throw new Error(d.error);
    comp.promptJob = d.prompt_job_id;
    try { return await waitComposerPrompt(d.prompt_job_id); }
    finally { comp.promptJob = null; }
  })();
}

function waitComposerPrompt(id, phNode) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const t = setInterval(async () => {
      try {
        const p = await api('/api/prompt?id=' + id);
        if (p.status === 'done') { clearInterval(t); resolve(p.prompt); }
        else if (['error', 'cancelled', 'timeout'].includes(p.status)) {
          clearInterval(t); reject(new Error(p.error || ('Prompt ' + p.status)));
        } else updateComposerPh(phNode, '正在撰写 Prompt…（' + Math.round((Date.now() - t0) / 1000) + 's）', 0.1);
      } catch (e) { /* keep polling */ }
    }, 1000);
    // 与后端 prompt_timeout（默认 420s）匹配再留余量：Strata 首次加载模型就可能 3 分钟
    setTimeout(() => { clearInterval(t); reject(new Error('Prompt 超时')); }, 480000);
  });
}

function watchComposerJob(id) {
  const t = setInterval(async () => {
    try {
      const j = await api('/api/job?id=' + id);
      if (j.status === 'done') {
        comp.job = null; clearInterval(t);
        setCompStatus('✓ 完成，结果已落在画布上');
      } else if (['error', 'cancelled'].includes(j.status)) {
        comp.job = null; clearInterval(t);
        setCompStatus('生成失败: ' + (j.error || j.status), true);
      }
    } catch (e) { /* keep polling */ }
  }, 2500);
  setTimeout(() => clearInterval(t), 30 * 60 * 1000);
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
  if (!confirm('⚠️ 此操作会取消所有正在进行的任务、释放 Strata 与 NVAI 显存（NVAI 只停不重启，可手动启动或下次出图自动拉起），确定继续吗？')) return;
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
  bindCanvasEvents();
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
  if (location.search.includes('canvas=1')) switchView('canvas');
})();
