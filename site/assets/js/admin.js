/* 网课报名管理页（/pages/admin.html）
 * 复用网页端账户登录态（huideng.trade.token）；只有 admins 集合里的管理员能查看。
 * 报名不再分期、不设截止时间；报名名单显示推荐人信息并支持搜索和导出。
 * 每天三场（早上 / 下午 / 晚上），学员报名时选场次；每个场次已付费满 20 人后，
 * 在之后的下一个周一对应时间开课；到点后本期截止并重新累计下一期。
 * 管理员可在名单里给报名记录指定 / 修改场次。
 * 数据接口：tradeLogin / tradeCourseAdminList / tradeCourseAdminStatus /
 *          tradeCourseAdminSession / tradeCourseAdminDelete。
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

  var SESSION_FALLBACK = [
    { key: 'morning', label: '早上场次', startTime: '09:00', endTime: '10:00' },
    { key: 'afternoon', label: '下午场次', startTime: '15:00', endTime: '16:00' },
    { key: 'evening', label: '晚上场次', startTime: '19:00', endTime: '20:00' },
  ];

  var state = {
    token: '',
    user: '',
    uid: '',
    signups: [],
    sessions: [],
    query: '',
    loading: false,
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

  function fmtDateKey(dateKey) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!m) return String(dateKey || '');
    var d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    var week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()];
    return m[1] + '-' + m[2] + '-' + m[3] + '（' + week + '）';
  }

  function sessionDefs() {
    if (state.sessions && state.sessions.length) return state.sessions;
    return SESSION_FALLBACK.map(function (s) {
      return {
        key: s.key,
        label: s.label,
        startTime: s.startTime,
        endTime: s.endTime,
        threshold: 20,
        paidCount: 0,
        remaining: 20,
        filled: false,
        startDate: '',
        started: false,
      };
    });
  }

  function sessionLabel(key) {
    var list = sessionDefs();
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].key === key) return list[i].label;
    }
    return '';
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
    state.sessions = [];
    writeLS(LS_TOKEN, '');
    writeLS(LS_USER, '');
    writeLS(LS_UID, '');
    renderUserLabel();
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

  function renderSessions() {
    var box = $('adminSessions');
    if (!box) return;
    var defs = sessionDefs();
    box.innerHTML = defs.map(function (s) {
      var threshold = Number(s.threshold) || 20;
      var count = Math.max(0, Number(s.paidCount) || 0);
      var filled = s.filled === true || count >= threshold;
      var pct = Math.min(100, Math.round((count / threshold) * 100));
      var startTime = s.startTime ? ' ' + s.startTime : '';
      var summary;
      if (!filled) {
        summary = '还差 ' + Math.max(0, threshold - count) + ' 人，满员后下周一' + startTime + ' 开课';
      } else if (s.startDate) {
        summary = s.started === true
          ? '已开课 · 自 ' + fmtDateKey(s.startDate) + startTime + '起'
          : fmtDateKey(s.startDate) + startTime + ' 开课 · 开课前仍可继续报名';
      } else {
        summary = '已达开课人数 · 下周一' + startTime + ' 开课，开课前仍可继续报名';
      }
      return '<div class="admin-session' + (filled ? ' is-filled' : '') + '">' +
        '<div class="admin-session__head"><strong>' + esc(s.label) + '</strong>' +
        '<span>' + esc(s.startTime + '–' + s.endTime) + '</span></div>' +
        '<div class="admin-session__count">已付费 <strong>' + count + '</strong> / ' + threshold + ' 人</div>' +
        '<div class="admin-session__bar" aria-hidden="true"><i style="width:' + pct + '%"></i></div>' +
        '<div class="admin-session__state">' + esc(summary) + '</div>' +
        '</div>';
    }).join('');
    var note = $('adminSessionsNote');
    if (note) {
      var unassigned = state.signups.filter(function (s) {
        return normalizeStatus(s.status) === 'paid' && !s.session;
      }).length;
      note.hidden = unassigned === 0;
      note.textContent = unassigned
        ? '另有 ' + unassigned + ' 名已付费学员还没有选择场次，可在下方报名列表中为他们指定场次，指定后计入对应场次。'
        : '';
    }
  }

  function filteredSignups() {
    var q = state.query.trim().toLowerCase();
    if (!q) return state.signups;
    return state.signups.filter(function (s) {
      return [s.name, s.phone, s.referrerName, s.referrerPhone, sessionLabel(s.session) || '未选场次'].some(function (v) {
        return String(v || '').toLowerCase().indexOf(q) >= 0;
      });
    });
  }

  function sessionOptions(current) {
    var out = '<option value=""' + (current ? '' : ' selected') + '>未选</option>';
    sessionDefs().forEach(function (s) {
      out += '<option value="' + esc(s.key) + '"' + (current === s.key ? ' selected' : '') +
        '>' + esc(s.label) + '</option>';
    });
    return out;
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
      }).join('') + '<option value="__join_member__">加入成员</option>';
      var badgeCls = st.cls ? ' admin-badge--' + st.cls : '';
      return '<tr data-id="' + esc(s.id) + '">' +
        '<td>' + esc(fmtTime(s.createdAt)) + '</td>' +
        '<td><select class="admin-status-select admin-session-select" data-session-id="' + esc(s.id) +
          '" aria-label="上课场次">' + sessionOptions(s.session || '') + '</select></td>' +
        '<td class="admin-strong">' + esc(s.name) + '</td>' +
        '<td>' + esc(s.phone) + '</td>' +
        '<td>' + esc(s.referrerName || '—') + '</td>' +
        '<td>' + esc(s.referrerPhone || '—') + '</td>' +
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
    renderStats();
    renderSessions();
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
      loginMsg('需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007', 'err');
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
      state.sessions = res.sessionStats || [];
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
    relogin_required: '需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007',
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

  function joinMemberFailText(code) {
    return ({
      bad_request: '缺少报名记录',
      not_found: '报名记录不存在',
      invalid_phone: '报名的手机号格式不正确',
      invalid_username: '报名姓名不能用作登录用户名（需至少 2 位中文、字母、数字或下划线）',
      username_taken: '同名账号太多，请到成员管理手动添加',
      forbidden: '没有权限执行这个操作',
    })[code] || (code || '未知错误');
  }

  /** 报名列表「操作 → 加入成员」：服务端开成员账号，并把报名标为已付费（服务期限 1 年）。 */
  function joinMember(id, old, sel) {
    sel.disabled = true;
    setMsg('正在加入成员…', '');
    api('tradeCourseAdminJoinMember', { id: id }).then(function (res) {
      sel.disabled = false;
      if (!res || !res.ok) {
        sel.value = old;
        setMsg('加入成员失败：' + joinMemberFailText(res && res.error), 'err');
        return;
      }
      var member = res.member || {};
      if (res.alreadyMember) {
        sel.value = old;
        setMsg('该手机号已经是成员：' + (member.username || '') +
          (res.serviceExpiresOn ? '（服务期限至 ' + res.serviceExpiresOn + '）' : ''), 'ok');
        return;
      }
      return loadList().then(function () {
        setMsg('已把「' + (member.username || '') + '」加入成员，服务期限至 ' +
          (res.serviceExpiresOn || member.serviceExpiresOn || '—') + '（1 年）', 'ok');
      });
    }, function () {
      sel.disabled = false;
      sel.value = old;
      setMsg('网络不稳定，请稍后重试。', 'err');
    });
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
    if (next === '__join_member__') {
      var oldShown = normalizeStatus(old);
      sel.value = oldShown;
      joinMember(id, oldShown, sel);
      return;
    }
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

  function sessionChanged(e) {
    var sel = e.target && e.target.closest ? e.target.closest('[data-session-id]') : null;
    if (!sel) return;
    var id = sel.getAttribute('data-session-id');
    var old = '';
    for (var i = 0; i < state.signups.length; i += 1) {
      if (state.signups[i].id === id) { old = state.signups[i].session || ''; break; }
    }
    var next = sel.value || '';
    setMsg('正在保存场次…', '');
    api('tradeCourseAdminSession', { id: id, session: next }).then(function (res) {
      if (!res || !res.ok) {
        sel.value = old;
        setMsg('场次保存失败：' + ((res && res.error) || '未知错误'), 'err');
        return;
      }
      for (var j = 0; j < state.signups.length; j += 1) {
        if (state.signups[j].id === id) { state.signups[j].session = next; break; }
      }
      return loadList();
    }, function () {
      sel.value = old;
      setMsg('网络不稳定，场次未保存。', 'err');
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
    var out = [['报名时间', '上课场次', '姓名', '手机号', '推荐人姓名', '推荐人手机号', '价格(元)', '状态']];
    rows.forEach(function (s) {
      out.push([
        fmtTime(s.createdAt),
        sessionLabel(s.session) || '未选',
        s.name,
        s.phone,
        s.referrerName,
        s.referrerPhone,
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
      body.addEventListener('change', sessionChanged);
    }
    if (state.token) loadList();
    else showLogin();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
