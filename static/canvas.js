/* 画图无限画布 · 无限画布
 * 相机与节点模型遵循三个参考仓库（Infinite-Canvas / infinite-canvas2 / infinite-canvas3）的共同原理：
 *   - 不用 canvas 2D / fabric / konva：节点是绝对定位 div，外层 wrapper 一个 CSS transform 搞定整个场景；
 *   - 坐标系：screen = world * k + pan，world = (screen - pan) / k；
 *   - 缩放永远用「先求光标处世界坐标，再反解 pan」的锚点法（光标指哪，哪就不动）；
 *   - 场景 = JSON（nodes + viewport），持久化到服务端 canvas.json。
 * 借鉴点：光标锚点滚轮缩放（repo2 infinite-canvas.tsx L94-115）、平移 rAF 批量提交（repo2 L172）、
 * 对齐吸附 + 参考线（repo3 canvas-alignment.ts）、minimap 与小地图跳转（repo1 renderMinimap）、
 * 整场快照 undo 栈（repo1 pushUndo）、双指捏合（repo1 touch-mouse.js 的 log 累积思路，Pointer Events 实现）。
 */
(function () {
  'use strict';

  const MIN_K = 0.05, MAX_K = 5;
  const SNAP_PX = 7;            // 对齐吸附阈值（屏幕像素）
  const UNDO_CAP = 60;

  let vp = { x: 0, y: 0, k: 1 };
  let nodes = [];               // {id,kind:'image'|'ph',x,y,w,h,src,path,label,status,percent,stage,jobId}
  const els = new Map();        // id -> DOM
  let sel = new Set();
  let undoStack = [], redoStack = [];
  let board, world, guidesEl, marqueeEl, mini, miniCtx, zoomPctEl, hudEl, linksEl;
  let saveTimer = null;
  let initialized = false;
  let spaceDown = false;
  let composerAnchor = null;    // 就地生成卡片锚定的节点 id（app.js 通过 setComposerAnchor 控制）
  let refMarkPath = null;       // 「当前垫图」徽标：app.js 上传/设为垫图时同步该路径
  // 图片编辑模式（学习 Infinite-Canvas 的裁剪/宫格/扩图交互，自行重实现）：
  //   edit = {mode:'crop'|'out', id, box:{x,y,w,h}}  世界坐标下的选框/扩框
  //   gridOp = {id, cols, rows, cutX:[], cutY:[]}    宫格切割线（分数位置 0..1）
  let edit = null;
  let gridOp = null;
  let editLayer = null;         // 编辑覆盖层（挂在 world 里，自动跟随相机）
  let gridPopNode = null;       // 宫格预设弹窗锚定的节点 id（弹窗本体在 board 层）

  // 交互状态
  const active = new Map();     // pointerId -> {x,y}
  let drag = null;              // {mode:'pan'|'node'|'resize'|'marquee'|'pinch', ...}
  let rafPending = false, rafFn = null;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const byId = (id) => nodes.find(n => n.id === id);
  const escapeXml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /* ---------------- 坐标 ---------------- */
  function screenToWorld(clientX, clientY) {
    const r = board.getBoundingClientRect();
    return { x: (clientX - r.left - vp.x) / vp.k, y: (clientY - r.top - vp.y) / vp.k };
  }
  function worldToScreen(wx, wy) {
    return { x: wx * vp.k + vp.x, y: wy * vp.k + vp.y };
  }
  // 画布视口坐标（board 内、未扣相机）→ world 内局部坐标（编辑覆盖层用，随相机走）
  function boardToWorld(bx, by) {
    return { x: (bx - vp.x) / vp.k, y: (by - vp.y) / vp.k };
  }

  /* ---------------- 相机 ---------------- */
  function applyCamera() {
    world.style.transform = `translate(${vp.x}px, ${vp.y}px) scale(${vp.k})`;
    const g = 48 * vp.k;
    board.style.backgroundSize = `${g}px ${g}px, ${g}px ${g}px`;
    board.style.backgroundPosition = `${vp.x}px ${vp.y}px, ${vp.x}px ${vp.y}px`;
    if (zoomPctEl) zoomPctEl.textContent = Math.round(vp.k * 100) + '%';
    board.classList.toggle('far', vp.k < 0.16);   // LOD：太远时隐藏标签细节
    drawLinks();
    if (composerAnchor) window.dispatchEvent(new CustomEvent('ink:camera'));  // 就地卡片跟随节点
    drawMinimap();
  }

  /* ---------------- 参考连线：参考图节点 → 就地生成的占位节点 ---------------- */
  function drawLinks() {
    if (!linksEl) return;
    const parts = [];
    for (const n of nodes) {
      if (!Array.isArray(n._from) || !n._from.length) continue;
      for (const fid of n._from) {
        const f = byId(fid);
        if (!f) continue;
        const a = worldToScreen(f.x + f.w, f.y + f.h / 2);
        const b = worldToScreen(n.x, n.y + n.h / 2);
        const dx = Math.max(30, (b.x - a.x) * 0.5);
        // 连线配色：角色锚点=金色，风格锚点=赭石，普通垫图=靛蓝
        const col = f._role ? '191,149,32' : (f._styleRef ? '163,74,26' : '24,95,165');
        parts.push(`<path d="M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}" fill="none" stroke="rgba(${col},.55)" stroke-width="1.5" stroke-dasharray="5 4"/>`);
        parts.push(`<circle cx="${a.x}" cy="${a.y}" r="3" fill="rgb(${col})"/><circle cx="${b.x}" cy="${b.y}" r="3" fill="rgb(${col})"/>`);
        if (f._role && f._role.identity) {
          const mid = worldToScreen((f.x + f.w + n.x) / 2, (f.y + f.h / 2 + n.y + n.h / 2) / 2);
          parts.push(`<text x="${mid.x}" y="${mid.y - 8}" text-anchor="middle" font-size="11" fill="#8a6d16" style="paint-order:stroke" stroke="rgba(255,254,250,.9)" stroke-width="3">🎯 ${escapeXml(f._role.identity)}</text>`);
        }
      }
    }
    // 合成组配对线（⇄）：两张图「下一步要一起用来生成新图」，青玉色实线，成对只画一次
    const drawnPair = {};
    for (const n of nodes) {
      if (!Array.isArray(n._pair)) continue;
      for (const pid of n._pair) {
        const key = n.id < pid ? n.id + '|' + pid : pid + '|' + n.id;
        if (drawnPair[key]) continue;
        drawnPair[key] = true;
        const f = byId(pid);
        if (!f) continue;
        // 两张图之间：右侧中点 → 左侧中点（谁在左谁当起点）
        const left = n.x <= f.x ? n : f, right = n.x > f.x ? n : f;
        const a = worldToScreen(left.x + left.w, left.y + left.h / 2);
        const b = worldToScreen(right.x, right.y + right.h / 2);
        const dx = Math.max(30, (b.x - a.x) * 0.4);
        parts.push(`<path d="M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}" fill="none" stroke="rgba(17,110,96,.75)" stroke-width="2.5"/>`);
        parts.push(`<circle cx="${a.x}" cy="${a.y}" r="4" fill="#116e60"/><circle cx="${b.x}" cy="${b.y}" r="4" fill="#116e60"/>`);
        const mid = worldToScreen((left.x + left.w + right.x) / 2, (left.y + left.h / 2 + right.y + right.h / 2) / 2);
        parts.push(`<text x="${mid.x}" y="${mid.y - 8}" text-anchor="middle" font-size="12" fill="#116e60" style="paint-order:stroke" stroke="rgba(255,254,250,.9)" stroke-width="3">⇄ 合成组</text>`);
      }
    }
    // C 层角色锚点来源：结果图 → 角色锚点，金色实线 + 🎯（结果回插画布的可视化关联）
    const roleDrawn = {};
    for (const n of nodes) {
      if (!Array.isArray(n._roleFrom)) continue;
      for (const rid of n._roleFrom) {
        const key = rid + '#' + n.id;
        if (roleDrawn[key]) continue;
        roleDrawn[key] = true;
        const f = byId(rid);
        if (!f) continue;
        const a = worldToScreen(f.x + f.w, f.y + f.h / 2);
        const b = worldToScreen(n.x, n.y + n.h / 2);
        const dx = Math.max(30, (b.x - a.x) * 0.5);
        parts.push(`<path d="M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}" fill="none" stroke="rgba(191,149,32,.85)" stroke-width="2.5"/>`);
        parts.push(`<circle cx="${a.x}" cy="${a.y}" r="4" fill="#bf9520"/><circle cx="${b.x}" cy="${b.y}" r="4" fill="#bf9520"/>`);
        const mid = worldToScreen((f.x + f.w + n.x) / 2, (f.y + f.h / 2 + n.y + n.h / 2) / 2);
        parts.push(`<text x="${mid.x}" y="${mid.y - 10}" text-anchor="middle" font-size="12" fill="#8a6d16" style="paint-order:stroke" stroke="rgba(255,254,250,.9)" stroke-width="3">🎯 身份锁定</text>`);
      }
    }
    // 节点编辑器：有向流程边（上游 → 下游），紫色实线 + 箭头，避免与合成组混淆
    const flowDrawn = {};
    for (const n of nodes) {
      if (!Array.isArray(n._flowIn)) continue;
      for (const fid of n._flowIn) {
        const key = fid + '>' + n.id;
        if (flowDrawn[key]) continue;
        flowDrawn[key] = true;
        const f = byId(fid);
        if (!f) continue;
        const a = worldToScreen(f.x + f.w / 2, f.y + f.h);
        const b = worldToScreen(n.x + n.w / 2, n.y);
        const dy = Math.max(28, (b.y - a.y) * 0.5);
        parts.push(`<path d="M ${a.x} ${a.y} C ${a.x} ${a.y + dy}, ${b.x} ${b.y - dy}, ${b.x} ${b.y}" fill="none" stroke="rgba(116,74,168,.8)" stroke-width="2"/>`);
        // 箭头
        const ah = 7;
        parts.push(`<path d="M ${b.x - ah} ${b.y - ah} L ${b.x} ${b.y} L ${b.x + ah} ${b.y - ah}" fill="none" stroke="rgba(116,74,168,.9)" stroke-width="2"/>`);
        parts.push(`<circle cx="${a.x}" cy="${a.y}" r="3.5" fill="#744aa8"/>`);
      }
    }
    linksEl.innerHTML = parts.join('');
  }

  function zoomAtPoint(sx, sy, factor) {   // sx/sy = board 内屏幕坐标
    const nk = clamp(vp.k * factor, MIN_K, MAX_K);
    const wx = (sx - vp.x) / vp.k, wy = (sy - vp.y) / vp.k;
    vp.k = nk;
    vp.x = sx - wx * nk;
    vp.y = sy - wy * nk;
    applyCamera(); saveSoon();
  }

  function zoomAtCenter(factor) {
    const r = board.getBoundingClientRect();
    zoomAtPoint(r.width / 2, r.height / 2, factor);
  }

  function bboxOf(list) {
    if (!list.length) return null;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const n of list) {
      x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y);
      x1 = Math.max(x1, n.x + n.w); y1 = Math.max(y1, n.y + n.h);
    }
    return { x0, y0, x1, y1 };
  }

  function fitAll(animate) {
    const bb = bboxOf(nodes);
    const r = board.getBoundingClientRect();
    if (!bb) { vp = { x: r.width / 2 - 200, y: r.height / 2 - 150, k: 1 }; applyCamera(); return; }
    const pad = 90;
    const bw = bb.x1 - bb.x0, bh = bb.y1 - bb.y0;
    const k = clamp(Math.min((r.width - pad * 2) / bw, (r.height - pad * 2) / bh), MIN_K, 1.4);
    const target = {
      k,
      x: (r.width - bw * k) / 2 - bb.x0 * k,
      y: (r.height - bh * k) / 2 - bb.y0 * k,
    };
    if (!animate) { vp = target; applyCamera(); saveSoon(); return; }
    flyTo(target);
  }

  // repo2 canvas-view.ts focusNode 的 450ms cubic ease 相机飞行动画
  function flyTo(target) {
    const from = { ...vp }, t0 = performance.now(), dur = 450;
    (function step(t) {
      const p = clamp((t - t0) / dur, 0, 1);
      const e = 1 - Math.pow(1 - p, 3);
      vp.x = from.x + (target.x - from.x) * e;
      vp.y = from.y + (target.y - from.y) * e;
      vp.k = from.k + (target.k - from.k) * e;
      applyCamera();
      if (p < 1) requestAnimationFrame(step); else saveSoon();
    })(t0);
  }

  /* ---------------- 节点渲染 ---------------- */
  function makeNodeEl(n) {
    const d = document.createElement('div');
    d.className = 'cv-node';
    d.dataset.id = n.id;
    if (n.kind === 'ph') {
      d.innerHTML = `
        <div class="cv-ph">
          <div class="cv-spin"></div>
          <div class="cv-ph-label"></div>
          <div class="cv-ph-stage"></div>
          <div class="cv-bar"><span></span></div>
        </div>`;
    } else {
      d.innerHTML = `
        <img draggable="false" alt="">
        <div class="cv-nlabel"></div>
        <div class="cv-anchor-badge">✧ 风格锚点</div>
        <div class="cv-role-badge">🎯 角色锚点</div>
        <div class="cv-flow-badge">🔗 流程节点</div>
        <div class="cv-ref-badge">◈ 当前垫图</div>
        <div class="cv-pair-badge">⇄ 合成组</div>
        <div class="cv-resize" title="拖拽调整大小（Shift 锁比例）"></div>`;
    }
    world.appendChild(d);
    els.set(n.id, d);
    syncNode(n);
    return d;
  }

  function syncNode(n) {
    let el = els.get(n.id);
    if (!el) el = makeNodeEl(n);
    el.style.left = n.x + 'px';
    el.style.top = n.y + 'px';
    el.style.width = n.w + 'px';
    el.style.height = n.h + 'px';
    el.classList.toggle('sel', sel.has(n.id));
    el.classList.toggle('broken', n.status === 'error');
    if (n.kind === 'ph') {
      el.classList.add('ph');
      el.classList.toggle('running', n.status === 'running');
      el.querySelector('.cv-ph-label').textContent = n.label || '生成中…';
      el.querySelector('.cv-ph-stage').textContent =
        n.status === 'error' ? (n.stage || '失败') : (n.status === 'stale' ? '任务已中断（服务重启）' : (n.stage || ''));
      el.querySelector('.cv-bar span').style.width = Math.round((n.percent || 0) * 100) + '%';
    } else {
      el.querySelector('img').src = n.src;
      el.querySelector('img').title = n.label || '';
      el.querySelector('.cv-nlabel').textContent = n.label || '';
      el.classList.toggle('style-anchor', !!n._styleRef);
      el.classList.toggle('role-anchor', !!n._role);
      el.classList.toggle('flow-node', !!(n._flowIn && n._flowIn.length));
      el.classList.toggle('ref-current', !!refMarkPath && n.path === refMarkPath);
      el.classList.toggle('paired', partnersOf(n).length > 0);
      const rb = el.querySelector('.cv-role-badge');
      if (rb) rb.textContent = '🎯 ' + ((n._role && n._role.identity) || '角色锚点');
    }
  }

  function rebuildAll() {
    for (const el of els.values()) el.remove();
    els.clear();
    if (editLayer) { editLayer.remove(); editLayer = null; }   // 撤销/重绘时编辑层一并清掉
    edit = null; gridOp = null; editDrag = null;
    for (const n of nodes) syncNode(n);
    updateSelectionUI();
    drawMinimap();
  }

  /* ---------------- 生成落点：在现有内容右侧找空位 ---------------- */
  function spawnPoint(w, h) {
    const bb = bboxOf(nodes);
    if (!bb) return { x: 40, y: 40 };
    const GAP = 80;
    return { x: bb.x1 + GAP, y: bb.y0 };
  }

  function packRow(list, w, h, x0, y0, gap) {
    // 简单横排；超过 4 张换行
    let x = x0, y = y0, rowH = 0;
    return list.map(() => {
      const p = { x, y };
      x += w + gap; rowH = Math.max(rowH, h);
      return p;
    });
  }

  /* ---------------- 公共 API ---------------- */
  function addImageNode(opt) {
    const name = String(opt.path || opt.src || '').split(/[\\/]/).pop();
    const src = opt.src || ('/output/' + encodeURIComponent(name));
    const node = {
      id: opt.nodeId || uid(), kind: 'image',
      x: 0, y: 0, w: opt.w || 320, h: opt.h || 440,
      src, path: opt.path || null, label: opt.label || name,
      status: 'ok',
    };
    if (opt.x != null) { node.x = opt.x; node.y = opt.y; }
    else { const p = spawnPoint(node.w, node.h); node.x = p.x; node.y = p.y; }
    pushUndo();
    nodes.push(node);
    syncNode(node);
    drawMinimap(); saveSoon();
    // 图片加载完成后按真实比例修正一次（用户没手动 resize 过才修）
    const probe = new Image();
    probe.onload = () => {
      if (!node._userResized && probe.naturalWidth > 0) {
        const ratio = probe.naturalHeight / probe.naturalWidth;
        node.h = Math.round(node.w * ratio);
        syncNode(node); drawMinimap(); saveSoon();
      }
    };
    probe.src = src;
    return node;
  }

  function addPlaceholder(opt) {
    const node = {
      id: opt.nodeId || uid(), kind: 'ph', jobId: opt.jobId || null,
      x: opt.x != null ? opt.x : 0, y: opt.y != null ? opt.y : 0,
      w: opt.w || 300, h: opt.h || 400,
      label: opt.label || '正在出图…', status: 'running', percent: 0, stage: '排队中…',
    };
    if (Array.isArray(opt.from) && opt.from.length) node._from = opt.from.slice(0, 6);
    if (Array.isArray(opt.roleFrom) && opt.roleFrom.length) node._roleFrom = opt.roleFrom.slice(0, 6);
    if (opt.meta) node._rawMeta = opt.meta;   // 主题/画风：resolvePlaceholder 时转存进 _gen
    if (opt.x == null) {
      const p = spawnPoint(node.w, node.h); node.x = p.x; node.y = p.y;
    }
    nodes.push(node);
    syncNode(node); drawLinks(); drawMinimap(); saveSoon();
    return node;
  }

  function findPlaceholder(jobId) {
    return nodes.find(n => n.kind === 'ph' && n.jobId === jobId);
  }

  // composer 先放占位、后拿到 jobId：把任务挂到既有占位节点上，复用通用进度/成图闭环
  function attachJob(nodeId, jobId) {
    const n = byId(nodeId);
    if (!n || n.kind !== 'ph') return false;
    n.jobId = jobId;
    saveSoon();
    return true;
  }

  function failPlaceholderById(nodeId, msg) {
    const n = byId(nodeId);
    if (!n || n.kind !== 'ph') return;
    n.status = 'error'; n.stage = msg || '生成失败';
    syncNode(n); saveSoon();
  }

  function updatePlaceholder(jobId, info) {
    const n = findPlaceholder(jobId);
    if (!n) return;
    if (info.percent != null) n.percent = info.percent;
    if (info.stage) n.stage = info.stage;
    syncNode(n);
  }

  function resolvePlaceholder(jobId, files, meta) {
    const n = findPlaceholder(jobId);
    const pos = n ? { x: n.x, y: n.y, h: n.h } : null;
    const links = (n && Array.isArray(n._from)) ? n._from : null;
    const roleLinks = (n && Array.isArray(n._roleFrom)) ? n._roleFrom : null;
    if (n) removeNodes([n.id], true);
    const list = files || [];
    if (!list.length) { drawMinimap(); return []; }
    const w0 = 360, gap = 60;
    const bb = bboxOf(nodes);
    let base = pos || (bb ? { x: bb.x1 + gap, y: bb.y0 } : { x: 40, y: 40 });
    // 多张按占位高度排一行，宽度按占位高反推
    const eachW = Math.max(240, Math.round((base.h || 400) * 0.72));
    const pts = packRow(list, eachW, base.h || 400, base.x, base.y, gap);
    pushUndo();
    const made = [];
    // 生成元数据（学习 Infinite-Canvas「再次运行/复制提示词」，自研重实现）：
    // meta.snap = 后端实际参数快照；n._rawMeta = 占位时前端存的主题/画风
    const rawMeta = (n && n._rawMeta) || (meta && meta.raw) || null;
    const snap = meta && meta.snap;
    const gen = (snap || rawMeta)
      ? { snap: snap && { prompt: snap.prompt, images: snap.images, extra_refs: snap.extra_refs, ref_mode: snap.ref_mode, model: snap.model, ratio: snap.ratio, width: snap.width, height: snap.height, batch: snap.batch, denoise: snap.denoise, denoise_requested: snap.denoise_requested, use_llm: snap.use_llm, steps: snap.steps },
          raw: rawMeta }
      : null;
    list.forEach((p, i) => {
      const name = String(p).split(/[\\/]/).pop();
      const node = {
        id: uid(), kind: 'image', x: pts[i].x, y: pts[i].y, w: eachW,
        h: base.h || 400, src: '/output/' + encodeURIComponent(name),
        path: String(p), label: name, status: 'ok',
      };
      if (gen) node._gen = gen;
      nodes.push(node); syncNode(node); made.push(node);
    });
    if (links && made.length) made[0]._from = links;   // 成图继承占位的参考连线
    // C 层：成图继承角色锚点来源（金色连线 + 🎯 标注），结果图与角色锚点自动关联
    if (roleLinks && made.length) made[0]._roleFrom = roleLinks;
    // 局部微调：patch 重绘结果继承 _patchOf（原图 + rect），供「贴回原图」
    if (links && made.length) {
      const src = byId(links[0]);
      if (src && src._patchOf) made[0]._patchOf = { ...src._patchOf };
    }
    drawLinks(); drawMinimap(); saveSoon();
    return made;
  }

  function failPlaceholder(jobId, msg) {
    const n = findPlaceholder(jobId);
    if (!n) return;
    n.status = 'error'; n.stage = msg || '生成失败';
    syncNode(n); saveSoon();
  }

  function addResults(files) {
    return resolvePlaceholder('__none__', files); // 无占位时走同一排布逻辑
  }

  /* ---------------- 选择 / 编辑 ---------------- */
  function setSel(ids) {
    for (const id of Array.from(sel)) { const n = byId(id); if (n) syncNode(n); }
    sel = new Set(ids);
    for (const id of sel) { const n = byId(id); if (n) syncNode(n); }
    updateSelectionUI();
  }
  function toggleSel(id, additive) {
    if (additive) { sel.has(id) ? sel.delete(id) : sel.add(id); }
    else { sel = new Set([id]); }
    for (const id of Array.from(sel)) syncNode(byId(id));
    updateSelectionUI();
  }
  function selectedNodes() { return nodes.filter(n => sel.has(n.id)); }

  function updateSelectionUI() {
    const list = selectedNodes();
    const detail = { count: list.length, nodes: list.map(n => ({ id: n.id, path: n.path, label: n.label, kind: n.kind, styleRef: !!n._styleRef, role: n._role || null, flowIn: (n._flowIn || []).slice(), patchOf: n._patchOf || null, localResult: !!n._localResult, paired: partnersOf(n).length > 0, partners: partnersOf(n).slice(), hasGen: !!n._gen })) };
    // 同时向 window 与 document 派发：监听端两版浏览器/加载顺序都覆盖，杜绝事件丢达
    window.dispatchEvent(new CustomEvent('ink:selection', { detail }));
    document.dispatchEvent(new CustomEvent('ink:selection', { detail }));
  }

  /* ---------------- 风格锚点：图片作为「绘画风格参考」参与合成 ---------------- */
  function toggleStyleAnchor(id) {
    const n = byId(id);
    if (!n || n.kind !== 'image') return false;
    pushUndo();
    n._styleRef = !n._styleRef;
    syncNode(n); drawLinks(); saveSoon();
    updateSelectionUI();
    return !!n._styleRef;
  }
  function getStyleAnchors() {
    return nodes.filter(n => n.kind === 'image' && n._styleRef && n.path)
      .map(n => ({ id: n.id, path: n.path, src: n.src, label: n.label || '' }));
  }

  /* ---------------- C 层角色锚点：持久身份锁 + 结果回插 + 编辑式 prompt ----------------
   * 与「风格锚点」不同：角色锚点钉的是「这是谁」（identity + signature），
   * canvas 上任何就地生成都会把它作为 ABSOLUTE PRIORITY 身份锁注入 prompt。 */
  function setRoleAnchor(id, role) {
    const n = byId(id);
    if (!n || n.kind !== 'image') return false;
    pushUndo();
    if (!role) {
      n._role = undefined;                       // 解除
    } else {
      n._role = {
        identity: String(role.identity || '').trim(),
        signature: Array.isArray(role.signature) ? role.signature.map(s => String(s).trim()).filter(Boolean)
          : String(role.signature || '').split(/[、,，]/).map(s => s.trim()).filter(Boolean),
        note: String(role.note || '').trim(),      // 编辑式 prompt 补充（可选）
      };
    }
    syncNode(n); drawLinks(); saveSoon(); updateSelectionUI();
    return !!n._role;
  }
  function getRoleAnchors() {
    return nodes.filter(n => n.kind === 'image' && n._role && n.path)
      .map(n => ({ id: n.id, path: n.path, src: n.src, label: n.label || '', role: n._role }));
  }
  function getRoleOf(id) {
    const n = byId(id);
    return (n && n._role) ? { ...n._role } : null;
  }

  /* ---------------- 节点编辑器：有向流程边（上游 → 下游）----------------
   * 与「合成组」（无向配对）不同：flow 是有向的，上游节点的图作为下游生成的输入。 */
  function linkFlow(fromId, toId) {
    const a = byId(fromId), b = byId(toId);
    if (!a || !b || a.id === b.id || a.kind !== 'image' || b.kind !== 'image') return false;
    if (!a.path) return false;                    // 上游必须有真实图片
    pushUndo();
    const exists = Array.isArray(b._flowIn) && b._flowIn.includes(a.id);
    if (exists) {
      b._flowIn = b._flowIn.filter(x => x !== a.id);
    } else {
      if ((b._flowIn || []).length >= 6) return false;
      b._flowIn = (b._flowIn || []).concat([a.id]);
    }
    if (!b._flowIn.length) b._flowIn = undefined;
    syncNode(b); drawLinks(); saveSoon(); updateSelectionUI();
    return !exists;
  }
  let flowPick = null;       // 流程连线引导：已选定的上游节点 id
  function startFlowPick(id) {
    const n = byId(id);
    flowPick = (n && n.kind === 'image' && n.path) ? id : null;
    for (const m of nodes) if (m.kind === 'image') { const el = els.get(m.id); if (el) el.classList.toggle('flow-pick', m.id === flowPick); }
    return !!flowPick;
  }
  function cancelFlowPick() {
    if (!flowPick) return;
    flowPick = null;
    for (const m of nodes) if (m.kind === 'image') { const el = els.get(m.id); if (el) el.classList.remove('flow-pick'); }
  }
  function getFlowInputs(nodeId) {
    const n = byId(nodeId); if (!n || !Array.isArray(n._flowIn)) return [];
    return n._flowIn.map(pid => {
      const p = byId(pid);
      return (p && p.kind === 'image' && p.path) ? { id: p.id, path: p.path, src: p.src, label: p.label || '' } : null;
    }).filter(Boolean);
  }
  function getFlowOutgoing(nodeId) {
    return nodes.filter(n => Array.isArray(n._flowIn) && n._flowIn.includes(nodeId)).map(n => n.id);
  }

  /* ---------------- 合成组：两张图配对，表示「下一步用这两张一起生成新图」 ---------------- */
  const partnersOf = (n) => (Array.isArray(n._pair) ? n._pair : []);
  let pairPick = null;          // 配对引导模式：已选定的第一张节点 id（app.js 经 startPairPick 控制）
  function startPairPick(id) {
    const n = byId(id);
    pairPick = (n && n.kind === 'image') ? id : null;
    for (const m of nodes) if (m.kind === 'image') { const el = els.get(m.id); if (el) el.classList.toggle('pair-pick', m.id === pairPick); }
    return !!pairPick;
  }
  function cancelPairPick() {
    if (!pairPick) return;
    pairPick = null;
    for (const m of nodes) if (m.kind === 'image') { const el = els.get(m.id); if (el) el.classList.remove('pair-pick'); }
  }
  function linkPair(idA, idB) {
    const a = byId(idA), b = byId(idB);
    if (!a || !b || a.id === b.id || a.kind !== 'image' || b.kind !== 'image') return false;
    pushUndo();
    const linked = partnersOf(a).includes(b.id);
    if (linked) {   // 再点一次 = 解除配对
      a._pair = partnersOf(a).filter(x => x !== b.id) || [];
      b._pair = partnersOf(b).filter(x => x !== a.id);
    } else {
      if (partnersOf(a).length >= 4 || partnersOf(b).length >= 4) return false;   // 每张最多 4 个伙伴
      a._pair = partnersOf(a).concat([b.id]);
      b._pair = partnersOf(b).concat([a.id]);
    }
    if (!a._pair.length) a._pair = undefined;
    if (!b._pair.length) b._pair = undefined;
    syncNode(a); syncNode(b); drawLinks(); saveSoon(); updateSelectionUI();
    return !linked;
  }
  // 某节点的配对伙伴（只返回有文件路径的，供生成时并入 extra_refs）
  function getPartnersOf(nodeId) {
    const n = byId(nodeId); if (!n) return [];
    return partnersOf(n).map(pid => {
      const p = byId(pid);
      return (p && p.kind === 'image' && p.path) ? { id: p.id, path: p.path, src: p.src, label: p.label || '' } : null;
    }).filter(Boolean);
  }

  /* ---------------- 「当前垫图」徽标：app.js 上传/设为垫图时同步路径 ---------------- */
  function setRefMarker(path) {
    refMarkPath = path || null;
    for (const n of nodes) if (n.kind === 'image') syncNode(n);
  }

  function pushUndo() {
    undoStack.push(JSON.stringify(nodes));
    if (undoStack.length > UNDO_CAP) undoStack.shift();
    redoStack.length = 0;
  }
  function undo() {
    if (!undoStack.length) return;
    redoStack.push(JSON.stringify(nodes));
    nodes = JSON.parse(undoStack.pop());
    sel.clear(); rebuildAll(); saveSoon();
  }
  function redo() {
    if (!redoStack.length) return;
    undoStack.push(JSON.stringify(nodes));
    nodes = JSON.parse(redoStack.pop());
    sel.clear(); rebuildAll(); saveSoon();
  }

  function removeNodes(ids, silentUndo) {
    if (!silentUndo) pushUndo();
    const set = new Set(ids);
    nodes = nodes.filter(n => !set.has(n.id));
    for (const id of set) { const el = els.get(id); if (el) el.remove(); els.delete(id); sel.delete(id); }
    if (composerAnchor && set.has(composerAnchor)) { composerAnchor = null; window.dispatchEvent(new CustomEvent('ink:camera')); }
    if (pairPick && set.has(pairPick)) cancelPairPick();
    if ((edit && set.has(edit.id)) || (gridOp && set.has(gridOp.id))) closeEdit();
    // 清理已删节点残留在对端的合成组配对
    for (const n of nodes) {
      if (!Array.isArray(n._pair)) continue;
      const kept = n._pair.filter(pid => !set.has(pid));
      if (kept.length) n._pair = kept; else n._pair = undefined;
    }
    drawLinks();
    updateSelectionUI(); drawMinimap(); saveSoon();
  }
  function deleteSelected() { removeNodes(Array.from(sel)); }
  function duplicateSelected() {
    const list = selectedNodes();
    if (!list.length) return;
    pushUndo();
    const made = [];
    for (const n of list) {
      const c = { ...n, id: uid(), x: n.x + 40, y: n.y + 40 };
      c._pair = undefined;   // 副本不继承合成组配对（配对语义属于原图）
      nodes.push(c); syncNode(c); made.push(c);
    }
    setSel(made.map(m => m.id));
    drawMinimap(); saveSoon();
  }
  function downloadSelected() {
    for (const n of selectedNodes()) {
      if (n.kind !== 'image') continue;
      const a = document.createElement('a');
      a.href = n.src; a.download = (n.label || 'image').replace(/\.[^.]+$/, '') || 'image';
      document.body.appendChild(a); a.click(); a.remove();
    }
  }

  /* ---------------- 图片编辑族：裁剪 / 宫格切分 / 扩图 ----------------
   * 学习 Infinite-Canvas（其 README 声明禁止复制代码商用）的交互设计后自研重实现：
   *   裁剪 = 图上拖框 → ✓ 裁出新节点；宫格 = n×n 切割线（可拖微调）→ ✓ 每块落盘成节点；
   *   扩图 = 向外拖框 → 空白填白合成新图（≤4K）→ 通知 app.js 开 composer 续画。
   * 覆盖层 .cv-edit 挂在 world 内，随相机变换自动跟随；操作条在 board 层不吃缩放。 */
  function ensureEditLayer() {
    if (editLayer) return editLayer;
    editLayer = document.createElement('div');
    editLayer.className = 'cv-edit';
    world.appendChild(editLayer);
    return editLayer;
  }
  function closeEdit() {
    if (editLayer) { editLayer.remove(); editLayer = null; }
    edit = null; gridOp = null; editDrag = null; gridPopNode = null;
    const bar = document.getElementById('cvEditBar');
    if (bar) { bar.hidden = true; bar.innerHTML = ''; }
    const pop = document.getElementById('cvGridPop');
    if (pop) pop.hidden = true;
  }
  function editbar(modeLabel, extraButtons, onApply) {
    const bar = document.getElementById('cvEditBar');
    if (!bar) return;
    bar.hidden = false;
    bar.innerHTML = `<span>${modeLabel}</span>` +
      (extraButtons || []).map(b => `<button type="button" data-eb="${b.id}" title="${b.title || ''}">${b.label}</button>`).join('') +
      `<button type="button" data-eb="__apply" class="apply">✓ 应用</button>` +
      `<button type="button" data-eb="__cancel" class="danger">✕ 取消</button>` +
      '<span class="cv-edit-tip">Esc 取消</span>';
    bar.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
      const k = b.dataset.eb;
      if (k === '__cancel') { closeEdit(); return; }
      if (k === '__apply') { applyEdit(); return; }
      if (extraButtons) { const h = extraButtons.find(x => x.id === k); if (h) h.fn(); }
    }));
  }
  function renderEditLayer() {
    if (!edit) return;
    const n = byId(edit.id);
    if (!n) { closeEdit(); return; }
    const L = ensureEditLayer();
    L.className = 'cv-edit ' + edit.mode;
    L.dataset.id = n.id;
    L.style.left = n.x + 'px'; L.style.top = n.y + 'px';
    L.style.width = n.w + 'px'; L.style.height = n.h + 'px';
    const b = edit.box;   // 世界坐标绝对值
    const rel = { x: b.x - n.x, y: b.y - n.y, w: b.w, h: b.h };
    L.innerHTML = `
      <div class="cv-edit-shade"></div>
      <div class="cv-edit-box" style="left:${rel.x}px;top:${rel.y}px;width:${rel.w}px;height:${rel.h}px">
        <i class="h nw"></i><i class="h ne"></i><i class="h sw"></i><i class="h se"></i>
      </div>` +
      (edit.mode === 'out' ? `<div class="cv-edit-nodebox"></div>` : '');
  }
  function renderGridLayer() {
    if (!gridOp) return;
    const n = byId(gridOp.id);
    if (!n) { closeEdit(); return; }
    const L = ensureEditLayer();
    L.className = 'cv-edit grid';
    L.dataset.id = n.id;
    L.style.left = n.x + 'px'; L.style.top = n.y + 'px';
    L.style.width = n.w + 'px'; L.style.height = n.h + 'px';
    const selCut = gridOp.selCut;
    const parts = [];
    gridOp.cutX.forEach((f, i) => parts.push(`<i class="cv-grid-cut v${selCut && selCut.axis === 'x' && selCut.i === i ? ' sel' : ''}" data-axis="x" data-i="${i}" style="left:${(f * 100).toFixed(3)}%"></i>`));
    gridOp.cutY.forEach((f, i) => parts.push(`<i class="cv-grid-cut h${selCut && selCut.axis === 'y' && selCut.i === i ? ' sel' : ''}" data-axis="y" data-i="${i}" style="top:${(f * 100).toFixed(3)}%"></i>`));
    const bb = bboxOfCellRects(gridOp);
    L.innerHTML = parts.join('') +
      `<div class="cv-grid-count">${(bb.length)} 块 · 拖金线微调 · ＋竖/＋横加线细拆 · 点线再「✕删线」 · ✓ 每块落盘成独立图片</div>`;
  }
  function cellRects(n, op) {
    // 由切割线分数位置算出各块（世界坐标），至少 12px 宽（世界）才算有效块
    // 带 r/c 行号：自由切分跳块时，applyGrid 仍按真实行排布
    const xs = [0].concat(op.cutX, [1]), ys = [0].concat(op.cutY, [1]);
    const rects = [];
    for (let r = 0; r < ys.length - 1; r++)
      for (let c = 0; c < xs.length - 1; c++) {
        const x0 = n.x + xs[c] * n.w, x1 = n.x + xs[c + 1] * n.w;
        const y0 = n.y + ys[r] * n.h, y1 = n.y + ys[r + 1] * n.h;
        if (x1 - x0 < 12 || y1 - y0 < 12) continue;
        rects.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, r, c });
      }
    return rects;
  }
  const bboxOfCellRects = (op) => {
    const n = byId(op.id); if (!n) return [];
    return cellRects(n, op);
  };
  function setGridPreset(cols, rows) {
    if (!gridOp) return;
    gridOp.cols = cols; gridOp.rows = rows;
    gridOp.cutX = Array.from({ length: cols - 1 }, (_, i) => (i + 1) / cols);
    gridOp.cutY = Array.from({ length: rows - 1 }, (_, i) => (i + 1) / rows);
    gridOp.selCut = null;
    renderGridLayer();
  }
  // 自由切分：在空隙中央加一条切割线 / 删除选中的线（每向最多 12 根）
  const CUT_MAX = 12;
  function addCut(axis) {
    if (!gridOp) return;
    const arr = axis === 'x' ? gridOp.cutX : gridOp.cutY;
    if (arr.length >= CUT_MAX) { flashEditError(axis === 'x' ? '竖向切割线最多 ' + CUT_MAX + ' 根' : '横向切割线最多 ' + CUT_MAX + ' 根'); return; }
    const pts = [0].concat(arr, [1]);
    let best = 0, bi = 0;
    for (let i = 0; i < pts.length - 1; i++) { const g = pts[i + 1] - pts[i]; if (g > best) { best = g; bi = i; } }
    const f = pts[bi] + best / 2;
    arr.splice(bi, 0, f);
    arr.sort((a, b) => a - b);
    gridOp.selCut = { axis, i: arr.indexOf(f) };
    renderGridLayer();
  }
  function removeSelCut() {
    if (!gridOp) return;
    const s = gridOp.selCut;
    if (!s) { flashEditError('先点选一条金线（变粗即选中），再点「✕ 删线」'); return; }
    const arr = s.axis === 'x' ? gridOp.cutX : gridOp.cutY;
    arr.splice(s.i, 1);
    gridOp.selCut = null;
    renderGridLayer();
  }

  function startCrop(id, local) {
    const n = byId(id); if (!n || n.kind !== 'image' || !n.path) return;
    closeEdit();
    edit = { mode: 'crop', id, local: !!local,
      box: local
        ? { x: n.x + n.w * 0.25, y: n.y + n.h * 0.25, w: n.w * 0.5, h: n.h * 0.5 }
        : { x: n.x + n.w * 0.1, y: n.y + n.h * 0.1, w: n.w * 0.8, h: n.h * 0.8 } };
    renderEditLayer();
    editbar(local
      ? '◐ 局部微调：框出要重绘的区域，确认后裁出小块 → 对它「就地生成」描述要改成什么 → 结果点「贴回原图」'
      : '✂ 裁剪：图内拖框或拖角调整', []);
  }
  function startOutpaint(id) {
    const n = byId(id); if (!n || n.kind !== 'image') return;
    closeEdit();
    const pad = Math.max(40, n.w * 0.15);
    edit = { mode: 'out', id, box: { x: n.x - pad, y: n.y - pad, w: n.w + pad * 2, h: n.h + pad * 2 } };
    renderEditLayer();
    editbar('⛶ 扩图：向外拖框，空白填白后续画（结果 ≤4096px）', []);
  }
  function startGrid(id) {
    const n = byId(id); if (!n || n.kind !== 'image') return;
    closeEdit();
    gridOp = { id, cols: 2, rows: 2, cutX: [0.5], cutY: [0.5], selCut: null };
    renderGridLayer();
    editbar('▦ 切分：预设起手，再自由加线细拆某块', [
      { id: 'p2', label: '2×2', fn: () => setGridPreset(2, 2) },
      { id: 'p3', label: '3×3', fn: () => setGridPreset(3, 3) },
      { id: 'p4', label: '4×4', fn: () => setGridPreset(4, 4) },
      { id: 'p23', label: '2×3', fn: () => setGridPreset(2, 3) },
      { id: 'p32', label: '3×2', fn: () => setGridPreset(3, 2) },
      { id: 'ax', label: '＋竖线', title: '在最宽的空隙中央加一条竖向切割线（想细拆哪块就落在哪块里）', fn: () => addCut('x') },
      { id: 'ay', label: '＋横线', title: '在最高的空隙中央加一条横向切割线', fn: () => addCut('y') },
      { id: 'rx', label: '✕删线', title: '删除当前选中的金线（点线选中，变粗发白即选中）', fn: () => removeSelCut() },
    ]);
  }

  // 编辑层拖拽（pointerdown 里先于常规节点逻辑拦截）
  let editDrag = null;
  function editPointerDown(e) {
    if (gridOp) {
      const cut = e.target.closest('.cv-grid-cut');
      if (cut) {
        const axis = cut.dataset.axis, i = parseInt(cut.dataset.i);
        gridOp.selCut = { axis, i };   // 按下即选中该线；随后拖动=微调，不拖=只是选中（配「✕删线」）
        editDrag = { kind: 'cut', axis, i, start: screenToWorld(e.clientX, e.clientY), op: gridOp };
        renderGridLayer();
        return true;
      }
      if (!e.target.closest('.cv-grid-cut') && gridOp.selCut) { gridOp.selCut = null; renderGridLayer(); }
      return false;   // 宫格层其余部分不拖（点空白=取消选中线）
    }
    if (!edit) return false;
    const n = byId(edit.id); if (!n) return false;
    const handle = e.target.closest('.cv-edit-box .h');
    if (handle) {
      const cls = ['nw', 'ne', 'sw', 'se'].find(c => handle.classList.contains(c));
      editDrag = { kind: 'move-box', h: cls, orig: { ...edit.box }, start: screenToWorld(e.clientX, e.clientY) };
      return true;
    }
    if (e.target.closest('.cv-edit-box')) {
      editDrag = { kind: 'move-all', orig: { ...edit.box }, start: screenToWorld(e.clientX, e.clientY) };
      return true;
    }
    // 层内空白：重新画框（仅裁剪）/ 扩图也允许拖新框
    const p = screenToWorld(e.clientX, e.clientY);
    editDrag = { kind: 'draw', start: p, cur: p };
    return true;
  }
  function editPointerMove(e) {
    if (!editDrag) return;
    const p = screenToWorld(e.clientX, e.clientY);
    if (editDrag.kind === 'cut') {
      const n = byId(editDrag.op.id); if (!n) return;
      const frac = editDrag.axis === 'x' ? (p.x - n.x) / n.w : (p.y - n.y) / n.h;
      const arr = editDrag.axis === 'x' ? editDrag.op.cutX : editDrag.op.cutY;
      const lo = editDrag.i > 0 ? arr[editDrag.i - 1] + 0.02 : 0.02;
      const hi = editDrag.i < arr.length - 1 ? arr[editDrag.i + 1] - 0.02 : 0.98;
      arr[editDrag.i] = clamp(frac, lo, hi);
      renderGridLayer();
      return;
    }
    const b = edit.box; if (!b) return;
    if (editDrag.kind === 'draw') {
      editDrag.cur = p;
      const x0 = Math.min(editDrag.start.x, p.x), x1 = Math.max(editDrag.start.x, p.x);
      const y0 = Math.min(editDrag.start.y, p.y), y1 = Math.max(editDrag.start.y, p.y);
      if (edit.mode === 'crop') {
        const n = byId(edit.id);
        const cx0 = clamp(x0, n.x, n.x + n.w), cx1 = clamp(x1, n.x, n.x + n.w);
        const cy0 = clamp(y0, n.y, n.y + n.h), cy1 = clamp(y1, n.y, n.y + n.h);
        b.x = cx0; b.y = cy0; b.w = Math.max(20, cx1 - cx0); b.h = Math.max(20, cy1 - cy0);
      } else {
        b.x = x0; b.y = y0; b.w = Math.max(20, x1 - x0); b.h = Math.max(20, y1 - y0);
      }
    } else if (editDrag.kind === 'move-all') {
      const dx = p.x - editDrag.start.x, dy = p.y - editDrag.start.y;
      const n = byId(edit.id);
      let nx = editDrag.orig.x + dx, ny = editDrag.orig.y + dy;
      if (edit.mode === 'crop') {   // 框不能出图
        nx = clamp(nx, n.x, n.x + n.w - b.w);
        ny = clamp(ny, n.y, n.y + n.h - b.h);
      }
      b.x = nx; b.y = ny;
    } else if (editDrag.kind === 'move-box') {
      const dx = p.x - editDrag.start.x, dy = p.y - editDrag.start.y;
      const o = editDrag.orig, n = byId(edit.id);
      let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
      if (editDrag.h.includes('w')) x0 = o.x + dx;
      if (editDrag.h.includes('e')) x1 = o.x + o.w + dx;
      if (editDrag.h.includes('n')) y0 = o.y + dy;
      if (editDrag.h.includes('s')) y1 = o.y + o.h + dy;
      if (edit.mode === 'crop') {
        x0 = clamp(x0, n.x, n.x + n.w); x1 = clamp(x1, n.x, n.x + n.w);
        y0 = clamp(y0, n.y, n.y + n.h); y1 = clamp(y1, n.y, n.y + n.h);
      }
      b.x = Math.min(x0, x1); b.y = Math.min(y0, y1);
      b.w = Math.max(20, Math.abs(x1 - x0)); b.h = Math.max(20, Math.abs(y1 - y0));
    }
    renderEditLayer();
  }
  function editPointerUp() { editDrag = null; }

  /* 应用：canvas 裁/合成 → 上传落盘 → 新节点 */
  function loadImageEl(src) {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('图片读取失败（本机文件还在吗？）'));
      im.src = src;
    });
  }
  function canvasToForm(cv, name) {
    return new Promise((resolve, reject) => {
      cv.toBlob(b => {
        if (!b) { reject(new Error('图片导出失败')); return; }
        const fd = new FormData();
        fd.append('file', new File([b], name, { type: 'image/png' }));
        resolve(fd);
      }, 'image/png');
    });
  }
  async function uploadCanvas(cv, name) {
    const fd = await canvasToForm(cv, name);
    const r = await fetch('/api/upload', { method: 'POST', body: fd });
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    return d;
  }
  // 局部微调：把重绘贴片羽化贴回原图区域（后端 Pillow 合成，不占 GPU）
  async function pasteBackPatch(patchId, feather) {
    const patch = byId(patchId);
    if (!patch || !patch.path || !patch._patchOf) throw new Error('该图不是局部微调重绘结果');
    const info = patch._patchOf;
    const r = await fetch('/api/local-compose', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ base: info.basePath, patch: patch.path, rect: info.rect,
        feather: feather == null ? 0.12 : feather }),
    });
    const d = await r.json();
    if (d.error) throw new Error(d.error);
    const base = byId(info.baseId);
    const made = addImageNode({ path: d.path, src: d.src, name: d.name,
      label: (patch.label || '局部重绘') + '·贴回',
      x: base ? base.x + base.w + 60 : undefined, y: base ? base.y : undefined,
      w: base ? base.w : 320, h: base ? base.h : 440 });
    if (made) { made._from = [info.baseId, patchId]; made._localResult = true; }
    drawLinks(); saveSoon();
    return made;
  }
  function scaleFor(n, src) {
    // 世界 w → 原生像素的倍率（出图节点一般 1:x≈1.x，裁剪按原生像素保清）
    const nat = src.naturalWidth || n.w;
    return nat / n.w;
  }
  async function applyEdit() {
    if (gridOp) return applyGrid();
    if (!edit) return;
    const isLocal = !!edit.local;
    const n = byId(edit.id);
    if (!n || !n.src) { closeEdit(); return; }
    let im;
    try { im = await loadImageEl(n.src); }
    catch (e) { flashEditError(e.message); return; }
    const s = scaleFor(n, im);
    if (edit.mode === 'crop') {
      const b = edit.box;
      const sx = Math.max(0, Math.round((b.x - n.x) * s)), sy = Math.max(0, Math.round((b.y - n.y) * s));
      const sw = Math.max(16, Math.round(b.w * s)), sh = Math.max(16, Math.round(b.h * s));
      const cv = document.createElement('canvas');
      cv.width = Math.min(sw, 4096); cv.height = Math.min(sh, 4096);
      cv.getContext('2d').drawImage(im, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
      let d;
      try { d = await uploadCanvas(cv, (isLocal ? 'local_' : 'crop_') + (n.label || 'image') + '.png'); }
      catch (e) { flashEditError('上传失败：' + e.message); return; }
      const made = addImageNode({ path: d.path, label: d.name, x: n.x + n.w + 60, y: n.y, w: Math.max(160, b.w), h: Math.max(160, b.h) });
      if (made) {
        made._from = [n.id];   // 记住来源，连线可见
        if (isLocal) {
          // 局部微调 patch：记下原图id + 原生像素 rect，供重绘后贴回
          made._patchOf = { baseId: n.id, basePath: n.path,
            rect: { x: sx, y: sy, w: Math.min(sw, 4096), h: Math.min(sh, 4096) } };
        }
      }
      drawLinks();
      closeEdit();
      if (isLocal && made) {
        // 自动打开这个 patch 的就地生成卡片，用户直接描述要改成什么
        window.dispatchEvent(new CustomEvent('ink:nodeclick', { detail: { kind: 'image', id: made.id } }));
      }
    } else {
      // 扩图：按原生像素合成，长边 ≤4096（学习 Infinite-Canvas 的 ≤4K + 空白填白做法）
      const b = edit.box;
      let nw = Math.max(16, Math.round(b.w * s)), nh = Math.max(16, Math.round(b.h * s));
      const over = Math.max(nw, nh) / 4096;
      if (over > 1) { nw = Math.round(nw / over); nh = Math.round(nh / over); }
      // scaleN：初始原生像素 → 限边后的统一缩放；原图在新画布上的位置与尺寸据此换算
      const scaleN = nw / (b.w * s);
      const ox = Math.round((n.x - b.x) * s * scaleN);
      const oy = Math.round((n.y - b.y) * s * scaleN);
      const dw = Math.round(im.naturalWidth * scaleN);
      const dh = Math.round(im.naturalHeight * scaleN);
      const cv = document.createElement('canvas');
      cv.width = nw; cv.height = nh;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, nw, nh);
      ctx.drawImage(im, ox, oy, dw, dh);
      let d;
      try { d = await uploadCanvas(cv, 'outpaint_' + (n.label || 'image') + '.png'); }
      catch (e) { flashEditError('上传失败：' + e.message); return; }
      const made = addImageNode({ path: d.path, label: d.name, x: n.x + n.w + 60, y: n.y, w: Math.max(200, b.w), h: Math.max(200, b.h) });
      // 扩图画布节点：持久标记 + 存原图与四边扩展像素量（供 NVAI 原生 outpaint 一次成型续画）
      if (made) {
        made._from = [n.id];
        made._outpaint = true;
        made._srcPath = n.path;              // 续画底图＝原图（非这张带白边的预览画布）
        const ext = [
          Math.max(0, Math.min(1024, Math.round(ox / scaleN))),   // left
          Math.max(0, Math.min(1024, Math.round(oy / scaleN))),   // top
          Math.max(0, Math.min(1024, Math.round((nw - ox - dw) / scaleN))),  // right
          Math.max(0, Math.min(1024, Math.round((nh - oy - dh) / scaleN))),  // bottom
        ];
        made._ext = ext;
      }
      drawLinks();
      closeEdit();
      // 通知 app.js：扩图结果直接开 composer（NVAI 原生 outpaint 续画），老板不用再手动点
      window.dispatchEvent(new CustomEvent('ink:outpainted', { detail: { id: made && made.id, path: d.path, src: d.src, srcPath: n.path } }));
    }
  }
  async function applyGrid() {
    const op = gridOp;
    const n = byId(op.id);
    if (!n || !n.src) { closeEdit(); return; }
    let im;
    try { im = await loadImageEl(n.src); }
    catch (e) { flashEditError(e.message); return; }
    const rects = cellRects(n, op);
    if (!rects.length) { closeEdit(); return; }
    const s = scaleFor(n, im);
    const made = [];
    pushUndo();
    // 新节点按宫格排布在原图右侧（按 cellRects 真实行号换行，自由切分跳块不乱）
    const gap = 36, ox = n.x + n.w + 70;
    let px = 0, py = 0, rowH = 0;
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      const cv = document.createElement('canvas');
      cv.width = Math.max(16, Math.round(r.w * s)); cv.height = Math.max(16, Math.round(r.h * s));
      cv.getContext('2d').drawImage(im,
        Math.round((r.x - n.x) * s), Math.round((r.y - n.y) * s), cv.width, cv.height,
        0, 0, cv.width, cv.height);
      let d;
      try { d = await uploadCanvas(cv, 'grid_' + (i + 1) + '_' + (n.label || 'image') + '.png'); }
      catch (e) { flashEditError('第 ' + (i + 1) + ' 块上传失败：' + e.message); break; }
      const node = addImageNode({ path: d.path, label: d.name, x: ox + px, y: n.y + py, w: r.w, h: r.h });
      if (node) { node._from = [n.id]; made.push(node); }
      px += r.w + gap; rowH = Math.max(rowH, r.h);
      if (i + 1 >= rects.length || rects[i + 1].r !== r.r) { px = 0; py += rowH + gap; rowH = 0; }   // 按真实行号换行（自由切分跳行不乱）
    }
    drawLinks(); drawMinimap();
    // 切完自动全选所有块：直接拖摆位置就能「▣ 合并为新图」，不用先悟出 Shift 多选
    if (made.length) setSel(made.map(m => m.id));
    closeEdit();
  }
  function flashEditError(msg) {
    const bar = document.getElementById('cvEditBar');
    if (!bar) return;
    let tip = bar.querySelector('.cv-edit-tip');
    if (!tip) { tip = document.createElement('span'); tip.className = 'cv-edit-tip'; bar.appendChild(tip); }
    tip.textContent = '⚠ ' + msg;
    tip.classList.add('err');
  }

  /* ---------------- 合并为新图：多张图按画布上的实际排布合成一张新 PNG ----------------
   * 场景：切分出的块（或多张图）→ 用户挑选若干、在画布上摆成想要的布局 → 点「▣ 合并为新图」。
   * 按各图原生像素合成（长边 ≤4096），新节点 _from 记录全部来源（连线可见、可追溯）。 */
  async function mergeSelected() {
    const list = selectedNodes().filter(n => n.kind === 'image' && n.src && n.path);
    if (list.length < 2) return { error: '请选中至少 2 张图片再合并（Shift 点选或框选）' };
    const minX = Math.min(...list.map(n => n.x)), minY = Math.min(...list.map(n => n.y));
    const maxX = Math.max(...list.map(n => n.x + n.w)), maxY = Math.max(...list.map(n => n.y + n.h));
    let bw = maxX - minX, bh = maxY - minY;
    if (bw < 8 || bh < 8) return { error: '选中图片的排布尺寸太小' };
    // 原生像素倍率取各图最大：最大那张保原生分辨率，其余按画布相对位置摆放
    let s = 1;
    const imgs = [];
    for (const n of list) {
      let im;
      try { im = await loadImageEl(n.src); }
      catch (e) { return { error: '图片读取失败：' + (n.label || n.path) }; }
      s = Math.max(s, scaleFor(n, im));
      imgs.push({ n, im });
    }
    let W = Math.max(16, Math.round(bw * s)), H = Math.max(16, Math.round(bh * s));
    const over = Math.max(W, H) / 4096;
    if (over > 1) { W = Math.round(W / over); H = Math.round(H / over); }
    const k = W / bw;   // 世界坐标 → 新画布像素的统一倍率
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    for (const { n, im } of imgs) {
      ctx.drawImage(im, Math.round((n.x - minX) * k), Math.round((n.y - minY) * k),
        Math.max(1, Math.round(n.w * k)), Math.max(1, Math.round(n.h * k)));
    }
    let d;
    try { d = await uploadCanvas(cv, 'merge_' + list.length + 'in1.png'); }
    catch (e) { return { error: '上传失败：' + e.message }; }
    const made = addImageNode({ path: d.path, label: d.name, x: maxX + 70, y: minY, w: Math.max(200, bw), h: Math.max(200, bh) });
    if (made) made._from = list.map(n => n.id).slice(0, 8);
    // 合并后选中结果图（方便接着就地生成/下载），来源块取消选中
    setSel(made ? [made.id] : []);
    drawLinks(); drawMinimap(); saveSoon();
    return { ok: true, id: made && made.id, path: d.path, count: list.length };
  }

  /* ---------------- 对齐吸附（repo3 canvas-alignment.ts） ---------------- */
  function snapDelta(primary, others) {
    // 每个节点取边/中 3 点 × 2 轴，与静止节点 3×3 候选比对，取最近
    const th = SNAP_PX / vp.k;
    const candX = [primary.x, primary.x + primary.w / 2, primary.x + primary.w];
    const candY = [primary.y, primary.y + primary.h / 2, primary.y + primary.h];
    let bestX = null, bestY = null;
    for (const o of others) {
      const oX = [o.x, o.x + o.w / 2, o.x + o.w];
      const oY = [o.y, o.y + o.h / 2, o.y + o.h];
      for (const px of candX) for (const ox of oX) {
        const d = ox - px;
        if (Math.abs(d) <= th && (!bestX || Math.abs(d) < Math.abs(bestX.d))) bestX = { d, at: ox };
      }
      for (const py of candY) for (const oy of oY) {
        const d = oy - py;
        if (Math.abs(d) <= th && (!bestY || Math.abs(d) < Math.abs(bestY.d))) bestY = { d, at: oy };
      }
    }
    return { dx: bestX ? bestX.d : 0, dy: bestY ? bestY.d : 0, gx: bestX && bestX.at, gy: bestY && bestY.at };
  }
  function showGuides(gx, gy) {
    guidesEl.innerHTML = '';
    if (gx) {
      const s = worldToScreen(gx, 0);
      const l = document.createElement('div');
      l.className = 'guide v'; l.style.left = s.x + 'px';
      guidesEl.appendChild(l);
    }
    if (gy) {
      const s = worldToScreen(0, gy);
      const l = document.createElement('div');
      l.className = 'guide h'; l.style.top = s.y + 'px';
      guidesEl.appendChild(l);
    }
  }

  /* ---------------- 指针交互 ---------------- */
  function onPointerDown(e) {
    if (e.target.closest('.cv-minimap') || e.target.closest('.cv-toolbar') || e.target.closest('.cv-nodebar') || e.target.closest('.cv-composer') || e.target.closest('.cv-editbar') || e.target.closest('.cv-more-pop')) return;
    // 编辑模式（裁剪/宫格/扩图）优先：层内拖框/拖线，层外点击不选中不弹卡片
    if (edit || gridOp) {
      const layer = e.target.closest('.cv-edit');
      const tgtId = edit ? edit.id : gridOp.id;
      if (layer && layer.dataset.id === tgtId && editPointerDown(e)) return;
      return;
    }
    board.setPointerCapture && board.setPointerCapture(e.pointerId);
    active.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (active.size === 2) {   // 双指捏合（repo1 touch-mouse 思路）
      drag = null;
      const pts = Array.from(active.values());
      const r = board.getBoundingClientRect();
      const mid = { x: (pts[0].x + pts[1].x) / 2 - r.left, y: (pts[0].y + pts[1].y) / 2 - r.top };
      drag = {
        mode: 'pinch',
        d0: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        k0: vp.k,
        midWorld: { x: (mid.x - vp.x) / vp.k, y: (mid.y - vp.y) / vp.k },
      };
      return;
    }
    const nodeEl = e.target.closest('.cv-node');
    if (nodeEl && !spaceDown) {
      const id = nodeEl.dataset.id;
      if (!sel.has(id)) toggleSel(id, e.shiftKey);
      else if (e.shiftKey) { toggleSel(id, true); return; }
      if (e.target.closest('.cv-resize')) {
        const n = byId(id);
        drag = { mode: 'resize', id, orig: { ...n }, start: screenToWorld(e.clientX, e.clientY), aspect: n.w / n.h, moved: false };
      } else {
        const ids = Array.from(sel);
        drag = {
          mode: 'node', ids,
          start: screenToWorld(e.clientX, e.clientY),
          orig: Object.fromEntries(ids.map(i => { const n = byId(i); return [i, { x: n.x, y: n.y }]; })),
          snapshot: JSON.stringify(nodes), moved: false,
        };
      }
      return;
    }
    // 空白处：Shift = 框选，否则平移
    if (e.shiftKey && !spaceDown && e.button === 0) {
      drag = { mode: 'marquee', sx: e.clientX, sy: e.clientY };
      marqueeEl.hidden = false;
    } else {
      drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, ox: vp.x, oy: vp.y, moved: false };
    }
  }

  function onPointerMove(e) {
    if (active.has(e.pointerId)) active.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (editDrag) { editPointerMove(e); return; }
    if (!drag) return;
    if (drag.mode === 'pinch') {
      if (active.size < 2) return;
      const pts = Array.from(active.values());
      const r = board.getBoundingClientRect();
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (!d || !drag.d0) return;
      const mid = { x: (pts[0].x + pts[1].x) / 2 - r.left, y: (pts[0].y + pts[1].y) / 2 - r.top };
      const nk = clamp(drag.k0 * (d / drag.d0), MIN_K, MAX_K);
      vp.k = nk;
      vp.x = mid.x - drag.midWorld.x * nk;
      vp.y = mid.y - drag.midWorld.y * nk;
      schedule(() => applyCamera());
      return;
    }
    if (drag.mode === 'pan') {
      const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      vp.x = drag.ox + dx; vp.y = drag.oy + dy;
      schedule(() => applyCamera());   // repo2：rAF 批量提交，避免每个 move 强制 layout
      return;
    }
    if (drag.mode === 'node') {
      const cur = screenToWorld(e.clientX, e.clientY);
      let dx = cur.x - drag.start.x, dy = cur.y - drag.start.y;
      if (Math.abs(dx * vp.k) + Math.abs(dy * vp.k) > 2) drag.moved = true;
      const primary = byId(drag.ids[0]);
      if (primary) {
        const others = nodes.filter(n => !sel.has(n.id) && n.kind === 'image');
        const movedP = { ...primary, x: drag.orig[primary.id].x + dx, y: drag.orig[primary.id].y + dy };
        const snap = snapDelta(movedP, others);
        dx += snap.dx; dy += snap.dy;
        showGuides(snap.gx, snap.gy);
      }
      schedule(() => {
        for (const id of drag.ids) {
          const n = byId(id); if (!n) continue;
          n.x = drag.orig[id].x + dx; n.y = drag.orig[id].y + dy;
          syncNode(n);
        }
        drawLinks();
        if (composerAnchor) window.dispatchEvent(new CustomEvent('ink:camera'));
        drawMinimap();
      });
      return;
    }
    if (drag.mode === 'resize') {
      const n = byId(drag.id); if (!n) return;
      const cur = screenToWorld(e.clientX, e.clientY);
      let w = drag.orig.w + (cur.x - drag.start.x);
      let h = drag.orig.h + (cur.y - drag.start.y);
      if (e.shiftKey && drag.aspect) h = w / drag.aspect;
      n.w = Math.max(60, Math.round(w));
      n.h = Math.max(60, Math.round(h));
      n._userResized = true;
      drag.moved = true;
      schedule(() => { syncNode(n); drawMinimap(); });
      return;
    }
    if (drag.mode === 'marquee') {
      const r = board.getBoundingClientRect();
      const x = Math.min(drag.sx, e.clientX) - r.left, y = Math.min(drag.sy, e.clientY) - r.top;
      const w = Math.abs(e.clientX - drag.sx), h = Math.abs(e.clientY - drag.sy);
      Object.assign(marqueeEl.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' });
      drag.cur = { x: e.clientX, y: e.clientY };
    }
  }

  function onPointerUp(e) {
    active.delete(e.pointerId);
    if (editDrag) { editPointerUp(); return; }
    if (!drag) return;
    const d = drag; drag = null;
    guidesEl.innerHTML = '';
    if (d.mode === 'node' && d.moved) { undoStack.push(d.snapshot); if (undoStack.length > UNDO_CAP) undoStack.shift(); redoStack.length = 0; saveSoon(); }
    if (d.mode === 'node' && !d.moved) {
      // 点击节点但未拖动：派发 nodeclick，供 app.js 弹「就地生成卡片」（借鉴 infinite-canvas3 composer）
      const n = byId(d.ids[0]);
      if (n) window.dispatchEvent(new CustomEvent('ink:nodeclick', {
        detail: { id: n.id, kind: n.kind, path: n.path, src: n.src, label: n.label },
      }));
    }
    if (d.mode === 'resize' && d.moved) saveSoon();
    if (d.mode === 'pan') { if (!d.moved) setSel([]); saveSoon(); }
    if (d.mode === 'marquee') {
      marqueeEl.hidden = true;
      if (!d.cur) { setSel([]); return; }
      const a = screenToWorld(Math.min(d.sx, d.cur.x), Math.min(d.sy, d.cur.y));
      const b = screenToWorld(Math.max(d.sx, d.cur.x), Math.max(d.sy, d.cur.y));
      const hit = nodes.filter(n => n.x < b.x && n.x + n.w > a.x && n.y < b.y && n.y + n.h > a.y);
      setSel(hit.map(n => n.id));
    }
  }

  function schedule(fn) {
    rafFn = fn;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; rafFn && rafFn(); });
  }

  function onWheel(e) {
    e.preventDefault();
    const r = board.getBoundingClientRect();
    const factor = Math.pow(1.1, -clamp(e.deltaY, -240, 240) / 100);
    zoomAtPoint(e.clientX - r.left, e.clientY - r.top, factor);
  }

  /* ---------------- Minimap ---------------- */
  let miniT = null;
  function drawMinimap() {
    if (!miniCtx) return;
    const W = mini.width, H = mini.height;
    miniCtx.clearRect(0, 0, W, H);
    const r = board.getBoundingClientRect();
    const view = { x0: -vp.x / vp.k, y0: -vp.y / vp.k, x1: (r.width - vp.x) / vp.k, y1: (r.height - vp.y) / vp.k };
    const bb = bboxOf(nodes) || view;
    const x0 = Math.min(bb.x0, view.x0), y0 = Math.min(bb.y0, view.y0);
    const x1 = Math.max(bb.x1, view.x1), y1 = Math.max(bb.y1, view.y1);
    const s = Math.min((W - 8) / (x1 - x0 || 1), (H - 8) / (y1 - y0 || 1));
    const offX = 4 - x0 * s, offY = 4 - y0 * s;
    miniT = { s, offX, offY };
    miniCtx.fillStyle = 'rgba(24,95,165,.14)';
    miniCtx.fillRect((view.x0) * s + offX, (view.y0) * s + offY, (view.x1 - view.x0) * s, (view.y1 - view.y0) * s);
    for (const n of nodes) {
      miniCtx.fillStyle = n.kind === 'ph' ? (n.status === 'running' ? '#b7791f' : '#a32d2d') :
        (sel.has(n.id) ? '#185fa5' : 'rgba(38,36,31,.55)');
      miniCtx.fillRect(n.x * s + offX, n.y * s + offY, Math.max(2, n.w * s), Math.max(2, n.h * s));
    }
    miniCtx.strokeStyle = '#a32d2d';
    miniCtx.lineWidth = 1.5;
    miniCtx.strokeRect(view.x0 * s + offX, view.y0 * s + offY, (view.x1 - view.x0) * s, (view.y1 - view.y0) * s);
  }
  function minimapClick(e) {
    if (!miniT) return;
    const r = mini.getBoundingClientRect();
    const wx = (e.clientX - r.left - miniT.offX) / miniT.s;
    const wy = (e.clientY - r.top - miniT.offY) / miniT.s;
    const br = board.getBoundingClientRect();
    flyTo({ k: vp.k, x: br.width / 2 - wx * vp.k, y: br.height / 2 - wy * vp.k });
  }

  /* ---------------- 持久化：服务端 canvas.json + localStorage 双保险 ---------------- */
  function saveSoon() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 700);
  }
  function saveNow() {
    const data = {
      v: 1, viewport: vp,
      nodes: nodes.slice(-800).map(n => ({
        id: n.id, kind: n.kind, x: Math.round(n.x), y: Math.round(n.y),
        w: Math.round(n.w), h: Math.round(n.h), src: n.src, path: n.path,
        label: n.label, status: n.status, percent: n.percent, stage: n.stage, jobId: n.jobId,
        from: Array.isArray(n._from) ? n._from : undefined,
        roleFrom: Array.isArray(n._roleFrom) && n._roleFrom.length ? n._roleFrom : undefined,
        styleRef: n._styleRef || undefined,
        role: n._role || undefined,
        flowIn: Array.isArray(n._flowIn) && n._flowIn.length ? n._flowIn : undefined,
        pair: Array.isArray(n._pair) && n._pair.length ? n._pair : undefined,
        outpaint: n._outpaint || undefined,
        patchOf: n._patchOf || undefined,
        ext: n._ext || undefined,
        srcPath: n._srcPath || undefined,
        gen: n._gen || undefined,
      })),
    };
    try { localStorage.setItem('ink-canvas', JSON.stringify(data)); } catch (e) { /* 空间满 */ }
    fetch('/api/canvas', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    }).catch(() => { /* 离线时靠 localStorage */ });
  }
  async function load() {
    let data = null;
    try {
      const r = await fetch('/api/canvas');
      data = await r.json();
      if (data && data.error) data = null;
    } catch (e) { /* 用本地 */ }
    if (!data || !Array.isArray(data.nodes)) {
      try { data = JSON.parse(localStorage.getItem('ink-canvas') || 'null'); } catch (e) { data = null; }
    }
    if (data) {
      const norm = (n) => ({
        ...n,
        _from: Array.isArray(n.from) ? n.from : undefined,
        _roleFrom: Array.isArray(n.roleFrom) && n.roleFrom.length ? n.roleFrom : undefined,
        _styleRef: !!n.styleRef,
        _role: n.role ? {
          identity: String(n.role.identity || ''),
          signature: Array.isArray(n.role.signature) ? n.role.signature : [],
          note: String(n.role.note || ''),
        } : undefined,
        _flowIn: Array.isArray(n.flowIn) && n.flowIn.length ? n.flowIn : undefined,
        _pair: Array.isArray(n.pair) && n.pair.length ? n.pair : undefined,
        _outpaint: !!n.outpaint,
        _patchOf: n.patchOf || undefined,
        _ext: n.ext || undefined,
        _srcPath: n.srcPath || undefined,
        _gen: n.gen || undefined,
        status: n.status === 'running' ? 'stale' : (n.status || 'ok'),
      });
      const incoming = (data.nodes || []).map(norm);
      if (!nodes.length) {
        nodes = incoming;
        if (data.viewport) vp = { x: data.viewport.x || 0, y: data.viewport.y || 0, k: clamp(data.viewport.k || 1, MIN_K, MAX_K) };
      } else {
        // fetch 返回前用户已经往画布加了图：合并去重，不覆盖、不移相机
        const ids = new Set(nodes.map(n => n.id));
        nodes = incoming.filter(n => !ids.has(n.id)).concat(nodes);
      }
      rebuildAll();
    }
    applyCamera();
  }

  /* ---------------- 素材库（本机 output 全量） ---------------- */
  async function refreshAssets() {
    const grid = document.getElementById('cvAssetsGrid');
    if (!grid) return;
    grid.innerHTML = '<div class="cv-asset-empty">读取本机图片…</div>';
    try {
      const r = await fetch('/api/assets');
      const d = await r.json();
      const list = d.assets || [];
      if (!list.length) { grid.innerHTML = '<div class="cv-asset-empty">还没有图片，先出图或上传。</div>'; return; }
      grid.innerHTML = list.map(a => `
        <div class="cv-asset" data-src="/output/${encodeURIComponent(a.name)}" data-path="${a.path}" title="${a.name}&#10;${a.when}">
          <img src="/output/${encodeURIComponent(a.name)}" loading="lazy" alt="">
          <span>${a.kind === 'upload' ? '垫图' : '出图'}</span>
        </div>`).join('');
      grid.querySelectorAll('.cv-asset').forEach(el => {
        el.addEventListener('click', () => {
          const r0 = board.getBoundingClientRect();
          addImageNode({ path: el.dataset.path, src: el.dataset.src,
            x: (r0.width / 2 - vp.x) / vp.k - 160 + Math.random() * 40,
            y: (r0.height / 2 - vp.y) / vp.k - 220 + Math.random() * 40 });
        });
      });
    } catch (e) {
      grid.innerHTML = '<div class="cv-asset-empty">素材读取失败：' + e.message + '</div>';
    }
  }

  /* ---------------- 键盘 ---------------- */
  function onKeyDown(e) {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
    if (document.body.dataset.view !== 'canvas') return;
    if (e.code === 'Space') { spaceDown = true; board.classList.add('space'); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') { e.preventDefault(); duplicateSelected(); return; }
    if (e.key === 'Delete' || e.key === 'Backspace') { deleteSelected(); return; }
    if (e.key === 'f' || e.key === 'F') { fitAll(true); return; }
    if (e.key === '0') { zoomAtCenter(1 / vp.k); return; }
    if (e.key === '+' || e.key === '=') { zoomAtCenter(1.2); return; }
    if (e.key === '-') { zoomAtCenter(1 / 1.2); return; }
    if (e.key === 'Escape') {
      if (edit || gridOp) { closeEdit(); e._inkEditClosed = true; }   // 消费标记：app.js 不再连带收 composer
      else setSel([]);
    }
  }
  function onKeyUp(e) {
    if (e.code === 'Space') { spaceDown = false; board.classList.remove('space'); }
  }

  /* ---------------- 拖拽/粘贴图片上画布 ---------------- */
  function boardDropUpload(e) {
    const files = Array.from(e.dataTransfer.files || []).filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    e.preventDefault();
    const pos = screenToWorld(e.clientX, e.clientY);
    files.forEach((f, i) => {
      const fd = new FormData(); fd.append('file', f);
      fetch('/api/upload', { method: 'POST', body: fd })
        .then(r => r.json())
        .then(d => {
          if (d.error) return;
          addImageNode({ path: d.path, label: d.name, x: pos.x + i * 40, y: pos.y + i * 40 });
        });
    });
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    if (initialized) return;
    initialized = true;
    board = document.getElementById('cvBoard');
    world = document.getElementById('cvWorld');
    guidesEl = document.getElementById('cvGuides');
    marqueeEl = document.getElementById('cvMarquee');
    mini = document.getElementById('cvMinimap');
    miniCtx = mini.getContext('2d');
    zoomPctEl = document.getElementById('cvZoomPct');
    linksEl = document.getElementById('cvLinks');
    if (!board || !world) return;

    board.addEventListener('wheel', onWheel, { passive: false });
    board.addEventListener('pointerdown', onPointerDown);
    board.addEventListener('pointermove', onPointerMove);
    board.addEventListener('pointerup', onPointerUp);
    board.addEventListener('pointercancel', onPointerUp);
    mini.addEventListener('click', minimapClick);
    board.addEventListener('dragover', e => e.preventDefault());
    board.addEventListener('drop', boardDropUpload);
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('keyup', onKeyUp);
    window.addEventListener('beforeunload', () => { try { saveNow(); } catch (e) {} });

    document.getElementById('cvFit').addEventListener('click', () => fitAll(true));
    document.getElementById('cvZoomIn').addEventListener('click', () => zoomAtCenter(1.25));
    document.getElementById('cvZoomOut').addEventListener('click', () => zoomAtCenter(1 / 1.25));
    document.getElementById('cvUndo').addEventListener('click', undo);
    document.getElementById('cvAssetsRefresh').addEventListener('click', refreshAssets);

    load();
  }

  window.InkCanvas = {
    init,
    onShow() { applyCamera(); },
    addImageNode,
    addPlaceholder,
    hasPlaceholder: (jobId) => !!findPlaceholder(jobId),
    updatePlaceholder,
    resolvePlaceholder,
    failPlaceholder,
    attachJob, failPlaceholderById,
    addResults,
    fitAll,
    zoomIn: () => zoomAtCenter(1.25),
    zoomOut: () => zoomAtCenter(1 / 1.25),
    getSelected: selectedNodes,
    selectNodes(ids) { setSel(Array.isArray(ids) ? ids : [ids]); },
    focusNode(id) {
      const n = byId(id); if (!n) return;
      const r = board.getBoundingClientRect();
      const k = clamp(Math.min(1, r.width / (n.w * 1.6)), MIN_K, 1.2);
      flyTo({ k, x: r.width / 2 - (n.x + n.w / 2) * k, y: r.height / 2 - (n.y + n.h / 2) * k });
    },
    refreshAssets,
    save: saveNow,
    undo, redo, deleteSelected, duplicateSelected, downloadSelected,
    selectionCount: () => sel.size,
    // 就地生成卡片（composer）支撑 API
    nodeById: (id) => { const n = byId(id); return n ? { ...n } : null; },
    setComposerAnchor(id) { composerAnchor = id || null; },
    // 节点在 board 内的屏幕矩形（供卡片定位）
    nodeScreenRect(id) {
      const n = byId(id); if (!n) return null;
      const a = worldToScreen(n.x, n.y), b = worldToScreen(n.x + n.w, n.y + n.h);
      return { left: a.x, top: a.y, right: b.x, bottom: b.y, w: b.x - a.x, h: b.y - a.y };
    },
    boardSize() { const r = board.getBoundingClientRect(); return { w: r.width, h: r.height }; },
    // 风格锚点：标记/取消标记、列出全部锚点（composer 自动并入合成）
    toggleStyleAnchor, getStyleAnchors,
    // C 层角色锚点：设置/解除（identity+signature+note）、列出全部、查单节点
    setRoleAnchor, getRoleAnchors, getRoleOf,
    // 节点编辑器：有向流程边（上游→下游）、连/断、引导模式、查上下游
    linkFlow, startFlowPick, cancelFlowPick, flowPickActive: () => flowPick,
    getFlowInputs, getFlowOutgoing,
    // 合成组：两张图配对/解除配对、查某节点的伙伴（生成时并入 extra_refs）
    linkPair, getPartnersOf,
    // 配对引导模式：先定第一张，再点第二张自动连线
    startPairPick, cancelPairPick, pairPickActive: () => pairPick,
    refreshSelection: updateSelectionUI,
    // 按文件路径找画布节点（工作台垫图只有 path，借此定位节点查伙伴）
    nodeByPath(path) {
      const n = nodes.find(n => n.kind === 'image' && n.path === path);
      return n ? { id: n.id, path: n.path, src: n.src, label: n.label || '' } : null;
    },
    // 「当前垫图」徽标：工作台上传或画布「设为垫图」时同步
    setRefMarker,
    // 图片编辑族（裁剪/宫格/扩图/局部微调）：app.js 节点条按钮调用
    startCrop, startOutpaint, startGrid, startLocal: (id) => startCrop(id, true),
    pasteBackPatch,
    hasPatchOf: (id) => { const n = byId(id); return !!(n && n._patchOf); },
    cancelEdit: closeEdit,
    editActive: () => (edit ? edit.mode : (gridOp ? 'grid' : null)),
    // 合并为新图：多选图片按画布排布合成一张新图（app.js 节点条按钮调用）
    mergeSelected,
  };
})();
