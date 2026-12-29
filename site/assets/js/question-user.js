/* 缠学社区用户主页（/questions/user.html?uid=... 或 ?name=...）：
 * 只显示该用户发布的帖子 + 分享到缠学社区的笔记；未分享的私人笔记不显示。
 * 登录态与缠学社区一致：仅成员 / 管理员可看。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var Q = window.QaCommon;
  var $ = function (id) { return document.getElementById(id); };

  var EMPTY_BY_TAB = {
    all: 'TA 还没有发布过帖子，也没有分享过笔记。',
    posts: 'TA 还没有发布过帖子。',
    notes: 'TA 还没有分享过笔记。'
  };

  var S = {
    uid: '',
    name: '',
    tab: 'all',
    user: null,
    counts: { all: 0, posts: 0, notes: 0 },
    items: [],
    offset: 0,
    limit: 20,
    total: 0,
    hasMore: false,
    busy: false,
    seq: 0
  };

  function query(name) {
    try { return String(new URLSearchParams(window.location.search).get(name) || '').trim(); }
    catch (e) { return ''; }
  }

  function loginHref() {
    var base = (C.CFG.rel || '') + 'account/index.html?next=user';
    if (S.uid) return base + '&uid=' + encodeURIComponent(S.uid);
    if (S.name) return base + '&name=' + encodeURIComponent(S.name);
    return base;
  }

  function showGate(result) {
    if ($('userContent')) $('userContent').hidden = true;
    if ($('userError')) $('userError').hidden = true;
    var gate = $('communityGate');
    if (!gate) return;
    gate.hidden = false;
    var reason = result && result.reason;
    var networkError = reason === 'network';
    var relogin = reason === 'relogin';
    $('communityGateTitle').textContent = networkError ? '登录状态确认失败' : '你还未登录';
    $('communityGateText').textContent = networkError
      ? '请检查网络后刷新页面重试。'
      : (relogin
        ? C.msgOf('unauthorized')
        : (reason === 'not_member'
          ? '当前账号没有缠学社区权限，请使用成员账号登录后查看。'
          : '请登录成员账号后查看缠学社区内容。'));
    var login = $('communityGateLogin');
    if (login) {
      login.href = loginHref();
      login.hidden = networkError;
    }
  }

  function hideGate() {
    var gate = $('communityGate');
    if (gate) gate.hidden = true;
  }

  function showError(text) {
    hideGate();
    if ($('userContent')) $('userContent').hidden = true;
    var box = $('userError');
    if (!box) return;
    box.textContent = text;
    box.hidden = false;
  }

  function renderTitle(user) {
    if (!user) return;
    var meta = C.userMeta(user.uid, user.name, user.role);
    var name = meta.name || user.displayName || user.name || '用户';
    try { document.title = name + ' 的主页 · 缠学社区 · 燃灯'; } catch (e) {}
  }

  function renderCounts() {
    var counts = S.counts || {};
    Array.prototype.forEach.call(document.querySelectorAll('#userTabs [data-count]'), function (el) {
      var key = el.getAttribute('data-count');
      el.textContent = String(Number(counts[key]) || 0);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#userTabs .qa-sort__btn'), function (btn) {
      var on = btn.getAttribute('data-tab') === S.tab;
      btn.classList.toggle('is-on', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function renderList() {
    var list = $('userList');
    if (!list) return;
    list.innerHTML = '';
    if (!S.items.length) {
      list.appendChild(Q.h('p', 'qa-empty', EMPTY_BY_TAB[S.tab] || EMPTY_BY_TAB.all));
      return;
    }
    S.items.forEach(function (item) { list.appendChild(Q.renderFeedPost(item)); });
  }

  function render() {
    renderTitle(S.user);
    renderCounts();
    renderList();
    var more = $('userMore');
    if (more) more.hidden = !S.hasMore;
    var note = $('userNote');
    if (note) {
      var done = !!(S.items.length && !S.hasMore);
      note.hidden = !done;
      if (done) {
        note.textContent = '已显示全部 ' + S.total + ' 条' +
          (S.tab === 'notes' ? '笔记' : (S.tab === 'posts' ? '帖子' : '内容'));
      }
    }
  }

  function syncUrl() {
    try {
      var p = new URLSearchParams(window.location.search);
      if (S.tab === 'all') p.delete('tab');
      else p.set('tab', S.tab);
      var qs = p.toString();
      history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
    } catch (e) {}
  }

  function load(reset) {
    if (S.busy && !reset) return Promise.resolve();
    var seq = ++S.seq;
    S.busy = true;
    if (reset) {
      S.items = [];
      S.offset = 0;
      S.total = 0;
      S.hasMore = false;
      var list = $('userList');
      if (list) {
        list.innerHTML = '';
        list.appendChild(Q.h('p', 'qa-empty', '正在加载内容…'));
      }
      var more = $('userMore');
      if (more) more.hidden = true;
      var note = $('userNote');
      if (note) note.hidden = true;
    }

    var params = { tab: S.tab, offset: reset ? 0 : S.offset, limit: S.limit };
    if (S.uid) params.uid = S.uid;
    else if (S.name) params.name = S.name;

    return C.api('qaUserProfile', params).then(function (j) {
      if (seq !== S.seq) return;
      S.user = j.user || S.user;
      S.counts = j.counts || S.counts;
      S.total = Number(j.total) || 0;
      S.hasMore = j.hasMore === true;
      var items = (j && j.items) || [];
      S.items = reset ? items : S.items.concat(items);
      S.offset = S.items.length;
      render();
    }).catch(function (e) {
      if (seq !== S.seq) return;
      var code = e && e.code;
      if (code === 'unauthorized' || code === 'not_member' || code === 'account_disabled') {
        if (code !== 'account_disabled') C.clearLogin();
        showGate({ reason: code === 'account_disabled' ? 'login' : (code === 'not_member' ? 'not_member' : 'relogin') });
        return;
      }
      if (code === 'user_not_found') {
        showError('没有找到这个用户，可能账号信息有变动。');
        return;
      }
      if (reset || !S.items.length) {
        showError('内容加载失败，请稍后刷新重试。');
      } else {
        C.toast(C.msgOf(code));
      }
    }).then(function () {
      if (seq === S.seq) S.busy = false;
    });
  }

  function setTab(tab) {
    var next = tab === 'posts' ? 'posts' : (tab === 'notes' ? 'notes' : 'all');
    if (next === S.tab) return;
    S.tab = next;
    renderCounts();
    syncUrl();
    load(true);
  }

  function onListClick(e) {
    if (!e.target || !e.target.closest) return;
    if (e.target.closest('a[href]')) return;
    var card = e.target.closest('.qa-feed-card');
    if (!card) return;
    var id = card.getAttribute('data-id') || '';
    if (!id) return;
    window.location.href = Q.detailHref(id) +
      (e.target.closest('.qa-feed-reply-trigger') ? '#replyForm' : '');
  }

  function onListKey(e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    var card = e.target && e.target.closest ? e.target.closest('.qa-feed-card') : null;
    if (!card || e.target !== card) return;
    var id = card.getAttribute('data-id') || '';
    if (!id) return;
    e.preventDefault();
    window.location.href = Q.detailHref(id);
  }

  function init() {
    S.uid = query('uid').slice(0, 128);
    S.name = query('name').replace(/^@+/, '').slice(0, 60);
    var tab = query('tab');
    S.tab = tab === 'posts' ? 'posts' : (tab === 'notes' ? 'notes' : 'all');

    if (!S.uid && !S.name) {
      showError('缺少用户信息，请从帖子头像或帖子里的 @姓名 进入该用户的主页。');
      return;
    }
    if (!Q.isLoggedIn()) {
      showGate({ reason: 'login' });
      return;
    }

    hideGate();
    if ($('userError')) $('userError').hidden = true;
    if ($('userContent')) $('userContent').hidden = false;
    renderCounts();

    var tabs = $('userTabs');
    if (tabs) {
      tabs.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest ? e.target.closest('[data-tab]') : null;
        if (btn) setTab(btn.getAttribute('data-tab'));
      });
    }
    var refresh = $('userRefresh');
    if (refresh) refresh.addEventListener('click', function () { load(true); });
    var more = $('userMore');
    if (more) more.addEventListener('click', function () { load(false); });
    var list = $('userList');
    if (list) {
      list.addEventListener('click', onListClick);
      list.addEventListener('keydown', onListKey);
    }
    load(true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
