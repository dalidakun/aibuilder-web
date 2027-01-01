/* 缠学社区（/questions/）/ 提问详情页共用：
 *  - 提问 / 回复输入框组件：粘贴截图、选图片、拖入图片，本地压缩后最多 3 张；
 *  - 图片查看器：点击缩略图全屏放大，可再点图片切到原始尺寸并滚动查看，支持左右切换 / Esc 关闭；
 *  - 时间、登录链接等小工具。
 * 依赖 account-common.js（window.AccountCommon）。 */
(function () {
  'use strict';

  var C = window.AccountCommon;

  var MAX_IMAGES = 3;
  var MAX_EDGE = 1800;          // 长边上限；截图里的字放大后仍看得清
  var MAX_IMAGE_CHARS = 260000; // 和云函数 questions.js 的校验上限对齐
  var MAX_TOTAL_CHARS = 780000;

  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function isLoggedIn() {
    return !!C.readLS(C.TOKEN_KEY);
  }

  /** 登录页链接：next=ask（去提问）/ questions（提问列表）/ question（回到某条提问）。 */
  function loginHref(next, qid, replyId) {
    var url = (C.CFG.rel || '') + 'account/index.html?next=' + encodeURIComponent(next || 'questions');
    if (qid) url += '&qid=' + encodeURIComponent(qid);
    if (replyId) url += '&reply=' + encodeURIComponent(replyId);
    return url;
  }

  function detailHref(id) {
    // 社区首页已换到站点根目录（index.html），详情页仍在 /questions/detail.html；
    // 用站点根的相对路径，首页 / 详情 / 用户主页里打开都不会丢 questions/ 目录。
    return (C.CFG.rel || '') + 'questions/detail.html?id=' + encodeURIComponent(id);
  }

  /** 用户主页链接：头像用 uid；帖子正文里的 @姓名 用 name（后端兼容老师别名与前缀写法）。 */
  function userHrefByUid(uid) {
    return (C.CFG.rel || '') + 'questions/user.html?uid=' + encodeURIComponent(String(uid || ''));
  }

  function userHrefByName(name) {
    return (C.CFG.rel || '') + 'questions/user.html?name=' +
      encodeURIComponent(String(name || '').replace(/^@+/, '').trim());
  }

  function fmtWhen(ts) {
    var n = Number(ts) || 0;
    if (!n) return '';
    var diff = Date.now() - n;
    if (diff >= 0 && diff < 60000) return '刚刚';
    if (diff >= 0 && diff < 3600000) return Math.floor(diff / 60000) + '分钟前';
    if (diff >= 0 && diff < 86400000) return Math.floor(diff / 3600000) + '小时前';
    if (diff >= 0 && diff < 7 * 86400000) return Math.floor(diff / 86400000) + '天前';
    return C.fmtDate(n);
  }

  /** 生成一个 <time>：显示相对时间，悬停 title 里是完整时间。 */
  function timeEl(ts) {
    var t = document.createElement('time');
    t.dateTime = new Date(Number(ts) || 0).toISOString();
    t.title = C.fmtDate(ts);
    t.textContent = fmtWhen(ts);
    return t;
  }

  function avatarLetter(name) {
    var s = String(name || '').replace(/^@+/, '').trim();
    return s ? s.charAt(0) : '匿';
  }

  // ---------------------------------------------------------------- 图片压缩

  /** 长边 1800px、白底 JPEG；先保分辨率，超体积再逐档降质量 / 缩一点。 */
  function compressImage(file) {
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\//i.test(file.type || '')) {
        reject(new Error('bad_type'));
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var w = img.naturalWidth || img.width;
          var hh = img.naturalHeight || img.height;
          if (!w || !hh) throw new Error('empty_image');
          var scale = Math.min(1, MAX_EDGE / Math.max(w, hh));
          var cw = Math.max(1, Math.round(w * scale));
          var ch = Math.max(1, Math.round(hh * scale));
          var canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          var ctx = canvas.getContext('2d');
          // PNG 透明底转 JPEG 会变黑，先铺白底
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          var q = 0.8;
          var data = canvas.toDataURL('image/jpeg', q);
          while (data.length > MAX_IMAGE_CHARS && q > 0.5) {
            q -= 0.05;
            data = canvas.toDataURL('image/jpeg', q);
          }
          if (data.length > MAX_IMAGE_CHARS) {
            canvas.width = Math.max(1, Math.round(cw * 0.82));
            canvas.height = Math.max(1, Math.round(ch * 0.82));
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            q = 0.62;
            data = canvas.toDataURL('image/jpeg', q);
            while (data.length > MAX_IMAGE_CHARS && q > 0.4) {
              q -= 0.05;
              data = canvas.toDataURL('image/jpeg', q);
            }
          }
          resolve(data);
        } catch (e) {
          reject(e);
        } finally {
          URL.revokeObjectURL(url);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error('decode'));
      };
      img.src = url;
    });
  }

  // ---------------------------------------------------------------- 图片查看器

  var viewer = null;
  var vImages = [];
  var vIndex = 0;
  var vZoom = false;
  var vLastFocus = null;

  function ensureViewer() {
    if (viewer) return;
    viewer = h('div', 'qa-viewer');
    viewer.id = 'qaViewer';
    viewer.hidden = true;
    viewer.setAttribute('role', 'dialog');
    viewer.setAttribute('aria-modal', 'true');
    viewer.setAttribute('aria-label', '查看图片');

    var scroll = h('div', 'qa-viewer__scroll');
    scroll.id = 'qaViewerScroll';
    var img = document.createElement('img');
    img.id = 'qaViewerImg';
    img.alt = '提问图片';
    img.draggable = false;
    scroll.appendChild(img);

    var bar = h('div', 'qa-viewer__bar');
    var count = h('span', 'qa-viewer__count');
    count.id = 'qaViewerCount';
    bar.appendChild(count);
    bar.appendChild(h('span', 'qa-viewer__hint', '点击图片放大 · 放大后可拖动查看 · Esc 关闭'));

    var prev = h('button', 'qa-viewer__nav qa-viewer__nav--prev', '‹');
    prev.type = 'button';
    prev.setAttribute('aria-label', '上一张');
    prev.id = 'qaViewerPrev';
    var next = h('button', 'qa-viewer__nav qa-viewer__nav--next', '›');
    next.type = 'button';
    next.setAttribute('aria-label', '下一张');
    next.id = 'qaViewerNext';
    var close = h('button', 'qa-viewer__close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭');
    close.id = 'qaViewerClose';

    viewer.appendChild(scroll);
    viewer.appendChild(bar);
    viewer.appendChild(prev);
    viewer.appendChild(next);
    viewer.appendChild(close);
    document.body.appendChild(viewer);

    img.addEventListener('click', function (e) {
      e.stopPropagation();
      setZoom(!vZoom);
    });
    scroll.addEventListener('click', function (e) {
      if (e.target === scroll) closeViewer();
    });
    prev.addEventListener('click', function (e) { e.stopPropagation(); stepViewer(-1); });
    next.addEventListener('click', function (e) { e.stopPropagation(); stepViewer(1); });
    close.addEventListener('click', function (e) { e.stopPropagation(); closeViewer(); });
    viewer.addEventListener('click', function (e) {
      if (e.target === viewer) closeViewer();
    });

    // 手机上左右滑切图（放大状态下交给原生滚动）
    var sx = 0;
    scroll.addEventListener('touchstart', function (e) {
      if (e.touches && e.touches.length === 1) sx = e.touches[0].clientX;
    }, { passive: true });
    scroll.addEventListener('touchend', function (e) {
      if (!sx || vZoom || !e.changedTouches || !e.changedTouches.length) { sx = 0; return; }
      var dx = e.changedTouches[0].clientX - sx;
      sx = 0;
      if (Math.abs(dx) > 46) stepViewer(dx > 0 ? -1 : 1);
    }, { passive: true });
  }

  function renderViewer() {
    if (!viewer) return;
    var img = viewer.querySelector('#qaViewerImg');
    var prev = viewer.querySelector('#qaViewerPrev');
    var next = viewer.querySelector('#qaViewerNext');
    var count = viewer.querySelector('#qaViewerCount');
    img.src = vImages[vIndex] || '';
    var many = vImages.length > 1;
    count.hidden = !many;
    count.textContent = many ? (vIndex + 1) + ' / ' + vImages.length : '';
    prev.hidden = !many;
    next.hidden = !many;
    prev.disabled = vIndex <= 0;
    next.disabled = vIndex >= vImages.length - 1;
    viewer.classList.toggle('is-zoomed', vZoom);
    viewer.classList.toggle('is-single', !many);
  }

  function setZoom(on) {
    if (!viewer || viewer.hidden) return;
    vZoom = !!on;
    viewer.classList.toggle('is-zoomed', vZoom);
    var scroll = viewer.querySelector('#qaViewerScroll');
    if (!scroll) return;
    if (!vZoom) {
      scroll.scrollLeft = 0;
      scroll.scrollTop = 0;
      return;
    }
    // 放大后把视口放在图片中央，方便从中间看起
    window.requestAnimationFrame(function () {
      var img = viewer.querySelector('#qaViewerImg');
      if (!img) return;
      scroll.scrollLeft = Math.max(0, Math.round((img.offsetWidth - scroll.clientWidth) / 2));
      scroll.scrollTop = Math.max(0, Math.round((img.offsetHeight - scroll.clientHeight) / 2));
    });
  }

  function openViewer(images, start) {
    if (!images || !images.length) return;
    ensureViewer();
    vImages = images.slice();
    vIndex = Math.min(Math.max(Number(start) | 0, 0), vImages.length - 1);
    vZoom = false;
    vLastFocus = document.activeElement;
    renderViewer();
    viewer.hidden = false;
    document.documentElement.classList.add('qa-viewer-open');
    var scroll = viewer.querySelector('#qaViewerScroll');
    if (scroll) { scroll.scrollLeft = 0; scroll.scrollTop = 0; }
    var close = viewer.querySelector('#qaViewerClose');
    if (close) close.focus();
  }

  function stepViewer(delta) {
    if (!viewer || viewer.hidden) return;
    var i = vIndex + delta;
    if (i < 0 || i >= vImages.length) return;
    vIndex = i;
    vZoom = false;
    renderViewer();
    var scroll = viewer.querySelector('#qaViewerScroll');
    if (scroll) { scroll.scrollLeft = 0; scroll.scrollTop = 0; }
  }

  function closeViewer() {
    if (!viewer || viewer.hidden) return;
    viewer.hidden = true;
    vZoom = false;
    viewer.classList.remove('is-zoomed');
    document.documentElement.classList.remove('qa-viewer-open');
    if (vLastFocus && vLastFocus.focus) {
      try { vLastFocus.focus(); } catch (e) {}
    }
  }

  document.addEventListener('keydown', function (e) {
    if (!viewer || viewer.hidden) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      closeViewer();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      stepViewer(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      stepViewer(1);
    }
  });

  /**
   * 把一组图片做成可点击放大的缩略图网格（提问 / 回复 / 详情页共用）。
   * images 是 data URL 数组；点击任意一张打开查看器，并可左右切换整组。
   */
  function imageGrid(images, opts) {
    opts = opts || {};
    var srcs = (images || []).filter(Boolean);
    var wrap = h('div', 'qa-images' + (opts.compact ? ' qa-images--compact' : ''));
    srcs.forEach(function (src, i) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qa-image';
      btn.setAttribute('aria-label', '查看图片 ' + (i + 1) + (srcs.length > 1 ? '（共 ' + srcs.length + ' 张）' : ''));
      var img = document.createElement('img');
      img.src = src;
      img.alt = '图片 ' + (i + 1);
      img.loading = 'lazy';
      img.decoding = 'async';
      btn.appendChild(img);
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openViewer(srcs, i);
      });
      wrap.appendChild(btn);
    });
    return wrap;
  }

  // ---------------------------------------------------------------- 图文混排输入组件

  /** 顶部悬浮的保存提示（自动保存 / Ctrl+S 都会调用）。 */
  var saveTipEl = null;
  var saveTipTimer = 0;

  function showSaveTip(text) {
    if (!document.body) return;
    if (!saveTipEl || !document.body.contains(saveTipEl)) {
      saveTipEl = h('div', 'qa-save-tip');
      saveTipEl.setAttribute('role', 'status');
      saveTipEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(saveTipEl);
    }
    saveTipEl.textContent = text || '已保存';
    saveTipEl.classList.remove('is-on');
    void saveTipEl.offsetWidth;
    saveTipEl.classList.add('is-on');
    if (saveTipTimer) clearTimeout(saveTipTimer);
    saveTipTimer = window.setTimeout(function () {
      saveTipEl.classList.remove('is-on');
    }, 2200);
  }

  var ICON_FULL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>';
  var ICON_FULL_EXIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/></svg>';
  var ICON_PICK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.3"/><path d="m4 17 5-5 4 4 2-2 5 5"/></svg>';

  // ---------------------------------------------------------------- $ / # / @ 自动提示

  var TAG_SUGGEST_LIMIT = 24;
  var tagSuggestUi = null;
  var tagSuggestState = {
    open: false,
    ta: null,
    start: 0,
    end: 0,
    kind: '',
    query: '',
    active: 0,
    seq: 0,
    all: null,
    visible: [],
    loading: false,
    error: false
  };
  var tagSuggestHotPromise = null;
  var tagSuggestStockPromise = null;
  var tagSuggestTopicPromise = null;
  var tagSuggestUserPromise = null;

  function loadTagSuggestHot() {
    if (!tagSuggestHotPromise) {
      var p = C.api('qaHot').then(function (j) {
        return {
          stocks: Array.isArray(j && j.stocks) ? j.stocks : [],
          topics: Array.isArray(j && j.topics) ? j.topics : []
        };
      });
      tagSuggestHotPromise = p.catch(function (e) {
        tagSuggestHotPromise = null;
        throw e;
      });
    }
    return tagSuggestHotPromise;
  }

  /** $ 股票候选：站点自带的全部 A 股名称 / 代码 / 拼音首字母；空输入时把社区热门股票排前面。 */
  function loadTagSuggestStocks() {
    if (!tagSuggestStockPromise) {
      var url = (C.CFG.rel || '') + 'assets/data/stock-initials.json';
      var p = Promise.all([
        fetch(url, { cache: 'force-cache' }).then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return res.json();
        }),
        loadTagSuggestHot().catch(function () { return { stocks: [], topics: [] }; })
      ]).then(function (result) {
        var raw = (result[0] && result[0].stocks) || [];
        var hot = (result[1] && result[1].stocks) || [];
        var hotRank = {};
        for (var i = 0; i < hot.length; i += 1) {
          var hotName = String((hot[i] && hot[i].name) || '').replace(/\s+/g, '');
          if (hotName && hotRank[hotName] === undefined) hotRank[hotName] = i;
        }
        var out = [];
        for (var k = 0; k < raw.length; k += 1) {
          var row = raw[k];
          if (!row || row.length < 2) continue;
          var name = String(row[1] || '').replace(/\s+/g, '');
          if (!name) continue;
          out.push({
            label: name,
            insert: '$' + name,
            sub: String(row[0] || ''),
            code: String(row[0] || ''),
            initials: String(row[2] || '').toLowerCase(),
            key: name.toLowerCase(),
            hot: hotRank[name] === undefined ? 99999 : hotRank[name]
          });
        }
        return out;
      });
      tagSuggestStockPromise = p.catch(function (e) {
        tagSuggestStockPromise = null;
        throw e;
      });
    }
    return tagSuggestStockPromise;
  }

  /** # 话题候选：qaHot 返回的社区此前出现过的全部话题（按热度排好）。 */
  function loadTagSuggestTopics() {
    if (!tagSuggestTopicPromise) {
      var p = loadTagSuggestHot().then(function (data) {
        return (data.topics || []).map(function (t) {
          var name = String((t && t.name) || '').trim();
          return {
            label: name,
            insert: '#' + name,
            sub: (Number(t && t.posts) || 0) + ' 篇',
            key: name.toLowerCase()
          };
        }).filter(function (it) { return !!it.label; });
      });
      tagSuggestTopicPromise = p.catch(function (e) {
        tagSuggestTopicPromise = null;
        throw e;
      });
    }
    return tagSuggestTopicPromise;
  }

  /** @ 成员候选：只取仍可进入社区且未停用的账号。 */
  function loadTagSuggestUsers() {
    if (!tagSuggestUserPromise) {
      var p = C.api('qaMentionUsers').then(function (j) {
        var users = Array.isArray(j && j.users) ? j.users : [];
        return users.map(function (u) {
          var name = String((u && u.name) || (u && u.username) || '').trim();
          var username = String((u && u.username) || '').trim();
          var role = String((u && u.role) || 'student');
          return {
            label: name,
            insert: '@' + name,
            sub: role === 'teacher' ? '老师' : (role === 'coach' ? '教练' : '学员'),
            role: role,
            key: (name + ' ' + username).toLowerCase(),
            nameKey: name.toLowerCase(),
            usernameKey: username.toLowerCase()
          };
        }).filter(function (it) { return !!it.label; });
      });
      tagSuggestUserPromise = p.catch(function (e) {
        tagSuggestUserPromise = null;
        throw e;
      });
    }
    return tagSuggestUserPromise;
  }

  function loadTagSuggestData(kind) {
    if (kind === '$') return loadTagSuggestStocks();
    if (kind === '#') return loadTagSuggestTopics();
    return loadTagSuggestUsers();
  }

  function filterTagSuggestions(kind, all, rawQuery) {
    var q = String(rawQuery || '').trim().toLowerCase();
    if (!Array.isArray(all)) return [];
    if (kind === '$') {
      if (!q) {
        return all.slice().sort(function (a, b) {
          return (a.hot - b.hot) || a.code.localeCompare(b.code);
        }).slice(0, TAG_SUGGEST_LIMIT);
      }
      var qs = q.replace(/\s+/g, '');
      var scored = [];
      all.forEach(function (it) {
        var score = 99;
        if (it.key === qs) score = 0;
        else if (it.key.indexOf(qs) === 0) score = 1;
        else if (it.initials.indexOf(qs) === 0) score = 2;
        else if (it.code.indexOf(qs) === 0) score = 3;
        else if (it.key.indexOf(qs) > 0) score = 4;
        else if (it.initials.indexOf(qs) > 0) score = 5;
        else if (it.code.indexOf(qs) >= 0) score = 6;
        if (score < 99) scored.push({ it: it, score: score });
      });
      scored.sort(function (a, b) {
        return (a.score - b.score) || (a.it.hot - b.it.hot) || a.it.code.localeCompare(b.it.code);
      });
      return scored.slice(0, TAG_SUGGEST_LIMIT).map(function (x) { return x.it; });
    }
    if (kind === '#') {
      if (!q) return all.slice(0, TAG_SUGGEST_LIMIT);
      var starts = [];
      var contains = [];
      all.forEach(function (it) {
        if (it.key === q || it.key.indexOf(q) === 0) starts.push(it);
        else if (it.key.indexOf(q) > 0) contains.push(it);
      });
      return starts.concat(contains).slice(0, TAG_SUGGEST_LIMIT);
    }
    if (!q) return all.slice(0, TAG_SUGGEST_LIMIT);
    var prefix = [];
    var rest = [];
    all.forEach(function (it) {
      if (it.nameKey.indexOf(q) === 0 || it.usernameKey.indexOf(q) === 0) prefix.push(it);
      else if (it.key.indexOf(q) >= 0) rest.push(it);
    });
    return prefix.concat(rest).slice(0, TAG_SUGGEST_LIMIT);
  }

  function tagSuggestPlaceholder(kind) {
    if (kind === '$') return '输入股票名称 / 代码 / 拼音…';
    if (kind === '#') return '输入关键词搜索之前的话题…';
    return '输入姓名搜索成员…';
  }

  function ensureTagSuggestUi() {
    if (tagSuggestUi) return tagSuggestUi;
    var root = h('div', 'qa-suggest');
    root.id = 'qaSuggest';
    root.hidden = true;
    root.setAttribute('aria-label', '输入提示');
    var searchWrap = h('div', 'qa-suggest__search');
    var kindEl = h('span', 'qa-suggest__kind', '$');
    kindEl.setAttribute('aria-hidden', 'true');
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'qa-suggest__input';
    input.id = 'qaSuggestInput';
    input.autocomplete = 'off';
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', 'qaSuggestList');
    input.setAttribute('aria-expanded', 'true');
    input.setAttribute('aria-label', '输入以搜索');
    var list = h('div', 'qa-suggest__list');
    list.id = 'qaSuggestList';
    list.setAttribute('role', 'listbox');
    var empty = h('div', 'qa-suggest__empty');
    empty.hidden = true;
    var hint = h('div', 'qa-suggest__hint', '↑↓ 选择 · Enter 确认 · Esc 关闭');
    searchWrap.appendChild(kindEl);
    searchWrap.appendChild(input);
    root.appendChild(searchWrap);
    root.appendChild(list);
    root.appendChild(empty);
    root.appendChild(hint);
    document.body.appendChild(root);
    tagSuggestUi = { root: root, kind: kindEl, input: input, list: list, empty: empty };

    input.addEventListener('input', function () {
      if (!tagSuggestState.open) return;
      tagSuggestState.query = String(input.value || '');
      tagSuggestState.active = 0;
      renderTagSuggest();
    });
    input.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!tagSuggestState.visible.length) return;
        e.preventDefault();
        var n = tagSuggestState.visible.length;
        var next = tagSuggestState.active + (e.key === 'ArrowDown' ? 1 : -1);
        if (next < 0) next = n - 1;
        if (next >= n) next = 0;
        setTagSuggestActive(next);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (!tagSuggestState.visible.length) return;
        e.preventDefault();
        chooseTagSuggest(tagSuggestState.active);
        return;
      }
      if (e.key === 'Escape' || e.key === 'Esc') {
        e.preventDefault();
        e.stopPropagation();
        closeTagSuggest(true);
      }
    });
    list.addEventListener('mousedown', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.qa-suggest__item') : null;
      if (btn) e.preventDefault();
    });
    list.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.qa-suggest__item') : null;
      if (!btn) return;
      e.preventDefault();
      chooseTagSuggest(Number(btn.getAttribute('data-index')));
    });
    list.addEventListener('mouseover', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.qa-suggest__item') : null;
      if (!btn) return;
      var idx = Number(btn.getAttribute('data-index'));
      if (!isNaN(idx) && idx !== tagSuggestState.active) setTagSuggestActive(idx);
    });
    root.addEventListener('focusout', function () {
      var openedFor = tagSuggestState.seq;
      window.setTimeout(function () {
        if (!tagSuggestState.open) return;
        if (tagSuggestState.seq !== openedFor) return;
        if (document.activeElement === input) return;
        if (root.contains(document.activeElement)) return;
        closeTagSuggest(false);
      }, 0);
    });
    document.addEventListener('click', function (e) {
      if (!tagSuggestState.open) return;
      if (root.contains(e.target)) return;
      closeTagSuggest(false);
    });
    window.addEventListener('resize', function () { if (tagSuggestState.open) positionTagSuggest(); });
    window.addEventListener('scroll', function () { if (tagSuggestState.open) positionTagSuggest(); }, true);
    return tagSuggestUi;
  }

  function setTagSuggestActive(index) {
    var ui = tagSuggestUi;
    if (!ui) return;
    var buttons = ui.list.querySelectorAll('.qa-suggest__item');
    if (!buttons.length) return;
    if (index < 0) index = 0;
    if (index >= buttons.length) index = buttons.length - 1;
    tagSuggestState.active = index;
    Array.prototype.forEach.call(buttons, function (btn, i) {
      var on = i === index;
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    var active = buttons[index];
    if (active && active.scrollIntoView) {
      try { active.scrollIntoView({ block: 'nearest' }); } catch (e) {}
    }
  }

  function renderTagSuggest() {
    var ui = tagSuggestUi;
    if (!ui || !tagSuggestState.open) return;
    var state = tagSuggestState;
    var items = state.loading || state.error ? [] : filterTagSuggestions(state.kind, state.all, state.query);
    state.visible = items;
    if (state.active >= items.length) state.active = 0;
    ui.list.innerHTML = '';
    items.forEach(function (item, index) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'qa-suggest__item' + (index === state.active ? ' is-active' : '');
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', index === state.active ? 'true' : 'false');
      btn.setAttribute('data-index', String(index));
      btn.appendChild(h('span', 'qa-suggest__label', item.insert || item.label || ''));
      if (item.sub) btn.appendChild(h('span', 'qa-suggest__sub', item.sub));
      ui.list.appendChild(btn);
    });
    ui.empty.hidden = true;
    ui.empty.textContent = '';
    if (state.loading) {
      ui.empty.hidden = false;
      ui.empty.textContent = '正在加载…';
    } else if (state.error) {
      ui.empty.hidden = false;
      ui.empty.textContent = '加载失败，请稍后重试';
    } else if (!items.length) {
      ui.empty.hidden = false;
      ui.empty.textContent = state.kind === '$'
        ? '没有找到匹配的股票'
        : (state.kind === '#' ? '没有匹配的话题' : '没有匹配的成员');
    }
    positionTagSuggest();
  }

  function positionTagSuggest() {
    var ui = tagSuggestUi;
    if (!ui || ui.root.hidden) return;
    var ta = tagSuggestState.ta;
    if (!ta || !document.body.contains(ta)) {
      closeTagSuggest(false);
      return;
    }
    var rect = ta.getBoundingClientRect();
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!vw || !vh) return;
    var width = Math.min(Math.max(rect.width, 280), Math.min(vw - 16, 440));
    ui.root.style.width = Math.round(width) + 'px';
    var left = Math.min(Math.max(8, rect.left), Math.max(8, vw - width - 8));
    ui.root.style.left = Math.round(left) + 'px';
    var height = ui.root.offsetHeight || 0;
    var top = rect.bottom + 6;
    if (top + height > vh - 8) {
      var above = rect.top - 6 - height;
      if (above >= 8) top = above;
      else top = Math.max(8, vh - height - 8);
    }
    ui.root.style.top = Math.round(top) + 'px';
  }

  function closeTagSuggest(restoreFocus) {
    var state = tagSuggestState;
    if (!state.open) return;
    var ta = state.ta;
    var caret = state.end;
    state.open = false;
    state.seq += 1;
    state.ta = null;
    state.all = null;
    state.visible = [];
    state.loading = false;
    state.error = false;
    if (tagSuggestUi) tagSuggestUi.root.hidden = true;
    if (restoreFocus && ta && document.body.contains(ta)) {
      try {
        ta.focus();
        ta.setSelectionRange(caret, caret);
      } catch (e) {}
    }
  }

  function chooseTagSuggest(index) {
    var state = tagSuggestState;
    if (!state.open) return;
    var item = state.visible[index];
    if (!item) return;
    var ta = state.ta;
    var start = state.start;
    var end = state.end;
    if (!ta || !document.body.contains(ta)) {
      closeTagSuggest(false);
      return;
    }
    var value = String(ta.value || '');
    var insert = String(item.insert || item.label || '');
    if (!insert) return;
    var after = value.slice(end);
    if (!/^[\s，。！？,.!?;:：；、）)\]】]/.test(after)) insert += ' ';
    var next = value.slice(0, start) + insert + after;
    closeTagSuggest(false);
    try {
      ta.focus();
      ta.value = next;
      var pos = start + insert.length;
      ta.setSelectionRange(pos, pos);
    } catch (e) {}
    try {
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    } catch (e) {
      try {
        var ev = document.createEvent('Event');
        ev.initEvent('input', true, true);
        ta.dispatchEvent(ev);
      } catch (e2) {}
    }
  }

  function openTagSuggest(ta, kind, start, end) {
    var ui = ensureTagSuggestUi();
    var host = document.body;
    try {
      var dialog = ta.closest ? ta.closest('dialog') : null;
      if (dialog && dialog.open) host = dialog;
    } catch (e) {}
    if (ui.root.parentNode !== host) host.appendChild(ui.root);
    var state = tagSuggestState;
    state.open = true;
    state.ta = ta;
    state.start = start;
    state.end = end;
    state.kind = kind;
    state.query = '';
    state.active = 0;
    state.all = null;
    state.visible = [];
    state.loading = true;
    state.error = false;
    var seq = ++state.seq;
    ui.kind.textContent = kind;
    ui.input.value = '';
    ui.input.placeholder = tagSuggestPlaceholder(kind);
    ui.root.hidden = false;
    renderTagSuggest();
    window.setTimeout(function () {
      if (!state.open || state.seq !== seq) return;
      try { ui.input.focus(); } catch (e) {}
    }, 0);
    loadTagSuggestData(kind).then(function (items) {
      if (!state.open || state.seq !== seq) return;
      state.loading = false;
      state.all = items || [];
      renderTagSuggest();
    }).catch(function () {
      if (!state.open || state.seq !== seq) return;
      state.loading = false;
      state.error = true;
      renderTagSuggest();
    });
  }

  /** 给任意 textarea 接上 $ / # / @ 自动提示：输入触发符后弹出带搜索框的候选列表。 */
  function attachTagSuggest(ta) {
    if (!ta || ta.__qaTagSuggestBound) return;
    ta.__qaTagSuggestBound = true;
    ta.addEventListener('input', function (e) {
      if (e && e.isComposing) return;
      var pos = ta.selectionStart;
      if (pos == null) return;
      var ch = String(ta.value || '').charAt(pos - 1);
      if (ch !== '$' && ch !== '#' && ch !== '@' && ch !== '＠') return;
      openTagSuggest(ta, ch === '＠' ? '@' : ch, pos - 1, pos);
    });
  }

  /**
   * 图文混排输入：文字块（textarea）和图片块按插入顺序排成一条流。
   * 粘贴 / 添加 / 拖入图片 → 插入当前光标位置，下方自动出现新的文字块，光标落在新块开头；
   * 之后继续输入就是在图片下面接着写。提交时按顺序返回 blocks（text / image）。
   * opts: placeholder, ariaLabel, submitLabel, busyLabel, onSubmit(blocks) → Promise
   * 返回 { el, editor, blocks(), clear(), focus(), setDisabled(v), setPlaceholder(s) }
   */
  function createComposer(opts) {
    opts = opts || {};
    var seq = 0;
    var blocks = [{ id: 'blk' + (++seq), type: 'text', text: '' }];
    var busy = false;
    var busyAction = '';
    var activeId = blocks[0].id;
    var placeholderText = opts.placeholder || '';
    var draftKey = opts.draftKey || '';
    var draftTimer = 0;
    var lastDraftSaveAt = 0;
    var AUTO_DRAFT_IDLE = 3000;
    var AUTO_DRAFT_MIN_GAP = 15000;
    var history = [];
    var historyIndex = -1;
    var HISTORY_LIMIT = 80;
    var fullscreen = false;

    var el = h('div', 'qa-composer');
    var editor = h('div', 'qa-composer__editor');
    el.appendChild(editor);

    var tools = h('div', 'qa-composer__tools');
    var file = document.createElement('input');
    file.type = 'file';
    file.accept = 'image/*';
    file.multiple = true;
    file.hidden = true;
    file.setAttribute('aria-label', '添加图片');
    var pick = h('button', 'qa-composer__pick');
    pick.type = 'button';
    pick.setAttribute('aria-label', '添加图片');
    pick.title = '添加图片（最多 3 张，自动压缩）';
    pick.innerHTML = ICON_PICK;
    var hint = h('span', 'qa-composer__hint', '可直接粘贴截图 · 最多 3 张');
    var full = document.createElement('button');
    full.type = 'button';
    full.className = 'qa-composer__full';
    full.setAttribute('aria-label', '全屏输入');
    full.setAttribute('aria-pressed', 'false');
    full.title = '全屏输入';
    full.innerHTML = ICON_FULL;
    var submitClass = opts.submitClass || 'acc-btn--primary';
    var submit = h('button', 'acc-btn ' + submitClass + ' qa-composer__submit', opts.submitLabel || '发布');
    submit.type = 'button';
    var altLabel = String(opts.altSubmitLabel || '');
    var altSubmit = null;
    if (altLabel && typeof opts.onAltSubmit === 'function') {
      altSubmit = h('button', 'acc-btn ' + (opts.altSubmitClass || 'acc-btn--primary') + ' qa-composer__ask', altLabel);
      altSubmit.type = 'button';
    }
    tools.appendChild(file);
    tools.appendChild(pick);
    tools.appendChild(hint);
    tools.appendChild(full);
    tools.appendChild(submit);
    if (altSubmit) tools.appendChild(altSubmit);
    el.appendChild(tools);

    function textBlockById(id) {
      for (var i = 0; i < blocks.length; i += 1) {
        if (blocks[i].id === id) return blocks[i];
      }
      return null;
    }

    function lastTextBlock() {
      for (var i = blocks.length - 1; i >= 0; i -= 1) {
        if (blocks[i].type === 'text') return blocks[i];
      }
      return null;
    }

    function countImages() {
      var n = 0;
      blocks.forEach(function (b) { if (b.type === 'image') n += 1; });
      return n;
    }

    function totalImageChars() {
      var n = 0;
      blocks.forEach(function (b) { if (b.type === 'image') n += String(b.src || '').length; });
      return n;
    }

    function allImageSrcs() {
      return blocks.filter(function (b) { return b.type === 'image' && b.src; })
        .map(function (b) { return b.src; });
    }

    function collectBlocks() {
      var out = [];
      blocks.forEach(function (b) {
        if (b.type === 'image' && b.src) {
          out.push({ type: 'image', src: b.src });
        } else if (b.type === 'text') {
          var text = String(b.text || '').replace(/\r\n?/g, '\n').trim();
          if (text) out.push({ type: 'text', text: text });
        }
      });
      return out;
    }

    function autoGrow(ta) {
      if (!ta) return;
      ta.style.height = 'auto';
      ta.style.height = Math.max(30, ta.scrollHeight) + 'px';
    }

    function autoGrowAll() {
      Array.prototype.forEach.call(editor.querySelectorAll('.qa-composer__seg'), autoGrow);
    }

    function applyPlaceholders() {
      var tas = editor.querySelectorAll('.qa-composer__seg');
      Array.prototype.forEach.call(tas, function (ta) {
        var b = textBlockById(ta.getAttribute('data-id'));
        ta.placeholder = (b && b === blocks[0]) ? placeholderText : '继续写…';
      });
    }

    function updateTools() {
      var n = countImages();
      pick.disabled = busy || n >= MAX_IMAGES;
      hint.textContent = n
        ? '已添加 ' + n + '/3 张 · 点击图片可放大'
        : '可直接粘贴截图 · 最多 3 张';
      submit.disabled = busy;
      submit.textContent = busy && busyAction !== 'alt'
        ? (opts.busyLabel || '发布中…')
        : (opts.submitLabel || '发布');
      if (altSubmit) {
        altSubmit.disabled = busy;
        altSubmit.textContent = busy && busyAction === 'alt'
          ? (opts.altBusyLabel || (altLabel + '中…'))
          : altLabel;
      }
      Array.prototype.forEach.call(editor.querySelectorAll('.qa-composer__seg'), function (ta) {
        ta.disabled = busy;
      });
    }

    function snapshotDraftBlocks() {
      return blocks.map(function (b) {
        return b.type === 'image'
          ? { type: 'image', src: b.src }
          : { type: 'text', text: String(b.text || '') };
      });
    }

    function saveDraft(manual, silent) {
      if (!draftKey) return false;
      if (draftTimer) { clearTimeout(draftTimer); draftTimer = 0; }
      if (!collectBlocks().length) {
        try { window.localStorage.removeItem(draftKey); } catch (e) {}
        lastDraftSaveAt = Date.now();
        if (manual && !silent) showSaveTip('还没有内容');
        return false;
      }
      var ok = false;
      try {
        window.localStorage.setItem(draftKey, JSON.stringify({
          v: 1,
          blocks: snapshotDraftBlocks(),
          savedAt: Date.now()
        }));
        ok = true;
      } catch (e) {}
      if (ok) lastDraftSaveAt = Date.now();
      if (!silent) showSaveTip(ok ? '已保存' : '保存失败');
      return ok;
    }

    function scheduleDraft() {
      if (!draftKey) return;
      // 连续输入时不重置定时器、也不再每次按键都保存：
      // 首次约 3 秒后保存；之后两次自动保存至少间隔 8 秒。
      if (draftTimer) return;
      var wait = AUTO_DRAFT_IDLE;
      if (lastDraftSaveAt) {
        wait = Math.max(AUTO_DRAFT_IDLE, AUTO_DRAFT_MIN_GAP - (Date.now() - lastDraftSaveAt));
      }
      draftTimer = window.setTimeout(function () {
        draftTimer = 0;
        saveDraft(false);
      }, wait);
    }

    function dropDraft() {
      if (!draftKey) return;
      if (draftTimer) { clearTimeout(draftTimer); draftTimer = 0; }
      try { window.localStorage.removeItem(draftKey); } catch (e) {}
    }

    function restoreDraft() {
      if (!draftKey) return false;
      var raw = C.readLS(draftKey);
      if (!raw) return false;
      var data = null;
      try { data = JSON.parse(raw); } catch (e) { return false; }
      if (!data || !Array.isArray(data.blocks)) return false;
      var restored = [];
      var imageCount = 0;
      var imageChars = 0;
      data.blocks.forEach(function (b) {
        if (!b || restored.length >= 120) return;
        if (b.type === 'image') {
          if (typeof b.src !== 'string' || b.src.indexOf('data:image/') !== 0) return;
          if (imageCount >= MAX_IMAGES) return;
          if (imageChars + b.src.length > MAX_TOTAL_CHARS) return;
          imageCount += 1;
          imageChars += b.src.length;
          restored.push({ id: 'blk' + (++seq), type: 'image', src: b.src });
        } else if (b.type === 'text') {
          restored.push({ id: 'blk' + (++seq), type: 'text', text: String(b.text || '') });
        }
      });
      var meaningful = restored.some(function (b) {
        return b.type === 'image' || String(b.text || '').trim().length > 0;
      });
      if (!meaningful) return false;
      if (!restored.some(function (b) { return b.type === 'text'; })) {
        restored.push({ id: 'blk' + (++seq), type: 'text', text: '' });
      }
      blocks = restored;
      lastDraftSaveAt = Date.now();
      activeId = '';
      for (var i = 0; i < blocks.length; i += 1) {
        if (blocks[i].type === 'text') { activeId = blocks[i].id; break; }
      }
      return true;
    }

    function setFullscreen(on) {
      on = !!on;
      if (fullscreen === on) return;
      fullscreen = on;
      el.classList.toggle('is-fullscreen', on);
      document.documentElement.classList.toggle('qa-composer-fullscreen-open', on);
      document.body.classList.toggle('qa-composer-fullscreen-open', on);
      full.innerHTML = on ? ICON_FULL_EXIT : ICON_FULL;
      full.setAttribute('aria-label', on ? '退出全屏' : '全屏输入');
      full.setAttribute('aria-pressed', on ? 'true' : 'false');
      full.title = on ? '退出全屏' : '全屏输入';
      window.setTimeout(function () { focus(); }, 0);
    }

    function captureHistory() {
      var ae = document.activeElement;
      var caret;
      if (ae && ae.classList && ae.classList.contains('qa-composer__seg') && editor.contains(ae)) {
        caret = { blockId: ae.getAttribute('data-id'), start: ae.selectionStart, end: ae.selectionEnd };
      } else {
        var activeBlock = textBlockById(activeId);
        var activeLen = activeBlock ? String(activeBlock.text || '').length : 0;
        caret = { blockId: activeId, start: activeLen, end: activeLen };
      }
      return {
        blocks: blocks.map(function (b) {
          return b.type === 'image'
            ? { id: b.id, type: 'image', src: b.src }
            : { id: b.id, type: 'text', text: String(b.text || '') };
        }),
        activeId: activeId,
        caret: caret
      };
    }

    function resetHistory() {
      history = [captureHistory()];
      historyIndex = 0;
    }

    // 文字输入（每次 input）、图片插入 / 移除都会形成一步撤销记录。
    function pushHistory() {
      if (historyIndex < 0) { resetHistory(); return; }
      var snap = captureHistory();
      if (historyIndex < history.length - 1) history = history.slice(0, historyIndex + 1);
      history.push(snap);
      if (history.length > HISTORY_LIMIT) history.shift();
      historyIndex = history.length - 1;
    }

    function applyHistory(snap) {
      blocks = snap.blocks.map(function (b) {
        return b.type === 'image'
          ? { id: b.id, type: 'image', src: b.src }
          : { id: b.id, type: 'text', text: String(b.text || '') };
      });
      var caret = snap.caret || {};
      activeId = snap.activeId || caret.blockId || '';
      if (!textBlockById(activeId)) {
        for (var i = 0; i < blocks.length; i += 1) {
          if (blocks[i].type === 'text') { activeId = blocks[i].id; break; }
        }
      }
      if (caret.blockId !== activeId) {
        var activeBlock = textBlockById(activeId);
        var activeLen = activeBlock ? String(activeBlock.text || '').length : 0;
        caret = { start: activeLen, end: activeLen };
      }
      var start = Math.max(0, Number(caret.start) || 0);
      renderEditor(activeId, start);
      var ae = document.activeElement;
      if (ae && ae.classList && ae.classList.contains('qa-composer__seg') && editor.contains(ae)) {
        var end = Math.max(start, Number(caret.end) || start);
        try { ae.setSelectionRange(Math.min(start, ae.value.length), Math.min(end, ae.value.length)); } catch (e) {}
      }
      updateTools();
      scheduleDraft();
    }

    function undo() {
      if (historyIndex <= 0) return;
      historyIndex -= 1;
      applyHistory(history[historyIndex]);
    }

    function redo() {
      if (historyIndex < 0 || historyIndex >= history.length - 1) return;
      historyIndex += 1;
      applyHistory(history[historyIndex]);
    }

    function renderEditor(focusId, caret) {
      if (tagSuggestState.open && tagSuggestState.ta && editor.contains(tagSuggestState.ta)) {
        closeTagSuggest(false);
      }
      editor.innerHTML = '';
      var imageIndex = 0;
      blocks.forEach(function (b) {
        if (b.type === 'image') {
          var src = b.src;
          var at = imageIndex;
          imageIndex += 1;
          var fig = h('div', 'qa-editor-img');
          var view = document.createElement('button');
          view.type = 'button';
          view.className = 'qa-editor-img__view';
          view.setAttribute('aria-label', '点击放大查看图片');
          var img = document.createElement('img');
          img.src = src;
          img.alt = '待发布图片';
          img.loading = 'lazy';
          img.decoding = 'async';
          view.appendChild(img);
          view.addEventListener('click', function () { openViewer(allImageSrcs(), at); });
          var del = h('button', 'qa-editor-img__del', '×');
          del.type = 'button';
          del.setAttribute('aria-label', '移除这张图片');
          del.addEventListener('click', function () { removeImage(b.id); });
          fig.appendChild(view);
          fig.appendChild(del);
          editor.appendChild(fig);
          return;
        }
        var ta = document.createElement('textarea');
        ta.className = 'qa-composer__seg';
        ta.rows = 1;
        ta.value = b.text || '';
        ta.setAttribute('data-id', b.id);
        ta.setAttribute('aria-label', opts.ariaLabel || '内容');
        ta.placeholder = b === blocks[0] ? placeholderText : '继续写…';
        ta.addEventListener('input', function () {
          b.text = ta.value;
          activeId = b.id;
          autoGrow(ta);
          scheduleDraft();
          pushHistory();
        });
        ta.addEventListener('focus', function () { activeId = b.id; });
        ta.addEventListener('click', function () { activeId = b.id; });
        ta.addEventListener('keyup', function () { activeId = b.id; });
        ta.addEventListener('keydown', function (e) {
          if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            e.preventDefault();
            submitNow();
          }
        });
        ta.addEventListener('paste', function (e) {
          var cd = e.clipboardData;
          if (!cd) return;
          var files = [];
          if (cd.items) {
            for (var i = 0; i < cd.items.length; i += 1) {
              var it = cd.items[i];
              if (it && it.kind === 'file' && /^image\//i.test(it.type || '')) {
                var f = it.getAsFile && it.getAsFile();
                if (f) files.push(f);
              }
            }
          }
          if (!files.length && cd.files && cd.files.length) {
            files = Array.prototype.slice.call(cd.files).filter(function (f) {
              return /^image\//i.test(f.type || '');
            });
          }
          if (!files.length) return;
          e.preventDefault();
          addFiles(files, { blockId: b.id, start: ta.selectionStart, end: ta.selectionEnd });
        });
        attachTagSuggest(ta);
        editor.appendChild(ta);
        autoGrow(ta);
      });
      applyPlaceholders();
      window.setTimeout(autoGrowAll, 0);
      if (focusId) {
        var target = null;
        Array.prototype.forEach.call(editor.querySelectorAll('.qa-composer__seg'), function (ta) {
          if (ta.getAttribute('data-id') === focusId) target = ta;
        });
        if (target) {
          try {
            target.focus();
            var pos = typeof caret === 'number' ? caret : target.value.length;
            target.setSelectionRange(pos, pos);
          } catch (e) {}
        }
      }
    }

    function currentCaret() {
      var ae = document.activeElement;
      if (ae && ae.classList && ae.classList.contains('qa-composer__seg') && editor.contains(ae)) {
        return { blockId: ae.getAttribute('data-id'), start: ae.selectionStart, end: ae.selectionEnd };
      }
      var last = lastTextBlock();
      if (last) return { blockId: last.id, start: (last.text || '').length, end: (last.text || '').length };
      return { blockId: '', start: 0, end: 0 };
    }

    function insertImage(src, blockId, start, end) {
      var idx = -1;
      for (var i = 0; i < blocks.length; i += 1) {
        if (blocks[i].id === blockId) { idx = i; break; }
      }
      var b = idx >= 0 ? blocks[idx] : lastTextBlock();
      if (!b || b.type !== 'text') return '';
      if (idx < 0) idx = blocks.indexOf(b);
      var value = b.text || '';
      start = Math.max(0, Math.min(Number(start) || 0, value.length));
      end = Math.max(start, Math.min(Number(end) || start, value.length));
      var before = value.slice(0, start);
      var after = value.slice(end);
      var next = blocks.slice(0, idx);
      if (before.length) next.push({ id: 'blk' + (++seq), type: 'text', text: before });
      next.push({ id: 'blk' + (++seq), type: 'image', src: src });
      var afterBlock = { id: 'blk' + (++seq), type: 'text', text: after };
      next.push(afterBlock);
      next = next.concat(blocks.slice(idx + 1));
      blocks = next;
      activeId = afterBlock.id;
      renderEditor(afterBlock.id, 0);
      updateTools();
      scheduleDraft();
      pushHistory();
      return afterBlock.id;
    }

    function removeImage(id) {
      var idx = -1;
      for (var i = 0; i < blocks.length; i += 1) {
        if (blocks[i].id === id) { idx = i; break; }
      }
      if (idx < 0) return;
      blocks.splice(idx, 1);
      // 去掉图片后，把左右相邻的文字块重新接起来。
      var merged = [];
      blocks.forEach(function (b) {
        var last = merged[merged.length - 1];
        if (b.type === 'text' && last && last.type === 'text') {
          last.text = (last.text || '') + '\n' + (b.text || '');
        } else {
          merged.push(b);
        }
      });
      blocks = merged;
      if (!blocks.length) blocks = [{ id: 'blk' + (++seq), type: 'text', text: '' }];
      var firstText = null;
      for (var j = 0; j < blocks.length; j += 1) {
        if (blocks[j].type === 'text') { firstText = blocks[j]; break; }
      }
      if (!firstText) {
        firstText = { id: 'blk' + (++seq), type: 'text', text: '' };
        blocks.push(firstText);
      }
      activeId = firstText.id;
      renderEditor(firstText.id, (firstText.text || '').length);
      updateTools();
      scheduleDraft();
      pushHistory();
    }

    function addFiles(fileList, target) {
      var files = Array.prototype.slice.call(fileList || []).filter(function (f) {
        return /^image\//i.test(f.type || '');
      });
      if (!files.length) return;
      var room = MAX_IMAGES - countImages();
      if (room <= 0) { C.toast('最多 3 张图片'); return; }
      if (files.length > room) C.toast('最多 3 张，只取前 ' + room + ' 张');
      if (!target || !target.blockId) target = currentCaret();

      hint.textContent = '图片处理中…';
      var chain = Promise.resolve();
      files.slice(0, room).forEach(function (f) {
        chain = chain.then(function () {
          return compressImage(f).then(function (src) {
            if (totalImageChars() + src.length > MAX_TOTAL_CHARS) {
              C.toast('图片总大小超了，换小一点的图');
              return;
            }
            var newId = insertImage(src, target.blockId, target.start, target.end);
            if (newId) target = { blockId: newId, start: 0, end: 0 };
          }).catch(function () {
            C.toast('这张图片读不出来，换一张试试');
          });
        });
      });
      chain.then(function () { updateTools(); scheduleDraft(); });
    }

    file.addEventListener('change', function () {
      addFiles(file.files, currentCaret());
      file.value = '';
    });
    pick.addEventListener('click', function () {
      if (!pick.disabled) file.click();
    });

    el.addEventListener('dragover', function (e) {
      var types = e.dataTransfer && e.dataTransfer.types;
      var hasFiles = types && Array.prototype.indexOf.call(types, 'Files') >= 0;
      if (hasFiles) {
        e.preventDefault();
        el.classList.add('is-drag');
      }
    });
    el.addEventListener('dragleave', function () { el.classList.remove('is-drag'); });
    el.addEventListener('drop', function (e) {
      el.classList.remove('is-drag');
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        e.preventDefault();
        addFiles(e.dataTransfer.files, currentCaret());
      }
    });

    function setBusy(v, action) {
      busy = !!v;
      busyAction = busy ? String(action || '') : '';
      updateTools();
    }

    function clear() {
      blocks = [{ id: 'blk' + (++seq), type: 'text', text: '' }];
      activeId = blocks[0].id;
      renderEditor();
      updateTools();
      dropDraft();
      lastDraftSaveAt = 0;
      resetHistory();
      if (fullscreen) setFullscreen(false);
    }

    function focus() {
      if (busy) return;
      var tas = editor.querySelectorAll('.qa-composer__seg');
      if (!tas.length) return;
      var target = tas[0];
      Array.prototype.forEach.call(tas, function (ta) {
        if (ta.getAttribute('data-id') === activeId) target = ta;
      });
      try { target.focus(); } catch (e) {}
    }

    function runSubmit(action) {
      if (busy) return;
      var data = collectBlocks();
      if (!data.length) {
        C.toast('写点内容或加张图片');
        focus();
        return;
      }
      setBusy(true, action);
      Promise.resolve()
        .then(function () {
          return action === 'alt' ? opts.onAltSubmit(data) : opts.onSubmit(data);
        })
        .then(function () { setBusy(false); })
        .catch(function (e) {
          setBusy(false);
          C.toast(C.msgOf(e && e.code));
        });
    }

    function submitNow() { runSubmit('submit'); }
    submit.addEventListener('click', submitNow);
    if (altSubmit) {
      altSubmit.addEventListener('click', function () { runSubmit('alt'); });
    }
    full.addEventListener('click', function () { setFullscreen(!fullscreen); });
    el.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && fullscreen) {
        e.preventDefault();
        setFullscreen(false);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key || '').toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      }
    });
    if (draftKey) {
      document.addEventListener('keydown', function (e) {
        if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
        if (String(e.key || '').toLowerCase() !== 's') return;
        if (!document.body.contains(el) || !el.contains(document.activeElement)) return;
        e.preventDefault();
        saveDraft(true);
      });
      window.addEventListener('beforeunload', function () {
        if (document.body.contains(el) && draftTimer) saveDraft(false, true);
      });
    }
    var hadDraft = restoreDraft();
    renderEditor();
    updateTools();
    resetHistory();
    if (hadDraft) showSaveTip('已恢复草稿');

    return {
      el: el,
      editor: editor,
      blocks: collectBlocks,
      clear: clear,
      focus: focus,
      setDisabled: setBusy,
      setPlaceholder: function (text) {
        placeholderText = text || '';
        applyPlaceholders();
        autoGrowAll();
      }
    };
  }

  // 成功后自动清空，再交给页面（列表页跳详情，详情页刷新回复链）。
  function composer(opts) {
    var raw = opts.onSubmit;
    var rawAlt = opts.onAltSubmit;
    var comp;
    var wrapped = Object.assign({}, opts, {
      onSubmit: function (blocks) {
        return Promise.resolve(raw(blocks)).then(function (res) {
          comp.clear();
          return res;
        });
      }
    });
    if (typeof rawAlt === 'function') {
      wrapped.onAltSubmit = function (blocks) {
        return Promise.resolve(rawAlt(blocks)).then(function (res) {
          comp.clear();
          return res;
        });
      };
    }
    comp = createComposer(wrapped);
    return comp;
  }

  // ---------------------------------------------------------------- 缠学社区：帖子 / 标签 / 回复链

  // $股票：$ 后直到空白 / 标点；#话题：# 后直到空白 / 标点。
  // $股票 / #话题 / @姓名（@姓名 与云函数 mentionTokens 的字符范围一致）。
  // $股票 / #话题 的标记符号前不需要空格；汉字 / 字母 / 数字后面直接跟也能激活。
  var TAG_RE = /(\$[^\s#$，。！？,;:!?（）()@\[\]]+)|(#([^\s#，。！？,;:!?（）()]+))|([@＠]([A-Za-z0-9_\u4e00-\u9fa5]{2,}))/g;

  function tagHref(type, name) {
    var sort = '';
    try {
      var nowSort = new URLSearchParams(window.location.search).get('sort');
      if (nowSort === 'hot' || nowSort === 'latest') sort = '&sort=' + nowSort;
    } catch (e) {}
    return (C.CFG.rel || '') + 'index.html?' +
      (type === 'stock' ? 'stock=' : 'topic=') + encodeURIComponent(name) + sort;
  }

  /** 把正文写进 el：$股票、#话题 变成可点的标签链接，其余保持纯文本（不解析 HTML）。 */
  function appendRichText(el, text) {
    text = String(text == null ? '' : text);
    var last = 0;
    var m;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(text)) !== null) {
      if (m.index > last) el.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) {
        var sname = m[1].slice(1);
        var sa = document.createElement('a');
        sa.className = 'qa-hashtag qa-hashtag--stock';
        sa.href = tagHref('stock', sname);
        sa.textContent = m[1];
        sa.title = '查看 $' + sname + ' 的相关讨论';
        el.appendChild(sa);
      } else if (m[2]) {
        var tname = m[2].slice(1);
        var ta = document.createElement('a');
        ta.className = 'qa-hashtag qa-hashtag--topic';
        ta.href = tagHref('topic', tname);
        ta.textContent = m[2];
        ta.title = '查看 #' + tname + ' 的相关讨论';
        el.appendChild(ta);
      } else if (m[4]) {
        var beforeMention = m.index > 0 ? text.charAt(m.index - 1) : '';
        if (beforeMention && /[A-Za-z0-9_]/.test(beforeMention)) {
          // 邮箱等 a@b 不算 @用户。
          el.appendChild(document.createTextNode(m[4]));
        } else {
          var mentionName = m[5];
          var ma = document.createElement('a');
          ma.className = 'qa-mention';
          ma.href = userHrefByName(mentionName);
          ma.textContent = m[4];
          ma.title = '查看 @' + mentionName + ' 的主页';
          el.appendChild(ma);
        }
      }
      last = TAG_RE.lastIndex;
    }
    if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
    return el;
  }

  /** 把已经渲染好的笔记 HTML 里的文本节点转成可点的 $股票 / #话题 链接（不碰已有链接、脚本和代码）。 */
  function linkifyElementTags(root) {
    if (!root || !document.createTreeWalker) return root;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var nodes = [];
    var node;
    while ((node = walker.nextNode())) nodes.push(node);
    nodes.forEach(function (textNode) {
      var parent = textNode.parentElement;
      if (parent && parent.closest && parent.closest('a,script,style,code,pre')) return;
      var text = textNode.nodeValue || '';
      TAG_RE.lastIndex = 0;
      var hasTag = TAG_RE.test(text);
      TAG_RE.lastIndex = 0;
      if (!hasTag) return;
      var frag = document.createDocumentFragment();
      var last = 0;
      var changed = false;
      var m;
      while ((m = TAG_RE.exec(text)) !== null) {
        var type = '';
        if (m[1]) {
          type = 'stock';
        } else if (m[2]) {
          type = 'topic';
        } else if (m[4]) {
          var beforeMention = m.index > 0 ? text.charAt(m.index - 1) : '';
          if (beforeMention && /[A-Za-z0-9_]/.test(beforeMention)) continue;
          type = 'mention';
        }
        if (!type) continue;
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var name = type === 'mention' ? m[5] : (type === 'stock' ? m[1] : m[2]).slice(1);
        var a = document.createElement('a');
        if (type === 'mention') {
          a.className = 'qa-mention';
          a.href = userHrefByName(name);
          a.textContent = m[4];
          a.title = '查看 @' + name + ' 的主页';
        } else {
          a.className = 'qa-hashtag qa-hashtag--' + type;
          a.href = tagHref(type, name);
          a.textContent = type === 'stock' ? m[1] : m[2];
          a.title = '查看 ' + (type === 'stock' ? '$' : '#') + name + ' 的相关讨论';
        }
        frag.appendChild(a);
        last = TAG_RE.lastIndex;
        changed = true;
      }
      if (!changed) return;
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      if (textNode.parentNode) textNode.parentNode.replaceChild(frag, textNode);
    });
    return root;
  }

  function kindLabel(kind) {
    return kind === 'post' ? '帖子' : '提问';
  }

  /** 正文块：列表里默认折叠 8 行，长内容有「展开全文」；详情页完整显示。 */
  function richBlock(text, detail) {
    text = String(text == null ? '' : text);
    var wrap = h('div', 'qa-rich-wrap');
    var rich = h('div', 'qa-rich');
    appendRichText(rich, text);
    wrap.appendChild(rich);
    if (detail !== true) {
      rich.classList.add('qa-rich--clamp');
      var btn = h('button', 'qa-expand', '展开全文');
      btn.type = 'button';
      btn.hidden = text.length < 260;
      btn.addEventListener('click', function () {
        var expanded = rich.classList.toggle('is-expanded');
        btn.textContent = expanded ? '收起' : '展开全文';
      });
      wrap.appendChild(btn);
    }
    return wrap;
  }

  function replyCountOf(q, replies) {
    return Math.max(Number(q && q.replyCount) || 0, (replies || []).length);
  }

  function likeButton(q) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qa-stat qa-like-btn' + (q.liked === true ? ' is-on' : '');
    btn.setAttribute('data-like-id', q.id || '');
    btn.setAttribute('aria-pressed', q.liked === true ? 'true' : 'false');
    btn.setAttribute('aria-label', q.liked === true ? '取消点赞' : '点赞');
    btn.textContent = (q.liked === true ? '♥ ' : '♡ ') + (Number(q.likeCount) || 0);
    return btn;
  }

  /** 一条内容的图文 blocks；旧数据没有 blocks 时按「正文 → 图片」还原。 */
  function blocksOf(item) {
    if (item && Array.isArray(item.blocks) && item.blocks.length) return item.blocks;
    var out = [];
    if (item && item.content) out.push({ type: 'text', text: String(item.content) });
    ((item && item.images) || []).forEach(function (src) {
      if (src) out.push({ type: 'image', src: src });
    });
    return out;
  }

  function blockImageButton(src, allImages, at) {
    var wrap = h('div', 'qa-block-image-wrap');
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qa-block-image';
    btn.setAttribute('aria-label', '放大查看图片');
    var img = document.createElement('img');
    img.src = src;
    img.alt = '帖子图片';
    img.loading = 'lazy';
    img.decoding = 'async';
    btn.appendChild(img);
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      openViewer(allImages && allImages.length ? allImages : [src], at || 0);
    });
    wrap.appendChild(btn);
    return wrap;
  }

  /** 用户头像（authorAvatar 是 tradeProfiles 里的 data URL）；没有上传过就用姓名首字。 */
  function avatarNode(item, extraClass) {
    var who = C.userMeta(item.authorUid, item.authorName, item.authorRole);
    var link = document.createElement('a');
    link.className = 'qa-avatar-link';
    link.href = item.authorUid
      ? userHrefByUid(item.authorUid)
      : userHrefByName(who.name || item.authorName || '');
    link.title = '查看 ' + who.name + ' 的主页';
    link.setAttribute('aria-label', '查看 ' + who.name + ' 的主页');
    function letterAvatar() {
      var letter = document.createElement('span');
      letter.className = 'qa-avatar qa-avatar--letter' + (extraClass ? ' ' + extraClass : '');
      letter.textContent = avatarLetter(who.name || item.authorName);
      letter.setAttribute('aria-hidden', 'true');
      return letter;
    }
    if (item.authorAvatar) {
      var img = document.createElement('img');
      img.className = 'qa-avatar qa-avatar--img' + (extraClass ? ' ' + extraClass : '');
      img.alt = who.name + ' 的头像';
      img.src = item.authorAvatar;
      img.loading = 'lazy';
      img.decoding = 'async';
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.replaceChild(letterAvatar(), img);
      });
      link.appendChild(img);
    } else {
      link.appendChild(letterAvatar());
    }
    return link;
  }

  /** 头像右侧的姓名：同样链接到该用户主页，点击范围更大。 */
  function authorNameNode(item, extraClass) {
    var who = C.userMeta(item.authorUid, item.authorName, item.authorRole);
    var link = document.createElement('a');
    link.className = 'qa-node__name qa-author-link' + (extraClass ? ' ' + extraClass : '');
    link.href = item.authorUid
      ? userHrefByUid(item.authorUid)
      : userHrefByName(who.name || item.authorName || '');
    link.title = '查看 ' + who.name + ' 的主页';
    link.textContent = who.name;
    return link;
  }

  function roleTag(meta) {
    return h('span', 'qa-role qa-role--' + meta.role, meta.label);
  }

  var STAT_ICON_REPLY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a8 8 0 0 1-11.8 7.1L3.5 20l1.5-4.2A8 8 0 1 1 20 11.5Z"/></svg>';
  var STAT_ICON_VIEW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>';
  var STAT_ICON_SHARE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M5 13.5v4.2A1.3 1.3 0 0 0 6.3 19h11.4a1.3 1.3 0 0 0 1.3-1.3v-4.2"/></svg>';

  /** 指标改用图标 + 数字（不显示「回复 / 浏览」文字）；aria-label 保留读屏语义。 */
  function statSpan(kind, count, asButton) {
    var label = kind === 'reply' ? '回复' : '浏览';
    var el = h(asButton ? 'button' : 'span', 'qa-feed-stat qa-feed-stat--' + kind);
    if (asButton) el.type = 'button';
    el.setAttribute('aria-label', label + ' ' + (Number(count) || 0));
    el.innerHTML = (kind === 'reply' ? STAT_ICON_REPLY : STAT_ICON_VIEW) + '<span class="qa-feed-stat__num"></span>';
    el.querySelector('.qa-feed-stat__num').textContent = String(Number(count) || 0);
    return el;
  }

  /** 帖子指标里的「分享」按钮：点击弹出微信分享二维码。 */
  function shareButton(id) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'qa-feed-stat qa-feed-share-trigger';
    btn.setAttribute('data-share-id', String(id || ''));
    btn.setAttribute('aria-label', '分享到微信');
    btn.title = '分享到微信';
    btn.innerHTML = STAT_ICON_SHARE + '<span class="qa-share-label">分享</span>';
    return btn;
  }

  var FEED_TEXT_LIMIT = 100;

  function feedTextPreview(text) {
    var value = String(text == null ? '' : text).trim();
    var chars = Array.from(value);
    if (chars.length <= FEED_TEXT_LIMIT) return value;
    return chars.slice(0, FEED_TEXT_LIMIT).join('') + '…';
  }

  /** 笔记分享到缠学社区后的预览卡：标题 / 摘要，标题和摘要里的标签也可点。 */
  function noteShareCard(q, detail) {
    var box = h('div', 'qa-note-share' + (detail ? ' qa-note-share--detail' : ''));
    var top = h('div', 'qa-note-share__top');
    top.appendChild(h('span', 'qa-note-share__label', '交易笔记'));
    var imageCount = Number(q.noteImageCount) || 0;
    if (imageCount) top.appendChild(h('span', 'qa-note-share__meta', '图片 ' + imageCount + ' 张'));
    box.appendChild(top);

    var title = h('div', 'qa-note-share__title');
    appendRichText(title, String(q.noteTitle || '无标题笔记'));
    box.appendChild(title);

    var excerpt = String(q.noteExcerpt || q.excerpt || '');
    if (excerpt) {
      var ex = h('div', 'qa-note-share__excerpt');
      appendRichText(ex, excerpt);
      box.appendChild(ex);
    }

    var foot = h('div', 'qa-note-share__foot');
    var when = h('span', 'qa-note-share__when', '笔记更新于 ');
    when.appendChild(timeEl(q.noteUpdatedAt || q.createdAt || 0));
    foot.appendChild(when);
    box.appendChild(foot);
    return box;
  }

  /** 社区帖子详情左侧：直接渲染分享笔记的完整正文（服务端已清洗，图片链接是临时地址）。 */
  function noteFullContent(q) {
    var box = h('div', 'qa-note-full');
    var top = h('div', 'qa-note-full__top');
    top.appendChild(h('span', 'qa-note-share__label', '交易笔记'));
    var imageCount = Number(q.noteImageCount) || 0;
    if (imageCount) top.appendChild(h('span', 'qa-note-share__meta', '图片 ' + imageCount + ' 张'));
    box.appendChild(top);

    var title = h('h3', 'qa-note-full__title');
    appendRichText(title, String(q.noteTitle || '无标题笔记'));
    box.appendChild(title);

    var body = h('div', 'qa-note-full__body');
    body.innerHTML = String(q.noteContent || '');
    body.style.lineHeight = String(Number(q.noteLineHeight) || 1.75);
    linkifyElementTags(body);
    var imgs = Array.prototype.slice.call(body.querySelectorAll('img'));
    var urls = imgs.map(function (img) { return img.currentSrc || img.src || ''; });
    imgs.forEach(function (img, idx) {
      if (!img.src) return;
      img.setAttribute('role', 'button');
      img.setAttribute('tabindex', '0');
      img.setAttribute('aria-label', '放大查看笔记图片');
      img.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openViewer(urls, idx);
      });
      img.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          e.stopPropagation();
          openViewer(urls, idx);
        }
      });
    });
    box.appendChild(body);

    var foot = h('div', 'qa-note-share__foot');
    var when = h('span', 'qa-note-share__when', '笔记更新于 ');
    when.appendChild(timeEl(q.noteUpdatedAt || q.createdAt || 0));
    foot.appendChild(when);
    box.appendChild(foot);
    return box;
  }

  /** 列表用的紧凑卡片（微信 / 推特式）：图片用小缩略图，不展示回复链 / 点赞 / 操作链接。 */
  function renderFeedPost(q) {
    var card = h('article', 'qa-feed-item qa-feed-card');
    card.setAttribute('data-id', q.id || '');
    card.setAttribute('role', 'link');
    card.setAttribute('tabindex', '0');
    card.setAttribute('aria-label', '查看帖子详情');

    var rail = h('div', 'qa-feed-rail');
    rail.appendChild(avatarNode(q));
    card.appendChild(rail);

    var body = h('div', 'qa-feed-body');
    var head = h('div', 'qa-node__head');
    var who = C.userMeta(q.authorUid, q.authorName, q.authorRole);
    head.appendChild(authorNameNode(q));
    head.appendChild(roleTag(who));
    head.appendChild(timeEl(q.createdAt));
    body.appendChild(head);

    var content = h('div', 'qa-feed-content');
    if (q.sourceType === 'tradeNote') {
      content.appendChild(noteShareCard(q, false));
    } else {
      var shownText = false;
      blocksOf(q).forEach(function (b) {
        if (!b) return;
        if (b.type === 'image' && b.src) {
          var th = h('span', 'qa-feed-thumb');
          var img = document.createElement('img');
          img.src = b.src;
          img.alt = '帖子图片';
          img.loading = 'lazy';
          img.decoding = 'async';
          th.appendChild(img);
          content.appendChild(th);
        } else if (b.type === 'text' && !shownText && String(b.text || '').trim()) {
          // 列表只预览第一个文字块（最多 100 个字符）+ 小缩略图；其余文字点进详情看。
          shownText = true;
          var wrap = h('div', 'qa-feed-text');
          var rich = h('div', 'qa-rich qa-rich--feed');
          appendRichText(rich, feedTextPreview(b.text));
          wrap.appendChild(rich);
          content.appendChild(wrap);
        }
      });
    }
    body.appendChild(content);

    var stats = h('div', 'qa-feed-stats');
    var replyStat = statSpan('reply', q.replyCount, true);
    replyStat.classList.add('qa-feed-reply-trigger');
    replyStat.setAttribute('aria-haspopup', 'dialog');
    replyStat.setAttribute('aria-label', '回复 ' + (Number(q.replyCount) || 0) + ' 条，打开回复输入框');
    stats.appendChild(replyStat);
    stats.appendChild(statSpan('view', q.viewCount));
    stats.appendChild(shareButton(q.id));
    body.appendChild(stats);

    card.appendChild(body);
    return card;
  }

  /** 按发布时的图文顺序渲染：文字块、图片块交替显示。 */
  function appendContentBlocks(body, item, detail) {
    var blocks = blocksOf(item);
    var images = blocks.filter(function (b) {
      return b && b.type === 'image' && b.src;
    }).map(function (b) { return b.src; });
    var imageIndex = 0;
    blocks.forEach(function (b) {
      if (!b) return;
      if (b.type === 'image') {
        if (!b.src) return;
        body.appendChild(blockImageButton(b.src, images, imageIndex));
        imageIndex += 1;
      } else if (b.type === 'text') {
        if (String(b.text || '').length) body.appendChild(richBlock(b.text, detail === true));
      }
    });
  }

  function rootNode(q, replies, opts) {
    var node = h('article', 'qa-node qa-node--root');
    node.setAttribute('data-id', q.id || '');

    var body = h('div', 'qa-node__body');
    var head = h('div', 'qa-node__head');
    head.appendChild(avatarNode(q, 'qa-avatar--root'));
    var who = C.userMeta(q.authorUid, q.authorName, q.authorRole);
    head.appendChild(authorNameNode(q));
    head.appendChild(roleTag(who));
    head.appendChild(timeEl(q.createdAt));
    body.appendChild(head);

    if (q.sourceType === 'tradeNote') {
      if (typeof q.noteContent === 'string') body.appendChild(noteFullContent(q));
      else {
        body.appendChild(noteShareCard(q, opts.detail === true));
        if (opts.detail === true && q.noteLoadError) {
          body.appendChild(h('p', 'qa-empty qa-note-load-error', '笔记正文加载失败，请刷新重试。'));
        }
      }
    } else {
      appendContentBlocks(body, q, opts.detail === true);
    }

    var foot = h('div', 'qa-node__foot');
    foot.appendChild(statSpan('reply', replyCountOf(q, replies)));
    var viewStat = statSpan('view', q.viewCount);
    viewStat.classList.add('qa-view-count');
    foot.appendChild(viewStat);
    foot.appendChild(shareButton(q.id));
    var actions = h('span', 'qa-node__actions');
    var replyA = h('a', 'qa-node__reply', '回复');
    replyA.href = detailHref(q.id) + '#replyForm';
    replyA.setAttribute('data-reply-id', '');
    actions.appendChild(replyA);
    if (opts.detail !== true) {
      var dl = h('a', 'qa-detail-link', '查看详情 →');
      dl.href = detailHref(q.id);
      actions.appendChild(dl);
    }
    foot.appendChild(actions);
    body.appendChild(foot);
    node.appendChild(body);
    return node;
  }

  function replyNode(r, q, nameById, opts) {
    var who = C.userMeta(r.authorUid, r.authorName, r.authorRole);
    var node = h('article', 'qa-node qa-node--reply');
    node.setAttribute('data-reply-id', r.id || '');
    if (r.id) node.id = 'reply-' + r.id;

    var rail = h('div', 'qa-node__rail');
    rail.appendChild(avatarNode(r));
    node.appendChild(rail);

    var body = h('div', 'qa-node__body');
    var head = h('div', 'qa-node__head');
    head.appendChild(authorNameNode(r));
    head.appendChild(roleTag(who));
    var pid = String(r.parentId || '');
    if (pid) {
      var parentName = nameById[pid] || '';
      if (parentName) head.appendChild(h('span', 'qa-reply-to', '回复 @' + parentName));
    }
    head.appendChild(timeEl(r.createdAt));
    body.appendChild(head);

    appendContentBlocks(body, r, opts.detail === true);

    var foot = h('div', 'qa-node__foot');
    var replyA = h('a', 'qa-node__reply', '回复');
    replyA.href = detailHref(q.id) + '&reply=' + encodeURIComponent(r.id) + '#replyForm';
    replyA.setAttribute('data-reply-id', r.id);
    foot.appendChild(replyA);
    body.appendChild(foot);
    node.appendChild(body);
    return node;
  }

  /**
   * 渲染一条社区内容 + 它下面的回复链。
   * 节点结构：左侧头像列（用竖线连到下一节点），右侧正文；和 App 菩提空间的回复连线同一思路。
   * opts.detail === true 时显示完整正文和图片，不显示「查看详情」。
   */
  function renderThread(q, replies, opts) {
    opts = opts || {};
    var list = (replies || []).slice().sort(function (a, b) {
      var d = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      if (d !== 0) return d;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    var thread = h('div', 'qa-thread');
    thread.appendChild(rootNode(q, list, opts));
    var nameById = {};
    list.forEach(function (r) {
      nameById[r.id] = C.userMeta(r.authorUid, r.authorName, r.authorRole).name;
    });
    list.forEach(function (r) { thread.appendChild(replyNode(r, q, nameById, opts)); });
    return thread;
  }

  /**
   * 详情页右栏：只渲染回复链（不含主帖）。
   * 按 parentId 组成多级回复：默认只渲染直接回复主帖的第一级；
   * opts.expanded[parentId] === true 时，递归显示那条回复下面的下一级。
   */
  function renderReplies(q, replies, opts) {
    opts = opts || {};
    var expanded = opts.expanded || {};
    var list = (replies || []).slice().sort(function (a, b) {
      var d = (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      if (d !== 0) return d;
      return String(a.id || '').localeCompare(String(b.id || ''));
    });
    var byId = {};
    list.forEach(function (r) { if (r && r.id) byId[r.id] = r; });
    var childrenBy = {};
    var roots = [];
    list.forEach(function (r) {
      if (!r || !r.id) return;
      var pid = String(r.parentId || '');
      if (pid && pid !== r.id && byId[pid]) {
        if (!childrenBy[pid]) childrenBy[pid] = [];
        childrenBy[pid].push(r);
      } else {
        roots.push(r);
      }
    });
    var nameById = {};
    list.forEach(function (r) {
      nameById[r.id] = C.userMeta(r.authorUid, r.authorName, r.authorRole).name;
    });
    var thread = h('div', 'qa-thread qa-thread--replies');
    var seen = {};
    // 先按完整父子关系算出「挂在第一级下面的所有后代」；展开只是决定渲染深度，
    // 没展开的下一级绝不能当成根回复直接漏出来。
    var reachable = {};
    var stack = roots.slice();
    while (stack.length) {
      var cur0 = stack.pop();
      if (!cur0 || !cur0.id || reachable[cur0.id]) continue;
      reachable[cur0.id] = true;
      (childrenBy[cur0.id] || []).forEach(function (kid) { stack.push(kid); });
    }
    function emit(r, depth) {
      if (!r || !r.id || seen[r.id]) return;
      seen[r.id] = true;
      var kids = childrenBy[r.id] || [];
      var node = replyNode(r, q, nameById, opts);
      node.classList.add('qa-node--depth');
      node.setAttribute('data-depth', String(depth));
      if (depth > 0) {
        node.classList.add('qa-node--nested');
        node.style.marginLeft = (Math.min(depth, 4) * 22) + 'px';
      }
      if (kids.length) {
        node.classList.add('has-children');
        var open = expanded[r.id] === true;
        var toggle = h('button', 'qa-reply-toggle');
        toggle.type = 'button';
        toggle.setAttribute('data-expand-id', r.id);
        toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        toggle.setAttribute('aria-label', open ? '收起这条回复下的回复' : '展开这条回复下的回复');
        toggle.textContent = open ? '收起回复' : '展开 ' + kids.length + ' 条回复';
        var body = node.querySelector('.qa-node__body');
        var foot = node.querySelector('.qa-node__foot');
        if (body && foot) body.insertBefore(toggle, foot);
        else if (body) body.appendChild(toggle);
      }
      thread.appendChild(node);
      if (kids.length && expanded[r.id] === true) {
        kids.forEach(function (kid) { emit(kid, depth + 1); });
      }
    }
    roots.forEach(function (r) { emit(r, 0); });
    // 父回复缺失 / 数据成环时，兜底把没挂在主树上的显示出来，不丢回复。
    list.forEach(function (r) {
      if (r && r.id && !reachable[r.id] && !seen[r.id]) emit(r, 0);
    });
    return thread;
  }

  // ---------------------------------------------------------------- 帖子分享到微信

  var shareModal = null;
  var shareLastFocus = null;

  /** 帖子公开链接：统一指向 /questions/detail.html?id=<帖子 id>。 */
  function postShareUrl(id) {
    var rel = C.CFG.rel || '';
    try {
      return new URL(rel + 'questions/detail.html?id=' + encodeURIComponent(String(id || '')), window.location.href).href;
    } catch (e) {
      return 'https://aibuilder.top/questions/detail.html?id=' + encodeURIComponent(String(id || ''));
    }
  }

  function copyShareUrl(text, input) {
    function done() {
      try { C.toast('链接已复制'); } catch (e) {}
    }
    function fallback() {
      try {
        if (input) {
          input.focus();
          input.select();
        }
        if (document.execCommand('copy')) done();
        else if (input) C.toast('请长按链接复制');
      } catch (e) {
        if (input) C.toast('请长按链接复制');
      }
    }
    if (window.navigator && window.navigator.clipboard && window.navigator.clipboard.writeText) {
      window.navigator.clipboard.writeText(text).then(done, fallback);
      return;
    }
    fallback();
  }

  function ensureShareModal() {
    if (shareModal) return shareModal;
    var modal = h('div', 'qa-share-modal');
    modal.id = 'qaShareModal';
    modal.hidden = true;
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'qaShareTitle');

    var box = h('div', 'qa-share-modal__box');
    var close = h('button', 'qa-share-modal__close', '×');
    close.type = 'button';
    close.id = 'qaShareClose';
    close.setAttribute('aria-label', '关闭分享');
    close.title = '关闭';
    box.appendChild(close);

    var title = h('h3', 'qa-share-modal__title', '分享到微信');
    title.id = 'qaShareTitle';
    box.appendChild(title);
    box.appendChild(h('p', 'qa-share-modal__hint', '扫二维码，或复制链接发到微信。'));

    var qr = document.createElement('img');
    qr.className = 'qa-share-modal__qr';
    qr.id = 'qaShareQr';
    qr.alt = '分享二维码';
    qr.width = 200;
    qr.height = 200;
    box.appendChild(qr);

    var input = document.createElement('input');
    input.className = 'qa-share-modal__url';
    input.id = 'qaShareUrl';
    input.type = 'text';
    input.readOnly = true;
    input.setAttribute('aria-label', '帖子链接');
    box.appendChild(input);

    var actions = h('div', 'qa-share-modal__actions');
    var copy = h('button', 'acc-btn acc-btn--primary qa-share-modal__copy', '复制链接');
    copy.type = 'button';
    copy.id = 'qaShareCopy';
    actions.appendChild(copy);
    box.appendChild(actions);
    modal.appendChild(box);

    modal.addEventListener('click', function (e) {
      if (e.target === modal) closePostShare();
    });
    close.addEventListener('click', closePostShare);
    copy.addEventListener('click', function () {
      copyShareUrl(String(input.value || ''), input);
    });
    document.body.appendChild(modal);
    shareModal = modal;
    return modal;
  }

  function openPostShare(id) {
    var postId = String(id || '');
    if (!postId) return;
    var modal = ensureShareModal();
    var url = postShareUrl(postId);
    var input = modal.querySelector('#qaShareUrl');
    var qr = modal.querySelector('#qaShareQr');
    if (input) input.value = url;
    if (qr) {
      qr.removeAttribute('src');
      try {
        if (window.qrcode) {
          var code = window.qrcode(0, 'M');
          code.addData(url);
          code.make();
          qr.src = code.createDataURL(5, 8);
        }
      } catch (e) {}
    }
    shareLastFocus = document.activeElement;
    modal.hidden = false;
    window.setTimeout(function () {
      var copy = modal.querySelector('#qaShareCopy');
      if (copy) { try { copy.focus(); } catch (e) {} }
    }, 0);
  }

  function closePostShare() {
    if (!shareModal || shareModal.hidden) return;
    shareModal.hidden = true;
    var prev = shareLastFocus;
    shareLastFocus = null;
    if (prev && document.body.contains(prev)) {
      try { prev.focus(); } catch (e) {}
    }
  }

  /** 捕获阶段处理「分享」按钮：不会触发帖子卡片的进详情点击。 */
  function installShareTrigger() {
    if (document.__qaShareTrigger) return;
    document.__qaShareTrigger = true;
    document.addEventListener('click', function (e) {
      if (!e.target || !e.target.closest) return;
      var btn = e.target.closest('.qa-feed-share-trigger');
      if (!btn) return;
      var id = btn.getAttribute('data-share-id') || '';
      if (!id) {
        var card = btn.closest('[data-id]');
        if (card) id = card.getAttribute('data-id') || '';
      }
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      openPostShare(id);
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && shareModal && !shareModal.hidden) {
        e.preventDefault();
        closePostShare();
      }
    });
  }

  installShareTrigger();

  window.QaCommon = {
    MAX_IMAGES: MAX_IMAGES,
    h: h,
    isLoggedIn: isLoggedIn,
    loginHref: loginHref,
    detailHref: detailHref,
    fmtWhen: fmtWhen,
    timeEl: timeEl,
    avatarLetter: avatarLetter,
    compressImage: compressImage,
    openViewer: openViewer,
    closeViewer: closeViewer,
    imageGrid: imageGrid,
    createComposer: createComposer,
    composer: composer,
    tagHref: tagHref,
    userHrefByUid: userHrefByUid,
    userHrefByName: userHrefByName,
    postShareUrl: postShareUrl,
    openPostShare: openPostShare,
    closePostShare: closePostShare,
    attachTagSuggest: attachTagSuggest,
    openTagSuggest: openTagSuggest,
    closeTagSuggest: closeTagSuggest,
    appendRichText: appendRichText,
    appendContentBlocks: appendContentBlocks,
    renderFeedPost: renderFeedPost,
    renderThread: renderThread,
    renderReplies: renderReplies,
    kindLabel: kindLabel
  };
})();
