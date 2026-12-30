/* 缠学社区列表页（/questions/）：
 * 顶部一个图文输入框 + 帖子流（全部 / 最新 / 最热 / 老师 切换）；卡片点击进详情，回复图标从底部弹层直接回复。
 * 参考 App 的菩提空间，但不显示话题 / 推荐 / 关注等 App 顶部栏目。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var Q = window.QaCommon;
  var $ = function (id) { return document.getElementById(id); };
  var ASK_PLACEHOLDER = [
    '输入$股票名称，进入股票聚焦',
    '输入@姓名，可提及某人',
    '输入#话题，进入讨论'
  ].join('\n');
  var FILTER_PLACEHOLDER = '请在这里输入内容';
  var CUSTOM_TABS_KEY_PREFIX = 'huideng.qa.customTabs.v1.';
  var CUSTOM_TABS_MAX = 12;
  var STOCK_NAME_RE = /^[^\s#$＄，。！？,;:!?（）()@\[\]]+$/;

  var S = {
    items: [],
    replyItems: [],
    replyTotal: 0,
    replyHasMore: false,
    replyQuestions: {},
    offset: 0,
    limit: 20,
    total: 0,
    busy: false,
    composer: null,
    filter: null,
    sort: 'all',
    customTabs: [],
    custom: null,
    hot: { stocks: [], topics: [] },
    hotDomKey: '',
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
    if (sort === 'teacher') return 'teacher';
    return 'all';
  }

  function customTabsKey() {
    return CUSTOM_TABS_KEY_PREFIX + encodeURIComponent(C.readLS(C.USER_KEY) || '');
  }

  function readCustomTabs() {
    var raw = C.readLS(customTabsKey());
    if (!raw) return [];
    try {
      var list = JSON.parse(raw);
      if (!Array.isArray(list)) return [];
      var out = [];
      var seen = {};
      list.forEach(function (item) {
        if (!item || typeof item !== 'object') return;
        var entry = null;
        if (item.type === 'person' && item.uid) {
          var uid = String(item.uid).trim().slice(0, 128);
          var label = String(item.label || item.name || '').trim().slice(0, 30);
          if (uid && label) entry = { id: 'person:' + uid, type: 'person', uid: uid, label: label };
        } else if (item.type === 'stock' && item.name) {
          var name = String(item.name).replace(/^[$＄]+/, '').trim().slice(0, 24);
          if (name && STOCK_NAME_RE.test(name)) entry = { id: 'stock:' + name, type: 'stock', name: name, label: '$' + name };
        }
        if (!entry || seen[entry.id]) return;
        seen[entry.id] = true;
        out.push(entry);
      });
      return out.slice(0, CUSTOM_TABS_MAX);
    } catch (e) {
      return [];
    }
  }

  function saveCustomTabs() {
    C.writeLS(customTabsKey(), JSON.stringify(S.customTabs));
  }

  function customTabById(id) {
    for (var i = 0; i < S.customTabs.length; i += 1) {
      if (S.customTabs[i].id === id) return S.customTabs[i];
    }
    return null;
  }

  function readFilterAndSortUrl() {
    try {
      var p = new URLSearchParams(window.location.search);
      if (S.custom) {
        p.set('tab', S.custom.id);
        p.delete('sort');
        p.delete('topic');
        p.delete('stock');
      } else {
        p.delete('tab');
        if (S.filter) p.set(S.filter.type, S.filter.name);
        else { p.delete('topic'); p.delete('stock'); }
        if (S.sort === 'all') p.delete('sort');
        else p.set('sort', S.sort);
      }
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
      if (title) {
        title.textContent = S.custom
          ? (S.custom.type === 'person'
            ? S.custom.label + ' 的帖子和笔记'
            : '关于 ' + S.custom.label + ' 的帖子')
          : (S.sort === 'teacher' ? '老师的帖子和笔记' : '全部帖子');
      }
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
    var hint = $('communityHotHint');
    function setHint(text) {
      if (!hint) return;
      hint.textContent = text;
      hint.hidden = !text;
    }
    var stocks = (S.hot && S.hot.stocks) || [];
    var topics = (S.hot && S.hot.topics) || [];
    if (!stocks.length && !topics.length) {
      box.innerHTML = '';
      S.hotDomKey = '';
      box.hidden = true;
      setHint('暂时还没有 $股票或#话题 讨论');
      return;
    }
    var hotKey = JSON.stringify({
      s: stocks.map(function (x) { return [x && x.name, x && x.score, x && x.posts]; }),
      t: topics.map(function (x) { return [x && x.name, x && x.score, x && x.posts]; })
    });
    if (S.hotDomKey === hotKey && box.children.length) {
      // 只切换当前筛选的高亮；右侧栏 DOM / 话题动画 / 滚动位置保持不动。
      box.hidden = false;
      setHint('');
      updateHotActive();
      return;
    }
    S.hotDomKey = hotKey;
    box.innerHTML = '';
    box.hidden = false;
    setHint('');
    function addRow(list, kind) {
      if (!list.length) return;
      var row = Q.h('div', 'community-hot__row');
      var wrap = Q.h('div', 'qa-hot-row qa-hot-row--all qa-hot-row--' + kind);
      list.forEach(function (item) {
        var name = String(item && item.name || '').trim();
        if (!name) return;
        var active = !!(S.filter && S.filter.type === kind && S.filter.name === name);
        var chipText = (kind === 'stock' ? '$' : '#') + name;
        var a = kind === 'topic'
          ? Q.h('a', 'qa-hot-chip qa-hot-chip--topic qa-topic-marquee' + (active ? ' is-active' : ''))
          : Q.h('a', 'qa-hot-chip qa-hot-chip--stock' + (active ? ' is-active' : ''), chipText);
        if (kind === 'topic') {
          var track = document.createElement('span');
          track.className = 'qa-topic-marquee__track';
          track.textContent = chipText;
          a.appendChild(track);
        }
        a.href = Q.tagHref(kind, name);
        a.setAttribute('data-hot-kind', kind);
        a.setAttribute('data-hot-name', name);
        a.title = '讨论热度 ' + (Number(item.score) || 0) + ' · ' + (Number(item.posts) || 0) + ' 个帖子';
        if (active) a.setAttribute('aria-current', 'true');
        wrap.appendChild(a);
      });
      row.appendChild(wrap);
      box.appendChild(row);
    }

    // 右侧栏只显示 $股票 / #话题 胶囊本身（顺序已经是讨论热度降序）。
    addRow(stocks, 'stock');
    addRow(topics, 'topic');
    window.requestAnimationFrame(function () { layoutTopicMarquees(box); });
  }

  function updateHotActive() {
    var box = $('hotTags');
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.qa-hot-chip'), function (a) {
      var kind = a.getAttribute('data-hot-kind') || '';
      var name = a.getAttribute('data-hot-name') || '';
      var active = !!(S.filter && S.filter.type === kind && S.filter.name === name);
      a.classList.toggle('is-active', active);
      if (active) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
  }

  /** 单个 #话题 放不下时：文字在胶囊内部来回自动滑动，完整展示长话题。 */
  function layoutTopicMarquees(box) {
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.qa-topic-marquee'), function (a) {
      a.classList.remove('is-overflow');
      a.style.removeProperty('--qa-topic-shift');
      a.style.removeProperty('--qa-topic-duration');
      var track = a.querySelector('.qa-topic-marquee__track');
      if (!track) return;
      var cs = window.getComputedStyle(a);
      var inner = a.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
      var overflow = track.scrollWidth - inner;
      if (overflow > 1) {
        a.style.setProperty('--qa-topic-shift', '-' + Math.ceil(overflow) + 'px');
        a.style.setProperty('--qa-topic-duration', Math.max(4, Math.min(18, 2 + overflow / 28)).toFixed(1) + 's');
        a.classList.add('is-overflow');
      }
    });
  }

  /** 观察池右键「查看讨论」：原地切到该股票筛选，不整页刷新（右侧栏保持不动）。 */
  function openStockDiscussionInPlace(name) {
    name = String(name || '').trim();
    if (!name) return false;
    S.filter = { type: 'stock', name: name };
    S.custom = null;
    if (S.sort !== 'hot' && S.sort !== 'latest') S.sort = 'all';
    renderSort();
    readFilterAndSortUrl();
    renderFilterBar();
    $('filterClear').href = 'index.html' + (S.sort === 'all' ? '' : '?sort=' + S.sort);
    var main = document.querySelector('.community-main');
    if (main) main.scrollTop = 0;
    load(true);
    return true;
  }
  window.CommunityOpenStockDiscussion = openStockDiscussionInPlace;

  function loadHot() {
    return C.api('qaHot').then(function (j) {
      S.hot = {
        stocks: (j && Array.isArray(j.stocks)) ? j.stocks : [],
        topics: (j && Array.isArray(j.topics)) ? j.topics : []
      };
      renderHot();
    }).catch(function () {
      var hint = $('communityHotHint');
      if (hint) {
        hint.textContent = '热门股票和话题暂时加载失败';
        hint.hidden = false;
      }
    });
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
    if (!S.items.length && !S.replyItems.length) {
      var emptyText = S.filter ? '这个标签下还没有帖子，来发第一条吧。' : '还没有帖子，来发第一条吧。';
      if (S.sort === 'teacher') {
        emptyText = S.filter ? '这个标签下还没有老师的帖子或笔记。' : '老师还没有发帖或分享笔记。';
      }
      if (S.custom) {
        emptyText = S.custom.type === 'stock'
          ? '还没有关于 ' + S.custom.label + ' 的帖子。'
          : S.custom.label + ' 还没有发帖或分享笔记。';
      }
      list.appendChild(Q.h('p', 'qa-empty', emptyText));
      return;
    }
    S.items.forEach(function (q) {
      var item = Q.renderFeedPost(q);
      if (q.id === S.justPostedId) item.classList.add('is-new');
      list.appendChild(item);
    });
    if (S.replyItems.length) renderReplyMatches(list);
  }

  /** $股票筛选：原帖不含该股票、但回复里提到的，连原帖内容和这条命中回复一起显示。 */
  function renderReplyMatches(list) {
    var label = S.filter && S.filter.type === 'stock' ? filterTag() : (S.custom ? S.custom.label : '');
    var section = Q.h('section', 'qa-reply-matches');
    section.setAttribute('aria-label', label + ' 相关回复');
    S.replyItems.forEach(function (r) {
      var card = Q.h('article', 'qa-reply-match');
      card.setAttribute('data-reply-id', r.id || '');
      var q = S.replyQuestions[r.questionId] || {
        id: r.questionId,
        content: r.questionTitle || '',
        blocks: r.questionTitle ? [{ type: 'text', text: r.questionTitle }] : [],
        authorName: r.questionAuthorName || '',
        authorRole: r.questionAuthorRole || 'student',
        authorUid: ''
      };
      // 原帖完整内容 + 命中的那条回复（其他无关回复不显示）。
      card.appendChild(Q.renderThread(q, [r], { detail: false }));
      section.appendChild(card);
    });
    list.appendChild(section);
  }

  // ---------------------------------------------------------------- 加载内容流

  function load(reset) {
    if (S.busy) return Promise.resolve();
    S.busy = true;
    var list = $('qaList');
    if (reset) {
      S.offset = 0;
      S.items = [];
      S.replyItems = [];
      S.replyTotal = 0;
      S.replyHasMore = false;
      S.replyQuestions = {};
      list.innerHTML = '';
      list.appendChild(Q.h('p', 'qa-empty', '正在加载内容…'));
      $('moreBtn').hidden = true;
      $('listNote').hidden = true;
    }
    var params = {
      offset: reset ? 0 : S.offset,
      limit: S.limit,
      replyOffset: reset ? 0 : S.replyItems.length,
      replyLimit: 10
    };
    if (S.custom) {
      params.sort = 'latest';
      if (S.custom.type === 'person') params.authorUid = S.custom.uid;
      else params.stock = S.custom.name;
    } else {
      params.sort = S.sort;
      if (S.filter) params[S.filter.type] = S.filter.name;
    }

    return C.api('qaList', params).then(function (j) {
      var items = (j && j.items) || [];
      var replyMatches = (j && j.replyMatches) || [];
      if (reset) S.items = [];
      S.items = S.items.concat(items);
      S.total = Number(j && j.total) || S.items.length;
      S.replyItems = S.replyItems.concat(replyMatches);
      S.replyTotal = Number(j && j.replyTotal) || S.replyItems.length;
      S.replyHasMore = !!(j && j.replyHasMore);
      var replyQuestions = (j && j.replyQuestions) || {};
      Object.keys(replyQuestions).forEach(function (qid) {
        S.replyQuestions[qid] = replyQuestions[qid];
      });
      S.offset = S.items.length;
      renderList();
      var more = !!(j && j.hasMore) || S.replyHasMore;
      var shownCount = S.items.length + S.replyItems.length;
      $('moreBtn').hidden = !more;
      $('listNote').hidden = !(shownCount && !more);
      if (shownCount && !more) {
        var orderNote;
        if (S.custom) {
          orderNote = '按发布时间排序 · ' + (S.custom.type === 'stock'
            ? '原帖或回复里提到该股票的内容'
            : '只显示 ' + S.custom.label + ' 的帖子和笔记');
        } else {
          orderNote = S.sort === 'hot'
            ? '按回复数排序'
            : (S.sort === 'all'
              ? '按最近动态排序'
              : (S.sort === 'teacher' ? '按发布时间排序 · 只显示老师的帖子和笔记' : '按发布时间排序'));
        }
        $('listNote').textContent = '已加载全部 ' + S.total + ' 条帖子' +
          (S.replyTotal ? '、' + S.replyTotal + ' 条相关回复' : '') + ' · ' + orderNote;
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
    function send(kind, blocks) {
      return C.api('qaAsk', { blocks: withFilterTag(blocks), kind: kind }).then(function (j) {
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
          C.toast(kind === 'question' ? '已提问' : '已发布');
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
    S.composer = Q.composer({
      placeholder: S.filter ? FILTER_PLACEHOLDER : ASK_PLACEHOLDER,
      ariaLabel: '发布内容',
      submitLabel: '仅发布',
      submitClass: 'acc-btn--ghost',
      busyLabel: '发布中…',
      altSubmitLabel: '提问',
      altBusyLabel: '提问中…',
      rows: 4,
      draftKey: 'huideng.qa.draft.post.v1.' + encodeURIComponent(C.readLS(C.USER_KEY) || ''),
      onSubmit: function (blocks) {
        return send('post', blocks);
      },
      onAltSubmit: function (blocks) {
        return send('question', blocks);
      },
    });
    $('composerHost').appendChild(S.composer.el);
  }

  // ---------------------------------------------------------------- 排序 / 筛选（全部 / 最新 / 最热 / 老师 / 自定义）

  function renderSort() {
    Array.prototype.forEach.call(document.querySelectorAll('#sortTabs .qa-sort__btn[data-sort]'), function (b) {
      var on = !S.custom && b.getAttribute('data-sort') === S.sort;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    Array.prototype.forEach.call(document.querySelectorAll('#sortTabs .qa-sort__custom'), function (b) {
      var on = !!(S.custom && b.getAttribute('data-custom-key') === S.custom.id);
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function setSort(sort) {
    var next = sort === 'hot' ? 'hot' : (sort === 'latest' ? 'latest' : (sort === 'teacher' ? 'teacher' : 'all'));
    var clearFilter = next === 'all' && !!S.filter;
    var hadCustom = !!S.custom;
    if (next === S.sort && !clearFilter && !hadCustom) return;
    S.sort = next;
    S.custom = null;
    if (clearFilter) S.filter = null;
    renderSort();
    readFilterAndSortUrl();
    if (clearFilter || hadCustom) renderFilterBar();
    if (!S.filter) {
      var title = $('listTitle');
      if (title) title.textContent = next === 'teacher' ? '老师的帖子和笔记' : '全部帖子';
    }
    renderHot();
    $('filterClear').href = 'index.html' + (S.sort === 'all' ? '' : '?sort=' + S.sort);
    load(true);
  }

  function renderCustomTabs() {
    var host = $('sortTabs');
    var addBtn = $('sortAddBtn');
    if (!host || !addBtn) return;
    Array.prototype.forEach.call(host.querySelectorAll('.qa-sort__custom'), function (b) {
      if (b.parentNode) b.parentNode.removeChild(b);
    });
    S.customTabs.forEach(function (item) {
      var b = Q.h('button', 'qa-sort__btn qa-sort__custom', item.label);
      b.type = 'button';
      b.setAttribute('data-custom-key', item.id);
      b.setAttribute('aria-pressed', 'false');
      b.title = item.type === 'stock'
        ? '只看 ' + item.label + ' 的帖子'
        : '只看 ' + item.label + ' 的帖子和笔记';
      b.addEventListener('click', function () { selectCustomTab(item.id); });
      host.insertBefore(b, addBtn);
    });
    renderSort();
  }

  function selectCustomTab(id) {
    var item = customTabById(id);
    if (!item) return;
    if (S.custom && S.custom.id === id && !S.filter) return;
    S.custom = item;
    S.filter = null;
    renderSort();
    readFilterAndSortUrl();
    renderFilterBar();
    $('filterClear').href = 'index.html';
    load(true);
  }

  function removeCustomTab(id) {
    var item = customTabById(id);
    if (!item) return;
    var wasActive = !!(S.custom && S.custom.id === id);
    S.customTabs = S.customTabs.filter(function (x) { return x.id !== id; });
    saveCustomTabs();
    if (wasActive) {
      S.custom = null;
      S.sort = 'all';
      S.filter = null;
      readFilterAndSortUrl();
      renderCustomTabs();
      renderFilterBar();
      $('filterClear').href = 'index.html';
      load(true);
    } else {
      renderCustomTabs();
    }
    renderSortAddExisting();
    C.toast('已移除「' + item.label + '」');
  }

  // ---------------------------------------------------------------- 添加自定义选项（人物 / 股票）

  var addBusy = false;

  function sortAddType() {
    var checked = document.querySelector('#sortAddForm input[name="sortAddType"]:checked');
    return checked && checked.value === 'stock' ? 'stock' : 'person';
  }

  function setSortAddMsg(text) {
    var el = $('sortAddMsg');
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
  }

  function updateSortAddDialog() {
    var stock = sortAddType() === 'stock';
    var label = $('sortAddLabel');
    var input = $('sortAddInput');
    if (label) label.textContent = stock ? '股票名称' : '人物姓名';
    if (input) {
      input.placeholder = stock ? '输入股票名称，比如 燕京啤酒' : '输入姓名';
    }
    setSortAddMsg('');
  }

  function renderSortAddExisting() {
    var wrap = $('sortAddExistingWrap');
    var box = $('sortAddExisting');
    if (!wrap || !box) return;
    box.innerHTML = '';
    wrap.hidden = !S.customTabs.length;
    S.customTabs.forEach(function (item) {
      var chip = Q.h('span', 'qa-add-chip');
      chip.appendChild(Q.h('span', 'qa-add-chip__label', item.label));
      var del = Q.h('button', 'qa-add-chip__del', '×');
      del.type = 'button';
      del.setAttribute('aria-label', '移除 ' + item.label);
      del.title = '移除 ' + item.label;
      del.addEventListener('click', function () { removeCustomTab(item.id); });
      chip.appendChild(del);
      box.appendChild(chip);
    });
  }

  function openSortAddDialog() {
    var dlg = $('sortAddDialog');
    if (!dlg) return;
    var form = $('sortAddForm');
    if (form && form.reset) form.reset();
    updateSortAddDialog();
    renderSortAddExisting();
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
    window.setTimeout(function () {
      var input = $('sortAddInput');
      if (input) {
        try { input.focus(); } catch (e) {}
      }
    }, 20);
  }

  function closeSortAddDialog() {
    var dlg = $('sortAddDialog');
    if (!dlg) return;
    if (typeof dlg.close === 'function' && dlg.open) dlg.close();
    else dlg.removeAttribute('open');
  }

  function addCustomTab(item) {
    if (!item) return false;
    if (customTabById(item.id)) {
      setSortAddMsg('已经添加过「' + item.label + '」了。');
      return false;
    }
    if (S.customTabs.length >= CUSTOM_TABS_MAX) {
      setSortAddMsg('最多添加 ' + CUSTOM_TABS_MAX + ' 个选项。');
      return false;
    }
    S.customTabs.push(item);
    saveCustomTabs();
    renderCustomTabs();
    renderSortAddExisting();
    closeSortAddDialog();
    C.toast('已添加「' + item.label + '」');
    selectCustomTab(item.id);
    return true;
  }

  function submitSortAdd(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (addBusy) return;
    var type = sortAddType();
    var input = $('sortAddInput');
    var raw = input ? String(input.value || '').trim() : '';
    if (!raw) {
      setSortAddMsg(type === 'stock' ? '请输入股票名称。' : '请输入人物姓名。');
      if (input) input.focus();
      return;
    }
    if (type === 'stock') {
      var name = raw.replace(/^[$＄]+/, '').trim();
      if (!name || name.length > 24 || !STOCK_NAME_RE.test(name)) {
        setSortAddMsg('请输入正确的股票名称，比如 燕京啤酒。');
        if (input) input.focus();
        return;
      }
      addCustomTab({ id: 'stock:' + name, type: 'stock', name: name, label: '$' + name });
      return;
    }
    var userName = raw.replace(/^[@＠]+/, '').trim();
    if (!userName) {
      setSortAddMsg('请输入人物姓名。');
      if (input) input.focus();
      return;
    }
    var okBtn = $('sortAddOk');
    addBusy = true;
    if (okBtn) {
      okBtn.disabled = true;
      okBtn.textContent = '添加中…';
    }
    C.api('qaUserProfile', { name: userName, limit: 1 }).then(function (j) {
      var user = j && j.user;
      if (!user || !user.uid) throw { code: 'user_not_found' };
      var label = String(user.displayName || user.name || userName).trim() || userName;
      addCustomTab({
        id: 'person:' + String(user.uid),
        type: 'person',
        uid: String(user.uid),
        label: label
      });
    }).catch(function (err) {
      if (err && err.code === 'user_not_found') setSortAddMsg('没有找到这个用户「' + userName + '」。');
      else setSortAddMsg(C.msgOf((err && err.code) || '操作失败，请重试'));
    }).then(function () {
      addBusy = false;
      if (okBtn) {
        okBtn.disabled = false;
        okBtn.textContent = '添加';
      }
    });
  }

  function initSortAddDialog() {
    var addBtn = $('sortAddBtn');
    var form = $('sortAddForm');
    var cancel = $('sortAddCancel');
    var dlg = $('sortAddDialog');
    if (addBtn) addBtn.addEventListener('click', openSortAddDialog);
    if (form) form.addEventListener('submit', submitSortAdd);
    if (cancel) cancel.addEventListener('click', closeSortAddDialog);
    Array.prototype.forEach.call(document.querySelectorAll('#sortAddForm input[name="sortAddType"]'), function (radio) {
      radio.addEventListener('change', updateSortAddDialog);
    });
    if (dlg) {
      dlg.addEventListener('click', function (e) {
        if (e.target === dlg) closeSortAddDialog();
      });
    }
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
    var main = document.querySelector('.community-main');
    var shown = false;
    function paneScroller() {
      if (!main) return null;
      try {
        if (window.getComputedStyle(main).overflowY === 'auto') return main;
      } catch (e) {}
      return null;
    }
    function update() {
      var scroller = paneScroller();
      var y = scroller ? scroller.scrollTop : (window.pageYOffset || document.documentElement.scrollTop || 0);
      var next = y > 240;
      if (next === shown) return;
      shown = next;
      btn.hidden = !shown;
    }
    window.addEventListener('scroll', update, { passive: true });
    if (main) main.addEventListener('scroll', update, { passive: true });
    btn.addEventListener('click', function () {
      try {
        var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        var scroller = paneScroller();
        if (scroller) scroller.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
        else window.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' });
      } catch (e) {
        var scroller2 = paneScroller();
        if (scroller2) scroller2.scrollTop = 0;
        else window.scrollTo(0, 0);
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
    S.customTabs = readCustomTabs();
    S.filter = readFilter();
    S.sort = readSort();
    var tabKey = query('tab');
    S.custom = tabKey ? customTabById(tabKey) : null;
    if (S.custom) S.filter = null;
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
    renderCustomTabs();
    initSortAddDialog();

    Array.prototype.forEach.call(document.querySelectorAll('#sortTabs .qa-sort__btn[data-sort]'), function (b) {
      b.addEventListener('click', function () { setSort(b.getAttribute('data-sort')); });
    });
    $('refreshBtn').addEventListener('click', function () { load(true); loadHot(); });
    $('moreBtn').addEventListener('click', function () { load(false); });
    $('qaList').addEventListener('click', onListClick);
    $('qaList').addEventListener('keydown', onListKey);
    var hotBox = $('hotTags');
    window.addEventListener('resize', function () {
      if (hotBox) layoutTopicMarquees(hotBox);
    });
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
