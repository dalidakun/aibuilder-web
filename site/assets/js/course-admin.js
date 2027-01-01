/* 课程管理页（/account/course-admin.html）：管理员添加 / 编辑 / 删除「线上陪跑课程」卡片。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var $ = function (id) { return document.getElementById(id); };
  var MAX_COVER_CHARS = 240000;
  var PLAY_SVG = '<svg class="account-video-card__play" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29" fill="currentColor" opacity=".2"/><path d="M27 20l20 12-20 12z" fill="currentColor"/></svg>';
  var COURSE_CARD_THEME_COUNT = 6;
  var COURSE_SECTIONS = [
    { key: 'online', label: '线上陪跑课程' },
    { key: 'beginner', label: '初阶基础课程（必看）' },
    { key: 'intermediate', label: '中阶课程' },
    { key: 'advanced', label: '高阶课程' }
  ];
  var ERR_MSG = {
    empty_title: '请填写课程名称',
    title_too_long: '课程名称最多 100 个字',
    invalid_url: '请填写正确的 http(s) 课程链接',
    invalid_image: '卡片图片格式不对，请换一张图片或检查图片链接',
    invalid_timestamp: '时间戳格式不对',
    invalid_section: '请选择课程区块',
    bad_request: '请求参数不完整',
    not_found: '课程不存在，可能已被删除',
    forbidden: '当前账号没有课程管理权限'
  };

  var S = {
    courses: [],
    editingId: '',
    cover: '',
    busy: false,
    seq: 0
  };

  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function courseSectionLabel(key) {
    var value = String(key || '');
    for (var i = 0; i < COURSE_SECTIONS.length; i += 1) {
      if (COURSE_SECTIONS[i].key === value) return COURSE_SECTIONS[i].label;
    }
    return '';
  }

  /** 没有自定义封面时：按标题稳定分配一套默认缩略图样式（1-6），与账户页一致。 */
  function courseCardThemeIndex(c) {
    var s = String((c && c.title) || '').trim();
    var hash = 0;
    for (var i = 0; i < s.length; i += 1) {
      hash = (Math.imul(hash, 31) + s.charCodeAt(i)) >>> 0;
    }
    return (hash % COURSE_CARD_THEME_COUNT) + 1;
  }

  function on(id, ev, fn) {
    var el = $(id);
    if (el) el.addEventListener(ev, fn);
  }

  function msgFor(e) {
    var code = e && e.code;
    return ERR_MSG[code] || C.msgOf(code);
  }

  // ---------------------------------------------------------------- 权限门槛

  function gateButton(label, href, primary) {
    var a = h('a', 'acc-btn ' + (primary ? 'acc-btn--primary' : 'acc-btn--ghost'), label);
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
      text.textContent = '课程管理只对管理员开放，请先用你的管理员账号登录。';
      actions.appendChild(gateButton('去登录', 'index.html?next=courseAdmin', true));
      actions.appendChild(gateButton('回到首页', (C.CFG.rel || '') + 'index.html', false));
    } else if (kind === 'forbidden') {
      title.textContent = '仅管理员可见';
      text.textContent = '当前账号没有管理课程的权限。如果你应该是管理员，请用管理员账号登录。';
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

  function fmtDisplayTime(ms) {
    var n = Number(ms) || 0;
    if (!n) return '';
    var d = new Date(n);
    if (isNaN(d.getTime())) return '';
    function p2(v) { return v < 10 ? '0' + v : '' + v; }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) +
      ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  function fmtInputTime(ms) {
    var n = Number(ms) || 0;
    if (!n) return '';
    var d = new Date(n);
    if (isNaN(d.getTime())) return '';
    function p2(v) { return v < 10 ? '0' + v : '' + v; }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) +
      'T' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  function parseTagsInput(value) {
    var out = [];
    var seen = {};
    String(value || '').split(/[,，;；\n]+/).forEach(function (part) {
      var tag = String(part || '').trim().replace(/^#+/, '').trim();
      if (!tag) return;
      tag = tag.slice(0, 24);
      var key = tag.toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      if (out.length < 12) out.push(tag);
    });
    return out;
  }

  function normalizeCourseUrl(raw) {
    var s = String(raw || '').trim();
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return '';
      if (/^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(s)) s = 'https://' + s;
      else return '';
    }
    try {
      var u = new URL(s);
      if ((u.protocol !== 'https:' && u.protocol !== 'http:') || !u.hostname) return '';
      return s;
    } catch (e) {
      return '';
    }
  }

  function parseTimestampInput(value) {
    var text = String(value || '').trim();
    if (!text) return 0;
    var ms = new Date(text).getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  function buildCard(c) {
    var card = h('div', 'account-video-card');
    var thumb = h('span', 'account-video-card__thumb account-video-card__thumb--' + courseCardThemeIndex(c));
    thumb.setAttribute('aria-hidden', 'true');
    if (c.image) {
      var img = document.createElement('img');
      img.className = 'account-video-card__cover';
      img.alt = '';
      img.decoding = 'async';
      img.src = String(c.image);
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.removeChild(img);
      });
      thumb.appendChild(img);
    }
    var playWrap = document.createElement('span');
    playWrap.innerHTML = PLAY_SVG;
    if (playWrap.firstChild) thumb.appendChild(playWrap.firstChild);

    var body = h('span', 'account-video-card__body');
    body.appendChild(h('strong', 'account-video-card__title', String(c.title || '课程名称')));
    var tags = Array.isArray(c.tags) ? c.tags : [];
    if (tags.length) {
      var tagRow = h('span', 'account-video-card__tags');
      tags.forEach(function (tag) {
        tagRow.appendChild(h('span', 'account-video-card__chip', String(tag || '')));
      });
      body.appendChild(tagRow);
    }
    var timeText = fmtDisplayTime(c.timestamp);
    if (timeText) {
      var time = document.createElement('time');
      time.className = 'account-video-card__time';
      time.dateTime = new Date(Number(c.timestamp)).toISOString();
      time.textContent = timeText;
      body.appendChild(time);
    }
    card.appendChild(thumb);
    card.appendChild(body);
    return card;
  }

  function updatePreview() {
    var host = $('coursePreview');
    if (!host) return;
    var titleEl = $('courseTitle');
    var urlEl = $('courseImageUrl');
    var preview = {
      title: String((titleEl && titleEl.value) || '').trim() || '课程名称',
      url: String(($('courseUrl') && $('courseUrl').value) || '').trim(),
      image: S.cover || String((urlEl && urlEl.value) || '').trim(),
      tags: parseTagsInput($('courseTags') ? $('courseTags').value : ''),
      timestamp: parseTimestampInput($('courseTimestamp') ? $('courseTimestamp').value : '') || 0
    };
    host.innerHTML = '';
    host.appendChild(buildCard(preview));
    var clear = $('courseImageClear');
    if (clear) clear.hidden = !(S.cover || String((urlEl && urlEl.value) || '').trim());
  }

  function renderList() {
    var box = $('courseAdminList');
    if (!box) return;
    box.innerHTML = '';
    $('courseCount').textContent = S.courses.length ? '共 ' + S.courses.length + ' 门课程' : '';
    if (!S.courses.length) {
      box.appendChild(h('p', 'course-admin-empty', '还没有课程，填写上面的表单添加第一张课程卡片。'));
      return;
    }
    S.courses.forEach(function (c) {
      var item = h('div', 'course-admin-item');
      item.setAttribute('data-id', c.id || '');
      var section = courseSectionLabel(c.section) ? c.section : 'online';
      item.setAttribute('data-section', section);
      item.appendChild(h('div', 'course-admin-item__section', courseSectionLabel(section)));
      item.appendChild(buildCard(c));
      var actions = h('div', 'course-admin-item__actions');
      var edit = h('button', 'acc-btn acc-btn--small acc-btn--ghost', '编辑');
      edit.type = 'button';
      edit.setAttribute('data-course-act', 'edit');
      edit.setAttribute('data-id', c.id || '');
      edit.setAttribute('aria-label', '编辑课程：' + (c.title || ''));
      var del = h('button', 'acc-btn acc-btn--small acc-btn--ghost course-admin-danger', '删除');
      del.type = 'button';
      del.setAttribute('data-course-act', 'delete');
      del.setAttribute('data-id', c.id || '');
      del.setAttribute('aria-label', '删除课程：' + (c.title || ''));
      actions.appendChild(edit);
      actions.appendChild(del);
      item.appendChild(actions);
      box.appendChild(item);
    });
  }

  function loadCourses(initial) {
    S.seq += 1;
    var seq = S.seq;
    if (initial) {
      var box = $('courseAdminList');
      if (box) box.innerHTML = '<p class="course-admin-empty">正在加载课程…</p>';
    }
    return C.api('tradeCourseCardAdminList').then(function (j) {
      if (seq !== S.seq) return;
      S.courses = Array.isArray(j && j.courses) ? j.courses : [];
      if (initial) {
        showApp();
        resetForm();
      }
      renderList();
    }).catch(function (e) {
      if (seq !== S.seq) return;
      var code = e && e.code;
      if (code === 'unauthorized') {
        C.clearLogin();
        showGate('login');
        return;
      }
      if (code === 'forbidden') {
        showGate('forbidden');
        return;
      }
      if (initial) {
        showGate('error');
        return;
      }
      C.toast(msgFor(e));
    });
  }

  // ---------------------------------------------------------------- 表单 / 图片压缩

  function resetForm() {
    S.editingId = '';
    S.cover = '';
    var form = $('courseForm');
    if (form) form.reset();
    if ($('courseSection')) $('courseSection').value = '';
    if ($('courseImageFile')) $('courseImageFile').value = '';
    if ($('courseFormTitle')) $('courseFormTitle').textContent = '添加课程';
    if ($('courseSubmit')) {
      $('courseSubmit').disabled = false;
      $('courseSubmit').textContent = '添加课程';
    }
    if ($('courseCancel')) $('courseCancel').hidden = true;
    if ($('courseErr')) $('courseErr').textContent = '';
    updatePreview();
  }

  function handleCoverFile(file) {
    if (!file) return;
    var err = $('courseErr');
    if (!/^image\//i.test(file.type || '')) {
      if (err) err.textContent = '请选择 JPG / PNG / WebP 图片';
      return;
    }
    if (err) err.textContent = '';
    var objectUrl = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      try {
        var w = img.naturalWidth || img.width;
        var hgt = img.naturalHeight || img.height;
        if (!w || !hgt) throw new Error('empty_image');
        var maxEdge = 800;
        var scale = Math.min(1, maxEdge / Math.max(w, hgt));
        var cw = Math.max(1, Math.round(w * scale));
        var ch = Math.max(1, Math.round(hgt * scale));
        var canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, cw, ch);
        ctx.drawImage(img, 0, 0, cw, ch);
        var quality = 0.82;
        var data = canvas.toDataURL('image/jpeg', quality);
        while (data.length > MAX_COVER_CHARS && quality > 0.45) {
          quality -= 0.08;
          data = canvas.toDataURL('image/jpeg', quality);
        }
        if (data.length > MAX_COVER_CHARS) {
          var small = document.createElement('canvas');
          small.width = Math.max(1, Math.round(cw * 0.7));
          small.height = Math.max(1, Math.round(ch * 0.7));
          var sctx = small.getContext('2d');
          sctx.fillStyle = '#fff';
          sctx.fillRect(0, 0, small.width, small.height);
          sctx.drawImage(canvas, 0, 0, small.width, small.height);
          data = small.toDataURL('image/jpeg', 0.68);
        }
        if (data.length > MAX_COVER_CHARS) {
          if (err) err.textContent = '图片太大，请换一张小一点的图片';
          return;
        }
        S.cover = data;
        if ($('courseImageUrl')) $('courseImageUrl').value = '';
        updatePreview();
      } catch (e) {
        if (err) err.textContent = '图片处理失败，请换一张试试';
      } finally {
        URL.revokeObjectURL(objectUrl);
        if ($('courseImageFile')) $('courseImageFile').value = '';
      }
    };
    img.onerror = function () {
      URL.revokeObjectURL(objectUrl);
      if ($('courseImageFile')) $('courseImageFile').value = '';
      if (err) err.textContent = '图片读取失败，请换一张试试';
    };
    img.src = objectUrl;
  }

  function submitForm(e) {
    e.preventDefault();
    if (S.busy) return;
    var err = $('courseErr');
    err.textContent = '';
    var title = String($('courseTitle').value || '').trim();
    if (!title) {
      err.textContent = '请填写课程名称';
      $('courseTitle').focus();
      return;
    }
    var section = String($('courseSection').value || '');
    if (!courseSectionLabel(section)) {
      err.textContent = '请选择课程区块';
      $('courseSection').focus();
      return;
    }
    var url = normalizeCourseUrl($('courseUrl').value);
    if (!url) {
      err.textContent = '请填写正确的 http(s) 课程链接';
      $('courseUrl').focus();
      return;
    }
    var image = S.cover || String($('courseImageUrl').value || '').trim();
    if (image.length > MAX_COVER_CHARS) {
      err.textContent = '图片太大了，请换一张小一点的图片';
      return;
    }
    var tags = parseTagsInput($('courseTags').value);
    var timestamp = parseTimestampInput($('courseTimestamp').value);
    if (timestamp === null) {
      err.textContent = '时间戳格式不对';
      return;
    }
    var editing = S.editingId;
    var payload = { title: title, url: url, image: image, tags: tags, timestamp: timestamp, section: section };
    if (editing) payload.id = editing;
    S.busy = true;
    var btn = $('courseSubmit');
    btn.disabled = true;
    btn.textContent = editing ? '保存中…' : '添加中…';
    C.api('tradeCourseCardSave', payload).then(function () {
      C.toast(editing ? '已保存修改' : '已添加课程');
      resetForm();
      return loadCourses(false);
    }, function (e2) {
      err.textContent = msgFor(e2);
      btn.disabled = false;
      btn.textContent = editing ? '保存修改' : '添加课程';
    }).then(function () {
      S.busy = false;
    });
  }

  function findCourse(id) {
    for (var i = 0; i < S.courses.length; i += 1) {
      if (S.courses[i] && String(S.courses[i].id) === String(id)) return S.courses[i];
    }
    return null;
  }

  function editCourse(id) {
    var c = findCourse(id);
    if (!c) return;
    S.editingId = String(c.id || '');
    var isData = /^data:image\//i.test(String(c.image || ''));
    S.cover = isData ? String(c.image) : '';
    $('courseFormTitle').textContent = '编辑课程';
    $('courseSubmit').textContent = '保存修改';
    $('courseSubmit').disabled = false;
    $('courseCancel').hidden = false;
    $('courseErr').textContent = '';
    $('courseTitle').value = c.title || '';
    $('courseSection').value = courseSectionLabel(c.section) ? c.section : 'online';
    $('courseUrl').value = c.url || '';
    $('courseImageUrl').value = isData ? '' : (c.image || '');
    $('courseTags').value = Array.isArray(c.tags) ? c.tags.join('，') : '';
    $('courseTimestamp').value = fmtInputTime(c.timestamp);
    updatePreview();
    try {
      $('courseFormTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {}
    try { $('courseTitle').focus({ preventScroll: true }); } catch (e2) {}
  }

  function deleteCourse(id, btn) {
    var c = findCourse(id);
    if (!c) return;
    if (!window.confirm('确定删除课程「' + (c.title || '') + '」吗？删除后线上陪跑课程页面里将不再显示这张卡片。')) return;
    btn.disabled = true;
    C.api('tradeCourseCardDelete', { id: id }).then(function () {
      C.toast('已删除课程');
      if (S.editingId === id) resetForm();
      return loadCourses(false);
    }, function (e) {
      btn.disabled = false;
      C.toast(msgFor(e));
    });
  }

  function onListClick(e) {
    var btn = e.target && e.target.closest ? e.target.closest('[data-course-act]') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-id') || '';
    var act = btn.getAttribute('data-course-act');
    if (act === 'edit') editCourse(id);
    else if (act === 'delete') deleteCourse(id, btn);
  }

  function bind() {
    on('courseForm', 'submit', submitForm);
    on('courseCancel', 'click', function () { resetForm(); });
    on('courseRefresh', 'click', function () { loadCourses(false); });
    on('courseAdminList', 'click', onListClick);
    on('courseUploadBtn', 'click', function () {
      if ($('courseImageFile')) $('courseImageFile').click();
    });
    on('courseImageFile', 'change', function () {
      var file = this.files && this.files[0];
      if (file) handleCoverFile(file);
    });
    on('courseImageClear', 'click', function () {
      S.cover = '';
      if ($('courseImageUrl')) $('courseImageUrl').value = '';
      if ($('courseImageFile')) $('courseImageFile').value = '';
      updatePreview();
    });
    ['courseTitle', 'courseUrl', 'courseTags', 'courseTimestamp'].forEach(function (id) {
      on(id, 'input', updatePreview);
      on(id, 'change', updatePreview);
    });
    on('courseImageUrl', 'input', function () {
      if (String(this.value || '').trim()) S.cover = '';
      updatePreview();
    });
  }

  function init() {
    bind();
    resetForm();
    if (!C.readLS(C.TOKEN_KEY)) {
      showGate('login');
      return;
    }
    loadCourses(true);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
