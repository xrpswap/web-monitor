(function () {
  'use strict';

  var TOKEN_STORAGE_KEY = 'ops_monitor_admin_token';
  var POLL_INTERVAL_MS = 5000;

  var state = {
    route: normalizePath(window.location.pathname),
    incidentFilter: 'all',
    noticeFilter: 'all',
    overview: null,
    nodes: null,
    vpsDetail: null,
    sites: null,
    ssl: null,
    incidents: null,
    notices: null,
    config: null,
    pollTimer: null,
    loading: false,
  };

  function normalizePath(p) {
    if (!p || p === '/') return '/';
    return p.replace(/\/+$/, '') || '/';
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatBJT(ts) {
    if (ts === null || ts === undefined || !Number.isFinite(Number(ts))) return '—';
    var d = new Date(Number(ts) + 8 * 3600 * 1000);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return (
      d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate()) +
      ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds())
    );
  }

  function formatBJTDate(isoOrTs) {
    if (!isoOrTs) return '—';
    var ms = typeof isoOrTs === 'number' ? isoOrTs : Date.parse(isoOrTs);
    if (!Number.isFinite(ms)) return '—';
    var d = new Date(ms + 8 * 3600 * 1000);
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
  }

  function formatRelativeSec(sec) {
    if (sec === null || sec === undefined || !Number.isFinite(sec)) return '—';
    if (sec < 60) return sec + ' 秒前';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟前';
    if (sec < 86400) return Math.floor(sec / 3600) + ' 小时前';
    return Math.floor(sec / 86400) + ' 天前';
  }

  function formatDurationSec(sec) {
    if (!sec || sec <= 0) return '—';
    if (sec < 60) return sec + ' 秒';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分钟';
    if (sec < 86400) {
      var h = Math.floor(sec / 3600);
      var m = Math.floor((sec % 3600) / 60);
      return h + ' 小时 ' + m + ' 分';
    }
    var days = Math.floor(sec / 86400);
    var hours = Math.floor((sec % 86400) / 3600);
    return days + ' 天 ' + hours + ' 小时';
  }

  function getAdminToken() {
    try {
      return window.localStorage.getItem(TOKEN_STORAGE_KEY) || '';
    } catch (_) {
      return '';
    }
  }

  function setAdminToken(val) {
    try {
      if (val) {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, val);
      } else {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    } catch (_) {}
  }

  function showToast(message, isError) {
    var container = document.getElementById('toast-container');
    if (!container) return;
    var el = document.createElement('div');
    el.className = 'toast' + (isError ? ' error' : '');
    el.textContent = message;
    container.appendChild(el);
    setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 3200);
  }

  async function apiGet(path) {
    var res = await fetch(path, { cache: 'no-store' });
    if (!res.ok) {
      var errBody = await res.json().catch(function () { return {}; });
      throw new Error(errBody.error || ('HTTP ' + res.status));
    }
    return res.json();
  }

  async function apiWrite(path, method, body) {
    var token = getAdminToken();
    var headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['Authorization'] = 'Bearer ' + token;
    }
    var res = await fetch(path, {
      method: method || 'POST',
      headers: headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) {
      var gotToken = await openAdminTokenModal(true);
      if (!gotToken) {
        throw new Error('已取消管理员鉴权');
      }
      headers['Authorization'] = 'Bearer ' + gotToken;
      res = await fetch(path, {
        method: method || 'POST',
        headers: headers,
        body: body ? JSON.stringify(body) : undefined,
      });
    }
    var data = await res.json().catch(function () { return {}; });
    if (!res.ok) {
      throw new Error(data.error || ('HTTP ' + res.status));
    }
    return data;
  }

  function closeModal() {
    var overlay = document.getElementById('modal-overlay');
    var panel = document.getElementById('modal-panel');
    if (overlay) overlay.classList.add('hidden');
    if (panel) panel.innerHTML = '';
  }

  function openModal(html) {
    var overlay = document.getElementById('modal-overlay');
    var panel = document.getElementById('modal-panel');
    if (!overlay || !panel) return;
    panel.innerHTML = html;
    overlay.classList.remove('hidden');
  }

  function openAdminTokenModal(from401) {
    return new Promise(function (resolve) {
      var existing = getAdminToken();
      openModal(
        '<div class="modal-head">' +
          '<h3 class="modal-title">管理员鉴权</h3>' +
          '<button type="button" class="btn-ghost btn-sm" id="modal-close-btn">关闭</button>' +
        '</div>' +
        '<form id="token-form">' +
          '<div class="modal-body">' +
            (from401 ? '<div class="form-error">写操作需要有效管理员令牌（config.json 中的 server.adminToken）。</div>' : '') +
            '<div class="field-group">' +
              '<label class="field-label" for="admin-token-input">adminToken</label>' +
              '<input class="field-input mono" id="admin-token-input" type="password" value="' + escapeHtml(existing) + '" placeholder="请输入 config.json 中的 server.adminToken" autocomplete="off" />' +
              '<div class="field-hint">令牌仅保存在当前浏览器本地存储，用于添加/删除网站、立即检查与确认告警。</div>' +
            '</div>' +
          '</div>' +
          '<div class="modal-foot">' +
            (existing ? '<button type="button" class="btn-ghost" id="btn-clear-token">清除令牌</button>' : '') +
            '<button type="button" class="btn-secondary" id="btn-cancel-token">取消</button>' +
            '<button type="submit" class="btn-primary">保存令牌</button>' +
          '</div>' +
        '</form>'
      );

      var cleanup = function (val) {
        closeModal();
        resolve(val);
      };

      document.getElementById('modal-close-btn').onclick = function () { cleanup(null); };
      document.getElementById('btn-cancel-token').onclick = function () { cleanup(null); };
      var clearBtn = document.getElementById('btn-clear-token');
      if (clearBtn) {
        clearBtn.onclick = function () {
          setAdminToken('');
          showToast('已清除管理员令牌');
          cleanup(null);
        };
      }
      document.getElementById('token-form').onsubmit = function (e) {
        e.preventDefault();
        var val = (document.getElementById('admin-token-input').value || '').trim();
        setAdminToken(val);
        showToast('管理员令牌已保存');
        cleanup(val);
      };
    });
  }

  function openAddSiteModal() {
    openModal(
      '<div class="modal-head">' +
        '<h3 class="modal-title">添加监控网站</h3>' +
        '<button type="button" class="btn-ghost btn-sm" id="modal-close-btn">关闭</button>' +
      '</div>' +
      '<form id="add-site-form">' +
        '<div class="modal-body">' +
          '<div class="form-error hidden" id="add-site-error"></div>' +
          '<div class="field-group">' +
            '<label class="field-label" for="site-name-input">名称（可选）</label>' +
            '<input class="field-input" id="site-name-input" type="text" placeholder="留空则自动使用域名" />' +
          '</div>' +
          '<div class="field-group">' +
            '<label class="field-label" for="site-url-input">URL</label>' +
            '<input class="field-input mono" id="site-url-input" type="url" required placeholder="https://example.com" />' +
            '<div class="field-hint">支持 http 或 https；HTTPS 站点将在同一轮巡检中自动检查 SSL 证书有效期。</div>' +
          '</div>' +
        '</div>' +
        '<div class="modal-foot">' +
          '<button type="button" class="btn-secondary" id="add-site-cancel">取消</button>' +
          '<button type="submit" class="btn-primary" id="add-site-submit">确认添加</button>' +
        '</div>' +
      '</form>'
    );

    document.getElementById('modal-close-btn').onclick = closeModal;
    document.getElementById('add-site-cancel').onclick = closeModal;
    document.getElementById('add-site-form').onsubmit = async function (e) {
      e.preventDefault();
      var name = document.getElementById('site-name-input').value.trim();
      var url = document.getElementById('site-url-input').value.trim();
      var errEl = document.getElementById('add-site-error');
      var submitBtn = document.getElementById('add-site-submit');
      errEl.classList.add('hidden');
      submitBtn.disabled = true;
      try {
        await apiWrite('/api/v1/sites', 'POST', { name: name, url: url });
        closeModal();
        showToast('网站已添加，正在执行首轮检查');
        await fetchAndRender();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      } finally {
        submitBtn.disabled = false;
      }
    };
  }

  function openConfirmDeleteModal(title, message, onConfirm) {
    openModal(
      '<div class="modal-head">' +
        '<h3 class="modal-title">' + escapeHtml(title) + '</h3>' +
        '<button type="button" class="btn-ghost btn-sm" id="modal-close-btn">关闭</button>' +
      '</div>' +
      '<div class="modal-body">' +
        '<p style="margin:0;color:var(--text-secondary);">' + escapeHtml(message) + '</p>' +
      '</div>' +
      '<div class="modal-foot">' +
        '<button type="button" class="btn-secondary" id="confirm-cancel-btn">取消</button>' +
        '<button type="button" class="btn-danger" id="confirm-ok-btn">确认删除</button>' +
      '</div>'
    );
    document.getElementById('modal-close-btn').onclick = closeModal;
    document.getElementById('confirm-cancel-btn').onclick = closeModal;
    document.getElementById('confirm-ok-btn').onclick = async function () {
      var btn = document.getElementById('confirm-ok-btn');
      btn.disabled = true;
      try {
        await onConfirm();
        closeModal();
      } catch (err) {
        showToast(err.message, true);
        btn.disabled = false;
      }
    };
  }

  function renderStatusLabel(cls, text) {
    return '<span class="status-label ' + cls + '"><span class="status-dot"></span><span>' + escapeHtml(text) + '</span></span>';
  }

  function renderMeter(pct, prefixText) {
    if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) {
      return '<span class="tabular" style="color:var(--text-muted)">—</span>';
    }
    var rawVal = Math.round(Number(pct) * 10) / 10;
    var barWidth = Math.max(0, Math.min(100, rawVal));
    var fillClass = rawVal >= 90 ? 'crit' : (rawVal >= 75 ? 'warn' : '');
    var infoHtml = prefixText
      ? '<span class="meter-info tabular">' + escapeHtml(prefixText) + '</span>'
      : '<span></span>';
    return (
      '<div class="meter-cell">' +
        '<div class="meter-row">' +
          infoHtml +
          '<span class="meter-pct tabular">' + rawVal.toFixed(1) + '%</span>' +
        '</div>' +
        '<div class="meter-track"><div class="meter-fill ' + fillClass + '" style="width:' + barWidth + '%"></div></div>' +
      '</div>'
    );
  }

  function formatCapacityInfo(usedG, totalG) {
    if (typeof usedG === 'number' && typeof totalG === 'number') {
      return usedG + 'G / ' + totalG + 'G';
    }
    if (typeof totalG === 'number') {
      return totalG + 'G';
    }
    return '';
  }

  function renderHourlyChartSvg(buckets) {
    var list = Array.isArray(buckets) && buckets.length === 24 ? buckets : new Array(24).fill(0);
    var maxVal = Math.max.apply(null, list.concat([1]));
    var w = 640;
    var h = 140;
    var padX = 12;
    var padTop = 14;
    var padBottom = 24;
    var chartH = h - padTop - padBottom;
    var slotW = (w - padX * 2) / 24;
    var barW = Math.max(8, slotW - 6);

    var bars = '';
    for (var i = 0; i < 24; i += 1) {
      var v = list[i];
      var bh = v > 0 ? Math.max(4, Math.round((v / maxVal) * chartH)) : 2;
      var x = Math.round(padX + i * slotW + (slotW - barW) / 2);
      var y = Math.round(padTop + (chartH - bh));
      var fill = v > 0 ? '#dc2626' : '#e2e8f0';
      bars += '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + bh + '" rx="2" fill="' + fill + '"><title>' + (24 - i) + ' 小时前: ' + v + ' 条告警</title></rect>';
    }

    return (
      '<svg class="svg-chart" viewBox="0 0 ' + w + ' ' + h + '" preserveAspectRatio="none" height="140">' +
        '<line x1="' + padX + '" y1="' + (padTop + chartH) + '" x2="' + (w - padX) + '" y2="' + (padTop + chartH) + '" stroke="#e2e8f0" stroke-width="1" />' +
        bars +
        '<text x="' + padX + '" y="' + (h - 6) + '" font-size="11" fill="#64748b">24 小时前</text>' +
        '<text x="' + (w / 2 - 22) + '" y="' + (h - 6) + '" font-size="11" fill="#64748b">12 小时前</text>' +
        '<text x="' + (w - padX - 24) + '" y="' + (h - 6) + '" font-size="11" fill="#64748b">现在</text>' +
      '</svg>'
    );
  }

  function renderSparklineSvg(samples, key, strokeColor) {
    var vals = (samples || [])
      .map(function (s) { return s && typeof s[key] === 'number' ? s[key] : null; })
      .filter(function (v) { return v !== null; });

    var w = 320;
    var h = 76;
    if (vals.length < 2) {
      return (
        '<svg class="svg-chart" viewBox="0 0 ' + w + ' ' + h + '" height="76">' +
          '<line x1="0" y1="' + (h - 10) + '" x2="' + w + '" y2="' + (h - 10) + '" stroke="#e2e8f0" stroke-width="1" />' +
          '<text x="8" y="42" font-size="11.5" fill="#94a3b8">等待更多采样点生成折线…</text>' +
        '</svg>'
      );
    }

    var padY = 8;
    var usableH = h - padY * 2;
    var pts = vals.map(function (v, idx) {
      var x = Math.round((idx / (vals.length - 1)) * w);
      var clamped = Math.max(0, Math.min(100, v));
      var y = Math.round(padY + usableH - (clamped / 100) * usableH);
      return x + ',' + y;
    });

    var threshY = Math.round(padY + usableH - 0.9 * usableH);
    return (
      '<svg class="svg-chart" viewBox="0 0 ' + w + ' ' + h + '" height="76">' +
        '<line x1="0" y1="' + threshY + '" x2="' + w + '" y2="' + threshY + '" stroke="#fecaca" stroke-width="1" stroke-dasharray="4 3" />' +
        '<polyline fill="none" stroke="' + strokeColor + '" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="' + pts.join(' ') + '" />' +
      '</svg>'
    );
  }

  function getRuleLabel(inc) {
    var map = {
      cpu: 'CPU 使用率',
      mem: '内存使用率',
      disk: '系统磁盘使用率',
      offline: '心跳离线',
      connectivity: 'HTTP 连通性',
      ssl_expiring: 'SSL 即将过期',
      ssl_expired: 'SSL 已过期',
      ssl_error: 'SSL 握手失败',
      status: '服务状态异常',
    };
    if (map[inc.ruleKey]) return map[inc.ruleKey];
    if (inc.ruleKey && inc.ruleKey.indexOf('dir:') === 0) {
      return '目录 ' + inc.ruleKey.slice(4);
    }
    return inc.ruleKey || '—';
  }

  function getNodeTypeLabel(t) {
    return { vps: 'VPS', site: '网站', ssl: 'SSL', service: '服务' }[t] || t;
  }

  function getResolvedReasonLabel(r) {
    return {
      recovered: '已恢复',
      site_deleted: '站点已删除',
      restart_orphan: '重启收敛关闭',
      expired: '超过 24 小时归档',
    }[r] || '已关闭';
  }

  function updateSidebarCounts(overview) {
    if (!overview) return;
    var elVps = document.getElementById('nav-count-vps');
    var elSites = document.getElementById('nav-count-sites');
    var elSsl = document.getElementById('nav-count-ssl');
    var elSvc = document.getElementById('nav-count-services');
    var elInc = document.getElementById('nav-count-incidents');
    var elNot = document.getElementById('nav-count-notices');
    if (elVps) elVps.textContent = String(overview.vps.total);
    if (elSites) elSites.textContent = String(overview.sites.total);
    if (elSsl) elSsl.textContent = String(overview.ssl.total);
    if (elSvc) elSvc.textContent = String(overview.services.total);
    if (elInc) elInc.textContent = String(overview.incidents.openCount);
    if (elNot) elNot.textContent = String(overview.notices ? overview.notices.totalCount : 0);
  }

  function renderNoticeLevelLabel(n) {
    var text = n.status || (n.isOk ? 'OK' : 'Error');
    if (n.isOk) {
      return renderStatusLabel('status-ok', text);
    }
    if (String(text).toLowerCase().indexOf('warn') !== -1) {
      return renderStatusLabel('status-warn', text);
    }
    return renderStatusLabel('status-crit', text);
  }

  function updateNavHighlight() {
    var route = state.route;
    var links = document.querySelectorAll('.nav-link[data-nav]');
    for (var i = 0; i < links.length; i += 1) {
      var target = links[i].getAttribute('data-nav');
      var active = target === '/' ? route === '/' : (route === target || route.indexOf(target + '/') === 0);
      links[i].classList.toggle('active', active);
    }
  }

  function renderOverview() {
    var ov = state.overview;
    if (!ov) return '<div class="empty-state"><p class="empty-title">加载中…</p></div>';

    var checkerText = ov.checker && ov.checker.status === 'running'
      ? '网站巡检进行中'
      : (ov.checker && ov.checker.lastRoundAt ? '上次巡检 ' + formatBJT(ov.checker.lastRoundAt) : '等待首轮巡检');

    var openRows = (ov.incidents.recentOpen || []).map(function (inc) {
      var sevHtml = inc.severity === 'critical'
        ? renderStatusLabel('status-crit', '严重')
        : renderStatusLabel('status-warn', '警告');
      return (
        '<tr>' +
          '<td>' + sevHtml + '</td>' +
          '<td><span class="cell-primary">' + escapeHtml(inc.displayName) + '</span><div class="cell-sub">' + escapeHtml(getNodeTypeLabel(inc.nodeType)) + ' · ' + escapeHtml(getRuleLabel(inc)) + '</div></td>' +
          '<td>' + (inc.desc ? escapeHtml(inc.desc) : '<span style="color:var(--text-muted)">—</span>') + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJT(inc.openedAt)) + '</td>' +
        '</tr>'
      );
    }).join('');

    var recentNotices = ((ov.notices && ov.notices.recent) || []).slice(0, 3);
    var noticeRows = recentNotices.map(function (n) {
      return (
        '<tr>' +
          '<td>' + renderNoticeLevelLabel(n) + '</td>' +
          '<td>' + (n.desc ? escapeHtml(n.desc) : '<span style="color:var(--text-muted)">—</span>') + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJT(n.createdAt)) + '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">运行总览</h1>' +
          '<p class="page-subtitle">VPS 与服务目标为运行时内存态 · ' + escapeHtml(checkerText) + '</p>' +
        '</div>' +
      '</div>' +

      '<div class="kpi-grid">' +
        '<div class="kpi-card" data-nav-card="/vps">' +
          '<div class="kpi-label">VPS 节点</div>' +
          '<div class="kpi-value tabular">' + ov.vps.up + ' / ' + ov.vps.total + '</div>' +
          '<div class="kpi-detail">' +
            '<span>在线 ' + ov.vps.up + '</span><span>·</span>' +
            '<span>告警 ' + ov.vps.alert + '</span><span>·</span>' +
            '<span>离线 ' + ov.vps.down + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="kpi-card" data-nav-card="/sites">' +
          '<div class="kpi-label">网站监控</div>' +
          '<div class="kpi-value tabular">' + ov.sites.ok + ' / ' + ov.sites.total + '</div>' +
          '<div class="kpi-detail">' +
            '<span>正常 ' + ov.sites.ok + '</span><span>·</span>' +
            '<span>异常 ' + ov.sites.down + '</span><span>·</span>' +
            '<span>待检 ' + ov.sites.pending + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="kpi-card" data-nav-card="/ssl">' +
          '<div class="kpi-label">SSL 证书</div>' +
          '<div class="kpi-value tabular">' + ov.ssl.ok + ' / ' + ov.ssl.total + '</div>' +
          '<div class="kpi-detail">' +
            '<span>即将到期 ' + ov.ssl.expiring + '</span><span>·</span>' +
            '<span>已过期 ' + ov.ssl.expired + '</span><span>·</span>' +
            '<span>异常 ' + ov.ssl.error + '</span>' +
          '</div>' +
        '</div>' +
        '<div class="kpi-card" data-nav-card="/services">' +
          '<div class="kpi-label">业务服务</div>' +
          '<div class="kpi-value tabular">' + ov.services.up + ' / ' + ov.services.total + '</div>' +
          '<div class="kpi-detail">' +
            '<span>正常 ' + ov.services.up + '</span><span>·</span>' +
            '<span>异常 ' + ov.services.alert + '</span><span>·</span>' +
            '<span>失联 ' + ov.services.down + '</span>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="two-col-grid">' +
        '<div class="panel">' +
          '<div class="panel-header">' +
            '<h2 class="panel-title">24 小时告警分布</h2>' +
            '<span class="panel-meta tabular">当前未恢复 ' + ov.incidents.openCount + ' · 过去 24h 共 ' + ov.incidents.total24hCount + ' 条</span>' +
          '</div>' +
          '<div class="panel-body">' +
            renderHourlyChartSvg(ov.incidents.hourlyBuckets) +
          '</div>' +
        '</div>' +

        '<div class="panel">' +
          '<div class="panel-header">' +
            '<h2 class="panel-title">告警摘要</h2>' +
            '<a href="/incidents" data-nav="/incidents" class="btn-ghost btn-sm">查看全部</a>' +
          '</div>' +
          '<div class="kv-grid" style="grid-template-columns:1fr;">' +
            '<div class="kv-item"><span class="kv-key">当前未恢复告警</span><span class="kv-val tabular" style="color:' + (ov.incidents.openCount > 0 ? 'var(--crit)' : 'var(--ok)') + '">' + ov.incidents.openCount + ' 条</span></div>' +
            '<div class="kv-item"><span class="kv-key">24 小时内累计告警</span><span class="kv-val tabular">' + ov.incidents.total24hCount + ' 条</span></div>' +
            '<div class="kv-item"><span class="kv-key">网站巡检调度状态</span><span class="kv-val">' + (ov.checker.status === 'running' ? '巡检中' : '空闲等待') + '</span></div>' +
            '<div class="kv-item"><span class="kv-key">下轮网站检查</span><span class="kv-val tabular">' + (ov.checker.nextRoundAt ? formatBJT(ov.checker.nextRoundAt) : '—') + '</span></div>' +
          '</div>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header">' +
          '<h2 class="panel-title">当前未恢复告警</h2>' +
          '<span class="panel-meta tabular">' + ov.incidents.recentOpen.length + ' 条</span>' +
        '</div>' +
        (ov.incidents.recentOpen.length === 0
          ? '<div class="empty-state"><p class="empty-title">当前无未恢复告警</p><p class="empty-desc">所有已监控的节点、站点、证书与服务均运行正常。</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>级别</th><th>对象与规则</th><th>说明</th><th class="num-col">触发时间 (UTC+8)</th></tr></thead><tbody>' + openRows + '</tbody></table></div>') +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header">' +
          '<h2 class="panel-title">通知事件</h2>' +
          '<a href="/notices" data-nav="/notices" class="btn-ghost btn-sm">查看全部 (' + (ov.notices ? ov.notices.totalCount : 0) + ')</a>' +
        '</div>' +
        (recentNotices.length === 0
          ? '<div class="empty-state"><p class="empty-title">暂无通知记录</p><p class="empty-desc">通过 report(\'Notice\', \'OK\', \'...\') 上报的通知将显示在这里。</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>级别</th><th>说明 (desc)</th><th class="num-col">通知时间 (UTC+8)</th></tr></thead><tbody>' + noticeRows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderVpsList() {
    var list = (state.nodes && state.nodes.vps) || [];
    var hasDirs = list.some(function (n) { return n.diskDirs && n.diskDirs.length > 0; });

    var rows = list.map(function (n) {
      var stHtml = n.status === 'down'
        ? renderStatusLabel('status-crit', '离线')
        : (n.status === 'alert' ? renderStatusLabel('status-warn', '指标告警') : renderStatusLabel('status-ok', '在线'));

      var m = n.metrics || {};
      var cpuInfo = Array.isArray(m.cpuCores) && m.cpuCores.length > 0 ? m.cpuCores.length + ' 核' : '';
      var memInfo = formatCapacityInfo(m.memUsedG, m.memTotalG);
      var diskInfo = formatCapacityInfo(m.diskUsedG, m.diskTotalG);

      var dirsHtml = '';
      if (hasDirs) {
        if (!n.diskDirs || n.diskDirs.length === 0) {
          dirsHtml = '<td><span style="color:var(--text-muted)">—</span></td>';
        } else {
          dirsHtml = '<td><div class="dir-meters">' + n.diskDirs.map(function (d) {
            if (!d.exists) return '<div class="cell-sub" style="color:var(--crit)">' + escapeHtml(d.name) + ': ' + escapeHtml(d.error || '不可用') + '</div>';
            if (d.stale) return '<div class="cell-sub">' + escapeHtml(d.name) + ': 数据更新中</div>';
            return renderMeter(d.pct, d.name + ' ' + d.dirSizeG + 'G / ' + d.thresholdG + 'G');
          }).join('') + '</div></td>';
        }
      }

      return (
        '<tr class="' + (n.onlineState === 'down' ? 'row-offline' : '') + '">' +
          '<td>' +
            '<div class="cell-primary">' + escapeHtml(n.name) + '</div>' +
            '<div class="cell-sub">' + escapeHtml((m.platform || '') + (m.hostname ? ' · ' + m.hostname : '')) + (n.incomplete ? ' · 指标不完整' : '') + '</div>' +
          '</td>' +
          '<td>' + stHtml + '</td>' +
          '<td>' + renderMeter(m.cpu, cpuInfo) + '</td>' +
          '<td>' + renderMeter(m.mem, memInfo) + '</td>' +
          '<td>' + renderMeter(m.disk, diskInfo) + '</td>' +
          dirsHtml +
          '<td class="num-col">' + escapeHtml(formatDurationSec(m.uptime)) + '</td>' +
          '<td class="num-col"><a href="/vps/' + encodeURIComponent(n.name) + '" data-nav="/vps/' + encodeURIComponent(n.name) + '" class="btn-secondary btn-sm">详情</a></td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">VPS 节点</h1>' +
          '<p class="page-subtitle">携带合法 vps_key 上报后自动建档 · 超过 120 秒无心跳判定离线</p>' +
        '</div>' +
      '</div>' +
      '<div class="panel">' +
        (list.length === 0
          ? '<div class="empty-state"><p class="empty-title">等待上报（重启后需重新上报）</p><p class="empty-desc">VPS 目标不落盘。在目标服务器运行 agents/linux.js、agents/windows.js 或 agents/mac.js 后将自动出现在此列表。</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>节点名称</th><th>状态</th><th>CPU</th><th>内存</th><th>系统磁盘</th>' + (hasDirs ? '<th>自定义目录</th>' : '') + '<th class="num-col">运行时长</th><th class="num-col">操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderVpsDetail(name) {
    var d = state.vpsDetail;
    if (!d) return '<div class="empty-state"><p class="empty-title">未找到节点「' + escapeHtml(name) + '」</p><p class="empty-desc">该节点可能尚未上报或服务端刚重启。</p><a href="/vps" data-nav="/vps" class="btn-secondary">返回 VPS 列表</a></div>';

    var m = d.metrics || {};
    var stHtml = d.status === 'down'
      ? renderStatusLabel('status-crit', '离线')
      : (d.status === 'alert' ? renderStatusLabel('status-warn', '指标告警') : renderStatusLabel('status-ok', '在线'));

    var dirRows = (d.diskDirs || []).map(function (dir) {
      var dirCell = dir.exists
        ? (dir.stale
            ? '<span style="color:var(--text-muted)">数据更新中 (' + dir.dirSizeG + 'G / ' + dir.thresholdG + 'G)</span>'
            : renderMeter(dir.pct, dir.dirSizeG + 'G / ' + dir.thresholdG + 'G'))
        : '<span style="color:var(--crit)">' + escapeHtml(dir.error || '不存在') + '</span>';
      return (
        '<tr>' +
          '<td class="cell-primary">' + escapeHtml(dir.name) + '</td>' +
          '<td class="mono">' + escapeHtml(dir.path) + '</td>' +
          '<td>' + (dir.mode === 'mount' ? '独立挂载 (statfs)' : '目录扫描 (du)') + '</td>' +
          '<td>' + dirCell + '</td>' +
          '<td class="num-col">' + (dir.stale ? '已过期 (>15m)' : (dir.measureAgeSec !== undefined ? dir.measureAgeSec + ' 秒前' : '—')) + '</td>' +
        '</tr>'
      );
    }).join('');

    var incRows = (d.incidents || []).map(function (inc) {
      var st = inc.status === 'open'
        ? renderStatusLabel('status-crit', '未恢复')
        : renderStatusLabel('status-ok', getResolvedReasonLabel(inc.resolvedReason));
      return (
        '<tr>' +
          '<td>' + st + '</td>' +
          '<td>' + escapeHtml(getRuleLabel(inc)) + '</td>' +
          '<td class="num-col">' + escapeHtml(inc.value !== null && inc.value !== undefined ? String(inc.value) : '—') + '</td>' +
          '<td>' + (inc.desc ? escapeHtml(inc.desc) : '—') + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJT(inc.openedAt)) + '</td>' +
        '</tr>'
      );
    }).join('');

    var cpuCoresCount = Array.isArray(m.cpuCores) && m.cpuCores.length > 0 ? m.cpuCores.length : null;
    var cpuHeadMeta = cpuCoresCount ? cpuCoresCount + ' 核 · ' : '';
    var memHeadMeta = formatCapacityInfo(m.memUsedG, m.memTotalG) ? formatCapacityInfo(m.memUsedG, m.memTotalG) + ' · ' : '';
    var diskHeadMeta = formatCapacityInfo(m.diskUsedG, m.diskTotalG) ? formatCapacityInfo(m.diskUsedG, m.diskTotalG) + ' · ' : '';

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">' + escapeHtml(d.name) + '</h1>' +
          '<p class="page-subtitle">' + stHtml + ' · 最后心跳 ' + escapeHtml(formatBJT(d.lastReportAt)) + (m.load1 !== null && m.load1 !== undefined ? ' · Load1: ' + m.load1 : '') + '</p>' +
        '</div>' +
        '<div style="display:flex;gap:8px;">' +
          '<button type="button" class="btn-secondary" id="btn-copy-agent-cfg" data-node="' + escapeHtml(d.name) + '">复制端侧 config.json 模板</button>' +
          '<a href="/vps" data-nav="/vps" class="btn-ghost">返回列表</a>' +
        '</div>' +
      '</div>' +

      '<div class="chart-grid-3">' +
        '<div class="spark-box">' +
          '<div class="spark-head"><span class="spark-title">CPU 使用率</span><span class="spark-val tabular"><span class="meter-info" style="font-weight:500;">' + escapeHtml(cpuHeadMeta) + '</span>' + (typeof m.cpu === 'number' ? m.cpu.toFixed(1) + '%' : '—') + '</span></div>' +
          renderSparklineSvg(d.samples, 'cpu', '#2563eb') +
        '</div>' +
        '<div class="spark-box">' +
          '<div class="spark-head"><span class="spark-title">内存使用率</span><span class="spark-val tabular"><span class="meter-info" style="font-weight:500;">' + escapeHtml(memHeadMeta) + '</span>' + (typeof m.mem === 'number' ? m.mem.toFixed(1) + '%' : '—') + '</span></div>' +
          renderSparklineSvg(d.samples, 'mem', '#0f172a') +
        '</div>' +
        '<div class="spark-box">' +
          '<div class="spark-head"><span class="spark-title">系统磁盘使用率</span><span class="spark-val tabular"><span class="meter-info" style="font-weight:500;">' + escapeHtml(diskHeadMeta) + '</span>' + (typeof m.disk === 'number' ? m.disk.toFixed(1) + '%' : '—') + '</span></div>' +
          renderSparklineSvg(d.samples, 'disk', '#d97706') +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">主机摘要</h2></div>' +
        '<div class="kv-grid">' +
          '<div class="kv-item"><span class="kv-key">主机名 / 平台</span><span class="kv-val mono">' + escapeHtml((m.hostname || '—') + ' / ' + (m.platform || '—')) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">CPU 核心数</span><span class="kv-val tabular">' + (cpuCoresCount ? cpuCoresCount + ' 核' : '—') + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">内存用量</span><span class="kv-val tabular">' + (m.memUsedG !== null && m.memUsedG !== undefined ? m.memUsedG + 'G / ' + m.memTotalG + 'G' : '—') + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">系统盘用量</span><span class="kv-val tabular">' + (m.diskUsedG !== null && m.diskUsedG !== undefined ? m.diskUsedG + 'G / ' + m.diskTotalG + 'G' : '—') + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">运行时长</span><span class="kv-val tabular">' + escapeHtml(formatDurationSec(m.uptime)) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">Load1 负载</span><span class="kv-val tabular">' + (m.load1 !== null && m.load1 !== undefined ? m.load1 : '—') + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">最后心跳</span><span class="kv-val tabular">' + escapeHtml(formatRelativeSec(d.silenceSec) + ' (' + formatBJT(d.lastReportAt) + ')') + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">离线时长</span><span class="kv-val tabular">' + (d.onlineState === 'down' ? escapeHtml(formatDurationSec(d.offlineSec)) : '—') + '</span></div>' +
        '</div>' +
      '</div>' +

      (d.diskDirs && d.diskDirs.length > 0
        ? '<div class="panel"><div class="panel-header"><h2 class="panel-title">自定义目录监控</h2></div><div class="table-wrap"><table><thead><tr><th>别名</th><th>路径</th><th>测量方式</th><th class="num-col">当前 / 阈值</th><th class="num-col">数据新鲜度</th></tr></thead><tbody>' + dirRows + '</tbody></table></div></div>'
        : '') +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">过去 24 小时告警时间线</h2><span class="panel-meta tabular">' + (d.incidents || []).length + ' 条</span></div>' +
        ((d.incidents || []).length === 0
          ? '<div class="empty-state"><p class="empty-title">暂无告警记录</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>状态</th><th>指标</th><th class="num-col">触发值</th><th>说明</th><th class="num-col">触发时间 (UTC+8)</th></tr></thead><tbody>' + incRows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderSites() {
    var payload = state.sites || { sites: [], checker: {} };
    var list = payload.sites || [];
    var checker = payload.checker || {};

    var rows = list.map(function (s) {
      var rt = s.runtime || {};
      var stHtml = rt.ok === true
        ? renderStatusLabel('status-ok', '正常')
        : (rt.ok === false ? renderStatusLabel('status-crit', rt.lastReason || '异常') : renderStatusLabel('status-muted', '待检查'));

      var sslText = '—';
      if (s.ssl) {
        if (s.ssl.status === 'expired') {
          sslText = '<span style="color:var(--crit);font-weight:600;">已过期 (' + s.ssl.daysToExpire + ' 天)</span>';
        } else if (s.ssl.status === 'expiring') {
          sslText = '<span style="color:var(--warn);font-weight:600;">' + s.ssl.daysToExpire + ' 天</span>';
        } else if (s.ssl.status === 'error') {
          sslText = '<span style="color:var(--warn);">检查失败</span>';
        } else {
          sslText = s.ssl.daysToExpire + ' 天';
        }
      }

      return (
        '<tr>' +
          '<td class="cell-primary">' + escapeHtml(s.name) + '</td>' +
          '<td><a class="url-cell mono" href="' + escapeHtml(s.url) + '" target="_blank" rel="noopener noreferrer">' + escapeHtml(s.url) + '</a></td>' +
          '<td>' + stHtml + '</td>' +
          '<td class="num-col">' + (rt.lastStatusCode !== null && rt.lastStatusCode !== undefined ? rt.lastStatusCode : '—') + '</td>' +
          '<td class="num-col">' + (rt.lastLatencyMs !== null && rt.lastLatencyMs !== undefined ? rt.lastLatencyMs + ' ms' : '—') + '</td>' +
          '<td class="num-col">' + (rt.failStreak || 0) + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJT(rt.lastCheckedAt)) + '</td>' +
          '<td class="num-col">' + sslText + '</td>' +
          '<td class="num-col"><button type="button" class="btn-danger btn-sm btn-del-site" data-id="' + escapeHtml(s.id) + '" data-name="' + escapeHtml(s.name) + '">删除</button></td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">网站监控</h1>' +
          '<p class="page-subtitle">单任务顺序巡检，每轮结束后间隔 3 分钟 · 状态：' + (checker.status === 'running' ? '正在检查…' : '空闲') + (checker.lastRoundAt ? ' · 上轮完成 ' + formatBJT(checker.lastRoundAt) : '') + '</p>' +
        '</div>' +
      '</div>' +
      '<div class="panel">' +
        (list.length === 0
          ? '<div class="empty-state"><p class="empty-title">暂无监控网站</p><p class="empty-desc">点击右上角「+ 添加网站」录入需要监测连通性与 SSL 证书的 URL。</p><button type="button" class="btn-primary" id="empty-add-site-btn">+ 添加网站</button></div>'
          : '<div class="table-wrap"><table><thead><tr><th>名称</th><th>URL</th><th>状态</th><th class="num-col">状态码</th><th class="num-col">延迟</th><th class="num-col">连续失败</th><th class="num-col">最近检查 (UTC+8)</th><th class="num-col">SSL 剩余</th><th class="num-col">操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderSsl() {
    var payload = state.ssl || { ssl: [], checker: {} };
    var list = payload.ssl || [];

    var rows = list.map(function (r) {
      var stHtml = r.status === 'ok'
        ? renderStatusLabel('status-ok', '正常')
        : (r.status === 'expiring'
          ? renderStatusLabel('status-warn', '即将到期')
          : (r.status === 'expired'
            ? renderStatusLabel('status-crit', '已过期')
            : renderStatusLabel('status-warn', '检查失败')));

      var sitesStr = (r.siteNames && r.siteNames.length) ? r.siteNames.join('、') : (r.siteIds || []).join(', ');
      return (
        '<tr>' +
          '<td class="cell-primary mono">' + escapeHtml(r.host) + ':' + escapeHtml(String(r.port || 443)) + '</td>' +
          '<td>' + escapeHtml(r.issuer || '—') + '</td>' +
          '<td class="mono">' + escapeHtml(r.subject || '—') + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJTDate(r.validTo)) + '</td>' +
          '<td class="num-col" style="font-weight:600;color:' + (r.status === 'expired' ? 'var(--crit)' : (r.status === 'expiring' ? 'var(--warn)' : 'var(--text-primary)')) + '">' + (typeof r.daysToExpire === 'number' ? r.daysToExpire + ' 天' : '—') + '</td>' +
          '<td>' + stHtml + (r.lastError ? '<div class="cell-sub">' + escapeHtml(r.lastError) + '</div>' : '') + '</td>' +
          '<td>' + escapeHtml(sitesStr || '—') + '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">SSL 证书监控</h1>' +
          '<p class="page-subtitle">随网站巡检同步握手检测 · 剩余不足 30 天触发预警</p>' +
        '</div>' +
      '</div>' +
      '<div class="panel">' +
        (list.length === 0
          ? '<div class="empty-state"><p class="empty-title">暂无 SSL 证书记录</p><p class="empty-desc">添加 HTTPS 站点并完成一轮巡检后，证书到期倒计时将自动显示在这里。</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>主机</th><th>签发者</th><th>CN</th><th class="num-col">到期日期</th><th class="num-col">剩余天数</th><th>状态</th><th>所属站点</th></tr></thead><tbody>' + rows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderServices() {
    var list = (state.nodes && state.nodes.services) || [];

    var rows = list.map(function (s) {
      var stHtml = s.status === 'down'
        ? renderStatusLabel('status-crit', '失联')
        : (s.status === 'alert' ? renderStatusLabel('status-crit', '状态异常') : renderStatusLabel('status-ok', '正常'));

      var msgHtml = '<span style="color:var(--text-muted)">—</span>';
      if (s.lastMessageDesc) {
        var msgColor = s.lastMessageOk === false ? 'var(--crit)' : 'var(--ok)';
        var statusPrefix = s.lastMessageStatus
          ? '<span class="mono" style="color:' + msgColor + ';font-weight:600;">' + escapeHtml(s.lastMessageStatus) + '</span> · '
          : '';
        var msgTime = s.lastMessageAt ? '<div class="cell-sub">' + escapeHtml(formatBJT(s.lastMessageAt)) + '</div>' : '';
        msgHtml = '<div>' + statusPrefix + escapeHtml(s.lastMessageDesc) + '</div>' + msgTime;
      }

      return (
        '<tr class="' + (s.onlineState === 'down' ? 'row-offline' : '') + '">' +
          '<td><div class="cell-primary">' + escapeHtml(s.name) + '</div>' + (s.isNotice ? '<div class="cell-sub">置顶通知服务（免告警）</div>' : '') + '</td>' +
          '<td>' + stHtml + '</td>' +
          '<td class="mono">' + escapeHtml(s.lastStatus || '—') + '</td>' +
          '<td>' + (!s.isNotice && s.lastDesc ? escapeHtml(s.lastDesc) : '<span style="color:var(--text-muted)">—</span>') + '</td>' +
          '<td>' + msgHtml + '</td>' +
          '<td class="num-col">' + escapeHtml(formatRelativeSec(s.silenceSec)) + '<div class="cell-sub">' + escapeHtml(formatBJT(s.lastReportAt)) + '</div></td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">业务服务</h1>' +
          '<p class="page-subtitle">单文件 agents/util.js 上报状态 · 不在白名单内即触发告警</p>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        (list.length === 0
          ? '<div class="empty-state"><p class="empty-title">等待上报（重启后需重新上报）</p><p class="empty-desc">业务服务携带 service_key 调用 report(name, status, desc) 后将自动出现在此列表。</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>服务名称</th><th>运行状态</th><th>当前 Status</th><th>最近说明 (desc)</th><th>最近上报消息</th><th class="num-col">最后上报 (UTC+8)</th></tr></thead><tbody>' + rows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderIncidents() {
    var payload = state.incidents || { incidents: [] };
    var list = payload.incidents || [];

    var rows = list.map(function (inc) {
      var sevHtml = inc.severity === 'critical'
        ? renderStatusLabel('status-crit', '严重')
        : renderStatusLabel('status-warn', '警告');
      var stHtml = inc.status === 'open'
        ? renderStatusLabel('status-crit', '未恢复')
        : renderStatusLabel('status-ok', getResolvedReasonLabel(inc.resolvedReason));
      var nodeMemText = inc.status === 'open' && !inc.nodeInMemory
        ? '<span style="color:var(--warn);font-weight:600;">已失联（待上报）</span>'
        : (inc.nodeInMemory ? '在线纳管' : '历史节点');

      var cooldownText = inc.cooldownRemainingSec > 0
        ? '冷却剩余 ' + formatDurationSec(inc.cooldownRemainingSec)
        : (inc.notified ? '已推送' : '未推送');

      return (
        '<tr>' +
          '<td>' + sevHtml + '</td>' +
          '<td><div class="cell-primary">' + escapeHtml(inc.displayName) + '</div><div class="cell-sub">' + escapeHtml(getNodeTypeLabel(inc.nodeType)) + ' · ' + escapeHtml(getRuleLabel(inc)) + '</div></td>' +
          '<td>' + escapeHtml(nodeMemText) + '</td>' +
          '<td class="num-col">' + escapeHtml(inc.value !== null && inc.value !== undefined ? String(inc.value) : '—') + '</td>' +
          '<td>' + (inc.desc ? escapeHtml(inc.desc) : '<span style="color:var(--text-muted)">—</span>') + '</td>' +
          '<td>' + stHtml + (inc.ackedAt ? '<div class="cell-sub">已确认 ' + escapeHtml(formatBJT(inc.ackedAt)) + '</div>' : '') + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJT(inc.openedAt)) + '<div class="cell-sub">' + escapeHtml(cooldownText) + '</div></td>' +
          '<td class="num-col">' +
            (inc.status === 'open' && !inc.ackedAt
              ? '<button type="button" class="btn-secondary btn-sm btn-ack-inc" data-id="' + escapeHtml(inc.id) + '">确认</button>'
              : '—') +
          '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">告警事件</h1>' +
          '<p class="page-subtitle">保留 24 小时内最多 100 条记录，并始终保护最近 10 条带说明 (desc) 的告警</p>' +
        '</div>' +
        '<div class="segmented">' +
          '<button type="button" class="seg-btn ' + (state.incidentFilter === 'all' ? 'active' : '') + '" data-inc-filter="all">全部</button>' +
          '<button type="button" class="seg-btn ' + (state.incidentFilter === 'open' ? 'active' : '') + '" data-inc-filter="open">未恢复</button>' +
          '<button type="button" class="seg-btn ' + (state.incidentFilter === 'resolved' ? 'active' : '') + '" data-inc-filter="resolved">已恢复</button>' +
        '</div>' +
      '</div>' +
      '<div class="panel">' +
        (list.length === 0
          ? '<div class="empty-state"><p class="empty-title">暂无符合条件的告警记录</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>级别</th><th>对象与规则</th><th>节点状态</th><th class="num-col">触发值</th><th>说明 (desc)</th><th>告警状态</th><th class="num-col">开启时间 (UTC+8)</th><th class="num-col">操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderNotices() {
    var payload = state.notices || { notices: [] };
    var list = payload.notices || [];

    var rows = list.map(function (n) {
      return (
        '<tr>' +
          '<td>' + renderNoticeLevelLabel(n) + '</td>' +
          '<td>' + (n.desc ? escapeHtml(n.desc) : '<span style="color:var(--text-muted)">—</span>') + '</td>' +
          '<td class="num-col">' + escapeHtml(formatBJT(n.createdAt)) + '</td>' +
        '</tr>'
      );
    }).join('');

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">通知事件</h1>' +
          '<p class="page-subtitle">来自 Notice 服务的通知记录 · 保留 24 小时内最多 100 条记录，并始终保护最近 10 条</p>' +
        '</div>' +
        '<div class="segmented">' +
          '<button type="button" class="seg-btn ' + (state.noticeFilter === 'all' ? 'active' : '') + '" data-notice-filter="all">全部</button>' +
          '<button type="button" class="seg-btn ' + (state.noticeFilter === 'ok' ? 'active' : '') + '" data-notice-filter="ok">正常</button>' +
          '<button type="button" class="seg-btn ' + (state.noticeFilter === 'error' ? 'active' : '') + '" data-notice-filter="error">异常</button>' +
        '</div>' +
      '</div>' +
      '<div class="panel">' +
        (list.length === 0
          ? '<div class="empty-state"><p class="empty-title">暂无符合条件的通知记录</p><p class="empty-desc">调用 report(\'Notice\', \'OK\', \'Everything fine\') 或 report(\'Notice\', \'Error\', \'...\') 即可推送通知事件。</p></div>'
          : '<div class="table-wrap"><table><thead><tr><th>级别</th><th>说明 (desc)</th><th class="num-col">通知时间 (UTC+8)</th></tr></thead><tbody>' + rows + '</tbody></table></div>') +
      '</div>'
    );
  }

  function renderConfig() {
    var cfg = state.config;
    if (!cfg) return '<div class="empty-state"><p class="empty-title">加载中…</p></div>';

    return (
      '<div class="page-head">' +
        '<div>' +
          '<h1 class="page-title">系统配置（只读）</h1>' +
          '<p class="page-subtitle">配置来自服务端 config.json 与 ntfy.json，修改文件并重启服务端生效</p>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">服务端与鉴权密钥</h2></div>' +
        '<div class="kv-grid">' +
          '<div class="kv-item"><span class="kv-key">监听地址</span><span class="kv-val mono">' + escapeHtml(cfg.server.host + ':' + cfg.server.port) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">数据目录</span><span class="kv-val mono">' + escapeHtml(cfg.server.dataDir) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">已配置上报密钥数量</span><span class="kv-val tabular">' + cfg.server.apiKeysCount + ' 把</span></div>' +
          '<div class="kv-item"><span class="kv-key">adminToken 状态</span><span class="kv-val mono">' + escapeHtml(cfg.server.adminTokenMasked) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">vps_key</span><span class="kv-val mono">' + escapeHtml(cfg.server.vpsKeyMasked) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">service_key</span><span class="kv-val mono">' + escapeHtml(cfg.server.serviceKeyMasked) + '</span></div>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">告警阈值与 ntfy 通知</h2></div>' +
        '<div class="kv-grid">' +
          '<div class="kv-item"><span class="kv-key">资源使用率阈值</span><span class="kv-val tabular">' + cfg.thresholds.usagePct + '%</span></div>' +
          '<div class="kv-item"><span class="kv-key">VPS 连续命中次数</span><span class="kv-val tabular">' + cfg.thresholds.consecutiveHits + ' 次</span></div>' +
          '<div class="kv-item"><span class="kv-key">网站连续失败告警</span><span class="kv-val tabular">' + cfg.thresholds.siteFailStreak + ' 次</span></div>' +
          '<div class="kv-item"><span class="kv-key">SSL 到期预警天数</span><span class="kv-val tabular">' + cfg.thresholds.sslWarnDays + ' 天</span></div>' +
          '<div class="kv-item"><span class="kv-key">单节点告警冷却</span><span class="kv-val tabular">' + cfg.thresholds.alertCooldownSec + ' 秒 (24 小时)</span></div>' +
          '<div class="kv-item"><span class="kv-key">服务成功状态白名单</span><span class="kv-val mono">' + escapeHtml(cfg.thresholds.successStatuses.join(' / ')) + '</span></div>' +
          '<div class="kv-item"><span class="kv-key">ntfy 通知开关 / 主题</span><span class="kv-val">' + (cfg.ntfy.enabled ? '已启用' : '已关闭') + ' · <span class="mono">' + escapeHtml(cfg.ntfy.topic) + '</span></span></div>' +
          '<div class="kv-item"><span class="kv-key">ntfy 实例 / Token</span><span class="kv-val mono">' + escapeHtml(cfg.ntfy.baseUrl + ' (' + cfg.ntfy.tokenMasked + ')') + '</span></div>' +
        '</div>' +
      '</div>' +

      '<div class="panel">' +
        '<div class="panel-header"><h2 class="panel-title">内置调度常量</h2></div>' +
        '<div class="kv-grid">' +
          '<div class="kv-item"><span class="kv-key">VPS / 服务扫描间隔</span><span class="kv-val tabular">' + cfg.constants.scanIntervalSec + ' 秒</span></div>' +
          '<div class="kv-item"><span class="kv-key">心跳离线阈值 / 离线告警延迟</span><span class="kv-val tabular">' + cfg.constants.heartbeatTimeoutSec + ' 秒 / ' + cfg.constants.offlineAlertDelaySec + ' 秒</span></div>' +
          '<div class="kv-item"><span class="kv-key">网站轮次间隔 / 单站超时</span><span class="kv-val tabular">' + cfg.constants.siteRoundDelaySec + ' 秒 / ' + cfg.constants.siteFetchTimeoutSec + ' 秒</span></div>' +
          '<div class="kv-item"><span class="kv-key">恢复通知节流 / 内存采样上限</span><span class="kv-val tabular">' + cfg.constants.recoveryCooldownSec + ' 秒 / ' + cfg.constants.maxNodeSamples + ' 条</span></div>' +
        '</div>' +
      '</div>'
    );
  }

  function renderTopbar() {
    var r = state.route;
    var breadcrumb = '监控台 / 总览';
    var actions = '';

    if (r === '/vps') {
      breadcrumb = '监控台 / VPS 节点';
    } else if (r.indexOf('/vps/') === 0) {
      breadcrumb = '监控台 / VPS 节点 / ' + decodeURIComponent(r.slice(5));
    } else if (r === '/sites') {
      breadcrumb = '监控台 / 网站监控';
      actions =
        '<button type="button" class="btn-secondary" id="btn-check-sites-now">立即检查全部</button>' +
        '<button type="button" class="btn-primary" id="btn-add-site">+ 添加网站</button>';
    } else if (r === '/ssl') {
      breadcrumb = '监控台 / SSL 证书';
      actions = '<button type="button" class="btn-primary" id="btn-check-sites-now">立即检查</button>';
    } else if (r === '/services') {
      breadcrumb = '监控台 / 业务服务';
    } else if (r === '/incidents') {
      breadcrumb = '监控台 / 告警事件';
    } else if (r === '/notices') {
      breadcrumb = '监控台 / 通知事件';
    } else if (r === '/config') {
      breadcrumb = '监控台 / 系统配置';
    }

    document.getElementById('topbar-breadcrumb').textContent = breadcrumb;
    document.getElementById('topbar-actions').innerHTML = actions;
  }

  function renderView() {
    updateNavHighlight();
    renderTopbar();

    var r = state.route;
    var html = '';
    if (r === '/') {
      html = renderOverview();
    } else if (r === '/vps') {
      html = renderVpsList();
    } else if (r.indexOf('/vps/') === 0) {
      html = renderVpsDetail(decodeURIComponent(r.slice(5)));
    } else if (r === '/sites') {
      html = renderSites();
    } else if (r === '/ssl') {
      html = renderSsl();
    } else if (r === '/services') {
      html = renderServices();
    } else if (r === '/incidents') {
      html = renderIncidents();
    } else if (r === '/notices') {
      html = renderNotices();
    } else if (r === '/config') {
      html = renderConfig();
    } else {
      html = renderOverview();
    }

    document.getElementById('app-content').innerHTML = html;
  }

  async function fetchAndRender() {
    if (state.loading) return;
    state.loading = true;
    try {
      var r = state.route;
      // Always fetch overview lightly for sidebar badge counts
      var tasks = [apiGet('/api/v1/overview').then(function (ov) { state.overview = ov; })];

      if (r === '/vps' || r === '/services') {
        tasks.push(apiGet('/api/v1/nodes').then(function (d) { state.nodes = d; }));
      } else if (r.indexOf('/vps/') === 0) {
        var name = r.slice(5);
        tasks.push(
          apiGet('/api/v1/nodes/' + name + '?type=vps')
            .then(function (d) { state.vpsDetail = d; })
            .catch(function () { state.vpsDetail = null; })
        );
      } else if (r === '/sites') {
        tasks.push(apiGet('/api/v1/sites').then(function (d) { state.sites = d; }));
      } else if (r === '/ssl') {
        tasks.push(apiGet('/api/v1/ssl').then(function (d) { state.ssl = d; }));
      } else if (r === '/incidents') {
        tasks.push(
          apiGet('/api/v1/incidents?status=' + encodeURIComponent(state.incidentFilter))
            .then(function (d) { state.incidents = d; })
        );
      } else if (r === '/notices') {
        tasks.push(
          apiGet('/api/v1/notices?status=' + encodeURIComponent(state.noticeFilter))
            .then(function (d) { state.notices = d; })
        );
      } else if (r === '/config') {
        tasks.push(apiGet('/api/v1/config').then(function (d) { state.config = d; }));
      }

      await Promise.all(tasks);
      updateSidebarCounts(state.overview);
      renderView();
    } catch (err) {
      console.error('[ui] 刷新数据失败:', err);
    } finally {
      state.loading = false;
    }
  }

  function navigate(path) {
    var next = normalizePath(path);
    if (next !== state.route) {
      window.history.pushState({}, '', next);
      state.route = next;
    }
    closeMobileDrawer();
    fetchAndRender();
  }

  function closeMobileDrawer() {
    var sb = document.getElementById('sidebar');
    var bd = document.getElementById('sidebar-backdrop');
    if (sb) sb.classList.remove('open');
    if (bd) bd.classList.remove('open');
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(function () {
      if (document.visibilityState === 'visible') {
        fetchAndRender();
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  // Global event delegation
  document.addEventListener('click', async function (e) {
    var navEl = e.target.closest('[data-nav]');
    if (navEl) {
      e.preventDefault();
      navigate(navEl.getAttribute('data-nav'));
      return;
    }

    var cardEl = e.target.closest('[data-nav-card]');
    if (cardEl) {
      navigate(cardEl.getAttribute('data-nav-card'));
      return;
    }

    if (e.target.closest('#mobile-menu-btn')) {
      document.getElementById('sidebar').classList.add('open');
      document.getElementById('sidebar-backdrop').classList.add('open');
      return;
    }

    if (e.target.closest('#sidebar-backdrop')) {
      closeMobileDrawer();
      return;
    }

    if (e.target.closest('#btn-open-token-modal')) {
      openAdminTokenModal(false);
      return;
    }

    if (e.target.closest('#btn-add-site') || e.target.closest('#empty-add-site-btn')) {
      openAddSiteModal();
      return;
    }

    if (e.target.closest('#btn-check-sites-now')) {
      var btn = e.target.closest('#btn-check-sites-now');
      btn.disabled = true;
      try {
        var res = await apiWrite('/api/v1/sites/check-now', 'POST');
        if (res.started) {
          showToast('已触发一轮网站与 SSL 检查');
        } else if (res.queued) {
          showToast('当前正在巡检中，已加入排队（本轮结束后立即补查）');
        }
        await fetchAndRender();
      } catch (err) {
        showToast(err.message, true);
      } finally {
        btn.disabled = false;
      }
      return;
    }

    var delSiteBtn = e.target.closest('.btn-del-site');
    if (delSiteBtn) {
      var id = delSiteBtn.getAttribute('data-id');
      var siteName = delSiteBtn.getAttribute('data-name');
      openConfirmDeleteModal(
        '删除监控网站',
        '确定要删除网站「' + siteName + '」吗？关联的未恢复告警将同步关闭，未被其他站点引用的 SSL 缓存也会被清理。',
        async function () {
          await apiWrite('/api/v1/sites/' + encodeURIComponent(id), 'DELETE');
          showToast('已删除网站「' + siteName + '」');
          await fetchAndRender();
        }
      );
      return;
    }

    var ackBtn = e.target.closest('.btn-ack-inc');
    if (ackBtn) {
      var incId = ackBtn.getAttribute('data-id');
      ackBtn.disabled = true;
      try {
        await apiWrite('/api/v1/incidents/' + encodeURIComponent(incId) + '/ack', 'POST');
        showToast('告警已确认');
        await fetchAndRender();
      } catch (err) {
        showToast(err.message, true);
        ackBtn.disabled = false;
      }
      return;
    }

    var filterBtn = e.target.closest('[data-inc-filter]');
    if (filterBtn) {
      state.incidentFilter = filterBtn.getAttribute('data-inc-filter');
      fetchAndRender();
      return;
    }

    var noticeFilterBtn = e.target.closest('[data-notice-filter]');
    if (noticeFilterBtn) {
      state.noticeFilter = noticeFilterBtn.getAttribute('data-notice-filter');
      fetchAndRender();
      return;
    }

    var copyBtn = e.target.closest('.copy-snippet-btn');
    if (copyBtn) {
      var targetId = copyBtn.getAttribute('data-copy-target');
      var pre = document.getElementById(targetId);
      if (pre && navigator.clipboard) {
        navigator.clipboard.writeText(pre.textContent || '').then(function () {
          showToast('已复制到剪贴板');
        }).catch(function () {
          showToast('复制失败，请手动选中复制', true);
        });
      }
      return;
    }

    var agentCfgBtn = e.target.closest('#btn-copy-agent-cfg');
    if (agentCfgBtn) {
      var nodeName = agentCfgBtn.getAttribute('data-node');
      try {
        var tpl = await apiGet('/api/v1/nodes/' + encodeURIComponent(nodeName) + '/agent-config');
        var text = JSON.stringify(tpl, null, 2);
        if (navigator.clipboard) {
          await navigator.clipboard.writeText(text);
          showToast('已复制端侧 config.json 模板（vps_key 已留空）');
        }
      } catch (err) {
        showToast(err.message, true);
      }
      return;
    }
  });

  window.addEventListener('popstate', function () {
    state.route = normalizePath(window.location.pathname);
    fetchAndRender();
  });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      fetchAndRender();
    }
  });

  // Initial load
  fetchAndRender();
  startPolling();
})();
