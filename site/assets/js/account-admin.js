/* 成员管理（/account/admin.html）：只对管理员开放。
 * 管理员在这里添加学员账号（姓名 + 手机号），初始密码是手机号后六位；
 * 还能改名 / 改手机号 / 设管理员 / 重置默认密码 / 停用或启用。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var $ = function (id) { return document.getElementById(id); };

  var S = {
    me: null,
    members: [],
    total: 0,
    q: '',
    editing: '',
    searchTimer: 0,
    loadSeq: 0,
    selected: {},
    bulkBusy: false
  };

  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  var ICON_EDIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4l10.4-10.4a2.12 2.12 0 0 0-3-3L5 17v3Z"/><path d="m14.6 6.6 2.8 2.8"/></svg>';
  var ICON_RESET = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L4 8"/><path d="M4 3.8V8h4.2"/></svg>';
  var ICON_POWER = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v9"/><path d="M6.4 6.5a8 8 0 1 0 11.2 0"/></svg>';
  var ICON_INFO = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.6h.01"/></svg>';

  function iconButton(icon, label, cls, act) {
    var button = h('button', cls || '');
    button.type = 'button';
    button.title = label;
    button.setAttribute('aria-label', label);
    button.setAttribute('data-act', act);
    button.innerHTML = icon;
    return button;
  }

  function on(id, ev, fn) {
    var el = $(id);
    if (el) el.addEventListener(ev, fn);
  }

  // ---------------------------------------------------------------- 权限门

  function gateButton(text, href, primary) {
    var a = h('a', 'acc-btn ' + (primary ? 'acc-btn--primary' : 'acc-btn--ghost'), text);
    a.href = href;
    return a;
  }

  function showGate(kind) {
    $('adminGate').hidden = false;
    $('adminApp').hidden = true;
    var title = $('gateTitle');
    var text = $('gateText');
    var actions = $('gateActions');
    actions.innerHTML = '';
    if (kind === 'login') {
      title.textContent = '请先登录';
      text.textContent = '成员管理只对管理员开放，请先用你的管理员账号登录。';
      actions.appendChild(gateButton('去登录', 'index.html?next=admin', true));
      actions.appendChild(gateButton('回到首页', (C.CFG.rel || '') + 'index.html', false));
    } else if (kind === 'forbidden') {
      title.textContent = '仅管理员可见';
      text.textContent = '当前账号没有管理成员的权限。如果你应该是管理员，请用管理员账号登录，或联系站点管理员。';
      actions.appendChild(gateButton('返回个人账户', 'index.html', true));
      actions.appendChild(gateButton('回到首页', (C.CFG.rel || '') + 'index.html', false));
    } else {
      title.textContent = '加载失败';
      text.textContent = '暂时无法确认你的登录状态，请检查网络后重试。';
      var retry = h('button', 'acc-btn acc-btn--primary', '重新加载');
      retry.type = 'button';
      retry.addEventListener('click', function () { window.location.reload(); });
      actions.appendChild(retry);
      actions.appendChild(gateButton('返回个人账户', 'index.html', false));
    }
  }

  function showApp() {
    $('adminGate').hidden = true;
    $('adminApp').hidden = false;
  }

  // ---------------------------------------------------------------- 数据

  function loadMembers() {
    S.loadSeq += 1;
    var seq = S.loadSeq;
    return C.api('tradeAdminMembers', { q: S.q }).then(function (j) {
      if (seq !== S.loadSeq) return;
      S.members = j.members || [];
      S.total = Number(j.total) || 0;
      var kept = {};
      S.members.forEach(function (m) { if (S.selected[m.uid]) kept[m.uid] = true; });
      S.selected = kept;
      renderStats();
      renderList();
    }).catch(function (e) {
      if (seq !== S.loadSeq) return;
      if (e && e.code === 'unauthorized') {
        C.clearLogin();
        showGate('login');
        return;
      }
      if (e && e.code === 'forbidden') {
        showGate('forbidden');
        return;
      }
      C.toast(C.msgOf(e && e.code));
    });
  }

  function stat(label, value) {
    var wrap = h('span', '', label + ' ');
    wrap.appendChild(h('b', '', String(value)));
    return wrap;
  }

  function renderStats() {
    var box = $('adminStats');
    if (!box) return;
    box.innerHTML = '';
    var usesDefault = 0;
    var disabled = 0;
    S.members.forEach(function (m) {
      if (m.mustChangePassword) usesDefault += 1;
      if (m.disabled) disabled += 1;
    });
    box.appendChild(stat('成员', S.total));
    box.appendChild(stat('使用默认密码', usesDefault));
    box.appendChild(stat('已停用', disabled));
  }

  function closeReferralPopovers() {
    Array.prototype.forEach.call(document.querySelectorAll('.admin-member__referral-pop'), function (pop) {
      pop.hidden = true;
    });
    Array.prototype.forEach.call(document.querySelectorAll('.admin-member__referral-btn, .admin-member__info-btn'), function (btn) {
      btn.setAttribute('aria-expanded', 'false');
    });
  }

  function positionReferralPopover(pop) {
    var wrap = pop.parentNode;
    if (!wrap || !wrap.getBoundingClientRect) return;
    var wrapRect = wrap.getBoundingClientRect();
    var width = pop.offsetWidth;
    var viewport = document.documentElement.clientWidth || window.innerWidth;
    var margin = 12;
    var left = wrapRect.left;
    if (left + width > viewport - margin) left = viewport - margin - width;
    if (left < margin) left = margin;
    pop.style.left = Math.round(left - wrapRect.left) + 'px';
    var arrow = Math.round(wrapRect.left + wrapRect.width / 2 - left - 4);
    arrow = Math.max(12, Math.min(width - 16, arrow));
    pop.style.setProperty('--referral-arrow-left', arrow + 'px');
  }

  function toggleReferralPopover(btn, pop) {
    var willOpen = pop.hidden;
    closeReferralPopovers();
    if (willOpen) {
      pop.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      positionReferralPopover(pop);
    }
  }

  function referralPopover(m) {
    var list = Array.isArray(m.referrals) ? m.referrals : [];
    var wrap = h('div', 'admin-member__referral-menu');
    var popId = 'memberReferralPop-' + String(m.uid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    var btn = h('button', 'admin-member__referral-btn');
    btn.type = 'button';
    btn.setAttribute('data-act', 'referrals');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', popId);
    btn.setAttribute('aria-label', '推荐人，' + list.length + ' 人');
    btn.title = '查看推荐的学员';
    btn.appendChild(document.createTextNode('推'));
    btn.appendChild(h('span', 'admin-member__referral-btn-count', String(list.length)));

    var pop = h('div', 'admin-member__referral-pop');
    pop.id = popId;
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '推荐过的学员');
    var head = h('div', 'admin-member__referral-pop-head');
    head.appendChild(h('span', '', '推荐过的学员'));
    head.appendChild(h('span', 'admin-member__referral-pop-count', '共 ' + list.length + ' 人'));
    pop.appendChild(head);
    var ul = h('ul', 'admin-member__referral-pop-list');
    list.forEach(function (s) {
      var li = h('li', 'admin-member__referral-pop-item');
      li.appendChild(h('span', 'admin-member__referral-pop-name', s.name || '未填写姓名'));
      li.appendChild(h('span', 'admin-member__referral-pop-phone', s.phone || ''));
      ul.appendChild(li);
    });
    pop.appendChild(ul);
    wrap.appendChild(btn);
    wrap.appendChild(pop);
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleReferralPopover(btn, pop);
    });
    return wrap;
  }

  /** 推荐人信息：不直接铺在卡片上，收进编辑按钮旁边的 ⓘ 图标弹层里。 */
  function referrerInfoPopover(m) {
    var wrap = h('div', 'admin-member__info-menu');
    var popId = 'memberReferrerPop-' + String(m.uid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    var btn = iconButton(ICON_INFO, '推荐人信息', 'admin-member__info-btn', 'referrer-info');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-controls', popId);
    btn.title = '查看推荐人信息';

    var pop = h('div', 'admin-member__referral-pop admin-member__info-pop');
    pop.id = popId;
    pop.hidden = true;
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '推荐人信息');
    var head = h('div', 'admin-member__referral-pop-head');
    head.appendChild(h('span', '', '推荐人信息'));
    pop.appendChild(head);
    var rows = h('div', 'admin-member__info-rows');
    [['推荐人', m.referrerName], ['推荐人手机', m.referrerPhone]].forEach(function (pair) {
      var row = h('div', 'admin-member__info-row');
      row.appendChild(h('span', '', pair[0]));
      row.appendChild(h('strong', '', pair[1] || '—'));
      rows.appendChild(row);
    });
    pop.appendChild(rows);
    wrap.appendChild(btn);
    wrap.appendChild(pop);
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      toggleReferralPopover(btn, pop);
    });
    return wrap;
  }

  function serviceDayInfo(startKey, dateKey) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!m) {
      return {
        text: '未设置',
        cls: 'is-none',
        title: startKey ? '服务期限起始 ' + startKey + '，截止日期未设置' : '未设置服务期限'
      };
    }
    var rangeText = (startKey ? '服务期限：' + startKey + ' 至 ' : '服务期限至 ') + dateKey;
    var now = new Date();
    var start = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    var end = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    var days = Math.round((end - start) / 86400000);
    if (days < 0) return { text: '已过期', cls: 'is-expired', title: rangeText };
    if (days === 0) return { text: '今天到期', cls: 'is-soon', title: rangeText };
    return {
      text: '剩余 ' + days + ' 天',
      cls: days <= 7 ? 'is-soon' : '',
      title: rangeText
    };
  }

  function field(labelText, name, value, opts) {
    opts = opts || {};
    var label = h('label', 'acc-field');
    label.appendChild(h('span', '', labelText));
    var input = document.createElement('input');
    input.type = opts.type || 'text';
    input.name = name;
    input.value = value == null ? '' : String(value);
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (opts.maxlength) input.maxLength = opts.maxlength;
    if (opts.inputmode) input.inputMode = opts.inputmode;
    if (opts.placeholder) input.placeholder = opts.placeholder;
    label.appendChild(input);
    return label;
  }

  function editNode(m) {
    var form = h('form', 'admin-member__edit');
    form.noValidate = true;
    form.appendChild(field('姓名（用户名）', 'username', m.username));
    form.appendChild(field('手机号', 'phone', m.phone, {
      type: 'tel', inputmode: 'numeric', maxlength: 13, placeholder: '11 位手机号'
    }));
    form.appendChild(field('服务期限起始', 'serviceStartedOn', m.serviceStartedOn || '', { type: 'date' }));
    form.appendChild(field('服务期限截止', 'serviceExpiresOn', m.serviceExpiresOn || '', { type: 'date' }));
    var serviceHint = h('p', 'account-card__lead', '服务期限默认从标记为已付费或报名列表「加入成员」当天起 1 年。起止日期都可在这里手动调整，留空表示未设置。');
    serviceHint.style.gridColumn = '1 / -1';
    serviceHint.style.marginTop = '0';
    form.appendChild(serviceHint);

    var checkLabel = h('label', 'acc-check');
    var check = document.createElement('input');
    check.type = 'checkbox';
    check.name = 'admin';
    check.checked = !!m.isAdmin;
    if (S.me && m.uid === S.me.uid) {
      // 自己不能取消自己的管理员权限，服务端也会拦
      check.disabled = true;
      check.checked = true;
    }
    checkLabel.appendChild(check);
    checkLabel.appendChild(document.createTextNode(
      (S.me && m.uid === S.me.uid) ? '管理员（不能取消自己的管理员权限）' : '设为管理员（可进入本页管理其他成员）'
    ));
    form.appendChild(checkLabel);

    var note = h('p', 'account-card__lead', '如果这位成员还在用默认密码，修改手机号后默认密码会变成新手机号的后六位；已经自己改过密码的则保留原密码。');
    note.style.marginTop = '0';
    form.appendChild(note);

    var err = h('p', 'acc-error');
    err.setAttribute('data-role', 'edit-error');
    form.appendChild(err);

    var acts = h('div', 'account-form__actions');
    var save = h('button', 'acc-btn acc-btn--small acc-btn--primary', '保存');
    save.type = 'submit';
    var cancel = h('button', 'acc-btn acc-btn--small acc-btn--ghost', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', function () {
      S.editing = '';
      renderList();
    });
    acts.appendChild(save);
    acts.appendChild(cancel);
    form.appendChild(acts);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      saveEdit(m, form, save, err);
    });
    return form;
  }

  function memberNode(m) {
    var card = h('article', 'admin-member' + (m.disabled ? ' is-off' : ''));
    card.setAttribute('data-uid', m.uid);

    var head = h('div', 'admin-member__head');
    var select = document.createElement('input');
    select.type = 'checkbox';
    select.className = 'admin-member__select';
    select.checked = !!S.selected[m.uid];
    select.setAttribute('data-select-uid', m.uid);
    select.setAttribute('aria-label', '选择 ' + (m.username || '成员'));
    if (S.me && m.uid === S.me.uid) {
      select.disabled = true;
      select.title = '不能选择自己';
    }
    head.appendChild(select);
    head.appendChild(h('span', 'admin-member__name', m.username || '（未命名）'));
    var phone = h('span', 'admin-member__phone', m.phone || '—');
    phone.setAttribute('aria-label', '手机号 ' + (m.phone || '未设置'));
    head.appendChild(phone);
    var dayInfo = serviceDayInfo(m.serviceStartedOn, m.serviceExpiresOn);
    var days = h('span', 'admin-member__days' + (dayInfo.cls ? ' ' + dayInfo.cls : ''), dayInfo.text);
    days.title = dayInfo.title;
    head.appendChild(days);

    if (S.editing !== m.uid) {
      var acts = h('div', 'admin-member__acts');
      acts.setAttribute('role', 'group');
      acts.setAttribute('aria-label', '成员操作');
      var edit = iconButton(ICON_EDIT, '编辑成员', '', 'edit');
      edit.addEventListener('click', function () {
        S.editing = m.uid;
        renderList();
      });
      var reset = iconButton(ICON_RESET, '重置为默认密码', '', 'reset');
      reset.addEventListener('click', function () { resetPassword(m); });
      var toggleLabel = m.disabled ? '启用账号' : '停用账号';
      var toggle = iconButton(ICON_POWER, toggleLabel, m.disabled ? '' : 'is-danger', 'toggle');
      toggle.addEventListener('click', function () { toggleDisabled(m); });
      if (Array.isArray(m.referrals) && m.referrals.length) acts.appendChild(referralPopover(m));
      if (m.referrerName || m.referrerPhone) acts.appendChild(referrerInfoPopover(m));
      acts.appendChild(edit);
      acts.appendChild(reset);
      acts.appendChild(toggle);
      head.appendChild(acts);
    }

    var tags = h('span', 'admin-member__tags');
    if (S.me && m.uid === S.me.uid) tags.appendChild(h('span', 'acc-tag', '你'));
    if (m.isAdmin) tags.appendChild(h('span', 'acc-tag acc-tag--admin', '管理员'));
    if (m.disabled) tags.appendChild(h('span', 'acc-tag', '已停用'));
    head.appendChild(tags);
    card.appendChild(head);

    if (S.editing === m.uid) {
      card.appendChild(editNode(m));
      return card;
    }
    return card;
  }

  function renderList() {
    var list = $('memberList');
    if (!list) return;
    list.innerHTML = '';
    if (!S.members.length) {
      list.appendChild(h('p', 'admin-empty', S.q
        ? '没有找到匹配的成员。'
        : '还没有成员，先在上方添加第一位成员吧。'));
      updateBulkUI();
      return;
    }
    S.members.forEach(function (m) { list.appendChild(memberNode(m)); });
    updateBulkUI();
    if (S.editing) {
      var input = list.querySelector('.admin-member__edit input[name="username"]');
      if (input) input.focus();
    }
  }

  function selectableMembers() {
    return S.members.filter(function (m) {
      return !(S.me && m.uid === S.me.uid);
    });
  }

  function selectedUids() {
    return selectableMembers().filter(function (m) {
      return !!S.selected[m.uid];
    }).map(function (m) { return m.uid; });
  }

  function updateBulkUI() {
    var selectable = selectableMembers();
    var count = selectedUids().length;
    var all = $('memberCheckAll');
    if (all) {
      all.disabled = S.bulkBusy || selectable.length === 0;
      all.checked = selectable.length > 0 && count === selectable.length;
      all.indeterminate = count > 0 && count < selectable.length;
    }
    if ($('memberSelectedCount')) $('memberSelectedCount').textContent = '已选 ' + count + ' 人';
    ['bulkEnableBtn', 'bulkDisableBtn', 'bulkExpiryBtn'].forEach(function (id) {
      var btn = $(id);
      if (btn) btn.disabled = count === 0 || S.bulkBusy;
    });
    ['bulkStartDate', 'bulkExpiryDate'].forEach(function (id) {
      if ($(id)) $(id).disabled = S.bulkBusy;
    });
  }

  function memberSelectChanged(e) {
    var cb = e.target && e.target.closest ? e.target.closest('.admin-member__select') : null;
    if (!cb) return;
    var uid = cb.getAttribute('data-select-uid') || '';
    if (!uid) return;
    if (cb.checked) S.selected[uid] = true;
    else delete S.selected[uid];
    updateBulkUI();
  }

  function toggleSelectAll() {
    var all = $('memberCheckAll');
    if (!all || S.bulkBusy) return;
    var want = all.checked === true;
    selectableMembers().forEach(function (m) {
      if (want) S.selected[m.uid] = true;
      else delete S.selected[m.uid];
    });
    renderList();
  }

  function runBatch(payload, successText) {
    var uids = selectedUids();
    if (!uids.length || S.bulkBusy) return;
    S.bulkBusy = true;
    updateBulkUI();
    C.api('tradeAdminMembersBatch', Object.assign({ uids: uids }, payload)).then(function (j) {
      S.bulkBusy = false;
      S.selected = {};
      S.editing = '';
      var updated = Number(j.updated) || 0;
      var missing = Number(j.missing) || 0;
      C.toast(successText(updated) + (missing ? '，跳过 ' + missing + ' 位' : ''));
      if (payload.serviceExpiresOn !== undefined) {
        if ($('bulkStartDate')) $('bulkStartDate').value = '';
        if ($('bulkExpiryDate')) $('bulkExpiryDate').value = '';
      }
      return loadMembers();
    }).catch(function (e) {
      S.bulkBusy = false;
      updateBulkUI();
      C.toast(C.msgOf(e && e.code));
    });
  }

  function bulkSetDisabled(disabled) {
    var n = selectedUids().length;
    if (!n) return;
    if (disabled && !window.confirm(
      '确定停用选中的 ' + n + ' 位成员吗？\n停用后他们将无法登录，所有设备上的登录都会失效。'
    )) return;
    runBatch({ disabled: disabled }, function (updated) {
      return (disabled ? '已停用 ' : '已启用 ') + updated + ' 位成员';
    });
  }

  function bulkSetExpiry() {
    var startInput = $('bulkStartDate');
    var endInput = $('bulkExpiryDate');
    var start = startInput ? String(startInput.value || '').trim() : '';
    var end = endInput ? String(endInput.value || '').trim() : '';
    if (!start) {
      C.toast('请先选择服务期限起始日期');
      if (startInput) startInput.focus();
      return;
    }
    if (!end) {
      C.toast('请先选择服务期限截止日期');
      if (endInput) endInput.focus();
      return;
    }
    if (end < start) {
      C.toast('服务期限的截止日期不能早于起始日期');
      if (endInput) endInput.focus();
      return;
    }
    runBatch({ serviceStartedOn: start, serviceExpiresOn: end }, function (updated) {
      return '已为 ' + updated + ' 位成员设置服务期限';
    });
  }

  // ---------------------------------------------------------------- 操作

  function saveEdit(m, form, saveBtn, err) {
    var username = String(form.querySelector('input[name="username"]').value || '').trim();
    var phone = String(form.querySelector('input[name="phone"]').value || '').replace(/[\s\-()（）]/g, '');
    var serviceStartedOn = String(form.querySelector('input[name="serviceStartedOn"]').value || '').trim();
    var serviceExpiresOn = String(form.querySelector('input[name="serviceExpiresOn"]').value || '').trim();
    var admin = !!form.querySelector('input[name="admin"]').checked;
    err.textContent = '';
    if (!username) { err.textContent = '请填写姓名（用户名）'; return; }
    if (!/^1[3-9]\d{9}$/.test(phone)) { err.textContent = '请填写正确的 11 位手机号'; return; }
    if (serviceStartedOn && serviceExpiresOn && serviceExpiresOn < serviceStartedOn) {
      err.textContent = '服务期限的截止日期不能早于起始日期';
      return;
    }
    saveBtn.disabled = true;
    saveBtn.textContent = '保存中…';
    C.api('tradeAdminMemberUpdate', {
      uid: m.uid,
      username: username,
      phone: phone,
      serviceStartedOn: serviceStartedOn,
      serviceExpiresOn: serviceExpiresOn,
      admin: admin
    }).then(function (j) {
      S.editing = '';
      C.toast('已保存「' + ((j.member && j.member.username) || username) + '」');
      return loadMembers();
    }).catch(function (e) {
      err.textContent = C.msgOf(e && e.code);
      saveBtn.disabled = false;
      saveBtn.textContent = '保存';
    });
  }

  function resetPassword(m) {
    if (!window.confirm(
      '把「' + m.username + '」的密码重置为绑定手机号的后六位？\n' +
      '重置后该成员在所有设备上都需要用新密码重新登录。'
    )) return;
    C.api('tradeAdminMemberResetPassword', { uid: m.uid }).then(function () {
      C.toast('已把「' + m.username + '」的密码重置为手机号后六位');
      return loadMembers();
    }).catch(function (e) {
      C.toast(C.msgOf(e && e.code));
    });
  }

  function toggleDisabled(m) {
    var disable = !m.disabled;
    if (disable && !window.confirm(
      '停用「' + m.username + '」后，该成员将无法登录，所有设备上的登录都会失效。\n确定停用吗？'
    )) return;
    C.api('tradeAdminMemberSetDisabled', { uid: m.uid, disabled: disable }).then(function () {
      C.toast(disable ? '已停用「' + m.username + '」' : '已启用「' + m.username + '」');
      return loadMembers();
    }).catch(function (e) {
      C.toast(C.msgOf(e && e.code));
    });
  }

  function addSubmit(e) {
    e.preventDefault();
    var name = String($('addName').value || '').trim();
    var phone = String($('addPhone').value || '').replace(/[\s\-()（）]/g, '');
    var admin = !!$('addAdmin').checked;
    var err = $('addErr');
    err.textContent = '';
    if (!name) { err.textContent = '请填写姓名（用户名）'; $('addName').focus(); return; }
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      err.textContent = '请填写正确的 11 位手机号';
      $('addPhone').focus();
      return;
    }
    var btn = $('addSubmit');
    btn.disabled = true;
    btn.textContent = '添加中…';
    C.api('tradeAdminMemberAdd', { username: name, phone: phone, admin: admin }).then(function (j) {
      var who = (j.member && j.member.username) || name;
      $('addName').value = '';
      $('addPhone').value = '';
      $('addAdmin').checked = false;
      C.toast('已添加「' + who + '」；初始密码是手机号后六位');
      return loadMembers();
    }).catch(function (e2) {
      err.textContent = C.msgOf(e2 && e2.code);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '添加成员';
    });
  }

  function bind() {
    on('addForm', 'submit', addSubmit);
    on('reloadBtn', 'click', function () { loadMembers(); });
    on('memberCheckAll', 'change', toggleSelectAll);
    on('memberList', 'change', memberSelectChanged);
    on('bulkEnableBtn', 'click', function () { bulkSetDisabled(false); });
    on('bulkDisableBtn', 'click', function () { bulkSetDisabled(true); });
    on('bulkExpiryBtn', 'click', bulkSetExpiry);
    document.addEventListener('click', function (e) {
      if (e.target && e.target.closest &&
        (e.target.closest('.admin-member__referral-menu') || e.target.closest('.admin-member__info-menu'))) return;
      closeReferralPopovers();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeReferralPopovers();
    });
    window.addEventListener('resize', function () {
      Array.prototype.forEach.call(
        document.querySelectorAll('.admin-member__referral-pop:not([hidden])'),
        function (pop) { positionReferralPopover(pop); }
      );
    });
    on('memberSearch', 'input', function () {
      clearTimeout(S.searchTimer);
      S.searchTimer = setTimeout(function () {
        S.q = String($('memberSearch').value || '').trim();
        S.editing = '';
        loadMembers();
      }, 280);
    });
  }

  function init() {
    bind();
    if (!C.readLS(C.TOKEN_KEY)) {
      showGate('login');
      return;
    }
    C.api('tradeAccountGet').then(function (j) {
      S.me = j.account || null;
      if (!S.me) {
        C.clearLogin();
        showGate('login');
        return;
      }
      if (!S.me.isAdmin) {
        showGate('forbidden');
        return;
      }
      showApp();
      loadMembers();
    }).catch(function (e) {
      if (e && e.code === 'unauthorized') {
        C.clearLogin();
        showGate('login');
      } else {
        showGate('error');
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
