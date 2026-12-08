/* 水墨工作台 · 无限画布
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

  // 交互状态
  const active = new Map();     // pointerId -> {x,y}
  let drag = null;              // {mode:'pan'|'node'|'resize'|'marquee'|'pinch', ...}
  let rafPending = false, rafFn = null;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  const byId = (id) => nodes.find(n => n.id === id);

  /* ---------------- 坐标 ---------------- */
  function screenToWorld(clientX, clientY) {
    const r = board.getBoundingClientRect();
    return { x: (clientX - r.left - vp.x) / vp.k, y: (clientY - r.top - vp.y) / vp.k };
  }
  function worldToScreen(wx, wy) {
    return { x: wx * vp.k + vp.x, y: wy * vp.k + vp.y };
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
        // 风格锚点的连线用赭石色，普通垫图连线保持靛蓝
        const col = f._styleRef ? '163,74,26' : '24,95,165';
        parts.push(`<path d="M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}" fill="none" stroke="rgba(${col},.55)" stroke-width="1.5" stroke-dasharray="5 4"/>`);
        parts.push(`<circle cx="${a.x}" cy="${a.y}" r="3" fill="rgb(${col})"/><circle cx="${b.x}" cy="${b.y}" r="3" fill="rgb(${col})"/>`);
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
      el.classList.toggle('ref-current', !!refMarkPath && n.path === refMarkPath);
      el.classList.toggle('paired', partnersOf(n).length > 0);
    }
  }

  function rebuildAll() {
    for (const el of els.values()) el.remove();
    els.clear();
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

  function resolvePlaceholder(jobId, files) {
    const n = findPlaceholder(jobId);
    const pos = n ? { x: n.x, y: n.y, h: n.h } : null;
    const links = (n && Array.isArray(n._from)) ? n._from : null;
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
    list.forEach((p, i) => {
      const name = String(p).split(/[\\/]/).pop();
      const node = {
        id: uid(), kind: 'image', x: pts[i].x, y: pts[i].y, w: eachW,
        h: base.h || 400, src: '/output/' + encodeURIComponent(name),
        path: String(p), label: name, status: 'ok',
      };
      nodes.push(node); syncNode(node); made.push(node);
    });
    if (links && made.length) made[0]._from = links;   // 成图继承占位的参考连线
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
    const detail = { count: list.length, nodes: list.map(n => ({ id: n.id, path: n.path, label: n.label, kind: n.kind, styleRef: !!n._styleRef, paired: partnersOf(n).length > 0, partners: partnersOf(n).slice() })) };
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
    if (e.target.closest('.cv-minimap') || e.target.closest('.cv-toolbar') || e.target.closest('.cv-nodebar') || e.target.closest('.cv-composer')) return;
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
        styleRef: n._styleRef || undefined,
        pair: Array.isArray(n._pair) && n._pair.length ? n._pair : undefined,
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
        _styleRef: !!n.styleRef,
        _pair: Array.isArray(n.pair) && n.pair.length ? n.pair : undefined,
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
    if (e.key === 'Escape') setSel([]);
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
  };
})();
