(function () {
  const $ = function (id) { return document.getElementById(id); };
  const STATES = {
    ready: ['就绪', 'ready'],
    degraded: ['可降级', 'degraded'],
    need_activate: ['待激活', 'need_activate'],
    missing_model: ['缺模型', 'missing_model'],
    blocked: ['阻塞', 'blocked']
  };
  const DL_LABEL = {
    idle: '未开始', starting: '准备中', downloading: '下载中', verifying: '校验中',
    paused: '已暂停', done: '已完成', error: '失败', cancelled: '已停止'
  };

  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function badge(state) {
    const item = STATES[state] || ['未知', 'blocked'];
    return '<span class="badge ' + item[1] + '">' + item[0] + '</span>';
  }

  function human(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function renderSummary(report) {
    const nvae = report.nvae || {};
    const strata = report.strata || {};
    const caps = (report.capabilities || {}).summary || {};
    const cards = [
      { t: 'NVAI-open', v: nvae.alive ? '运行中' : '未运行', d: '端口 ' + (nvae.port || 8100) + (nvae.hf_token ? ' · 已配置 HF token' : ' · 未配置 HF token') },
      { t: 'Strata（可选）', v: strata.alive ? '运行中' : '未运行', d: strata.alive ? 'prompt 扩写可用' : '将降级为模板 prompt' },
      { t: '本程序', v: '端口 ' + ((report.self || {}).port || 8765), d: '探测时间 ' + (report.generated_at || '') },
      { t: '能力就绪', v: (caps.ready || 0) + ' / ' + ((report.capabilities || {}).rows || []).length, d: '降级 ' + (caps.degraded || 0) + ' · 缺模型 ' + (caps.missing_model || 0) + ' · 阻塞 ' + (caps.blocked || 0) }
    ];
    $('summary').innerHTML = cards.map(function (c) {
      return '<div class="sumcard"><div class="t">' + esc(c.t) + '</div><div class="v">' + esc(c.v) + '</div><div class="d">' + esc(c.d) + '</div></div>';
    }).join('');
    $('probeMeta').textContent = '探测环境：Python ' + esc(((report.probe || {}).python) || '?');
  }

  function renderIssues(report) {
    const issues = report.issues || [];
    const errors = [];
    ['nvae', 'strata'].forEach(function (key) {
      (report[key] && report[key].errors || []).forEach(function (e) { errors.push(key + '：' + e); });
    });
    const all = issues.concat(errors);
    $('issues').innerHTML = all.length
      ? all.map(function (x) { return '<div class="issue">' + esc(x) + '</div>'; }).join('')
      : '<div class="muted">未发现问题。</div>';
  }

  function renderMatrix(matrix) {
    const rows = (matrix && matrix.rows) || [];
    const html = ['<table class="matrix"><thead><tr><th>能力</th><th>状态</th><th>说明 / 建议</th><th>已装可用模型</th></tr></thead><tbody>'];
    rows.forEach(function (r) {
      const names = (r.installed || []).map(function (m) { return m.name || m.id; });
      const detail = [r.reason, r.note].filter(Boolean).join(' · ');
      html.push('<tr><td>' + esc(r.name) + '</td><td>' + badge(r.state) + '</td><td>' + esc(detail || '—') + '</td><td>' +
        (names.length ? names.map(function (n) { return '<span class="chip">' + esc(n) + '</span>'; }).join('') : '—') + '</td></tr>');
    });
    html.push('</tbody></table>');
    $('matrix').innerHTML = html.join('');
  }

  let INSTALLERS = {};
  let JOBS = {};

  function autoHtml(o) {
    const auto = o.auto || {};
    if (!auto.available) {
      return '<div class="method later"><h4>方式二：自动下载安装包 <span class="' + (o.required ? 'req' : 'opt') + '">' + (o.required ? '必需' : '可选') + '</span></h4>' +
        '<div class="note">' + esc(auto.note || '后续开放') + '</div></div>';
    }
    const inst = INSTALLERS[auto.installer] || {};
    const job = JOBS[auto.installer] || {};
    const state = job.state || 'idle';
    const pct = job.total ? Math.min(100, Math.round((job.downloaded || 0) / job.total * 100)) : 0;
    const busy = state === 'downloading' || state === 'verifying' || state === 'starting';
    const sha = inst.sha256 ? esc(inst.sha256.slice(0, 16)) + '…' : '—';
    const verified = job.sha256_ok === true ? '<span class="okpill">✓ SHA-256 已校验</span>' : '';
    const buttons = state === 'done'
      ? '<button class="primary" type="button" data-dl="reveal" data-id="' + esc(auto.installer) + '">打开所在文件夹</button>' +
        '<button class="ghost" type="button" data-dl="forget" data-id="' + esc(auto.installer) + '">删除安装包</button>'
      : busy
        ? '<button class="ghost" type="button" data-dl="stop" data-id="' + esc(auto.installer) + '">暂停</button>'
        : '<button class="primary" type="button" data-dl="start" data-id="' + esc(auto.installer) + '">' +
          (state === 'paused' ? '继续下载' : '开始下载') + '</button>' +
          (job.resumable ? '<button class="ghost" type="button" data-dl="forget" data-id="' + esc(auto.installer) + '">清除分片重下</button>' : '');
    const logs = (job.logs || []).slice(-3).map(function (l) { return '<div class="logline">' + esc(l) + '</div>'; }).join('');
    return '<div class="method autodl"><h4>方式二：自动下载安装包 <span class="' + (o.required ? 'req' : 'opt') + '">' + (o.required ? '必需' : '可选') + '</span></h4>' +
      '<div class="dlinfo">版本 <b>' + esc(inst.version || '?') + '</b> · 文件名 <code>' + esc(inst.filename || '?') + '</code>' +
      (inst.size ? ' · ' + human(inst.size) : '') + '<br>SHA-256 ' + sha + ' ' + verified + '</div>' +
      '<div class="note">' + esc(inst.note || auto.note || '') + '</div>' +
      '<div class="bar"><div class="fill" style="width:' + pct + '%"></div></div>' +
      '<div class="dlstat">' + esc(DL_LABEL[state] || state) + ' · ' + human(job.downloaded) + ' / ' + human(job.total || inst.size) +
      (job.speed_bps ? ' · ' + human(job.speed_bps) + '/s' : '') + (job.engine ? ' · ' + esc(job.engine) : '') + '</div>' +
      (job.error ? '<div class="dlerror">' + esc(job.error) + '</div>' : '') +
      '<div class="dlbtns">' + buttons + '</div>' +
      (logs ? '<div class="logs">' + logs + '</div>' : '') + '</div>';
  }

  function renderRuntime(options) {
    const list = (options && options.runtime_options) || [];
    $('runtimeOptions').innerHTML = list.map(function (o) {
      const links = (o.links || []).map(function (l) {
        return '<a href="' + esc(l.url) + '" target="_blank" rel="noopener">' + esc(l.label) + '</a>';
      }).join('');
      const commands = (o.commands || []).length
        ? '<pre>' + esc(o.commands.join('\n')) + '</pre><button class="ghost" type="button" data-copy="' + esc(o.id) + '">复制命令</button>'
        : '<div class="note">无需命令，按官方页面说明操作。</div>';
      return '<div class="rtcard" data-rt="' + esc(o.id) + '"><h3>' + esc(o.name) +
        '<span class="' + (o.required ? 'req' : 'opt') + '">' + (o.required ? '必需' : '可选') + '</span></h3>' +
        '<div class="why">' + esc(o.why) + '</div><div class="methods">' +
        '<div class="method"><h4>方式一：官方链接 / 命令</h4><div class="links">' + links + '</div>' + commands + '</div>' +
        autoHtml(o) + '</div></div>';
    }).join('');
    if ((options || {}).download_dir) $('downloadDir').textContent = '安装包暂存目录：' + options.download_dir;

    Array.prototype.forEach.call(document.querySelectorAll('[data-copy]'), function (btn) {
      btn.addEventListener('click', function () {
        const card = btn.closest('[data-rt]');
        const item = list.find(function (x) { return x.id === card.getAttribute('data-rt'); });
        if (!item) return;
        const text = (item.commands || []).join('\n');
        if (!text) return;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(function () { btn.textContent = '已复制'; });
        } else {
          const ta = document.createElement('textarea');
          ta.value = text; document.body.appendChild(ta); ta.select();
          try { document.execCommand('copy'); btn.textContent = '已复制'; } catch (e) { btn.textContent = '复制失败'; }
          document.body.removeChild(ta);
        }
      });
    });

    Array.prototype.forEach.call(document.querySelectorAll('[data-dl]'), function (btn) {
      btn.addEventListener('click', function () {
        const act = btn.getAttribute('data-dl');
        const id = btn.getAttribute('data-id');
        const job = JOBS[id] || {};
        if (act === 'start' && job.state !== 'paused' && !window.confirm('仅下载安装包到暂存目录（不会自动安装或运行）。下载结束后请自己双击安装。确认继续？')) return;
        const payload = act === 'start' ? { id: id } : (act === 'reveal' ? { path: job.path } : { id: id });
        btn.disabled = true;
        post('/api/setup/download/' + act, payload)
          .then(function (data) {
            if (data && data.ok === false) window.alert(data.error || '操作失败');
            return pollDownloads();
          })
          .catch(function (e) { window.alert('请求失败：' + e.message); })
          .finally(function () { btn.disabled = false; });
      });
    });
  }

  function renderPolicy(policy, report) {
    if (!policy) return;
    const base = ((report && report.nvae && report.nvae.base) || policy.entry || 'http://127.0.0.1:8100');
    const steps = (policy.steps || []).map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    $('modelPolicy').innerHTML = '<h3>' + esc(policy.owner) + '</h3><div class="muted">' + esc(policy.reason) + '</div>' +
      '<p><a href="' + esc(base) + '" target="_blank" rel="noopener">打开 NVAI-open 网页</a></p><ol>' + steps + '</ol>';
  }

  function post(url, obj) {
    return fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj || {})
    }).then(function (r) { return r.json(); });
  }

  let lastOptions = null;
  function pollDownloads() {
    return fetch('/api/setup/download/status').then(function (r) { return r.json(); }).then(function (data) {
      (data.jobs || []).forEach(function (j) { JOBS[j.id] = j; });
      if (lastOptions) renderRuntime(lastOptions);
    });
  }

  let loading = false;
  function load(deep) {
    if (loading) return;
    loading = true;
    $('btnProbe').disabled = true;
    $('probeMeta').textContent = '正在探测…';
    fetch('/api/setup/probe?deep=' + (deep ? '1' : '0'))
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (report) {
        window.__lastReport = report;
        renderSummary(report);
        renderIssues(report);
        renderMatrix(report.capabilities);
        return fetch('/api/setup/options');
      })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        lastOptions = data;
        INSTALLERS = data.installers || {};
        if (data.download_dir) $('downloadDir').textContent = '安装包暂存目录：' + data.download_dir;
        return pollDownloads();
      })
      .then(function () {
        renderRuntime(lastOptions);
        renderPolicy(lastOptions.model_policy, window.__lastReport);
      })
      .catch(function (e) {
        $('issues').innerHTML = '<div class="issue">探测失败：' + esc(e.message) + '</div>';
      })
      .finally(function () { loading = false; $('btnProbe').disabled = false; });
  }

  // ---------- M4：验收放行 ----------
  let ACCEPT = { job: null, state: null };

  function renderAccept(data) {
    ACCEPT = data || {};
    const job = ACCEPT.job || null;
    const state = ACCEPT.state || {};
    const verified = !!state.verified;
    $('acceptBadge').innerHTML = verified
      ? '<span class="okpill">✓ 已通过验收 · ' + esc(state.generated_at || '') + '</span>'
      : '<span class="waitpill">未验收</span>';

    const busy = job && (job.status === 'queued' || job.status === 'running');
    $('btnAccept').disabled = !!busy;
    $('btnAccept').textContent = busy ? '验收中…' : (verified ? '重新验收' : '生成小图验收');
    $('btnAcceptReset').disabled = !verified && !job;

    if (verified && state.smoke) {
      const s = state.smoke;
      const file = (s.files || [])[0];
      const img = file
        ? '<div class="thumb"><img src="/api/media/proxy?url=' + encodeURIComponent(file) + '" alt="验收小图"></div>'
        : '';
      const checks = state.checks || {};
      const ck = Object.keys(checks).map(function (k) {
        return '<span class="' + (checks[k] ? 'ok' : 'no') + '">' + (checks[k] ? '✓' : '✗') + ' ' + esc(k) + '</span>';
      }).join(' ');
      $('acceptResult').innerHTML = img +
        '<div class="acceptinfo">小图：<code>' + esc(file || '—') + '</code>' +
        (s.bytes ? ' · ' + human(s.bytes) : '') +
        (s.elapsed_ms ? ' · 耗时 ' + (s.elapsed_ms / 1000).toFixed(1) + 's' : '') + '</div>' +
        '<div class="checks">' + ck + '</div>';
      $('acceptMeta').textContent = 'NVAI：' + esc(state.nvai_base || '—');
      return;
    }

    if (job) {
      const st = job.status || 'queued';
      const label = st === 'done' ? '完成' : st === 'error' ? '失败' : st === 'cancelled' ? '已中止' : '进行中';
      $('acceptResult').innerHTML = '<div class="dlstat">状态：' + esc(label) +
        ' · 阶段 ' + esc(job.stage || '-') + (job.error ? ' · ' + esc(job.error) : '') + '</div>';
      $('acceptMeta').textContent = '任务 ' + esc(job.job_id || '') + ' · ' + esc(job.created || '');
    } else {
      $('acceptResult').innerHTML = '<div class="muted">尚未验收。点击「生成小图验收」开始。</div>';
      $('acceptMeta').textContent = '';
    }
  }

  function pollAccept() {
    return fetch('/api/setup/accept/status').then(function (r) { return r.json(); }).then(function (data) {
      renderAccept(data);
      return data;
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    $('btnProbe').addEventListener('click', function () { load(!!$('deepProbe').checked); });

    $('btnAccept').addEventListener('click', function () {
      const verified = !!(ACCEPT.state && ACCEPT.state.verified);
      if (verified && !window.confirm('已通过验收，重新生成将覆盖就绪标记。确认继续？')) return;
      if (!verified && !window.confirm('将调用本机 NVAI 生成一张 512×512 小图（仅验证链路，不出大问题）。确认继续？')) return;
      $('btnAccept').disabled = true;
      $('acceptResult').innerHTML = '<div class="muted">正在提交验收任务…</div>';
      post('/api/setup/accept/start', { force: verified })
        .then(function (data) {
          if (data && data.ok === false) window.alert(data.error || '启动失败');
          return pollAccept();
        })
        .catch(function (e) { window.alert('请求失败：' + e.message); });
    });

    $('btnAcceptReset').addEventListener('click', function () {
      if (!window.confirm('清除本机就绪标记？清除后可重新验收。')) return;
      post('/api/setup/accept/reset', {})
        .then(function () { return pollAccept(); })
        .catch(function (e) { window.alert('请求失败：' + e.message); });
    });

    load(false);
    pollAccept();
    window.__dlTimer = setInterval(function () {
      if (document.visibilityState !== 'visible') return;
      if (Object.keys(JOBS).some(function (k) { return JOBS[k].state === 'downloading' || JOBS[k].state === 'verifying' || JOBS[k].state === 'starting'; })) {
        pollDownloads();
      }
      // job 完成到写入就绪标记之间有一小段窗口，继续轮询直到标记出现
      if (ACCEPT.job && ((ACCEPT.job.status === 'queued' || ACCEPT.job.status === 'running') ||
          (ACCEPT.job.status === 'done' && !(ACCEPT.state && ACCEPT.state.verified)))) {
        pollAccept();
      }
    }, 1500);
  });
})();
