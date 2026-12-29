/* 缠学社区列表页（/questions/）：
 * 顶部一个图文输入框 + 帖子流（全部 / 最新 / 最热 切换）；卡片点击进详情，回复图标从底部弹层直接回复。
 * 参考 App 的菩提空间，但不显示话题 / 推荐 / 关注等 App 顶部栏目。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var Q = window.QaCommon;
  var $ = function (id) { return document.getElementById(id); };
  var ASK_PLACEHOLDER = '请在这里提问或者发帖，擅用$股票和#话题，方便查看';
  var FILTER_PLACEHOLDER = '请在这里输入内容';

  var S = {
    items: [],
    offset: 0,
    limit: 20,
    total: 0,
    busy: false,
    composer: null,
    filter: null,
    sort: 'all',
    hot: { stocks: [], topics: [] },
    justPostedId: ''
  };

  var replySheet = {
    root: null,
    title: null,
    subtitle: null,
    host: null,
    closeBtn: null,
    composer: null,
    questionId: '',
    opener: null,
    closeTimer: 0
  };

  function query(name) {
    try { return String(new URLSearchParams(window.location.search).get(name) || '').trim().slice(0, 50); }
    catch (e) { return ''; }
  }

  function readFilter() {
    var topic = query('topic');
    if (topic) return { type: 'topic', name: topic };
    var stock = query('stock');
    if (stock) return { type: 'stock', name: stock };
    return null;
  }

  function readSort() {
    var sort = query('sort');
    if (sort === 'hot') return 'hot';
    if (sort === 'latest') return 'latest';
    return 'all';
  }

  function readFilterAndSortUrl() {
    try {
      var p = new URLSearchParams(window.location.search);
      if (S.filter) p.set(S.filter.type, S.filter.name);
      else { p.delete('topic'); p.delete('stock'); }
      if (S.sort === 'all') p.delete('sort');
      else p.set('sort', S.sort);
      var qs = p.toString();
      history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
    } catch (e) {}
  }

  function filterTag() {
    return S.filter ? (S.filter.type === 'stock' ? '$' : '#') + S.filter.name : '';
  }

  function renderFilterBar() {
    var bar = $('filterBar');
    var title = $('listTitle');
    // 点击 $ / # 进入筛选页后，顶部不再重复「正在查看 …」提示；用「全部」按钮可以退出筛选。
    if (bar) bar.hidden = true;
    if (!S.filter) {
      if (title) title.textContent = '全部帖子';
      if (S.composer) S.composer.setPlaceholder(ASK_PLACEHOLDER);
      renderHot();
      return;
    }
    var label = $('filterLabel');
    label.textContent = '';
    label.appendChild(Q.h('span', '', '正在查看：'));
    label.appendChild(Q.h(
      'span',
      'qa-hashtag ' + (S.filter.type === 'stock' ? 'qa-hashtag--stock' : 'qa-hashtag--topic'),
      filterTag()
    ));
    $('filterClear').href = 'index.html' + (S.sort === 'all' ? '' : '?sort=' + S.sort);
    if (title) title.textContent = '关于 ' + filterTag() + ' 的帖子';
    if (S.composer) S.composer.setPlaceholder(FILTER_PLACEHOLDER);
    try { document.title = filterTag() + ' · 缠学社区 · 燃灯'; } catch (e) {}
    renderHot();
  }

  // 输入框顶部：帖子（含回复）里提到的全部股票 / 话题，按 qaHot 的讨论热度排序。
  function renderHot() {
    var box = $('hotTags');
    if (!box) return;
    if (S.filter) {
      box.innerHTML = '';
      box.hidden = true;
      return;
    }
    var stocks = (S.hot && S.hot.stocks) || [];
    var topics = (S.hot && S.hot.topics) || [];
    box.innerHTML = '';
    if (!stocks.length && !topics.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    function addRow(list, kind) {
      if (!list.length) return;
      var row = Q.h('div', 'community-hot__row');
      var wrap = Q.h('div', 'qa-hot-row qa-hot-row--all');
      list.forEach(function (item) {
        var name = String(item && item.name || '').trim();
        if (!name) return;
        var active = !!(S.filter && S.filter.type === kind && S.filter.name === name);
        var a = Q.h(
          'a',
          'qa-hot-chip ' + (kind === 'stock' ? 'qa-hot-chip--stock' : 'qa-hot-chip--topic') + (active ? ' is-active' : ''),
          (kind === 'stock' ? '$' : '#') + name
        );
        a.href = Q.tagHref(kind, name);
        a.title = '讨论热度 ' + (Number(item.score) || 0) + ' · ' + (Number(item.posts) || 0) + ' 个帖子';
        if (active) a.setAttribute('aria-current', 'true');
        wrap.appendChild(a);
      });
      row.appendChild(wrap);
      box.appendChild(row);
    }

    // 不显示「热门股票 / 话题」「按帖子讨论热度排序」或「股票 / 话题」文字：
    // 只显示 $股票 / #话题 胶囊本身（顺序已经是讨论热度降序）。
    addRow(stocks, 'stock');
    addRow(topics, 'topic');
  }

  function loadHot() {
    return C.api('qaHot').then(function (j) {
      S.hot = {
        stocks: (j && Array.isArray(j.stocks)) ? j.stocks : [],
        topics: (j && Array.isArray(j.topics)) ? j.topics : []
      };
      renderHot();
    }).catch(function () {});
  }

  /** 当前正文里是否已经有一个能被标签解析识别的 $股票 / #话题。 */
  function hasFilterTagText(text, type, name) {
    var s = String(text || '');
    var re = type === 'stock'
      ? /\$([^\s#$，。！？,;:!?（）()@\[\]]+)/g
      : /#([^\s#，。！？,;:!?（）()]+)/g;
    var m;
    while ((m = re.exec(s)) !== null) {
      if (m[1] !== name) continue;
      if (type === 'stock' && m.index > 0 && /[0-9A-Za-z\u4e00-\u9fa5]/.test(s.charAt(m.index - 1))) continue;
      return true;
    }
    return false;
  }

  /** 在 $股票 / #话题 筛选页发帖：自动把对应的 $ / # 标识补到正文最前面（已有则不重复）。 */
  function withFilterTag(blocks) {
    if (!S.filter || !S.filter.name || !Array.isArray(blocks)) return blocks;
    var token = (S.filter.type === 'stock' ? '$' : '#') + S.filter.name;
    var hasTag = blocks.some(function (b) {
      return b && b.type === 'text' && hasFilterTagText(b.text, S.filter.type, S.filter.name);
    });
    if (hasTag) return blocks;
    var out = blocks.map(function (b) { return Object.assign({}, b); });
    for (var i = 0; i < out.length; i += 1) {
      if (out[i].type === 'text' && String(out[i].text || '').trim()) {
        out[i].text = token + ' ' + String(out[i].text).replace(/^\s+/, '');
        return out;
      }
    }
    out.unshift({ type: 'text', text: token });
    return out;
  }

  function renderList() {
    var list = $('qaList');
    list.innerHTML = '';
    if (!S.items.length) {
      list.appendChild(Q.h(
        'p',
        'qa-empty',
        S.filter ? '这个标签下还没有帖子，来发第一条吧。' : '还没有帖子，来发第一条吧。'
      ));
      return;
    }
    S.items.forEach(function (q) {
      var item = Q.renderFeedPost(q);
      if (q.id === S.justPostedId) item.classList.add('is-new');
      list.appendChild(item);
    });
  }

  // ---------------------------------------------------------------- 加载内容流

  function load(reset) {
    if (S.busy) return Promise.resolve();
    S.busy = true;
    var list = $('qaList');
    if (reset) {
      S.offset = 0;
      S.items = [];
      list.innerHTML = '';
      list.appendChild(Q.h('p', 'qa-empty', '正在加载内容…'));
      $('moreBtn').hidden = true;
      $('listNote').hidden = true;
    }
    var params = { offset: reset ? 0 : S.offset, limit: S.limit, sort: S.sort };
    if (S.filter) params[S.filter.type] = S.filter.name;

    return C.api('qaList', params).then(function (j) {
      var items = (j && j.items) || [];
      if (reset) S.items = [];
      S.items = S.items.concat(items);
      S.total = Number(j && j.total) || S.items.length;
      S.offset = S.items.length;
      renderList();
      $('moreBtn').hidden = !(j && j.hasMore);
      $('listNote').hidden = !(S.items.length && !(j && j.hasMore));
      if (j && !j.hasMore && S.items.length) {
        $('listNote').textContent = '已加载全部 ' + S.total + ' 条帖子 · ' +
          (S.sort === 'hot' ? '按回复数排序' : (S.sort === 'all' ? '按最近动态排序' : '按发布时间排序'));
      }
    }).catch(function (e) {
      if (reset) {
        list.innerHTML = '';
        if (e && (e.code === 'unauthorized' || e.code === 'not_member' || e.code === 'account_disabled')) {
          if (e.code !== 'account_disabled') C.clearLogin();
          showCommunityGate({ reason: e.code === 'account_disabled' ? 'login' : 'relogin' });
          return;
        }
        list.appendChild(Q.h('p', 'qa-empty', '内容加载失败，请稍后点右上角「刷新」重试。'));
      } else {
        C.toast(C.msgOf(e && e.code));
      }
    }).then(function () {
      S.busy = false;
    });
  }

  // ---------------------------------------------------------------- 列表内回复（底部弹出输入框）

  function findFeedItem(id) {
    if (!id) return null;
    for (var i = 0; i < S.items.length; i += 1) {
      if (S.items[i] && S.items[i].id === id) return S.items[i];
    }
    return null;
  }

  function replySheetExcerpt(q) {
    var text = '';
    if (q && q.sourceType === 'tradeNote') {
      text = String(q.noteTitle || '笔记分享').trim();
    } else if (q) {
      text = String(q.content || '').replace(/\s+/g, ' ').trim();
    }
    if (!text && q && q.blocks) {
      for (var i = 0; i < q.blocks.length; i += 1) {
        var b = q.blocks[i];
        if (b && b.type === 'text' && String(b.text || '').trim()) {
          text = String(b.text).replace(/\s+/g, ' ').trim();
          break;
        }
      }
    }
    if (!text) return '';
    var chars = Array.from(text);
    return chars.length > 38 ? chars.slice(0, 38).join('') + '…' : text;
  }

  function closeReplySheet(restoreFocus) {
    var root = replySheet.root;
    if (!root || root.hidden) return;
    root.classList.remove('is-open');
    document.documentElement.classList.remove('qa-reply-sheet-open');
    document.body.classList.remove('qa-reply-sheet-open');
    var opener = replySheet.opener;
    replySheet.opener = null;
    if (replySheet.closeTimer) window.clearTimeout(replySheet.closeTimer);
    replySheet.closeTimer = window.setTimeout(function () {
      replySheet.closeTimer = 0;
      if (replySheet.root && !replySheet.root.classList.contains('is-open')) replySheet.root.hidden = true;
    }, 220);
    if (restoreFocus && opener) {
      window.setTimeout(function () {
        if (opener && document.body.contains(opener)) {
          try { opener.focus(); } catch (e) {}
        }
      }, 240);
    }
  }

  function onReplySheetKeydown(e) {
    if (!replySheet.root || replySheet.root.hidden) return;
    if (e.key === 'Escape' || e.key === 'Esc') {
      if (e.defaultPrevented) return;
      e.preventDefault();
      closeReplySheet(true);
      return;
    }
    if (e.key !== 'Tab') return;
    var dialog = document.getElementById('replySheetDialog') || replySheet.root;
    var nodes = dialog.querySelectorAll('a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])');
    var list = [];
    for (var i = 0; i < nodes.length; i += 1) {
      if (nodes[i].offsetParent !== null) list.push(nodes[i]);
    }
    if (!list.length) return;
    var first = list[0];
    var last = list[list.length - 1];
    if (e.shiftKey) {
      if (document.activeElement === first || !dialog.contains(document.activeElement)) {
        e.preventDefault();
        last.focus();
      }
    } else if (document.activeElement === last || !dialog.contains(document.activeElement)) {
      e.preventDefault();
      first.focus();
    }
  }

  function replySheetComposer(q) {
    var name = C.userMeta(q.authorUid, q.authorName, q.authorRole).name || q.authorName || '帖子';
    return Q.composer({
      placeholder: '回复 @' + name + '…',
      ariaLabel: '回复内容',
      submitLabel: '回复',
      busyLabel: '回复中…',
      rows: 3,
      draftKey: 'huideng.qa.draft.reply.v1.' + encodeURIComponent(q.id) + '.' + encodeURIComponent(C.readLS(C.USER_KEY) || ''),
      onSubmit: function (blocks) {
        return C.api('qaReply', {
          questionId: q.id,
          parentId: '',
          blocks: blocks
        }).catch(function (e) {
          if (e && (e.code === 'unauthorized' || e.code === 'not_member' || e.code === 'account_disabled')) {
            closeReplySheet(false);
            if (e.code !== 'account_disabled') C.clearLogin();
            showCommunityGate({ reason: e.code === 'account_disabled' ? 'login' : 'relogin' });
          }
          throw e;
        }).then(function () {
          closeReplySheet(false);
          bumpFeedReplyCount(q.id);
          C.toast('回复已发布');
        });
      }
    });
  }

  function bumpFeedReplyCount(questionId) {
    var q = findFeedItem(questionId);
    var next = null;
    var cards = document.querySelectorAll('#qaList .qa-feed-card');
    for (var i = 0; i < cards.length; i += 1) {
      if ((cards[i].getAttribute('data-id') || '') !== questionId) continue;
      var trigger = cards[i].querySelector('.qa-feed-reply-trigger');
      var num = trigger && trigger.querySelector('.qa-feed-stat__num');
      if (!trigger || !num) continue;
      next = (Number(num.textContent) || 0) + 1;
      num.textContent = String(next);
      trigger.setAttribute('aria-label', '回复 ' + next + ' 条，打开回复输入框');
      break;
    }
    if (q) q.replyCount = next === null ? (Number(q.replyCount) || 0) + 1 : next;
  }

  function openReplySheet(q, opener) {
    if (!q || !replySheet.root) return;
    if (replySheet.closeTimer) {
      window.clearTimeout(replySheet.closeTimer);
      replySheet.closeTimer = 0;
    }
    if (!replySheet.composer || replySheet.questionId !== q.id) {
      replySheet.host.innerHTML = '';
      replySheet.composer = null;
      replySheet.questionId = q.id;
      replySheet.composer = replySheetComposer(q);
      replySheet.host.appendChild(replySheet.composer.el);
    }
    var who = C.userMeta(q.authorUid, q.authorName, q.authorRole);
    replySheet.title.textContent = '回复 @' + (who.name || q.authorName || '帖子');
    replySheet.composer.setPlaceholder('回复 @' + (who.name || q.authorName || '帖子') + '…');
    var excerpt = replySheetExcerpt(q);
    replySheet.subtitle.textContent = excerpt;
    replySheet.subtitle.hidden = !excerpt;
    replySheet.opener = opener || null;
    replySheet.root.hidden = false;
    document.documentElement.classList.add('qa-reply-sheet-open');
    document.body.classList.add('qa-reply-sheet-open');
    void replySheet.root.offsetWidth;
    replySheet.root.classList.add('is-open');
    window.setTimeout(function () {
      if (!replySheet.root.hidden && replySheet.root.classList.contains('is-open') && replySheet.composer) {
        replySheet.composer.focus();
      }
    }, 80);
  }

  function initReplySheet() {
    replySheet.root = $('replySheet');
    if (!replySheet.root) return;
    replySheet.title = $('replySheetTitle');
    replySheet.subtitle = $('replySheetSubtitle');
    replySheet.host = $('replySheetHost');
    replySheet.closeBtn = $('replySheetClose');
    var backdrop = $('replySheetBackdrop');
    if (backdrop) backdrop.addEventListener('click', function () { closeReplySheet(true); });
    if (replySheet.closeBtn) replySheet.closeBtn.addEventListener('click', function () { closeReplySheet(true); });
    document.addEventListener('keydown', onReplySheetKeydown);
  }

  // ---------------------------------------------------------------- 顶部输入框（一个框直接发布）

  function mountComposer() {
    if (S.composer) return;
    S.composer = Q.composer({
      placeholder: S.filter ? FILTER_PLACEHOLDER : ASK_PLACEHOLDER,
      ariaLabel: '发布内容',
      submitLabel: '发布',
      busyLabel: '发布中…',
      rows: 4,
      draftKey: 'huideng.qa.draft.post.v1.' + encodeURIComponent(C.readLS(C.USER_KEY) || ''),
      onSubmit: function (blocks) {
        return C.api('qaAsk', { blocks: withFilterTag(blocks) }).then(function (j) {
          // 发帖成功不跳详情、不刷新页面：切回最新、清掉筛选，原地拉回列表（新帖在最上面）。
          S.filter = null;
          S.sort = 'latest';
          S.justPostedId = j.id || '';
          renderFilterBar();
          renderSort();
          readFilterAndSortUrl();
          renderHot();
          $('filterClear').href = 'index.html?sort=latest';
          return load(true).then(function () {
            loadHot();
            C.toast('已发布');
            var fresh = $('qaList').querySelector('.qa-feed-item.is-new');
            if (fresh) {
              try { fresh.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
              window.setTimeout(function () {
                fresh.classList.remove('is-new');
                if (S.justPostedId === j.id) S.justPostedId = '';
              }, 2400);
            }
            return j;
          });
        });
      }
    });
    $('composerHost').appendChild(S.composer.el);
  }

  // ---------------------------------------------------------------- 排序（全部 / 最新 / 最热）

  function renderSort() {
    Array.prototype.forEach.call(document.querySelectorAll('.qa-sort__btn'), function (b) {
      var on = b.getAttribute('data-sort') === S.sort;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function setSort(sort) {
    var next = sort === 'hot' ? 'hot' : (sort === 'latest' ? 'latest' : 'all');
    var clearFilter = next === 'all' && !!S.filter;
    if (next === S.sort && !clearFilter) return;
    S.sort = next;
    if (clearFilter) S.filter = null;
    renderSort();
    readFilterAndSortUrl();
    if (clearFilter) renderFilterBar();
    renderHot();
    $('filterClear').href = 'index.html' + (S.sort === 'all' ? '' : '?sort=' + S.sort);
    load(true);
  }

  function focusAsk() {
    try { $('askCard').scrollIntoView({ block: 'start', behavior: 'smooth' }); } catch (e) {}
    if (S.composer) window.setTimeout(function () { S.composer.focus(); }, 80);
  }

  // ---------------------------------------------------------------- 点击卡片正文进详情 / 标签筛选

  function onListClick(e) {
    if (!e.target || !e.target.closest) return;
    var replyTrigger = e.target.closest('.qa-feed-reply-trigger');
    if (replyTrigger) {
      var replyCard = replyTrigger.closest('.qa-feed-card');
      var replyId = replyCard ? (replyCard.getAttribute('data-id') || '') : '';
      var replyQuestion = findFeedItem(replyId);
      if (replyQuestion) {
        e.preventDefault();
        e.stopPropagation();
        openReplySheet(replyQuestion, replyTrigger);
      }
      return;
    }
  // 正文里的标签链接、图片链接都走自己的地址；点击卡片其它区域才进详情。
  // 分享笔记在详情页左侧直接展示全文，列表卡不再放二次跳转链接。
    if (e.target.closest('a[href]')) return;
    var card = e.target.closest('.qa-feed-card');
    if (!card) return;
    var id = card.getAttribute('data-id') || '';
    if (id) window.location.href = Q.detailHref(id);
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

  // ---------------------------------------------------------------- 右上角回到顶部

  function initBackTop() {
    var btn = $('backTop');
    if (!btn) return;
    var shown = false;
    function update() {
      var y = window.pageYOffset || document.documentElement.scrollTop || 0;
      var next = y > 240;
      if (next === shown) return;
      shown = next;
      btn.hidden = !shown;
    }
    window.addEventListener('scroll', update, { passive: true });
    btn.addEventListener('click', function () {
      try {
        var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
      } catch (e) {
        window.scrollTo(0, 0);
      }
    });
    update();
  }

  // ---------------------------------------------------------------- 初始化

  function loadCommunityPreview() {
    var box = $('communityBackdrop');
    if (!box) return;
    C.api('qaPreview').then(function (j) {
      var items = (j && j.items) || [];
      box.innerHTML = '';
      items.forEach(function (q) { box.appendChild(Q.renderFeedPost(q)); });
    }).catch(function () {});
  }

  function showCommunityGate(result) {
    if ($('communityContent')) $('communityContent').hidden = true;
    if ($('communityAccess')) $('communityAccess').hidden = false;
    if ($('communityGate')) $('communityGate').hidden = false;
    var networkError = result && result.reason === 'network';
    var relogin = result && result.reason === 'relogin';
    $('communityGateTitle').textContent = networkError ? '登录状态确认失败' : '你还未登录';
    $('communityGateText').textContent = networkError
      ? '请检查网络后刷新页面重试。'
      : (relogin
        ? C.msgOf('unauthorized')
        : (result && result.reason === 'not_member'
        ? '当前账号没有缠学社区权限，请使用成员账号登录后查看。'
        : '请登录成员账号后查看缠学社区内容。'));
    var login = $('communityGateLogin');
    login.href = Q.loginHref('questions');
    login.hidden = networkError;
    var back = $('backTop');
    if (back) back.hidden = true;
    if (!networkError) loadCommunityPreview();
  }

  function init() {
    S.filter = readFilter();
    S.sort = readSort();
    renderFilterBar();
    renderSort();

    if (!Q.isLoggedIn()) {
      showCommunityGate({ reason: 'login' });
      return;
    }

    $('communityGate').hidden = true;
    $('communityAccess').hidden = true;
    $('communityContent').hidden = false;
    mountComposer();
    initReplySheet();

    Array.prototype.forEach.call(document.querySelectorAll('.qa-sort__btn'), function (b) {
      b.addEventListener('click', function () { setSort(b.getAttribute('data-sort')); });
    });
    $('refreshBtn').addEventListener('click', function () { load(true); loadHot(); });
    $('moreBtn').addEventListener('click', function () { load(false); });
    $('qaList').addEventListener('click', onListClick);
    $('qaList').addEventListener('keydown', onListKey);
    initBackTop();
    window.addEventListener('hashchange', function () {
      if (window.location.hash === '#ask') focusAsk();
    });

    loadHot();
    load(true).then(function () {
      if (window.location.hash === '#ask') window.setTimeout(focusAsk, 120);
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
