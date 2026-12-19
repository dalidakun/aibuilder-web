/* 网课报名管理页（/pages/admin.html）
 * 复用网页端账户登录态（huideng.trade.token）；只有 admins 集合里的管理员能查看。
 * 数据接口：tradeLogin / tradeCourseAdminList / tradeCourseAdminStatus / tradeCourseAdminRedeem。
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
    referrers: [],
    terms: [],
    deadlineSavedTerm: 0,
    selectedTerm: null,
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

  function normalizeStatus(status) {
    if (status === 'confirmed') return 'paid';
    if (status === 'contacted') return 'pending';
    return STATUS[status] ? status : 'pending';
  }

  function statusDef(status) {
    return STATUS[normalizeStatus(status)];
  }

  function termsList() {
    var map = {};
    state.signups.forEach(function (s) {
      var term = Number(s.term) || 0;
      if (!map[term]) {
        map[term] = { term: term, label: s.termLabel || ('第' + term + '期'), count: 0 };
      }
      map[term].count += 1;
    });
    return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
      return b.term - a.term;
    });
  }

  function ensureSelectedTerm() {
    var terms = termsList();
    if (!terms.length) {
      state.selectedTerm = null;
      return;
    }
    var found = terms.some(function (t) { return t.term === state.selectedTerm; });
    if (!found) state.selectedTerm = terms[0].term;
  }

  function selectedTermSignups() {
    if (state.selectedTerm === null || state.selectedTerm === undefined) return [];
    return state.signups.filter(function (s) {
      return (Number(s.term) || 0) === state.selectedTerm;
    });
  }

  function renderTermTabs() {
    var box = $('adminTerms');
    if (!box) return;
    var terms = termsList();
    // 只有一期数据时不显示期次切换；出现多期时再用标签切换。
    box.hidden = terms.length <= 1;
    if (terms.length <= 1) {
      box.innerHTML = '';
      return;
    }
    box.innerHTML = terms.map(function (t) {
      var on = t.term === state.selectedTerm;
      return '<button type="button" class="admin-term' + (on ? ' is-on' : '') +
        '" role="tab" aria-selected="' + (on ? 'true' : 'false') +
        '" data-term="' + t.term + '">' + esc(t.label) +
        '<span>' + t.count + '</span></button>';
    }).join('');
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
    state.referrers = [];
    state.terms = [];
    state.deadlineSavedTerm = 0;
    state.selectedTerm = null;
    writeLS(LS_TOKEN, '');
    writeLS(LS_USER, '');
    writeLS(LS_UID, '');
    renderUserLabel();
  }

  function renderStats() {
    var box = $('adminStats');
    if (!box) return;
    var rows = selectedTermSignups();
    var total = rows.length;
    var pending = rows.filter(function (s) { return normalizeStatus(s.status) === 'pending'; }).length;
    var paid = rows.filter(function (s) { return normalizeStatus(s.status) === 'paid'; }).length;
    box.innerHTML =
      '<div><span>本期报名</span><strong>' + total + '</strong></div>' +
      '<div><span>待处理</span><strong>' + pending + '</strong></div>' +
      '<div><span>已付费</span><strong>' + paid + '</strong></div>';
  }

  function filteredSignups() {
    var base = selectedTermSignups();
    var q = state.query.trim().toLowerCase();
    if (!q) return base;
    return base.filter(function (s) {
      return [s.name, s.phone, s.referrerName, s.referrerPhone].some(function (v) {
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
        '<td>' + esc(s.termLabel || ('第' + (s.term || '') + '期')) + '</td>' +
        '<td class="admin-strong">' + esc(s.name) + '</td>' +
        '<td>' + esc(s.phone) + '</td>' +
        '<td>' + esc(s.referrerName) + '</td>' +
        '<td>' + esc(s.referrerPhone) + '</td>' +
        '<td>' + esc(fmtPrice(s.price)) + ' 元</td>' +
        '<td><select class="admin-status-select" data-status-id="' + esc(s.id) + '" aria-label="报名状态">' + options + '</select></td>' +
        '<td><span class="admin-badge' + badgeCls + '">' + esc(st.label) + '</span></td>' +
        '</tr>';
    }).join('');
    var empty = $('adminSignupEmpty');
    if (empty) {
      empty.hidden = list.length > 0;
      empty.textContent = state.query.trim()
        ? '没有匹配的报名记录'
        : (state.selectedTerm === null ? '暂无报名记录' : '本期暂无报名记录');
    }
  }

  function renderReferrers() {
    var body = $('adminReferrerBody');
    if (!body) return;
    body.innerHTML = state.referrers.map(function (r) {
      var count = Number(r.count) || 0;
      var eligible = !!r.advancedEligible;
      var redeemed = eligible && !!r.advancedRedeemed;
      var badge = eligible
        ? '<span class="admin-badge admin-badge--ok">已获得</span>'
        : '<span class="admin-badge admin-badge--wait">未获得（' + count + '/3）</span>';
      var redeemBadge = !eligible
        ? '<span class="admin-muted">—</span>'
        : (redeemed
          ? '<span class="admin-badge admin-badge--ok">✓ 已兑换高级课</span>'
          : '<span class="admin-badge admin-badge--wait">未兑换高级课</span>');
      var action = eligible
        ? '<button class="admin-btn admin-btn--sm" type="button" data-redeem="' + esc(r.id) +
          '" data-redeemed="' + (redeemed ? '1' : '0') + '">' +
          (redeemed ? '取消兑换' : '标记已兑换') + '</button>'
        : '<span class="admin-muted">—</span>';
      return '<tr>' +
        '<td class="admin-strong">' + esc(r.name || '—') + '</td>' +
        '<td>' + esc(r.phone) + '</td>' +
        '<td>' + count + ' 人</td>' +
        '<td>' + badge + '</td>' +
        '<td>' + redeemBadge + '</td>' +
        '<td>' + action + '</td>' +
        '<td>' + esc(fmtTime(r.updatedAt)) + '</td>' +
        '</tr>';
    }).join('');
    var empty = $('adminReferrerEmpty');
    if (empty) empty.hidden = state.referrers.length > 0;
  }

  function renderDeadlines() {
    var box = $('adminDeadlineList');
    if (!box) return;
    var terms = state.terms || [];
    if (!terms.length) {
      box.innerHTML = '<div class="admin-empty">暂无可设置的期次</div>';
      return;
    }
    box.innerHTML = terms.map(function (t) {
      var term = Number(t.term) || 0;
      var deadline = String(t.deadline || '');
      var label = t.label || ('第' + term + '期');
      var saved = Number(state.deadlineSavedTerm) === term;
      var open = t.registrationOpen === true;
      return '<div class="admin-deadline-row" data-deadline-row="' + term + '">' +
        '<div class="admin-deadline-term"><strong>' + esc(label) + '</strong></div>' +
        '<label class="admin-open-toggle"><input type="checkbox" data-registration-open="' + term + '"' +
        (open ? ' checked' : '') + '><span>开始报名</span></label>' +
        '<label class="admin-deadline-field"><span>报名截止日期</span>' +
        '<input type="date" data-deadline-input="' + term + '" value="' + esc(deadline) + '" aria-label="' +
        esc(label + '报名截止日期') + '"></label>' +
        '<button class="admin-btn admin-btn--primary admin-btn--sm" type="button" data-deadline-save="' +
        term + '"' + (saved ? ' disabled' : '') + '>' + (saved ? '已保存' : '保存') + '</button>' +
        '</div>';
    }).join('');
  }

  function renderAll() {
    ensureSelectedTerm();
    renderTermTabs();
    renderStats();
    renderDeadlines();
    renderSignups();
    renderReferrers();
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
      state.referrers = res.referrers || [];
      state.terms = res.terms || [];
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

  var confirmResolve = null;

  function settleConfirm(result) {
    var resolve = confirmResolve;
    confirmResolve = null;
    var dlg = $('adminConfirm');
    if (dlg && dlg.open && dlg.close) dlg.close();
    if (resolve) resolve(result);
  }

  function adminConfirm(message) {
    var dlg = $('adminConfirm');
    if (!dlg || typeof dlg.showModal !== 'function') {
      return Promise.resolve(window.confirm ? window.confirm(message) : false);
    }
    var msg = $('adminConfirmMsg');
    if (msg) msg.textContent = message;
    if (confirmResolve) {
      var prev = confirmResolve;
      confirmResolve = null;
      prev(false);
    }
    return new Promise(function (resolve) {
      confirmResolve = resolve;
      if (!dlg.open) dlg.showModal();
    });
  }

  function redeemToggled(e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-redeem]') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-redeem');
    var redeemed = btn.getAttribute('data-redeemed') !== '1';
    var confirmText = redeemed
      ? '确定把该学员标记为已兑换高级课吗？'
      : '确定取消该学员的已兑换高级课状态吗？';
    adminConfirm(confirmText).then(function (ok) {
      if (!ok) return;
      btn.disabled = true;
      setMsg('正在保存兑换状态…', '');
      api('tradeCourseAdminRedeem', { id: id, redeemed: redeemed }).then(function (res) {
        if (!res || !res.ok) {
          btn.disabled = false;
          var err = res && res.error;
          setMsg('兑换状态保存失败：' + (err === 'not_eligible' ? '该学员尚未获得高级课程资格' : (err || '未知错误')), 'err');
          return;
        }
        for (var i = 0; i < state.referrers.length; i += 1) {
          if (state.referrers[i].id === id) {
            state.referrers[i].advancedRedeemed = redeemed;
            state.referrers[i].advancedRedeemedAt = res.advancedRedeemedAt || 0;
            break;
          }
        }
        renderAll();
        setMsg(redeemed ? '已标记为已兑换高级课' : '已恢复为未兑换高级课', 'ok');
      }, function () {
        btn.disabled = false;
        setMsg('网络不稳定，兑换状态未保存。', 'err');
      });
    });
  }

  function openChanged(e) {
    var cb = e.target && e.target.closest ? e.target.closest('[data-registration-open]') : null;
    if (!cb) return;
    var term = Number(cb.getAttribute('data-registration-open')) || 0;
    var open = !!cb.checked;
    if (!term) return;
    cb.disabled = true;
    setMsg('正在保存报名状态…', '');
    api('tradeCourseAdminOpen', { term: term, open: open }).then(function (res) {
      if (!res || !res.ok) {
        cb.checked = !open;
        cb.disabled = false;
        setMsg('报名状态保存失败：' + ((res && res.error) || '未知错误'), 'err');
        return;
      }
      for (var i = 0; i < state.terms.length; i += 1) {
        if (Number(state.terms[i].term) === term) {
          state.terms[i].registrationOpen = open;
          break;
        }
      }
      renderDeadlines();
      setMsg(open ? '已开始报名，前端显示“报名中”' : '已停止报名，前端显示“报名未开始”', 'ok');
    }, function () {
      cb.checked = !open;
      cb.disabled = false;
      setMsg('网络不稳定，报名状态未保存。', 'err');
    });
  }

  function saveDeadline(e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-deadline-save]') : null;
    if (!btn) return;
    var term = Number(btn.getAttribute('data-deadline-save')) || 0;
    if (!term) return;
    var input = document.querySelector('[data-deadline-input="' + term + '"]');
    var deadline = input ? String(input.value || '').trim() : '';
    btn.disabled = true;
    setMsg('正在保存报名截止日期…', '');
    api('tradeCourseAdminDeadline', { term: term, deadline: deadline }).then(function (res) {
      if (!res || !res.ok) {
        btn.disabled = false;
        setMsg('报名截止日期保存失败：' + ((res && res.error) || '未知错误'), 'err');
        return;
      }
      for (var i = 0; i < state.terms.length; i += 1) {
        if (Number(state.terms[i].term) === term) {
          state.terms[i].deadline = deadline;
          break;
        }
      }
      state.deadlineSavedTerm = term;
      renderDeadlines();
      setMsg('报名截止日期已保存', 'ok');
      setTimeout(function () {
        if (Number(state.deadlineSavedTerm) !== term) return;
        state.deadlineSavedTerm = 0;
        renderDeadlines();
      }, 1600);
    }, function () {
      btn.disabled = false;
      setMsg('网络不稳定，报名截止日期未保存。', 'err');
    });
  }

  function csvCell(v) {
    var s = String(v == null ? '' : v);
    return '"' + s.replace(/"/g, '""') + '"';
  }

  function exportCsv() {
    var termRows = selectedTermSignups();
    if (!termRows.length) {
      setMsg('本期暂无报名可导出。', 'err');
      return;
    }
    var terms = termsList();
    var current = terms.filter(function (t) { return t.term === state.selectedTerm; })[0];
    var rows = [['报名时间', '期次', '姓名', '手机号', '推荐人姓名', '推荐人手机号', '价格(元)', '状态']];
    termRows.forEach(function (s) {
      rows.push([
        fmtTime(s.createdAt),
        s.termLabel || ('第' + (s.term || '') + '期'),
        s.name,
        s.phone,
        s.referrerName,
        s.referrerPhone,
        fmtPrice(s.price),
        statusDef(s.status).label,
      ]);
    });
    var csv = '\uFEFF' + rows.map(function (row) {
      return row.map(csvCell).join(',');
    }).join('\r\n');
    var now = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    var suffix = current ? '-' + current.label : '';
    var name = '网课报名名单' + suffix + '-' + now.getFullYear() + p(now.getMonth() + 1) + p(now.getDate()) + '.csv';
    var blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setMsg('已导出 ' + termRows.length + ' 条报名记录', 'ok');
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
    var termBox = $('adminTerms');
    if (termBox) {
      termBox.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-term]') : null;
        if (!btn) return;
        state.selectedTerm = Number(btn.getAttribute('data-term')) || 0;
        renderAll();
      });
    }
    var deadlineBox = $('adminDeadlineList');
    if (deadlineBox) {
      deadlineBox.addEventListener('click', saveDeadline);
      deadlineBox.addEventListener('change', openChanged);
    }
    var referrerBody = $('adminReferrerBody');
    if (referrerBody) {
      referrerBody.addEventListener('click', redeemToggled);
    }
    var confirmDlg = $('adminConfirm');
    if (confirmDlg) {
      var confirmCancel = $('adminConfirmCancel');
      var confirmOk = $('adminConfirmOk');
      if (confirmCancel) confirmCancel.addEventListener('click', function () { settleConfirm(false); });
      if (confirmOk) confirmOk.addEventListener('click', function () { settleConfirm(true); });
      confirmDlg.addEventListener('cancel', function (e) {
        e.preventDefault();
        settleConfirm(false);
      });
      confirmDlg.addEventListener('click', function (e) {
        if (e.target === confirmDlg) settleConfirm(false);
      });
      confirmDlg.addEventListener('close', function () {
        if (confirmResolve) {
          var resolve = confirmResolve;
          confirmResolve = null;
          resolve(false);
        }
      });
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
