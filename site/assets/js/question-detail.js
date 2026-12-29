/* 缠学社区讨论详情页（/questions/detail.html?id=...&reply=...）：
 * 桌面端左右两栏：左栏只显示原帖，右栏显示回复链 + 写回复；
 * 仅登录的成员列表学员 / 管理员可查看；未登录或非成员显示登录提示。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var Q = window.QaCommon;
  var $ = function (id) { return document.getElementById(id); };

  var S = {
    id: '',
    question: null,
    replies: [],
    replyToId: '',
    composer: null,
    viewed: false,
    justReplyId: '',
    expanded: {}
  };

  function query(name) {
    try { return String(new URLSearchParams(window.location.search).get(name) || '').trim(); }
    catch (e) { return ''; }
  }

  function findReply(id) {
    if (!id) return null;
    for (var i = 0; i < S.replies.length; i += 1) {
      if (S.replies[i].id === id) return S.replies[i];
    }
    return null;
  }

  /** 让目标回复（含它的父回复 / 祖先）展开显示出来。 */
  function expandAncestors(id) {
    if (!id) return;
    var byId = {};
    S.replies.forEach(function (r) { if (r && r.id) byId[r.id] = r; });
    var cur = byId[id];
    var guard = 0;
    while (cur && cur.parentId && byId[cur.parentId] && guard < 100) {
      S.expanded[cur.parentId] = true;
      cur = byId[cur.parentId];
      guard += 1;
    }
  }

  function displayName(r) {
    return C.userMeta(r.authorUid, r.authorName, r.authorRole).name;
  }

  function renderFail(title, text) {
    var box = $('questionCard');
    box.innerHTML = '';
    var wrap = Q.h('div', 'qa-fail');
    wrap.appendChild(Q.h('b', '', title));
    wrap.appendChild(Q.h('span', '', text));
    box.appendChild(wrap);
    $('replyCard').hidden = true;
  }

  function showCommunityGate(access) {
    $('detailGrid').hidden = true;
    $('communityGate').hidden = false;
    var networkError = access && access.reason === 'network';
    var relogin = access && access.reason === 'relogin';
    $('communityGateTitle').textContent = networkError ? '登录状态确认失败' : '你还未登录';
    $('communityGateText').textContent = networkError
      ? '请检查网络后刷新页面重试。'
      : (relogin
        ? C.msgOf('unauthorized')
        : (access && access.reason === 'not_member'
        ? '当前账号没有缠学社区权限，请使用成员账号登录后查看。'
        : '请登录成员账号后查看缠学社区内容。'));
    var login = $('communityGateLogin');
    login.href = Q.loginHref('question', S.id, S.replyToId);
    login.hidden = networkError;
  }

  function renderQuestion() {
    var box = $('questionCard');
    box.innerHTML = '';
    box.appendChild(Q.renderThread(S.question, [], { detail: true }));
    renderReplies();

    var n = S.replies.length;
    $('replyCount').textContent = n ? n + ' 条回复' : '还没有回复';
    try {
      var text = String(S.question.noteTitle || S.question.content || '').replace(/\s+/g, ' ').trim().slice(0, 26) ||
        (S.question.kind === 'post' ? '帖子' : '提问');
      document.title = text + ' · 缠学社区 · 燃灯';
    } catch (e) {}
  }

  /** 右栏：全部回复；空的时候给一句提示。 */
  function renderReplies() {
    var host = $('replyList');
    if (!host) return;
    host.innerHTML = '';
    if (!S.replies.length) {
      host.appendChild(Q.h('p', 'qa-empty qa-reply-empty', '还没有回复，来写第一条吧。'));
      return;
    }
    host.appendChild(Q.renderReplies(S.question, S.replies, { detail: true, expanded: S.expanded }));
  }

  function renderTarget() {
    var el = $('replyTarget');
    el.innerHTML = '';
    var r = findReply(S.replyToId);
    if (!r) {
      S.replyToId = '';
      el.hidden = true;
      if (S.composer) S.composer.setPlaceholder('写下你的回复…（可直接粘贴截图）');
      return;
    }
    el.hidden = false;
    el.appendChild(document.createTextNode('回复 @' + displayName(r)));
    var cancel = Q.h('button', 'acc-linkbtn qa-reply-target__cancel', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', function () { setReplyTarget(''); });
    el.appendChild(cancel);
    if (S.composer) S.composer.setPlaceholder('回复 @' + displayName(r) + '…');
  }

  function scrollToJustReply() {
    if (!S.justReplyId) return;
    var el = document.getElementById('reply-' + S.justReplyId);
    S.justReplyId = '';
    if (!el) return;
    el.classList.add('is-new');
    window.setTimeout(function () { el.classList.remove('is-new'); }, 2200);
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
  }

  function setReplyTarget(id) {
    S.replyToId = id || '';
    if (S.replyToId && !findReply(S.replyToId)) S.replyToId = '';
    renderTarget();
    if (!S.composer) return;
    S.composer.focus();
  }

  function setupReplyHost() {
    var host = $('replyHost');
    if (S.composer) return;

    host.innerHTML = '';
    S.composer = Q.composer({
      placeholder: '写下你的回复…（可直接粘贴截图）',
      ariaLabel: '回复内容',
      submitLabel: '回复',
      busyLabel: '回复中…',
      rows: 3,
      draftKey: 'huideng.qa.draft.reply.v1.' + encodeURIComponent(S.id) + '.' + encodeURIComponent(C.readLS(C.USER_KEY) || ''),
      onSubmit: function (blocks) {
        return C.api('qaReply', {
          questionId: S.id,
          parentId: S.replyToId || '',
          blocks: blocks
        }).catch(function (e) {
          if (e && (e.code === 'unauthorized' || e.code === 'not_member' || e.code === 'account_disabled')) {
            if (e.code !== 'account_disabled') C.clearLogin();
            S.composer = null;
            showCommunityGate({ reason: e.code === 'account_disabled' ? 'login' : 'relogin' });
          }
          throw e;
        }).then(function (j) {
          S.justReplyId = j.id || '';
          S.replyToId = '';
          C.toast('回复已发布');
          return load().then(scrollToJustReply);
        });
      }
    });
    host.appendChild(S.composer.el);
    renderTarget();
  }

  function load() {
    return C.api('qaGet', { id: S.id }).then(function (j) {
      S.question = j.question || null;
      S.replies = j.replies || [];
      if (!S.question) {
        renderFail('没有找到这条内容', '它可能已被删除，或者链接不正确。');
        return;
      }
      function finishLoad() {
        // 只保留还存在父回复的展开状态。二级及以下回复发布后仍保持收起（点父回复才展开）；
        // 只有地址明确指向某条回复（?reply= / #reply-）时才自动展开它的祖先，方便定位。
        var keepExpanded = {};
        S.replies.forEach(function (r) {
          if (r && S.expanded[r.id]) keepExpanded[r.id] = true;
        });
        S.expanded = keepExpanded;
        expandAncestors(S.replyToId);
        var hash = String(window.location.hash || '');
        if (hash.indexOf('#reply-') === 0) {
          var hashReplyId = hash.slice(7);
          try { hashReplyId = decodeURIComponent(hashReplyId); } catch (e) {}
          expandAncestors(hashReplyId);
        }
        if (S.replyToId && !findReply(S.replyToId)) S.replyToId = '';
        renderQuestion();
        $('replyCard').hidden = false;
        setupReplyHost();
        renderTarget();

        if (!S.viewed) {
          S.viewed = true;
          C.api('qaView', { id: S.id }).then(function (v) {
            var count = Number(v && v.viewCount) || S.question.viewCount || 0;
            S.question.viewCount = count;
            var el = document.querySelector('#questionCard .qa-view-count');
            if (el) el.textContent = '浏览 ' + count;
          }).catch(function () {});
        }
      }

      // 社区里的「分享笔记」帖：详情页左侧直接显示整篇笔记，不再让用户再点一次「打开笔记」。
      if (S.question.sourceType === 'tradeNote' && S.question.noteShareId) {
        return C.api('tradeNotePublicGet', { shareId: S.question.noteShareId })
          .then(function (nj) {
            if (nj && nj.note) {
              S.question.noteContent = String(nj.note.content || '');
              S.question.noteContentFormat = nj.note.contentFormat || 'html';
              S.question.noteLineHeight = Number(nj.note.lineHeight) || 1.75;
              if (nj.note.title) S.question.noteTitle = nj.note.title;
            }
            finishLoad();
          })
          .catch(function () {
            S.question.noteLoadError = 'load_failed';
            finishLoad();
          });
      }
      finishLoad();
    }).catch(function (e) {
      if (e && (e.code === 'unauthorized' || e.code === 'not_member' || e.code === 'account_disabled')) {
        if (e.code !== 'account_disabled') C.clearLogin();
        showCommunityGate({ reason: e.code === 'account_disabled' ? 'login' : 'relogin' });
        return;
      }
      if (e && (e.code === 'question_not_found' || e.code === 'bad_request')) {
        renderFail('没有找到这条内容', '它可能已被删除，或者链接不正确。');
      } else {
        renderFail('加载失败', '请稍后刷新页面重试。');
      }
    });
  }

  function focusReplyForm() {
    try {
      var form = $('replyForm');
      if (form && form.scrollIntoView) form.scrollIntoView({ block: 'start', behavior: 'smooth' });
    } catch (e) {}
    if (S.composer) window.setTimeout(function () { S.composer.focus(); }, 150);
  }

  function scrollToHashReply() {
    var hash = String(window.location.hash || '');
    if (hash.indexOf('#reply-') !== 0) return;
    var rid = hash.slice(7);
    try { rid = decodeURIComponent(rid); } catch (e) {}
    var el = document.getElementById('reply-' + rid);
    if (!el) return;
    el.classList.add('is-new');
    window.setTimeout(function () { el.classList.remove('is-new'); }, 2200);
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
  }

  function onQuestionClick(e) {
    var replyA = e.target && e.target.closest ? e.target.closest('a.qa-node__reply') : null;
    if (replyA) {
      e.preventDefault();
      var rid = replyA.getAttribute('data-reply-id') || '';
      setReplyTarget(rid);
      window.setTimeout(function () {
        try { $('replyForm').scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (err) {}
        if (S.composer) S.composer.focus();
      }, 40);
      return;
    }
    if (!e.target || !e.target.closest) return;
    var toggleBtn = e.target.closest('button.qa-reply-toggle');
    if (toggleBtn) {
      e.preventDefault();
      var expandId = toggleBtn.getAttribute('data-expand-id') || '';
      if (expandId) {
        if (S.expanded[expandId]) delete S.expanded[expandId];
        else S.expanded[expandId] = true;
        renderReplies();
      }
      return;
    }
    // 点回复正文也能展开 / 收起下一级；标签链接、图片、按钮不抢事件。
    if (e.target.closest('a, button')) return;
    var branch = e.target.closest('.qa-node--reply.has-children');
    if (branch) {
      e.preventDefault();
      var branchId = branch.getAttribute('data-reply-id') || '';
      if (branchId) {
        if (S.expanded[branchId]) delete S.expanded[branchId];
        else S.expanded[branchId] = true;
        renderReplies();
      }
    }
  }

  function setupDetailBack() {
    var back = $('qaDetailBack');
    if (!back) return;
    back.addEventListener('click', function (e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      var ref = '';
      try { ref = document.referrer || ''; } catch (err) {}
      if (!ref) return;
      try {
        if (new URL(ref, window.location.href).origin === window.location.origin) {
          e.preventDefault();
          window.history.back();
        }
      } catch (err) {}
    });
  }

  function init() {
    setupDetailBack();
    S.id = query('id').trim();
    S.replyToId = query('reply').trim();
    if (!S.id) {
      $('communityGate').hidden = true;
      $('detailGrid').hidden = false;
      renderFail('没有找到这条内容', '缺少内容编号，请从「缠学社区」点进来。');
      return;
    }
    if (!Q.isLoggedIn()) {
      showCommunityGate({ reason: 'login' });
      return;
    }
    $('communityGate').hidden = true;
    $('detailGrid').hidden = false;
    $('detailGrid').addEventListener('click', onQuestionClick);
    load().then(function () {
      if (window.location.hash === '#replyForm') window.setTimeout(focusReplyForm, 80);
      else scrollToHashReply();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
