/* 多媒体无限画布 · 前端骨架（从零实现，借鉴画布设计思想，不复制 canvas.js） */
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var scene = { v: 1, viewport: { x: 40, y: 40, scale: 1 }, nodes: [] };
  var caps = [];
  var sel = new Set();
  var seq = 1;
  var saveT = null;
  var drag = null;
  var activeCap = null;
  var toastT = null;

  function uid() { return 'n' + Date.now().toString(36) + (seq++).toString(36); }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]; }); }
  function src(n) { return '/api/media/proxy?url=' + encodeURIComponent(n.path || ''); }
  function get(u) { return fetch(u).then(function (r) { return r.json(); }); }
  function post(u, b) { return fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then(function (r) { return r.json(); }); }

  function applyViewport() {
    var v = scene.viewport;
    $('world').style.transform = 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.scale + ')';
    $('zoomLabel').textContent = Math.round(v.scale * 100) + '%';
  }

  function saveSoon() {
    clearTimeout(saveT);
    $('saveState').textContent = '保存中…';
    saveT = setTimeout(function () {
      post('/api/media/canvas', scene).then(function () {
        $('saveState').textContent = '已保存 ' + new Date().toLocaleTimeString();
      }).catch(function () { $('saveState').textContent = '保存失败'; });
    }, 700);
  }

  function setSel(id, add) {
    if (!add) sel.clear();
    if (id) sel.add(id);
    scene.nodes.forEach(function (n) {
      var el = document.querySelector('.node[data-id="' + n.id + '"]');
      if (el) el.classList.toggle('sel', sel.has(n.id));
    });
  }

  function startNodeDrag(e, n) {
    setSel(n.id, e.shiftKey || e.ctrlKey || e.metaKey);
    drag = { type: 'node', node: n, sx: e.clientX, sy: e.clientY, ox: n.x, oy: n.y };
  }

  // 音频波形：Web Audio 解码后画降采样包络；失败静默降级（audio 控件照常可播）
  function drawWave(cv, audio, url, n) {
    try {
      var W = Math.max(1, cv.clientWidth || n.w || 260), H = 44;
      cv.width = W * 2; cv.height = H * 2;
      var ctx = cv.getContext('2d');
      ctx.scale(2, 2);
      ctx.fillStyle = '#100e0b'; ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = '#3a3226'; ctx.beginPath(); ctx.moveTo(0, H / 2); ctx.lineTo(W, H / 2); ctx.stroke();
      fetch(url).then(function (r) { return r.arrayBuffer(); }).then(function (buf) {
        var AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) throw new Error('no WebAudio');
        var ac = new AC();
        return ac.decodeAudioData(buf).then(function (dec) {
          var ch = dec.getChannelData(0);
          var N = 160, step = Math.max(1, Math.floor(ch.length / N)), vals = [];
          for (var i = 0; i < N; i++) {
            var s = 0, c = 0;
            for (var j = i * step; j < Math.min((i + 1) * step, ch.length); j++) { s += Math.abs(ch[j]); c++; }
            vals.push(c ? s / c : 0);
          }
          var mx = Math.max.apply(null, vals) || 1;
          ctx.strokeStyle = '#d9955c'; ctx.lineWidth = 1.5; ctx.beginPath();
          for (var i = 0; i < N; i++) {
            var x = i / (N - 1) * W, y = H / 2 - vals[i] / mx * (H / 2 - 4);
            if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
          }
          ctx.stroke();
          ac.close();
        });
      }).catch(function () {
        ctx.fillStyle = '#6b6154'; ctx.font = '11px sans-serif';
        ctx.fillText('波形不可用（仍可播放）', 8, H / 2 + 4);
      });
    } catch (e) { /* 波形仅装饰，失败不影响播放 */ }
  }

  function renderNode(n) {
    var el = document.createElement('div');
    el.className = 'node ' + n.kind + (sel.has(n.id) ? ' sel' : '');
    el.dataset.id = n.id;
    el.style.left = n.x + 'px';
    el.style.top = n.y + 'px';
    el.style.width = (n.w || 260) + 'px';
    var head = document.createElement('div');
    head.className = 'node-head';
    head.innerHTML = '<span class="hdot"></span><span class="ntitle">' + esc(n.label || n.kind) + '</span>';
    head.addEventListener('mousedown', function (e) { e.stopPropagation(); startNodeDrag(e, n); });
    el.appendChild(head);
    var body = document.createElement('div');
    body.className = 'node-body';
    if (n.kind === 'video') {
      var v = document.createElement('video'); v.src = src(n); v.controls = true; v.preload = 'metadata'; body.appendChild(v);
      var fb = document.createElement('button');
      fb.className = 'btn tiny frame-btn';
      fb.textContent = '✂ 抽帧回画布';
      fb.title = '从当前播放位置抽一帧，作为新图片节点放回画布';
      fb.onclick = function (e) {
        e.stopPropagation();
        var t = v.currentTime || 0;
        get('/api/media/frame?path=' + encodeURIComponent(n.path) + '&t=' + t).then(function (d) {
          if (d.error) throw new Error(d.error);
          addNode({ kind: 'image', path: d.path, label: '抽帧 ' + t.toFixed(1) + 's', x: n.x + (n.w || 260) + 30, y: n.y });
          toast('已抽帧 → 新图片节点');
        }).catch(function (e2) { toast('抽帧失败：' + e2.message, true); });
      };
      body.appendChild(fb);
    } else if (n.kind === 'audio') {
      var a = document.createElement('audio'); a.src = src(n); a.controls = true; a.preload = 'metadata'; body.appendChild(a);
      var cv = document.createElement('canvas');
      cv.className = 'wave';
      body.appendChild(cv);
      a.addEventListener('loadedmetadata', function () { drawWave(cv, a, src(n), n); });
    } else if (n.kind === 'mesh') {
      body.innerHTML = '<div class="mesh-ph">▦ 3D 模型<br><small>' + esc((n.path || '').split(/[\\/]/).pop()) + '</small></div>';
    } else {
      var img = document.createElement('img'); img.src = src(n); img.loading = 'lazy'; body.appendChild(img);
    }
    body.addEventListener('click', function (e) { e.stopPropagation(); setSel(n.id, e.shiftKey || e.ctrlKey || e.metaKey); });
    el.appendChild(body);
    $('world').appendChild(el);
    return el;
  }

  function renderAll() {
    $('world').innerHTML = '';
    scene.nodes.forEach(renderNode);
    applyViewport();
  }

  function addNode(n) {
    n.id = n.id || uid();
    n.kind = n.kind || 'image';
    n.w = n.w || 260;
    if (typeof n.x !== 'number') n.x = 80 + (scene.nodes.length % 4) * 300;
    if (typeof n.y !== 'number') n.y = 80 + Math.floor(scene.nodes.length / 4) * 280;
    scene.nodes.push(n);
    renderNode(n);
    saveSoon();
    return n;
  }

  function toast(msg, err) {
    var el = $('toast');
    el.textContent = msg;
    el.className = 'toast' + (err ? ' err' : '');
    clearTimeout(toastT);
    toastT = setTimeout(function () { el.classList.add('hidden'); }, 3800);
  }

  // 平移
  $('stage').addEventListener('mousedown', function (e) {
    if (e.target.closest('.node') || e.target.closest('.hud')) return;
    setSel(null, false);
    drag = { type: 'pan', sx: e.clientX, sy: e.clientY, ox: scene.viewport.x, oy: scene.viewport.y };
  });
  window.addEventListener('mousemove', function (e) {
    if (!drag) return;
    if (drag.type === 'pan') {
      scene.viewport.x = drag.ox + (e.clientX - drag.sx);
      scene.viewport.y = drag.oy + (e.clientY - drag.sy);
      applyViewport();
    } else if (drag.type === 'node') {
      var dx = (e.clientX - drag.sx) / scene.viewport.scale;
      var dy = (e.clientY - drag.sy) / scene.viewport.scale;
      drag.node.x = drag.ox + dx;
      drag.node.y = drag.oy + dy;
      var el = document.querySelector('.node[data-id="' + drag.node.id + '"]');
      if (el) { el.style.left = drag.node.x + 'px'; el.style.top = drag.node.y + 'px'; }
    }
  });
  window.addEventListener('mouseup', function () { if (drag) { if (drag.type === 'node') saveSoon(); drag = null; } });

  // 缩放
  $('stage').addEventListener('wheel', function (e) {
    e.preventDefault();
    var rect = $('stage').getBoundingClientRect();
    var mx = e.clientX - rect.left, my = e.clientY - rect.top;
    var v = scene.viewport;
    var factor = e.deltaY < 0 ? 1.1 : 0.9;
    var ns = Math.min(4, Math.max(0.15, v.scale * factor));
    var k = ns / v.scale;
    v.x = mx - (mx - v.x) * k;
    v.y = my - (my - v.y) * k;
    v.scale = ns;
    applyViewport();
  }, { passive: false });

  $('btnZoomIn').onclick = function () { scene.viewport.scale = Math.min(4, scene.viewport.scale * 1.2); applyViewport(); };
  $('btnZoomOut').onclick = function () { scene.viewport.scale = Math.max(0.15, scene.viewport.scale / 1.2); applyViewport(); };
  $('btnFit').onclick = function () {
    if (!scene.nodes.length) { scene.viewport = { x: 40, y: 40, scale: 1 }; applyViewport(); return; }
    var minX = Math.min.apply(null, scene.nodes.map(function (n) { return n.x; }));
    var minY = Math.min.apply(null, scene.nodes.map(function (n) { return n.y; }));
    scene.viewport.x = 40 - minX;
    scene.viewport.y = 40 - minY;
    scene.viewport.scale = 0.85;
    applyViewport();
  };

  // 删除
  window.addEventListener('keydown', function (e) {
    var tag = (document.activeElement && document.activeElement.tagName) || '';
    if ((e.key === 'Delete' || e.key === 'Backspace') && sel.size && tag !== 'TEXTAREA' && tag !== 'INPUT') {
      scene.nodes = scene.nodes.filter(function (n) { return !sel.has(n.id); });
      sel.clear();
      renderAll();
      saveSoon();
    }
  });

  // 能力栏
  function loadCaps() {
    return get('/api/media/capabilities').then(function (d) {
      caps = (d && d.capabilities) || [];
      var bar = $('capBar');
      bar.innerHTML = '';
      caps.forEach(function (c) {
        var b = document.createElement('button');
        b.className = 'cap btn';
        b.textContent = c.name;
        b.onclick = function () { openComposer(c); };
        bar.appendChild(b);
      });
    }).catch(function () {});
  }

  function openComposer(c) {
    activeCap = c;
    $('compTitle').textContent = c.name;
    $('compPrompt').value = '';
    $('compFile').value = '';
    $('compHint').textContent = c.accept === 'video' ? '需视频：可上传，或先选中画布上的视频节点'
      : (c.end_image ? '首帧：上传第 1 张或选中 2 张图，第 2 张作尾帧'
      : (c.needs_input ? '需参考图：可上传，或先选中画布上的图片节点' : ''));
    // 按能力表动态渲染参数表单：以后加能力只改后端表，前端零改动
    var box = $('compParams');
    box.innerHTML = '';
    (c.form || []).forEach(function (f) {
      var lab = document.createElement('label');
      if (f.wide || f.type === 'text') lab.className = 'wide';
      lab.textContent = f.label;
      var inp;
      if (f.type === 'select') {
        inp = document.createElement('select');
        (f.options || []).forEach(function (o) {
          var op = document.createElement('option');
          op.value = o.value; op.textContent = o.label;
          inp.appendChild(op);
        });
      } else {
        inp = document.createElement('input');
        inp.type = f.type === 'number' ? 'number' : 'text';
        if (f.min != null) inp.min = f.min;
        if (f.max != null) inp.max = f.max;
        inp.placeholder = f.placeholder || '';
      }
      inp.dataset.key = f.key;
      lab.appendChild(inp);
      box.appendChild(lab);
    });
    $('compFile').accept = c.accept === 'video' ? 'video/*' : (c.accept === 'audio' ? 'audio/*' : 'image/*');
    $('compFileLabel').textContent = c.accept === 'video' ? '视频文件（可选）'
      : (c.accept === 'audio' ? '声音参考（可选，声音克隆）'
      : (c.needs_input ? '参考图（可选）' : '附加参考（可选）'));
    $('compPrompt').placeholder = c.shared ? '语音合成填要念的文本；音频填风格/音效描述…' : '描述你想要的内容…';
    $('composer').classList.remove('hidden');
    $('compPrompt').focus();
  }
  $('compClose').onclick = function () { $('composer').classList.add('hidden'); };

  $('compRun').onclick = function () {
    if (!activeCap) return;
    var btn = $('compRun');
    btn.disabled = true; btn.textContent = '提交中…';
    (async function () {
      try {
        var inputs = [];
        var f = $('compFile').files[0];
        if (f) {
          var fd = new FormData(); fd.append('file', f, f.name);
          var ur = await fetch('/api/media/upload', { method: 'POST', body: fd });
          var ud = await ur.json();
          if (ud.error) throw new Error(ud.error);
          inputs.push(ud.path);
        }
        if (!inputs.length && activeCap.needs_input) {
          sel.forEach(function (id) {
            var n = scene.nodes.find(function (x) { return x.id === id; });
            if (n && n.path) inputs.push(n.path);
          });
        }
        if (activeCap.needs_input && !inputs.length) throw new Error('请上传参考图或先选中一个图片节点');
        var params = { prompt: $('compPrompt').value.trim() };
        Array.prototype.forEach.call($('compParams').querySelectorAll('input[data-key]'), function (inp) {
          if (inp.value === '') return;
          params[inp.dataset.key] = inp.type === 'number' ? Number(inp.value) : inp.value;
        });
        var d = await post('/api/media/submit', { capability: activeCap.id, params: params, inputs: inputs });
        if (d.error) throw new Error(d.error);
        toast('任务已提交：' + d.job_id);
        $('composer').classList.add('hidden');
        pollJob(d.job_id, activeCap.kind);
      } catch (e) {
        toast('失败：' + e.message, true);
      } finally {
        btn.disabled = false; btn.textContent = '生成';
      }
    })();
  };

  function pollJob(jid, kind) {
    var t0 = Date.now();
    (function tick() {
      setTimeout(function () {
        get('/api/media/job?id=' + encodeURIComponent(jid)).then(function (d) {
          $('saveState').textContent = '任务 ' + (d.status || '?') + (d.progress != null ? ' ' + d.progress + '%' : '');
          if (d.status === 'done') {
            (d.files || []).forEach(function (p) {
              addNode({ kind: kind, path: p, label: (p.split(/[\\/]/).pop()) });
            });
            toast('生成完成');
            return;
          }
          if (d.status === 'error') { toast('任务失败：' + (d.error || ''), true); return; }
          if (Date.now() - t0 > 20 * 60000) { toast('任务超时', true); return; }
          tick();
        }).catch(function () { if (Date.now() - t0 < 20 * 60000) tick(); });
      }, 1500);
    })();
  }

  function loadStatus() {
    get('/api/media/status').then(function (d) {
      $('dotNvai').classList.toggle('ok', !!d.nvai);
      $('nvaiText').textContent = d.nvai ? 'NVAI 在线' : 'NVAI 离线';
    }).catch(function () {});
  }

  function init() {
    get('/api/media/canvas').then(function (d) {
      scene = { v: 1, viewport: d.viewport || { x: 40, y: 40, scale: 1 }, nodes: d.nodes || [] };
    }).catch(function () {}).then(function () {
      renderAll();
      loadCaps();
      loadStatus();
      setInterval(loadStatus, 15000);
    });
  }
  init();
})();
