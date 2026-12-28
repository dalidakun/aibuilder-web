/* 网课报名管理页（/pages/admin.html）
 * 复用网页端账户登录态（huideng.trade.token）；只有 admins 集合里的管理员能查看。
 * 报名不再分期、不设截止时间，也没有推荐人机制。
 * 数据接口：tradeLogin / tradeCourseAdminList / tradeCourseAdminStatus / tradeCourseAdminDelete。
 */
(function () {
  'use strict';

  var CFG = window.__ADMIN_API__ || {};
  var LS_TOKEN = 'huideng.trade.token';
  var LS_USER = 'huideng.trade.user';
  var LS_UID = 'huideng.trade.uid';

  var STATUS = {
    pending: { label: '待处理', cls: 'wait' },
    paid: { label: '已付费', cls: 'ok' },
    cancelled: { label: '已取消', cls: 'bad' },
  };

  var state = {
    token: '',
    user: '',
    uid: '',
    signups: [],
    query: '',
    loading: false,
    registrationOpen: true,
    registrationBusy: false,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function readLS(key) {
    try { return localStorage.getItem(key) || ''; } catch (e) { return ''; }
  }

  function writeLS(key, val) {
    try {
      if (val) localStorage.setItem(key, val);
      else localStorage.removeItem(key);
    } catch (e) {}
  }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function fmtPrice(v) {
    var n = Number(v);
    if (!isFinite(n)) return '--';
    n = Math.round(n * 100) / 100;
    return n % 1 === 0 ? String(n) : n.toFixed(2);
  }

  function fmtTime(ms) {
    var t = Number(ms);
    if (!t) return '—';
    var d = new Date(t);
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
      ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function normalizeStatus(status) {
    if (status === 'confirmed') return 'paid';
    if (status === 'contacted') return 'pending';
    return STATUS[status] ? status : 'pending';
  }

  function statusDef(status) {
    return STATUS[normalizeStatus(status)];
  }

  function api(action, params) {
    if (!CFG.url) return Promise.reject(new Error('接口未配置'));
    var body = { action: action };
    Object.keys(params || {}).forEach(function (k) { body[k] = params[k]; });
    if (state.token) body.token = state.token;
    return fetch(CFG.url, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (CFG.key || ''),
        'x-device-id': 'web',
      },
      body: JSON.stringify(body),
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function setMsg(text, kind) {
    var el = $('adminMsg');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-err', kind === 'err');
    el.classList.toggle('is-ok', kind === 'ok');
  }

  function loginMsg(text, kind) {
    var el = $('adminLoginMsg');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-err', kind === 'err');
    el.classList.toggle('is-ok', kind === 'ok');
  }

  function showLogin() {
    var login = $('adminLogin');
    if (login) login.hidden = false;
    var denied = $('adminDenied');
    if (denied) denied.hidden = true;
    var panel = $('adminPanel');
    if (panel) panel.hidden = true;
    renderUserLabel();
  }

  function showDenied() {
    var login = $('adminLogin');
    if (login) login.hidden = true;
    var denied = $('adminDenied');
    if (denied) denied.hidden = false;
    var panel = $('adminPanel');
    if (panel) panel.hidden = true;
    var text = $('adminDeniedText');
    if (text) {
      text.textContent = '当前账号' + (state.user ? '「' + state.user + '」' : '') +
        (state.uid ? '（uid：' + state.uid + '）' : '') +
        '没有管理员权限。本页仅对管理员 randeng 开放。';
    }
    renderUserLabel();
  }

  function showPanel() {
    var login = $('adminLogin');
    if (login) login.hidden = true;
    var denied = $('adminDenied');
    if (denied) denied.hidden = true;
    var panel = $('adminPanel');
    if (panel) panel.hidden = false;
    renderUserLabel();
  }

  function renderUserLabel() {
    var el = $('adminUserLabel');
    if (el) el.textContent = state.user ? '管理员：' + state.user : '';
  }

  function clearAuth() {
    state.token = '';
    state.user = '';
    state.uid = '';
    state.signups = [];
    state.registrationOpen = true;
    state.registrationBusy = false;
    writeLS(LS_TOKEN, '');
    writeLS(LS_USER, '');
    writeLS(LS_UID, '');
    renderUserLabel();
  }

  function renderRegistrationSwitch() {
    var cb = $('registrationSwitch');
    var text = $('registrationStateText');
    var label = $('registrationSwitchLabel');
    var open = state.registrationOpen === true;
    if (cb) {
      cb.checked = open;
      cb.disabled = state.registrationBusy;
    }
    if (text) {
      text.textContent = open
        ? '报名已开启，学员可以随时提交报名。'
        : '报名未开启，学员暂时不能提交报名。';
    }
    if (label) label.textContent = open ? '已开启' : '已关闭';
  }

  function renderStats() {
    var box = $('adminStats');
    if (!box) return;
    var rows = state.signups;
    var pending = rows.filter(function (s) { return normalizeStatus(s.status) === 'pending'; }).length;
    var paid = rows.filter(function (s) { return normalizeStatus(s.status) === 'paid'; }).length;
    box.innerHTML =
      '<div><span>报名总数</span><strong>' + rows.length + '</strong></div>' +
      '<div><span>待处理</span><strong>' + pending + '</strong></div>' +
      '<div><span>已付费</span><strong>' + paid + '</strong></div>';
  }

  function filteredSignups() {
    var q = state.query.trim().toLowerCase();
    if (!q) return state.signups;
    return state.signups.filter(function (s) {
      return [s.name, s.phone].some(function (v) {
        return String(v || '').toLowerCase().indexOf(q) >= 0;
      });
    });
  }

  function renderSignups() {
    var body = $('adminSignupBody');
    if (!body) return;
    var list = filteredSignups();
    body.innerHTML = list.map(function (s) {
      var currentStatus = normalizeStatus(s.status);
      var st = statusDef(currentStatus);
      var options = Object.keys(STATUS).map(function (key) {
        return '<option value="' + key + '"' + (currentStatus === key ? ' selected' : '') +
          '>' + STATUS[key].label + '</option>';
      }).join('');
      var badgeCls = st.cls ? ' admin-badge--' + st.cls : '';
      return '<tr data-id="' + esc(s.id) + '">' +
        '<td>' + esc(fmtTime(s.createdAt)) + '</td>' +
        '<td class="admin-strong">' + esc(s.name) + '</td>' +
        '<td>' + esc(s.phone) + '</td>' +
        '<td>' + esc(fmtPrice(s.price)) + ' 元</td>' +
        '<td><span class="admin-badge' + badgeCls + '">' + esc(st.label) + '</span></td>' +
        '<td><select class="admin-status-select" data-status-id="' + esc(s.id) + '" aria-label="报名状态">' + options + '</select></td>' +
        '</tr>';
    }).join('');
    var empty = $('adminSignupEmpty');
    if (empty) {
      empty.hidden = list.length > 0;
      empty.textContent = state.query.trim() ? '没有匹配的报名记录' : '暂无报名记录';
    }
  }

  function renderAll() {
    renderRegistrationSwitch();
    renderStats();
    renderSignups();
  }

  function loadList() {
    if (!state.token) {
      showLogin();
      return Promise.resolve();
    }
    if (state.loading) return Promise.resolve();
    state.loading = true;
    setMsg('正在加载…', '');
    return api('tradeCourseAdminList').then(function (res) {
      state.loading = false;
      if (!res || !res.ok) {
        var err = res && res.error;
        if (err === 'unauthorized') {
          clearAuth();
          showLogin();
          loginMsg('登录已过期，请重新登录。', 'err');
          return;
        }
        if (err === 'forbidden') {
          showDenied();
          return;
        }
        setMsg('加载失败：' + (err || '未知错误'), 'err');
        return;
      }
      state.signups = res.signups || [];
      state.registrationOpen = res.registrationOpen === true;
      showPanel();
      renderAll();
      setMsg('已更新', 'ok');
    }, function () {
      state.loading = false;
      setMsg('网络不稳定，请稍后重试。', 'err');
    });
  }

  function login(e) {
    e.preventDefault();
    var username = String(($('adminUser') || {}).value || '').trim();
    var password = String(($('adminPass') || {}).value || '');
    if (!username || !password) {
      loginMsg('请填写账号和密码。', 'err');
      return;
    }
    var btn = $('adminLoginBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '登录中…';
    }
    loginMsg('', '');
    var oldToken = state.token;
    state.token = '';
    api('tradeLogin', { username: username, password: password }).then(function (res) {
      if (!res || !res.ok) {
        state.token = oldToken;
        var err = res && res.error;
        var msg = {
          wrong_password: '账号或密码错误。',
          no_password: '这个账号还没有设置密码，请用邮箱验证码登录或找回密码。',
          rate_limited: '操作太频繁，请稍后再试。',
          bad_request: '请填写账号和密码。',
        }[err] || '登录失败，请稍后重试。';
        loginMsg(msg, 'err');
        return;
      }
      state.token = res.token || '';
      state.user = res.username || username;
      state.uid = res.uid || '';
      writeLS(LS_TOKEN, state.token);
      writeLS(LS_USER, state.user);
      writeLS(LS_UID, state.uid);
      thenLoad();
    }, function () {
      state.token = oldToken;
      loginMsg('网络不稳定，请稍后重试。', 'err');
    }).then(function () {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '登录';
      }
    });
  }

  function thenLoad() {
    loadList().then(function () {
      // 登录成功但无权限时，面板会被切的显示；保留顶部账号提示即可。
      var login = $('adminLogin');
      if (login && !login.hidden) loginMsg('登录成功，但没有管理员权限。', 'err');
    });
  }

  function logout() {
    clearAuth();
    showLogin();
    setMsg('', '');
    loginMsg('', '');
  }

  function statusChanged(e) {
    var sel = e.target && e.target.closest ? e.target.closest('[data-status-id]') : null;
    if (!sel) return;
    var id = sel.getAttribute('data-status-id');
    var old = '';
    for (var i = 0; i < state.signups.length; i += 1) {
      if (state.signups[i].id === id) { old = state.signups[i].status || 'pending'; break; }
    }
    var next = sel.value;
    setMsg('正在保存状态…', '');
    api('tradeCourseAdminStatus', { id: id, status: next }).then(function (res) {
      if (!res || !res.ok) {
        sel.value = old;
        setMsg('状态保存失败：' + ((res && res.error) || '未知错误'), 'err');
        return;
      }
      for (var j = 0; j < state.signups.length; j += 1) {
        if (state.signups[j].id === id) { state.signups[j].status = next; break; }
      }
      return loadList();
    }, function () {
      sel.value = old;
      setMsg('网络不稳定，状态未保存。', 'err');
    });
  }

  function registrationChanged(e) {
    var cb = e.target;
    if (!cb || cb.id !== 'registrationSwitch' || state.registrationBusy) return;
    var previous = state.registrationOpen === true;
    var next = !!cb.checked;
    if (next === previous) return;
    state.registrationOpen = next;
    state.registrationBusy = true;
    renderRegistrationSwitch();
    setMsg(next ? '正在开启报名…' : '正在关闭报名…', '');
    api('tradeCourseAdminRegistration', { open: next }).then(function (res) {
      state.registrationBusy = false;
      if (!res || !res.ok) {
        state.registrationOpen = previous;
        renderRegistrationSwitch();
        setMsg('报名开关保存失败：' + ((res && res.error) || '未知错误'), 'err');
        return;
      }
      state.registrationOpen = res.registrationOpen === true;
      renderRegistrationSwitch();
      setMsg(state.registrationOpen
        ? '报名已开启，学员现在可以提交报名。'
        : '报名已关闭，学员页面将显示「报名还未开启」。', 'ok');
    }, function () {
      state.registrationBusy = false;
      state.registrationOpen = previous;
      renderRegistrationSwitch();
      setMsg('网络不稳定，报名开关未保存。', 'err');
    });
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function exportCsv() {
    var rows = state.signups;
    if (!rows.length) {
      setMsg('暂无报名可导出。', 'err');
      return;
    }
    var out = [['报名时间', '姓名', '手机号', '价格(元)', '状态']];
    rows.forEach(function (s) {
      out.push([
        fmtTime(s.createdAt),
        s.name,
        s.phone,
        fmtPrice(s.price),
        statusDef(s.status).label,
      ]);
    });
    var csv = '\uFEFF' + out.map(function (row) {
      return row.map(csvCell).join(',');
    }).join('\r\n');
    var now = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    var name = '网课报名名单-' + now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()) + '.csv';
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setMsg('已导出 ' + rows.length + ' 条报名记录', 'ok');
  }

  function init() {
    state.token = readLS(LS_TOKEN);
    state.user = readLS(LS_USER);
    state.uid = readLS(LS_UID);
    var loginForm = $('adminLoginForm');
    if (loginForm) loginForm.addEventListener('submit', login);
    var switchBtn = $('adminSwitch');
    if (switchBtn) switchBtn.addEventListener('click', logout);
    var logoutBtn = $('adminLogout');
    if (logoutBtn) logoutBtn.addEventListener('click', logout);
    var refreshBtn = $('adminRefresh');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { loadList(); });
    var exportBtn = $('adminExport');
    if (exportBtn) exportBtn.addEventListener('click', exportCsv);
    var search = $('adminSearch');
    if (search) search.addEventListener('input', function () {
      state.query = String(search.value || '');
      renderSignups();
    });
    var body = $('adminSignupBody');
    if (body) {
      body.addEventListener('change', statusChanged);
    }
    var registrationSwitch = $('registrationSwitch');
    if (registrationSwitch) registrationSwitch.addEventListener('change', registrationChanged);
    if (state.token) loadList();
    else showLogin();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
