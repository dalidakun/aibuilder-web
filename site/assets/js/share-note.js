/* 公开分享页：/note.html?s=<shareId>
 * 只调 tradeNotePublicGet，不需要登录；正文由服务端清洗过，图片已换成临时链接。
 */
(function (global) {
  'use strict';

  var CFG = global.SHARE_CFG || {};
  var titleEl = document.getElementById('shareTitle');
  var metaEl = document.getElementById('shareMeta');
  var contentEl = document.getElementById('shareContent');
  var errorEl = document.getElementById('shareError');

  function fail(text) {
    titleEl.textContent = '笔记打不开';
    metaEl.textContent = '';
    contentEl.innerHTML = '';
    errorEl.hidden = false;
    errorEl.textContent = text;
  }

  function fmt(ts) {
    var n = Number(ts) || 0;
    if (!n) return '';
    var d = new Date(n);
    var p = function (x) {
      return x < 10 ? '0' + x : '' + x;
    };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  // 和缠学社区共用同一套标签边界：$股票 / #话题 渲染成可点的社区筛选链接。
  var TAG_RE = /(\$[^\s#$，。！？,;:!?（）()@\[\]]+)|(#([^\s#，。！？,;:!?（）()]+))/g;
  var BEFORE_RE = /[0-9A-Za-z\u4e00-\u9fa5]/;
  function tagHref(type, name) {
    return (CFG.rel || '') + 'questions/index.html?' +
      (type === 'stock' ? 'stock=' : 'topic=') + encodeURIComponent(name);
  }
  function linkifyTags(root) {
    if (!root || !document.createTreeWalker) return;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    var nodes = [];
    var node;
    while ((node = walker.nextNode())) {
      var parent = node.parentElement;
      if (parent && parent.closest && parent.closest('a,script,style,code,pre')) continue;
      if (node.nodeValue && TAG_RE.test(node.nodeValue)) nodes.push(node);
      TAG_RE.lastIndex = 0;
    }
    nodes.forEach(function (textNode) {
      var text = textNode.nodeValue || '';
      var frag = document.createDocumentFragment();
      var last = 0;
      var changed = false;
      var m;
      TAG_RE.lastIndex = 0;
      while ((m = TAG_RE.exec(text)) !== null) {
        var type = '';
        if (m[1]) {
          var before = m.index > 0 ? text.charAt(m.index - 1) : '';
          if (before && BEFORE_RE.test(before)) continue;
          type = 'stock';
        } else if (m[2]) {
          type = 'topic';
        }
        if (!type) continue;
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var name = (type === 'stock' ? m[1] : m[2]).slice(1);
        var a = document.createElement('a');
        a.className = 'share-tag';
        a.href = tagHref(type, name);
        a.textContent = type === 'stock' ? m[1] : m[2];
        a.title = '查看 ' + (type === 'stock' ? '$' : '#') + name + ' 的相关讨论';
        frag.appendChild(a);
        last = TAG_RE.lastIndex;
        changed = true;
      }
      if (!changed) return;
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      if (textNode.parentNode) textNode.parentNode.replaceChild(frag, textNode);
    });
  }

  var shareId = '';
  try {
    shareId = new URLSearchParams(global.location.search).get('s') || '';
  } catch (e) {
    shareId = '';
  }
  if (!shareId) {
    fail('链接不完整。');
    return;
  }

  fetch(CFG.api, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + CFG.key
    },
    body: JSON.stringify({ action: 'tradeNotePublicGet', shareId: shareId })
  })
    .then(function (res) {
      return res.json();
    })
    .then(function (j) {
      if (!j || !j.ok || !j.note) {
        fail('这条笔记可能已被作者删除，或取消分享。');
        return;
      }
      var n = j.note;
      titleEl.textContent = n.title || '无标题笔记';
      metaEl.textContent = fmt(n.createdAt);
      contentEl.innerHTML = n.content || '';
      linkifyTags(titleEl);
      linkifyTags(contentEl);
      contentEl.style.lineHeight = String(Number(n.lineHeight) || 1.5);
      document.title = (n.title || '交易笔记') + ' · 燃灯';
    })
    .catch(function () {
      fail('网络不稳定，稍后再试。');
    });
})(window);
