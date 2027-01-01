/* 个人账户页（/account/）
 * 登录 / 用绑定手机号重设密码 / 看头像、姓名、手机、邮箱 / 改密码 / 换头像 /
 * 绑定邮箱 / 我的帖子 / 缠学社区和读书会消息 / 安装到桌面 / 退出登录。
 * 这些原来都在右上角头像的下拉菜单里，现在统一收进这一页。
 * 登录态和首页交易页共用 localStorage 的 huideng.trade.token / .user。 */
(function () {
  'use strict';

  var C = window.AccountCommon;
  var Q = window.QaCommon;
  var $ = function (id) { return document.getElementById(id); };
  var msgLastLoadAt = 0;

  var S = {
    account: null,
    next: '',
    panel: 'courses',
    email: { id: '', email: '', timer: 0 },
    msgs: [],
    msgBusy: false,
    msgSeq: 0,
    courseSwitchBusy: false,
    courseSwitchSeq: 0,
    signupPending: 0,
    signupSeq: 0,
    signupLastLoadAt: 0,
    avatarLoaded: false,
    notesFrameLoaded: false,
    posts: [],
    postsStats: null,
    postsLoading: false,
    postsError: '',
    postsSeq: 0,
    courseCards: [],
    courseCardsSeq: 0
  };
  var postEditingId = "";

  function h(tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }

  function on(id, ev, fn) {
    var el = $(id);
    if (el) el.addEventListener(ev, fn);
  }

  function query(name) {
    try {
      return String(new URLSearchParams(window.location.search).get(name) || '');
    } catch (e) {
      return '';
    }
  }

  // ---------------------------------------------------------------- 左侧子菜单 / 右侧面板

  var PANELS = ['courses', 'posts', 'notes', 'messages', 'coach', 'profile', 'service', 'security', 'email', 'install'];
  var NAV_COLLAPSED_KEY = 'huideng.account.navCollapsed.v1';

  function isDesktopAccountNav() {
    try { return window.matchMedia('(min-width: 861px)').matches; }
    catch (e) { return window.innerWidth > 860; }
  }

  function applyNavCollapsed(collapsed) {
    var shell = document.querySelector('.account-shell');
    var btn = $('navToggle');
    if (shell) shell.classList.toggle('is-nav-collapsed', !!collapsed && isDesktopAccountNav());
    if (btn) {
      var label = collapsed ? '展开左侧菜单' : '折叠左侧菜单';
      btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
      btn.setAttribute('aria-label', label);
      btn.title = label;
    }
    syncNotesHeight();
  }

  function initNavCollapse() {
    applyNavCollapsed(C.readLS(NAV_COLLAPSED_KEY) === '1');
    on('navToggle', 'click', function () {
      var shell = document.querySelector('.account-shell');
      var collapsed = !(shell && shell.classList.contains('is-nav-collapsed'));
      applyNavCollapsed(collapsed);
      C.writeLS(NAV_COLLAPSED_KEY, collapsed ? '1' : '');
    });
  }

  function syncMobileNavLabel() {
    var btn = $('navMobileToggle');
    var label = $('navMobileLabel');
    var icon = $('navMobileIcon');
    if (!btn) return;
    var active = document.querySelector('[data-panel-link].is-on');
    var text = active && active.querySelector('.account-nav__label')
      ? String(active.querySelector('.account-nav__label').textContent || '')
      : '';
    if (label) label.textContent = text || '账户菜单';
    if (icon && active) {
      var activeIcon = active.querySelector('.account-nav__icon');
      if (activeIcon) icon.innerHTML = activeIcon.innerHTML;
    }
    var open = btn.getAttribute('aria-expanded') === 'true';
    btn.setAttribute('aria-label', (open ? '关闭账户菜单' : '打开账户菜单') + (text ? '，当前：' + text : ''));
  }

  function setMobileNavOpen(open) {
    var nav = document.querySelector('.account-nav');
    var btn = $('navMobileToggle');
    if (!nav) return;
    nav.classList.toggle('is-mobile-open', !!open);
    if (btn) btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    syncMobileNavLabel();
  }

  function initMobileNav() {
    var btn = $('navMobileToggle');
    if (!btn) return;
    btn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      var nav = document.querySelector('.account-nav');
      setMobileNavOpen(!(nav && nav.classList.contains('is-mobile-open')));
    });
    document.addEventListener('click', function (e) {
      if (!document.querySelector('.account-nav.is-mobile-open')) return;
      if (e.target && e.target.closest && e.target.closest('.account-nav')) return;
      setMobileNavOpen(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && document.querySelector('.account-nav.is-mobile-open')) {
        setMobileNavOpen(false);
      }
    });
  }

  function ensureNotesFrame() {
    var frame = $('notesFrame');
    if (!frame || S.notesFrameLoaded) return;
    S.notesFrameLoaded = true;
    frame.src =
      (C.CFG.rel || '') +
      'notes/index.html?embed=account' +
      (C.CFG.v ? '&v=' + encodeURIComponent(C.CFG.v) : '');
  }

  function resetNotesFrame() {
    var frame = $('notesFrame');
    S.notesFrameLoaded = false;
    if (frame) frame.src = 'about:blank';
  }

  // ---------------------------------------------------------------- 线上陪跑课程卡片（后台维护，四区块）

  var COURSE_CARD_PLAY_SVG = '<svg class="account-video-card__play" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="29" fill="currentColor" opacity=".2"/><path d="M27 20l20 12-20 12z" fill="currentColor"/></svg>';
  var COURSE_CARD_THEME_COUNT = 6;
  var COURSE_SECTIONS = [
    { key: 'online', label: '线上陪跑课程' },
    { key: 'beginner', label: '初阶基础课程（必看）' },
    { key: 'intermediate', label: '中阶课程' },
    { key: 'advanced', label: '高阶课程' }
  ];

  function courseSectionKey(c) {
    var key = String((c && c.section) || '');
    for (var i = 0; i < COURSE_SECTIONS.length; i += 1) {
      if (COURSE_SECTIONS[i].key === key) return key;
    }
    return 'online';
  }

  /** 没有自定义封面时：按标题稳定分配一套默认缩略图样式（1-6）。 */
  function courseCardThemeIndex(c) {
    var s = String((c && c.title) || '').trim();
    var hash = 0;
    for (var i = 0; i < s.length; i += 1) {
      hash = (Math.imul(hash, 31) + s.charCodeAt(i)) >>> 0;
    }
    return (hash % COURSE_CARD_THEME_COUNT) + 1;
  }

  function fmtCourseCardTime(ms) {
    var n = Number(ms) || 0;
    if (!n) return '';
    var d = new Date(n);
    if (isNaN(d.getTime())) return '';
    function p2(v) { return v < 10 ? '0' + v : '' + v; }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) +
      ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  function courseCardNode(c) {
    var a = h('a', 'account-video-card');
    a.href = String(c.url || '');
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    var titleText = String(c.title || '课程');
    a.setAttribute('aria-label', '打开课程：' + titleText);

    var thumb = h('span', 'account-video-card__thumb account-video-card__thumb--' + courseCardThemeIndex(c));
    thumb.setAttribute('aria-hidden', 'true');
    var imgSrc = String(c.image || '');
    if (imgSrc) {
      var img = document.createElement('img');
      img.className = 'account-video-card__cover';
      img.alt = '';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.src = imgSrc;
      img.addEventListener('error', function () {
        if (img.parentNode) img.parentNode.removeChild(img);
      });
      thumb.appendChild(img);
    }
    var playWrap = document.createElement('span');
    playWrap.innerHTML = COURSE_CARD_PLAY_SVG;
    if (playWrap.firstChild) thumb.appendChild(playWrap.firstChild);

    var body = h('span', 'account-video-card__body');
    body.appendChild(h('strong', 'account-video-card__title', titleText));
    var tags = Array.isArray(c.tags) ? c.tags : [];
    if (tags.length) {
      var tagRow = h('span', 'account-video-card__tags');
      tags.forEach(function (tag) {
        tagRow.appendChild(h('span', 'account-video-card__chip', String(tag || '')));
      });
      body.appendChild(tagRow);
    }
    var ts = Number(c.timestamp) || 0;
    var timeText = fmtCourseCardTime(ts);
    if (timeText) {
      var time = document.createElement('time');
      time.className = 'account-video-card__time';
      time.dateTime = new Date(ts).toISOString();
      time.textContent = timeText;
      body.appendChild(time);
    }

    a.appendChild(thumb);
    a.appendChild(body);
    return a;
  }

  function renderCourseCards(courses) {
    var host = $('courseSections');
    if (!host) return;
    host.innerHTML = '';
    var groups = {};
    COURSE_SECTIONS.forEach(function (sec) { groups[sec.key] = []; });
    (courses || []).forEach(function (c) {
      if (!c || !c.url || !c.title) return;
      groups[courseSectionKey(c)].push(c);
    });
    var shown = 0;
    COURSE_SECTIONS.forEach(function (sec) {
      var list = groups[sec.key];
      if (!list.length) return;
      shown += 1;
      var section = h('section', 'account-course-section');
      section.setAttribute('data-course-section', sec.key);
      var heading = h('h2', 'account-card__title account-course-section__title', sec.label);
      heading.id = 'courseSectionTitle-' + sec.key;
      section.setAttribute('aria-labelledby', heading.id);
      section.appendChild(heading);
      var listEl = h('div', 'account-course-list');
      list.forEach(function (c) { listEl.appendChild(courseCardNode(c)); });
      section.appendChild(listEl);
      host.appendChild(section);
    });
    if (!shown) host.appendChild(h('p', 'account-course-empty', '暂无课程'));
  }

  function loadCourseCards() {
    S.courseCardsSeq += 1;
    var seq = S.courseCardsSeq;
    var box = $('courseSections');
    if (box) box.setAttribute('aria-busy', 'true');
    return C.api('tradeCourseCardList').then(function (j) {
      if (seq !== S.courseCardsSeq) return;
      S.courseCards = (j && j.courses) || [];
      renderCourseCards(S.courseCards);
    }).catch(function () {
      if (seq !== S.courseCardsSeq) return;
      var boxNow = $('courseSections');
      if (boxNow && !boxNow.querySelector('.account-video-card')) {
        boxNow.innerHTML = '';
        boxNow.appendChild(h('p', 'account-course-empty', '课程加载失败，请稍后重试。'));
      }
    }).then(function () {
      if (seq === S.courseCardsSeq) {
        var boxDone = $('courseSections');
        if (boxDone) boxDone.removeAttribute('aria-busy');
      }
    });
  }

  /**
   * 桌面端的「笔记」面板：展开时右侧整体高度与左侧菜单一致，折叠时保持展开高度不缩小。
   * 宽度断点与 CSS 的 861px 对齐；窄屏沿用原有的固定高度。
   */
  function syncNotesHeight() {
    var shell = document.querySelector('.account-shell');
    var nav = document.querySelector('.account-nav');
    if (!shell) return;
    var desktop = isDesktopAccountNav();
    if (!desktop) shell.classList.remove('is-nav-collapsed');
    var usable = !!(S.account && desktop && nav);
    var fit = !!(usable && S.panel === 'notes');
    shell.classList.toggle('is-notes-fit', fit);
    if (!usable) {
      shell.style.removeProperty('--account-nav-h');
      return;
    }
    // 折叠后的窄图标栏按展开菜单的高度撑开，按钮才能停在同一条水平线上；
    // 右侧笔记区也用这个高度，不会因为侧栏折叠而被压矮。
    var collapsed = shell.classList.contains('is-nav-collapsed');
    if (collapsed) {
      shell.classList.remove('is-nav-collapsed');
    }
    var height = nav.getBoundingClientRect().height;
    if (collapsed) shell.classList.add('is-nav-collapsed');
    shell.style.setProperty('--account-nav-h', Math.round(height) + 'px');
  }

  function panelFromHash() {
    var h = '';
    try { h = String(window.location.hash || '').replace(/^#/, ''); } catch (e) {}
    return PANELS.indexOf(h) >= 0 ? h : '';
  }

  /**
   * 切换右侧面板：左侧只高亮当前项，右侧只显示对应 .acct-panel。
   * 用 location.hash 记住当前面板，刷新 / 从提问页返回时还能停在原来的子菜单。
   */
  function showPanel(name) {
    if (!S.account) return;
    if (PANELS.indexOf(name) < 0) name = 'courses';
    S.panel = name;

    Array.prototype.forEach.call(
      document.querySelectorAll('.account-content .acct-panel'),
      function (el) {
        el.hidden = el.getAttribute('data-panel') !== name;
      }
    );
    Array.prototype.forEach.call(
      document.querySelectorAll('[data-panel-link]'),
      function (a) {
        var on = a.getAttribute('data-panel-link') === name;
        a.classList.toggle('is-on', on);
        if (on) a.setAttribute('aria-current', 'page');
        else a.removeAttribute('aria-current');
      }
    );
    setMobileNavOpen(false);
    syncMobileNavLabel();

    if (name === 'posts') loadMyPosts();
    if (name === 'courses') loadCourseCards();
    if (name === 'service') renderServicePanel();
    if (name === 'email') resetEmailForm();
    if (name === 'messages') syncMessages();
    if (name === 'notes') ensureNotesFrame();
    syncNotesHeight();

    try {
      if (window.history && window.history.replaceState) {
        if ((window.location.hash || '') !== '#' + name) {
          window.history.replaceState(null, '', '#' + name);
        }
      } else {
        window.location.hash = name;
      }
    } catch (e) {}

    // 切换后如果已经滚过内容区顶部，就把页面带回内容区开头，别停在上一屏的位置。
    try {
      var content = document.querySelector('.account-content');
      if (content) {
        var top = content.getBoundingClientRect().top + window.pageYOffset - 54;
        if (window.pageYOffset > top) window.scrollTo(0, Math.max(0, top));
      }
    } catch (e) {}
  }

  // ---------------------------------------------------------------- 登录态切换

  /** 未登录界面：mode = 'login' | 'reset'。 */
  function showAuth(mode) {
    var reset = mode === 'reset';
    document.body.classList.remove('is-account-member');
    S.signupSeq += 1;
    updateSignupBadge(0);
    resetNotesFrame();
    syncNotesHeight();
    $('authView').hidden = false;
    $('memberView').hidden = true;
    $('loginForm').hidden = reset;
    $('resetForm').hidden = !reset;
    $('loginErr').textContent = '';
    $('resetErr').textContent = '';
    if ($('reloginNotice')) $('reloginNotice').hidden = reset;
    $('authTitle').textContent = reset ? '用绑定手机号重设密码' : '登录个人账户';
    $('authLead').textContent = reset
      ? '核对管理员登记的姓名和手机号，然后设置一个新的登录密码。'
      : '账号由管理员统一开通，本站不开放注册。姓名就是你的登录用户名。';
    syncMessages();
    resetMyPosts();
    window.setTimeout(function () {
      var el = reset ? $('resetName') : $('loginName');
      if (el && !el.value) el.focus();
      else if (!reset && $('loginName').value) $('loginPass').focus();
    }, 40);
  }

  function showMember() {
    document.body.classList.add('is-account-member');
    $('authView').hidden = true;
    $('memberView').hidden = false;
    // 消息卡从游客位置（登录卡下面）挪回右侧「消息」面板的位置。
    var msgSlot = $('msgSlot');
    var card = $('msgCard');
    if (msgSlot && card && card.parentNode !== msgSlot) msgSlot.appendChild(card);
    showPanel(panelFromHash() || 'courses');
    if (S.panel !== 'messages') syncMessages();
  }

  function renderAccount() {
    var a = S.account;
    if (!a) return;
    $('profName').textContent = a.username || '';
    var role = $('profRole');
    var roleText = membershipLabel(a);
    role.textContent = roleText;
    role.className = 'acc-tag' +
      (roleText === '年度会员' ? ' acc-tag--member' :
        (roleText === '会员即将到期' ? ' acc-tag--soon' : (roleText === '会员已过期' ? ' acc-tag--expired' : '')));
    // 用完整账户对象刷新顶栏，保留服务期与管理员身份，避免被简化的登录态写成「学员」。
    if (window.setHeaderAccountIdentity) window.setHeaderAccountIdentity(a);
    if ($('navName')) $('navName').textContent = a.username || '';
    if ($('navRole')) $('navRole').textContent = roleText;
    var avatarChar = String(a.username || '').replace(/^@+/, '').trim().charAt(0).toUpperCase() || '未';
    var avatarDisc = $('accountNavAvatarDisc');
    if (avatarDisc) avatarDisc.setAttribute('data-initial', avatarChar);
    var avatarPick = $('avatarPick');
    if (avatarPick) avatarPick.setAttribute('data-initial', avatarChar);
    var navImg = $('navAvatar');
    if (navImg) navImg.src = C.readLS(C.AVATAR_KEY) || fallbackAvatar();
    $('profPhone').textContent = a.hasPhone ? a.phoneMasked : '未登记手机号';
    var emailText = a.email ? C.maskEmail(a.email) : '未绑定';
    ['profEmail', 'profEmailFact'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.textContent = emailText;
      el.className = a.email ? '' : 'account-muted';
    });
    $('emailSubmit').textContent = a.email ? '更换' : '绑定';
    renderServicePanel();
    $('adminLink').hidden = !a.isAdmin;
    if ($('courseCardAdminLink')) $('courseCardAdminLink').hidden = !a.isAdmin;
    if ($('courseAdminLink')) $('courseAdminLink').hidden = !a.isAdmin;
    if ($('courseSwitchBox')) $('courseSwitchBox').hidden = !a.isAdmin;
    if (a.isAdmin) loadCourseSwitch();
    if (a.isAdmin) loadSignupBadge();
    else updateSignupBadge(0);
  }

  // ---------------------------------------------------------------- 年费服务

  function bjTodayKey() {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  function dateKeyMs(key) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function serviceDaysLeft() {
    if (!S.account) return null;
    var end = dateKeyMs(S.account.serviceExpiresOn);
    if (!isFinite(end)) return null;
    return Math.round((end - dateKeyMs(bjTodayKey())) / 86400000);
  }

  /** 头像旁的会员身份：管理员只显示「年度会员」，其他会员按服务期显示状态。 */
  function membershipLabel(a) {
    if (!a) return '普通账户';
    if (a.isAdmin === true) return '年度会员';
    if (a.member !== true) return '普通账户';
    var end = dateKeyMs(a.serviceExpiresOn);
    if (!isFinite(end)) return '学员账号';
    var days = Math.round((end - dateKeyMs(bjTodayKey())) / 86400000);
    if (days < 0) return '会员已过期';
    if (days <= 7) return '会员即将到期';
    return '年度会员';
  }

  function fmtServicePrice(v) {
    var n = Number(v);
    if (!isFinite(n)) return '—';
    n = Math.round(n * 100) / 100;
    return n % 1 === 0 ? String(n) : n.toFixed(2);
  }

  function serviceRangeText() {
    var a = S.account || {};
    if (!a.serviceExpiresOn) return '未开通';
    return a.serviceStartedOn
      ? a.serviceStartedOn + ' 至 ' + a.serviceExpiresOn
      : '至 ' + a.serviceExpiresOn;
  }

  function renderServicePanel() {
    var a = S.account;
    if (!a) return;
    var startEl = $('serviceStart');
    var endEl = $('serviceEnd');
    if (startEl) startEl.textContent = a.serviceStartedOn || '—';
    if (endEl) endEl.textContent = a.serviceExpiresOn || '—';
    var isMember = a.member === true;
    var days = isMember ? serviceDaysLeft() : null;
    var daysLabel = '剩余';
    var daysNum = '—';
    var daysUnit = isMember ? '天' : '';
    var srText = '未开通年费服务';
    if (days !== null) {
      if (days < 0) {
        daysLabel = '已过期';
        daysNum = String(Math.abs(days));
        srText = '年费服务已过期 ' + Math.abs(days) + ' 天';
      } else if (days === 0) {
        daysNum = '0';
        srText = '年费服务今天到期';
      } else {
        daysNum = String(days);
        srText = '年费服务剩余 ' + days + ' 天';
      }
    } else if (isMember) {
      daysUnit = '未开通';
    }
    if ($('serviceDaysLabel')) $('serviceDaysLabel').textContent = daysLabel;
    if ($('serviceDays')) $('serviceDays').textContent = daysNum;
    if ($('serviceDaysUnit')) $('serviceDaysUnit').textContent = daysUnit;
    if ($('serviceDaysSr')) $('serviceDaysSr').textContent = srText;

    var statusText = '有效中';
    var statusClass = '';
    var hint = '服务有效期内，到期前 7 天内可在这里续费。';
    if (!isMember) {
      statusText = '非学员账号';
      statusClass = 'is-none';
      hint = '当前账号不是学员账号，未开通年费服务。';
    } else if (days === null) {
      statusText = '未开通';
      statusClass = 'is-none';
      hint = '尚未开通年费服务，请联系管理员。';
    } else if (days < 0) {
      statusText = '已过期';
      statusClass = 'is-expired';
      hint = '年费服务已过期，续费后服务期限将从今天重新计算一年。';
    } else if (days < 7) {
      statusText = days === 0 ? '今天到期' : '即将到期';
      statusClass = 'is-soon';
      hint = days === 0
        ? '年费服务今天到期，续费后服务期限将顺延一年。'
        : '年费服务即将到期，请及时续费。';
    }
    var statusEl = $('serviceStatus');
    if (statusEl) {
      statusEl.textContent = statusText;
      statusEl.className = 'account-service__status' + (statusClass ? ' ' + statusClass : '');
    }
    if ($('serviceStateHint')) $('serviceStateHint').textContent = hint;
    var card = $('serviceCard');
    if (card) {
      card.classList.toggle('is-soon', statusClass === 'is-soon');
      card.classList.toggle('is-expired', statusClass === 'is-expired');
      card.classList.toggle('is-none', statusClass === 'is-none');
    }
    var progress = $('serviceProgress');
    if (progress) {
      var p = 0;
      var pStart = dateKeyMs(a.serviceStartedOn);
      var pEnd = dateKeyMs(a.serviceExpiresOn);
      var pNow = dateKeyMs(bjTodayKey());
      if (isFinite(pStart) && isFinite(pEnd) && pEnd > pStart) {
        p = ((pNow - pStart) / (pEnd - pStart)) * 100;
      } else if (isFinite(pEnd) && pNow >= pEnd) {
        p = 100;
      }
      progress.style.width = Math.max(0, Math.min(100, p)).toFixed(1) + '%';
    }

    // 续费按钮只在剩余不足 7 天（含已过期）时出现；无到期日 / 非学员不显示。
    var btn = $('serviceRenewBtn');
    if (btn) btn.hidden = !(isMember && days !== null && days < 7);
  }

  /** 年费续费提醒：剩余不足 7 天时以「消息」形式出现（已读后同一到期日不再重复）。 */
  function serviceReminderItem() {
    var a = S.account;
    if (!a || a.member !== true) return null;
    var days = serviceDaysLeft();
    if (days === null || days >= 7) return null;
    var expiresOn = String(a.serviceExpiresOn || '');
    if (!expiresOn) return null;
    if (String(a.serviceReminderReadOn || '') === expiresOn) return null;
    var title = days < 0 ? '年费服务已到期' : days === 0 ? '年费服务今天到期' : '年费服务即将到期';
    var tail = days < 0
      ? '已过期 ' + Math.abs(days) + ' 天，请及时续费。'
      : days === 0 ? '今天到期，请及时续费。' : '还剩 ' + days + ' 天，请及时续费。';
    return {
      id: 'service:' + expiresOn,
      source: 'service',
      expiresOn: expiresOn,
      createdAt: Date.now(),
      title: title,
      content: '你的年费服务将于 ' + expiresOn + ' 到期，' + tail
    };
  }

  var serviceRenewBusy = false;
  var serviceRenewPriceNow = 0;

  function setServiceRenewMsg(text) {
    var el = $('serviceRenewMsg');
    if (el) el.textContent = text || '';
  }

  function closeServiceRenewDialog() {
    var dlg = $('serviceRenewDialog');
    if (!dlg) return;
    if (typeof dlg.close === 'function') {
      if (dlg.open) dlg.close();
    } else {
      dlg.removeAttribute('open');
    }
  }

  function openServiceRenewDialog() {
    if (!S.account) return;
    if (S.account.member !== true) {
      C.toast('当前账号不是学员账号，不能续费年费服务');
      return;
    }
    var btn = $('serviceRenewBtn');
    if (btn) btn.disabled = true;
    C.api('courseInfo').then(function (info) {
      if (btn) btn.disabled = false;
      if (!info || !info.ok) throw new Error('course_info');
      serviceRenewPriceNow = Number(info.price) || 0;
      $('serviceRenewPrice').textContent = fmtServicePrice(serviceRenewPriceNow);
      $('serviceRenewName').textContent = S.account.username || '—';
      $('serviceRenewPhone').textContent = S.account.phoneMasked || '—';
      $('serviceRenewCurrent').textContent = serviceRangeText();
      setServiceRenewMsg('');
      var dlg = $('serviceRenewDialog');
      if (!dlg) return;
      if (typeof dlg.showModal === 'function') {
        if (!dlg.open) dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    }).catch(function () {
      if (btn) btn.disabled = false;
      C.toast('当前价格获取失败，请稍后重试');
    });
  }

  function submitServiceRenew() {
    if (!S.account || serviceRenewBusy) return;
    serviceRenewBusy = true;
    var paidBtn = $('serviceRenewPaid');
    if (paidBtn) {
      paidBtn.disabled = true;
      paidBtn.textContent = '处理中…';
    }
    setServiceRenewMsg('');
    var expected = S.account.serviceExpiresOn || '';
    C.api('tradeServiceRenew', { expectedExpiresOn: expected }).then(function (j) {
      serviceRenewBusy = false;
      if (paidBtn) {
        paidBtn.disabled = false;
        paidBtn.textContent = '已付费';
      }
      S.account.serviceStartedOn = j.serviceStartedOn || S.account.serviceStartedOn || '';
      S.account.serviceExpiresOn = j.serviceExpiresOn || S.account.serviceExpiresOn || '';
      S.account.serviceReminderReadOn = '';
      if (window.setHeaderAccountIdentity) window.setHeaderAccountIdentity(S.account);
      renderServicePanel();
      S.msgs = S.msgs.filter(function (x) { return x.source !== 'service'; });
      renderMessages();
      closeServiceRenewDialog();
      var expiryEl = $('serviceRenewNewExpiry');
      if (expiryEl) expiryEl.textContent = j.serviceExpiresOn || '';
      var priceEl = $('serviceRenewSuccessPrice');
      if (priceEl) {
        priceEl.textContent = j.price
          ? '本次续费金额 ¥' + fmtServicePrice(j.price) + '（一年）'
          : '';
      }
      var success = $('serviceRenewSuccessDialog');
      if (success) {
        if (typeof success.showModal === 'function') {
          if (!success.open) success.showModal();
        } else {
          success.setAttribute('open', '');
        }
      }
    }).catch(function (e) {
      serviceRenewBusy = false;
      if (paidBtn) {
        paidBtn.disabled = false;
        paidBtn.textContent = '已付费';
      }
      var code = e && e.code ? e.code : '';
      if (code === 'not_member') {
        setServiceRenewMsg('当前账号不是学员账号，无法续费年费服务。');
      } else {
        setServiceRenewMsg(C.msgOf(code));
      }
    });
  }

  function closeServiceRenewSuccess() {
    var dlg = $('serviceRenewSuccessDialog');
    if (!dlg) return;
    if (typeof dlg.close === 'function') {
      if (dlg.open) dlg.close();
    } else {
      dlg.removeAttribute('open');
    }
  }

  function applyCourseSwitch(open, busy) {
    var checkbox = $('courseSwitchToggle');
    var state = $('courseSwitchState');
    var label = $('courseSwitchLabel');
    if (checkbox) {
      checkbox.checked = open === true;
      checkbox.disabled = busy === true;
    }
    if (state) {
      state.textContent = open
        ? '正在报名中，学员可以通过菜单进入网课报名。'
        : '报名还未开启，网课报名菜单已隐藏。';
    }
    if (label) label.textContent = open ? '正在报名中' : '报名还未开启';
    if (window.setCourseMenuVisible) window.setCourseMenuVisible(open === true);
  }

  function loadCourseSwitch() {
    if (!S.account || !S.account.isAdmin) return;
    var seq = ++S.courseSwitchSeq;
    var checkbox = $('courseSwitchToggle');
    if (checkbox) checkbox.disabled = true;
    if ($('courseSwitchState')) $('courseSwitchState').textContent = '正在读取报名状态…';
    if ($('courseSwitchLabel')) $('courseSwitchLabel').textContent = '读取中';
    C.api('courseInfo').then(function (j) {
      if (seq !== S.courseSwitchSeq || !S.account || !S.account.isAdmin) return;
      applyCourseSwitch(j.registrationOpen === true, false);
    }).catch(function () {
      if (seq !== S.courseSwitchSeq) return;
      if ($('courseSwitchState')) $('courseSwitchState').textContent = '读取报名状态失败，请稍后重试。';
      if ($('courseSwitchLabel')) $('courseSwitchLabel').textContent = '读取失败';
    });
  }

  function onCourseSwitchChange() {
    var checkbox = $('courseSwitchToggle');
    if (!checkbox || !S.account || !S.account.isAdmin || S.courseSwitchBusy) return;
    var next = checkbox.checked === true;
    var previous = !next;
    S.courseSwitchBusy = true;
    applyCourseSwitch(next, true);
    C.api('tradeCourseAdminRegistration', { open: next }).then(function (j) {
      S.courseSwitchBusy = false;
      applyCourseSwitch(j.registrationOpen === true, false);
      C.toast(j.registrationOpen === true ? '已开启网课报名' : '已关闭网课报名');
    }).catch(function (e) {
      S.courseSwitchBusy = false;
      applyCourseSwitch(previous, false);
      C.toast('报名开关保存失败：' + C.msgOf(e && e.code));
    });
  }

  function loadAccount() {
    return C.api('tradeAccountGet').then(function (j) {
      S.account = j.account || null;
      if (!S.account) {
        C.clearLogin();
        showAuth(query('reset') === '1' ? 'reset' : 'login');
        return;
      }
      C.writeLS(C.USER_KEY, S.account.username || '');
      renderAccount();
      showMember();
      loadAvatar();
    }).catch(function (e) {
      if (e && e.code === 'unauthorized') {
        S.account = null;
        C.clearLogin();
        var authMode = query('reset') === '1' ? 'reset' : 'login';
        showAuth(authMode);
        if (authMode !== 'reset') $('loginErr').textContent = C.msgOf('unauthorized');
        return;
      }
      S.account = null;
      C.toast('账户加载失败：' + C.msgOf(e && e.code));
      showAuth('login');
      $('loginErr').textContent = '账户信息加载失败，请刷新页面重试';
    });
  }

  // ---------------------------------------------------------------- 登录

  function afterLogin(j) {
    try {
      if (j && j.username) localStorage.setItem('chan:anno:name', j.username);
    } catch (e) {}
    // 不把密码留在页面的输入框里：退出后回到登录表单时是空的。
    $('loginPass').value = '';
    if (S.next === 'notes') {
      window.location.href = (C.CFG.rel || '') + 'notes/index.html';
      return;
    }
    if (S.next === 'admin') {
      window.location.href = 'admin.html';
      return;
    }
    if (S.next === 'courseAdmin') {
      window.location.href = 'course-admin.html';
      return;
    }
    if (S.next === 'questions' || S.next === 'ask') {
      window.location.href = (C.CFG.rel || '') + 'index.html' +
        (S.next === 'ask' ? '#ask' : '');
      return;
    }
    if (S.next === 'user') {
      var whoUid = query('uid') || '';
      var whoName = query('name') || '';
      window.location.href = (C.CFG.rel || '') + 'questions/user.html' +
        (whoUid
          ? '?uid=' + encodeURIComponent(whoUid)
          : (whoName ? '?name=' + encodeURIComponent(whoName) : ''));
      return;
    }
    if (S.next === 'question') {
      var qid = query('qid') || '';
      var rid = query('reply') || '';
      window.location.href = /^[A-Za-z0-9_-]{1,64}$/.test(qid)
        ? (C.CFG.rel || '') + 'questions/detail.html?id=' + encodeURIComponent(qid) +
          (/^[A-Za-z0-9_-]{1,64}$/.test(rid) ? '&reply=' + encodeURIComponent(rid) : '') +
          '#replyForm'
        : (C.CFG.rel || '') + 'index.html';
      return;
    }
    S.next = '';
    try {
      // 保留 #security / #messages 这类子页面定位：从登录卡登录后仍停在同一子菜单。
      history.replaceState(null, '', window.location.pathname + (window.location.hash || ''));
    } catch (e) {}
    return loadAccount().then(function () {
      if (!S.account) return;
      C.toast('登录成功');
    });
  }

  function loginSubmit(e) {
    e.preventDefault();
    var name = ($('loginName').value || '').trim();
    var pwd = $('loginPass').value || '';
    var box = $('loginErr');
    box.textContent = '';
    if (!name) { box.textContent = '请填写姓名（用户名）'; $('loginName').focus(); return; }
    if (!pwd) { box.textContent = '请填写密码'; $('loginPass').focus(); return; }
    var btn = $('loginSubmit');
    btn.disabled = true;
    btn.textContent = '登录中…';
    C.api('tradeLogin', { username: name, password: pwd }).then(function (j) {
      C.writeLS(C.TOKEN_KEY, j.token);
      C.writeLS(C.USER_KEY, j.username || name);
      return afterLogin(j);
    }).catch(function (e) {
      box.textContent = C.msgOf(e && e.code);
      if (e && e.code === 'wrong_password') $('loginPass').select();
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '登录';
    });
  }

  // ---------------------------------------------------------------- 手机号重设密码

  function resetSubmit(e) {
    e.preventDefault();
    var name = ($('resetName').value || '').trim();
    var phone = String($('resetPhone').value || '').replace(/[\s\-()（）]/g, '');
    var pwd = $('resetPass').value || '';
    var pwd2 = $('resetPass2').value || '';
    var box = $('resetErr');
    box.textContent = '';
    if (!name) { box.textContent = '请填写姓名（用户名）'; $('resetName').focus(); return; }
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      box.textContent = '请填写开通时登记的 11 位手机号';
      $('resetPhone').focus();
      return;
    }
    if (pwd.length < 6 || pwd.length > 64) {
      box.textContent = '新密码需要 6-64 位';
      $('resetPass').focus();
      return;
    }
    if (pwd !== pwd2) { box.textContent = '两次输入的新密码不一致'; $('resetPass2').focus(); return; }
    var btn = $('resetSubmit');
    btn.disabled = true;
    btn.textContent = '重设中…';
    C.api('tradeResetPasswordByPhone', {
      username: name,
      phone: phone,
      newPassword: pwd
    }).then(function (j) {
      C.toast('密码已重设，请用新密码登录');
      $('resetPass').value = '';
      $('resetPass2').value = '';
      $('resetPhone').value = '';
      $('loginName').value = j.username || name;
      $('loginPass').value = '';
      showAuth('login');
      $('loginPass').focus();
    }).catch(function (err) {
      box.textContent = C.msgOf(err && err.code);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '重设密码';
    });
  }

  // ---------------------------------------------------------------- 头像

  function fallbackAvatar() {
    return (C.CFG.rel || '') + 'assets/icon.png';
  }

  function applyAvatar(src) {
    var img = $('accountAvatar');
    if (img) img.src = src || fallbackAvatar();
    var navImg = $('navAvatar');
    if (navImg) navImg.src = src || fallbackAvatar();
    C.setAvatarCached(src || '');
  }

  function loadAvatar() {
    var cached = C.readLS(C.AVATAR_KEY) || '';
    applyAvatar(cached);
    C.api('tradeAvatarGet').then(function (j) {
      // 云端没有头像就清掉本地缓存，避免换账号后还显示上一个人的头像
      applyAvatar((j && j.avatar) || '');
    }).catch(function () {});
  }

  function compressAvatar(file) {
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type || '')) {
        reject(C.err('bad_image'));
        return;
      }
      if (file.size > 25 * 1024 * 1024) {
        reject(C.err('too_large'));
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        try {
          var size = 96;
          var c = document.createElement('canvas');
          c.width = size;
          c.height = size;
          var ctx = c.getContext('2d');
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, size, size);
          var scale = Math.max(size / img.width, size / img.height);
          var w = img.width * scale;
          var h = img.height * scale;
          ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
          resolve(c.toDataURL('image/jpeg', 0.82));
        } catch (e) {
          reject(C.err('bad_image'));
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(C.err('bad_image'));
      };
      img.src = url;
    });
  }

  function changeAvatar(file) {
    compressAvatar(file).then(function (dataUrl) {
      if (dataUrl.length > 60000) throw C.err('too_large');
      return C.api('tradeAvatarSet', { avatar: dataUrl }).then(function () {
        applyAvatar(dataUrl);
        C.toast('头像已更新');
      });
    }).catch(function (e) {
      C.toast(C.msgOf(e && e.code));
    });
  }

  // ---------------------------------------------------------------- 修改密码

  function changePassword(e) {
    e.preventDefault();
    var oldPwd = $('oldPass').value || '';
    var np = $('newPass').value || '';
    var np2 = $('newPass2').value || '';
    var box = $('pwdErr');
    box.textContent = '';
    if (!oldPwd) { box.textContent = '请填写原密码'; $('oldPass').focus(); return; }
    if (np.length < 6 || np.length > 64) {
      box.textContent = '新密码需要 6-64 位';
      $('newPass').focus();
      return;
    }
    if (np !== np2) { box.textContent = '两次输入的新密码不一致'; $('newPass2').focus(); return; }
    if (np === oldPwd) { box.textContent = '新密码不能和原密码相同'; $('newPass').focus(); return; }
    var btn = $('pwdSubmit');
    btn.disabled = true;
    btn.textContent = '修改中…';
    C.api('tradePasswordChange', { oldPassword: oldPwd, newPassword: np }).then(function () {
      $('oldPass').value = '';
      $('newPass').value = '';
      $('newPass2').value = '';
      if (S.account) S.account.mustChangePassword = false;
      C.toast('密码已修改，其它设备需要重新登录');
    }).catch(function (err) {
      box.textContent = C.msgOf(err && err.code);
      if (err && err.code === 'wrong_password') $('oldPass').select();
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '修改密码';
    });
  }

  // ---------------------------------------------------------------- 绑定邮箱

  /** 进入「绑定邮箱」面板时重置表单（邮箱输入、验证码、倒计时、错误提示）。 */
  function resetEmailForm() {
    $('emailErr').textContent = '';
    $('emailInput').value = '';
    $('emailCode').value = '';
    $('emailCode').placeholder = '收到的验证码';
    if (S.email.timer) { clearInterval(S.email.timer); S.email.timer = 0; }
    $('emailSend').disabled = false;
    $('emailSend').textContent = '获取验证码';
    $('emailSubmit').textContent = S.account && S.account.email ? '更换' : '绑定';
  }

  function emailValue() {
    return String($('emailInput').value || '').trim().toLowerCase();
  }

  function sendEmailCode() {
    var email = emailValue();
    var box = $('emailErr');
    box.textContent = '';
    if (!C.isEmail(email)) { box.textContent = '请填正确的邮箱'; $('emailInput').focus(); return; }
    var btn = $('emailSend');
    btn.disabled = true;
    btn.textContent = '发送中…';
    C.api('tradeEmailCode', { email: email, scene: 'bind' }).then(function (j) {
      S.email.id = j.id || email;
      S.email.email = email;
      C.toast('验证码已发到 ' + (j.display || C.maskEmail(email)));
      var left = 60;
      btn.textContent = left + 's';
      if (S.email.timer) clearInterval(S.email.timer);
      S.email.timer = setInterval(function () {
        left -= 1;
        if (left <= 0) {
          clearInterval(S.email.timer);
          S.email.timer = 0;
          btn.disabled = false;
          btn.textContent = '重新获取';
        } else {
          btn.textContent = left + 's';
        }
      }, 1000);
    }).catch(function (e) {
      btn.disabled = false;
      btn.textContent = '获取验证码';
      box.textContent = C.msgOf(e && e.code);
    });
  }

  function submitEmail(e) {
    e.preventDefault();
    var email = emailValue();
    var code = String($('emailCode').value || '').trim();
    var box = $('emailErr');
    box.textContent = '';
    if (!C.isEmail(email)) { box.textContent = '请填正确的邮箱'; return; }
    if (!S.email.id || S.email.email !== email) {
      box.textContent = '请先点「获取验证码」';
      return;
    }
    if (!/^\d{4,8}$/.test(code)) { box.textContent = '请填收到的验证码'; return; }
    var btn = $('emailSubmit');
    btn.disabled = true;
    btn.textContent = '提交中…';
    C.api('tradeEmailConfirm', { id: S.email.id, code: code, scene: 'bind' }).then(function (j) {
      if (S.account) S.account.email = j.email || email;
      var oldTimer = S.email.timer;
      S.email = { id: '', email: '', timer: 0 };
      if (oldTimer) clearInterval(oldTimer);
      resetEmailForm();
      renderAccount();
      C.toast('邮箱已绑定：' + C.maskEmail(j.email || email));
    }).catch(function (err) {
      box.textContent = C.msgOf(err && err.code);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = S.account && S.account.email ? '更换' : '绑定';
    });
  }

  // ---------------------------------------------------------------- 读书会消息

  function chanCreds() {
    var id = C.readLS('chan:anno:id');
    var secret = C.readLS('chan:anno:secret');
    return id && secret ? { clientId: id, clientSecret: secret } : null;
  }

  function emptyHint(html) {
    var p = h('p', 'acc-msg-empty');
    p.innerHTML = html;
    return p;
  }

  function renderMessages() {
    var list = $('msgList');
    if (!list) return;
    updateMsgBadge();
    list.innerHTML = '';
    if (!S.msgs.length) {
      list.appendChild(h('p', 'acc-msg-empty', S.account ? '暂无消息' : '暂无待处理消息'));
      return;
    }
    S.msgs.forEach(function (item) {
      var isCommunity = item.source === 'community';
      var isService = item.source === 'service';
      var isMention = isCommunity && item.type === 'mention';
      var isQuestion = isCommunity && item.type === 'question';
      var card = h('article', 'acc-msg-item');
      if (isMention) card.classList.add('acc-msg-item--mention');
      if (isQuestion) card.classList.add('acc-msg-item--question');
      if (isService) card.classList.add('acc-msg-item--service');
      var head = h('div', 'acc-msg-head');
      var whoName = '';
      var user = null;
      if (isService) {
        whoName = '年费服务';
        head.appendChild(h('span', 'acc-msg-avatar acc-msg-avatar--service', '续'));
      } else if (isCommunity) {
        user = C.userMeta(item.actorUid, item.actorName, item.actorRole);
        whoName = user.name;
        if (item.actorAvatar) {
          var av = document.createElement('img');
          av.className = 'acc-msg-avatar acc-msg-avatar--img';
          av.src = item.actorAvatar;
          av.alt = '';
          head.appendChild(av);
        } else {
          head.appendChild(h('span', 'acc-msg-avatar acc-msg-avatar--letter', whoName.charAt(0) || '匿'));
        }
      } else {
        whoName = String(item.name || '匿名读者').replace(/^@+/, '');
        head.appendChild(h('span', 'acc-msg-avatar', whoName.charAt(0) || '匿'));
      }
      var meta = h('div', 'acc-msg-meta');
      var nameRow = h('div', 'acc-msg-name');
      nameRow.appendChild(h('b', '', whoName));
      if (isCommunity && user) {
        nameRow.appendChild(h('span', 'acc-msg-role acc-msg-role--' + user.role, user.label));
      }
      if (isService) nameRow.appendChild(h('span', 'acc-msg-role acc-msg-role--service', '提醒'));
      meta.appendChild(nameRow);
      meta.appendChild(h('span', '', (isService ? '个人账户' : isCommunity ? '缠学社区' : '第 ' + item.lessonNo + ' 课') + ' · ' + C.fmtDate(item.createdAt)));
      head.appendChild(meta);
      card.appendChild(head);
      if (isService) {
        card.appendChild(h('p', 'acc-msg-service-title', item.title || '年费服务提醒'));
      } else if (isCommunity) {
        var what = '';
        if (isMention) {
          what = item.replyId ? '在回复中 @ 了你' : '在帖子中 @ 了你';
        } else if (isQuestion) {
          what = '向你提了一个问题';
        } else if (item.parentId) {
          what = '回复了你的回复';
        } else {
          what = item.targetType === 'note' ? '回复了你的笔记' : '回复了你的帖子';
        }
        card.appendChild(h('p', 'acc-msg-replyto', what));
        if (item.targetType === 'note' && item.targetTitle) {
          card.appendChild(h('p', 'acc-msg-target', '笔记：' + item.targetTitle));
        }
      } else if (item.replyToName) {
        card.appendChild(h('p', 'acc-msg-replyto', '回复 ' + String(item.replyToName).replace(/^@+/, '')));
      }
      if (item.content) card.appendChild(h('p', 'acc-msg-body', item.content));
      if (isCommunity) {
        if (Number(item.imageCount) > 0) {
          card.appendChild(h('p', 'acc-msg-note', '含 ' + item.imageCount + ' 张图片，查看原文可见'));
        }
      } else if (item.images && item.images.length) {
        card.appendChild(h('p', 'acc-msg-note', '含 ' + item.images.length + ' 张图片，查看原文可见'));
      } else if (item.imagesHidden) {
        card.appendChild(h('p', 'acc-msg-note', '还有图片，查看原文可见'));
      }
      var acts = h('div', 'acc-msg-acts');
      var mark = h('button', '', '标记已读');
      mark.type = 'button';
      mark.addEventListener('click', function () { markMsgRead(item, mark); });
      var open = h('button', 'is-primary', isService ? '立即续费' : '查看原文');
      open.type = 'button';
      open.addEventListener('click', function () {
        if (isService) openServiceRenewDialog();
        else openOriginal(item);
      });
      acts.appendChild(mark);
      acts.appendChild(open);
      card.appendChild(acts);
      if (isQuestion) {
        var replyBox = h('div', 'acc-msg-reply');
        replyBox.appendChild(h('p', 'acc-msg-reply__hint', '回复会直接发到缠学社区这个帖子里'));
        var replyComposer = Q.composer({
          placeholder: '直接回复这个问题…（可直接粘贴截图）',
          ariaLabel: '直接回复 ' + whoName + ' 的提问',
          submitLabel: '回复',
          busyLabel: '回复中…',
          submitClass: 'acc-btn--primary acc-btn--small',
          draftKey: 'huideng.qa.draft.account.reply.v1.' +
            encodeURIComponent(C.readLS(C.USER_KEY) || '') + '.' +
            encodeURIComponent(String(item.id || item.questionId || '')),
          onSubmit: function (blocks) {
            return C.api('qaReply', { questionId: item.questionId, blocks: blocks }).then(function () {
              return C.api('qaInboxRead', { id: item.id }).catch(function () {}).then(function () {
                // 后端回复后会把本帖的未读提醒都标已读，这里同步移除同一帖子的消息
                S.msgs = S.msgs.filter(function (x) {
                  return x.id !== item.id &&
                    !(x.source === 'community' && item.questionId && x.questionId === item.questionId);
                });
                renderMessages();
                C.toast('回复已发布');
              });
            });
          }
        });
        replyComposer.el.classList.add('acc-msg-reply__composer');
        replyBox.appendChild(replyComposer.el);
        card.appendChild(replyBox);
      }
      list.appendChild(card);
    });
  }

  function loadMessages() {
    var list = $('msgList');
    if (!list) return;
    var creds = chanCreds();
    var logged = !!S.account;
    msgLastLoadAt = Date.now();
    $('msgRefresh').hidden = !(creds || logged);
    if (!creds && !logged) {
      S.msgSeq += 1;
      S.msgs = [];
      renderMessages();
      return;
    }
    S.msgSeq += 1;
    var seq = S.msgSeq;
    if (!S.msgs.length) {
      list.innerHTML = '';
      list.appendChild(h('p', 'acc-msg-empty', '正在加载消息…'));
    }
    var chanPromise = creds ? C.api('getChanMessageInbox', creds).then(function (j) {
      return ((j && j.items) || []).map(function (x) {
        x.source = 'chan';
        return x;
      });
    }).catch(function () { return null; }) : Promise.resolve([]);
    var qaPromise = logged ? C.api('qaInbox').then(function (j) {
      return ((j && j.items) || []).map(function (x) {
        x.source = 'community';
        return x;
      });
    }).catch(function () { return null; }) : Promise.resolve([]);
    Promise.all([chanPromise, qaPromise]).then(function (res) {
      if (seq !== S.msgSeq) return;
      if (res[0] === null && res[1] === null) {
        list.innerHTML = '';
        list.appendChild(h('p', 'acc-msg-empty', '消息加载失败，稍后再试'));
        return;
      }
      S.msgs = (res[0] || []).concat(res[1] || []).sort(function (a, b) {
        return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
      });
      var reminder = serviceReminderItem();
      if (reminder) S.msgs.unshift(reminder);
      renderMessages();
    });
  }

  function refreshMessagesIfStale() {
    if (document.hidden) return;
    if (!S.account && !C.hasChanIdentity()) return;
    if (Date.now() - msgLastLoadAt < 60000) return;
    loadMessages();
  }

  function updateMsgBadge() {
    var b = $('navMsgBadge');
    var n = S.msgs.length;
    if (b) {
      b.textContent = n > 99 ? '99+' : String(n);
      b.hidden = n <= 0;
    }
    window.__avatarBadgeFromAccount = true;
    if (window.setAvatarUnreadBadge) window.setAvatarUnreadBadge(n);
  }

  /** 新报名待处理角标：左侧「报名管理」绿色角标 + 右上角头像的绿色角标。 */
  function updateSignupBadge(count) {
    var n = Math.max(0, Number(count) || 0);
    S.signupPending = n;
    var b = $('navSignupBadge');
    if (b) {
      b.textContent = n > 99 ? '99+' : String(n);
      b.hidden = n <= 0;
    }
    var link = $('courseAdminLink');
    if (link) {
      link.title = n > 0 ? '报名管理 · ' + n + ' 条新报名待处理' : '报名管理';
      link.setAttribute('aria-label', n > 0 ? '报名管理，' + n + ' 条新报名待处理' : '报名管理');
    }
    window.__avatarSignupBadgeFromAccount = true;
    if (window.setAvatarSignupBadge) window.setAvatarSignupBadge(n);
  }

  function loadSignupBadge() {
    if (!S.account || !S.account.isAdmin) {
      updateSignupBadge(0);
      return;
    }
    var seq = ++S.signupSeq;
    S.signupLastLoadAt = Date.now();
    C.api('tradeCourseAdminPendingCount').then(function (j) {
      if (seq !== S.signupSeq || !S.account || !S.account.isAdmin) return;
      updateSignupBadge(j && j.pendingCount);
    }).catch(function () {});
  }

  function refreshSignupBadgeIfStale() {
    if (document.hidden) return;
    if (!S.account || !S.account.isAdmin) return;
    if (Date.now() - S.signupLastLoadAt < 60000) return;
    loadSignupBadge();
  }

  /**
   * 消息卡的位置 / 显隐：
   *  - 已登录：它属于右侧「消息」面板，显隐交给 showPanel；先拉一次消息给左侧菜单显示未读数。
   *  - 未登录但本机有读书会身份：挪到登录卡下面显示（和以前一样能看读书会回复消息）。
   *  - 未登录且没有读书会身份：隐藏。
   */
  function syncMessages() {
    var card = $('msgCard');
    if (!card) return;
    var has = C.hasChanIdentity();
    if (!S.account) {
      var guestSlot = $('guestMsgSlot');
      if (guestSlot && card.parentNode !== guestSlot) guestSlot.appendChild(card);
      if (!has) {
        S.msgSeq += 1;
        S.msgs = [];
        renderMessages();
        card.hidden = true;
        return;
      }
      card.hidden = false;
      loadMessages();
      return;
    }
    var slot = $('msgSlot');
    if (slot && card.parentNode !== slot) slot.appendChild(card);
    if (S.panel === 'messages' || has || S.account) loadMessages();
    else renderMessages();
  }

  function markMsgRead(item, btn) {
    if (!item) return;
    var creds = chanCreds();
    btn.disabled = true;
    btn.textContent = '标记中…';
    function done() {
      S.msgs = S.msgs.filter(function (x) { return x.id !== item.id; });
      renderMessages();
      C.toast('已标记已读');
    }
    function failed() {
      btn.disabled = false;
      btn.textContent = '标记已读';
      C.toast('标记失败，请稍后再试');
    }
    if (item.source === 'service') {
      C.api('tradeServiceReminderRead', { expiresOn: item.expiresOn }).then(function () {
        if (S.account) S.account.serviceReminderReadOn = item.expiresOn;
        done();
      }).catch(failed);
      return;
    }
    if (item.source === 'community') {
      C.api('qaInboxRead', { id: item.id }).then(done).catch(failed);
      return;
    }
    if (!creds) { failed(); return; }
    C.api('markChanInboxRead', {
      clientId: creds.clientId,
      clientSecret: creds.clientSecret,
      messageId: item.id
    }).then(done).catch(failed);
  }

  /** 交给首页：它已经有一套「切到缠论 + 打开对应课 / 楼层」的逻辑。 */
  function openOriginal(item) {
    if (!item) return;
    if (item.source === 'community') {
      var url = (C.CFG.rel || '') + 'questions/detail.html?id=' + encodeURIComponent(item.questionId || '');
      if (item.replyId) url += '#reply-' + encodeURIComponent(item.replyId);
      window.location.href = url;
      return;
    }
    try {
      sessionStorage.setItem('huideng.pendingChanMsg', JSON.stringify(item));
    } catch (e) {}
    window.location.href = (C.CFG.rel || '') + 'questions/index.html#chan';
  }

  // ---------------------------------------------------------------- 我的帖子

  function flatText(value) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  }

  var POST_ICON_REPLY = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 11.5a8 8 0 0 1-11.8 7.1L3.5 20l1.5-4.2A8 8 0 1 1 20 11.5Z"/></svg>';
  var POST_ICON_VIEW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/></svg>';

  /** 和缠学社区帖子卡片相同的「图标 + 数字」统计（读屏用 aria-label）。 */
  function postStat(kind, count) {
    var label = kind === 'reply' ? '回复' : '浏览';
    var el = h('span', 'my-post-stat my-post-stat--' + kind);
    el.setAttribute('aria-label', label + ' ' + (Number(count) || 0));
    el.innerHTML = (kind === 'reply' ? POST_ICON_REPLY : POST_ICON_VIEW) +
      '<span class="my-post-stat__num"></span>';
    el.querySelector('.my-post-stat__num').textContent = String(Number(count) || 0);
    return el;
  }

  function resetMyPosts() {
    S.posts = [];
    S.postsStats = null;
    S.postsLoading = false;
    S.postsError = '';
    S.postsSeq += 1;
    renderMyPosts();
  }

  function renderMyPosts() {
    var list = $('myPostsList');
    if (!list) return;
    var stats = $('myPostsStats');
    list.innerHTML = '';
    if (stats) {
      stats.innerHTML = '';
      stats.hidden = true;
    }
    if (!S.account) {
      list.appendChild(h('p', 'acc-msg-empty', '登录后查看你在缠学社区发布的帖子。'));
      return;
    }
    if (S.postsLoading && !S.posts.length) {
      list.appendChild(h('p', 'acc-msg-empty', '正在加载帖子…'));
      return;
    }
    if (S.postsError && !S.posts.length) {
      list.appendChild(h('p', 'acc-msg-empty', '帖子加载失败，稍后再试。'));
      return;
    }
    if (!S.posts.length) {
      list.appendChild(h('p', 'acc-msg-empty', '还没有在缠学社区发布过帖子。'));
      return;
    }
    if (stats && S.postsStats) {
      stats.hidden = false;
      stats.appendChild(h('span', '', '帖子 ' + (Number(S.postsStats.posts) || 0)));
      stats.appendChild(postStat('reply', S.postsStats.replies));
      stats.appendChild(postStat('view', S.postsStats.views));
    }
    S.posts.forEach(function (post) {
      var card = h('article', 'my-post');
      var head = h('div', 'my-post__head');
      var time = document.createElement('time');
      time.dateTime = new Date(Number(post.createdAt) || 0).toISOString();
      time.textContent = C.fmtDate(post.createdAt);
      var meta = h('span', 'my-post__meta');
      meta.appendChild(time);
      if (Number(post.editedAt) > 0) meta.appendChild(h('span', 'my-post__edited', '已编辑'));
      head.appendChild(meta);
      var actions = h('div', 'my-post__actions');
      var edit = h('button', 'my-post__edit', '编辑');
      edit.type = 'button';
      edit.setAttribute('aria-label', '编辑这篇帖子');
      edit.addEventListener('click', function () { openPostEdit(post); });
      actions.appendChild(edit);
      var del = h('button', 'my-post__delete', '删除');
      del.type = 'button';
      del.setAttribute('aria-label', '删除这篇帖子');
      del.addEventListener('click', function () { deleteMyPost(post, del); });
      actions.appendChild(del);
      head.appendChild(actions);
      card.appendChild(head);

      var href = (C.CFG.rel || '') + 'questions/detail.html?id=' + encodeURIComponent(post.id);
      var excerpt = h('a', 'my-post__excerpt', flatText(post.excerpt) || (Number(post.imageCount) > 0 ? '图片帖子' : '（无文字内容）'));
      excerpt.href = href;
      card.appendChild(excerpt);

      var postStats = h('div', 'my-post__stats');
      postStats.appendChild(postStat('reply', post.replyCount));
      postStats.appendChild(postStat('view', post.viewCount));
      card.appendChild(postStats);
      list.appendChild(card);
    });
  }

  function setPostEditMsg(text) {
    var msg = $('postEditMsg');
    if (!msg) return;
    msg.textContent = text || '';
    msg.hidden = !text;
  }

  function closePostEdit() {
    if (Q && Q.closeTagSuggest) Q.closeTagSuggest(false);
    var dialog = $('postEditDialog');
    postEditingId = '';
    var save = $('postEditSave');
    if (save) {
      save.disabled = false;
      save.textContent = '保存修改';
    }
    if (dialog && dialog.open && dialog.close) dialog.close();
    else if (dialog) dialog.removeAttribute('open');
  }

  function openPostEdit(post) {
    if (!post || !post.id || !S.account) return;
    var dialog = $('postEditDialog');
    var input = $('postEditText');
    if (!dialog || !input) return;
    postEditingId = post.id;
    input.value = String(post.content || '');
    var note = $('postEditNote');
    if (note) {
      var n = Number(post.imageCount) || 0;
      note.textContent = n > 0 ? '原帖中有 ' + n + ' 张图片，修改文字时图片和原位置会保留。' : '';
      note.hidden = n <= 0;
    }
    setPostEditMsg('');
    try { dialog.showModal(); } catch (e) { dialog.setAttribute('open', ''); }
    window.setTimeout(function () {
      try {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      } catch (e) {}
    }, 30);
  }

  function submitPostEdit() {
    if (!postEditingId || !S.account) return;
    var input = $('postEditText');
    var save = $('postEditSave');
    var id = postEditingId;
    var old = null;
    S.posts.forEach(function (p) { if (p.id === id) old = p; });
    if (!old || !input) return;
    var text = String(input.value || '').replace(/\r\n?/g, '\n').trim();
    if (!text && !(Number(old.imageCount) > 0)) {
      setPostEditMsg('帖子内容不能为空');
      input.focus();
      return;
    }
    if (text === String(old.content || '').replace(/\r\n?/g, '\n').trim()) {
      closePostEdit();
      return;
    }
    if (save) {
      save.disabled = true;
      save.textContent = '保存中…';
    }
    setPostEditMsg('');
    C.api('qaEdit', { id: id, content: text }).then(function (j) {
      S.posts.forEach(function (p) {
        if (p.id !== id) return;
        if (j && j.content != null) p.content = String(j.content);
        if (j && j.excerpt != null) p.excerpt = String(j.excerpt);
        p.updatedAt = Number(j && j.updatedAt) || Date.now();
        p.editedAt = Number(j && j.editedAt) || p.updatedAt;
        if (j && j.imageCount != null) p.imageCount = Number(j.imageCount) || 0;
      });
      closePostEdit();
      renderMyPosts();
      C.toast('帖子已修改');
      loadMyPosts();
    }).catch(function (e) {
      if (save) {
        save.disabled = false;
        save.textContent = '保存修改';
      }
      if (e && e.code === 'question_not_found') {
        closePostEdit();
        C.toast('这篇帖子已经不存在了');
        loadMyPosts();
        return;
      }
      setPostEditMsg('保存失败：' + C.msgOf(e && e.code));
    });
  }

  function deleteMyPost(post, btn) {
    if (!post || !post.id || !S.account) return;
    if (!window.confirm('确定删除这篇帖子吗？删除后帖子及其回复都不再显示。')) return;
    if (btn) {
      btn.disabled = true;
      btn.textContent = '删除中…';
    }
    C.api('qaDelete', { id: post.id }).then(function () {
      S.posts = S.posts.filter(function (x) { return x.id !== post.id; });
      if (S.postsStats) {
        S.postsStats.posts = Math.max(0, (Number(S.postsStats.posts) || 0) - 1);
        S.postsStats.replies = Math.max(0, (Number(S.postsStats.replies) || 0) - (Number(post.replyCount) || 0));
        S.postsStats.views = Math.max(0, (Number(S.postsStats.views) || 0) - (Number(post.viewCount) || 0));
      }
      renderMyPosts();
      C.toast('帖子已删除');
      loadMyPosts();
    }).catch(function (e) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '删除';
      }
      C.toast('删除失败：' + C.msgOf(e && e.code));
    });
  }

  function loadMyPosts() {
    if (!S.account) {
      resetMyPosts();
      return;
    }
    var seq = ++S.postsSeq;
    S.postsLoading = true;
    S.postsError = '';
    if (!S.posts.length) renderMyPosts();
    C.api('qaMyPosts').then(function (j) {
      if (seq !== S.postsSeq) return;
      S.posts = (j && j.items) || [];
      S.postsStats = (j && j.stats) || null;
      S.postsLoading = false;
      renderMyPosts();
    }).catch(function (e) {
      if (seq !== S.postsSeq) return;
      S.postsLoading = false;
      S.postsError = (e && e.code) || 'load_failed';
      renderMyPosts();
    });
  }

  // ---------------------------------------------------------------- 退出登录

  function doLogout(nextMode) {
    var req = C.api('tradeLogout').catch(function () {});
    return req.then(function () {
      C.clearLogin();
      S.account = null;
      S.panel = 'courses';
      S.msgs = [];
      S.msgSeq += 1;
      try {
        if (window.location.hash) {
          window.history.replaceState(null, '', window.location.pathname + window.location.search);
        }
      } catch (e) {}
      showAuth(nextMode === 'reset' ? 'reset' : 'login');
      if (nextMode === 'reset') {
        C.toast('已退出登录，可用绑定手机号重设密码');
      } else {
        C.toast('已退出登录');
      }
    });
  }

  // ---------------------------------------------------------------- 事件

  function bind() {
    on('loginForm', 'submit', loginSubmit);
    on('resetForm', 'submit', resetSubmit);
    on('pwdForm', 'submit', changePassword);
    on('emailForm', 'submit', submitEmail);

    on('toReset', 'click', function () {
      $('resetName').value = ($('loginName').value || '').trim();
      showAuth('reset');
    });
    on('resetBack', 'click', function () {
      var name = ($('resetName').value || '').trim();
      showAuth('login');
      if (name) $('loginName').value = name;
      $('loginPass').focus();
    });

    on('avatarPick', 'click', function () {
      var input = $('avatarFile');
      input.value = '';
      input.click();
    });
    on('avatarFile', 'change', function () {
      var input = $('avatarFile');
      changeAvatar(input.files && input.files[0]);
    });

    on('emailSend', 'click', sendEmailCode);
    on('courseSwitchToggle', 'change', onCourseSwitchChange);
    on('serviceRenewBtn', 'click', openServiceRenewDialog);
    on('serviceRenewClose', 'click', closeServiceRenewDialog);
    on('serviceRenewPaid', 'click', submitServiceRenew);
    on('serviceRenewSuccessClose', 'click', closeServiceRenewSuccess);
    on('serviceRenewDialog', 'click', function (e) {
      if (e.target === $('serviceRenewDialog')) closeServiceRenewDialog();
    });
    on('serviceRenewSuccessDialog', 'click', function (e) {
      if (e.target === $('serviceRenewSuccessDialog')) closeServiceRenewSuccess();
    });

    on('pwdResetLink', 'click', function () {
      doLogout('reset');
    });

    on('msgRefresh', 'click', function () {
      if (!C.hasChanIdentity() && !S.account) return;
      S.msgs = [];
      loadMessages();
    });
    on('myPostsRefresh', 'click', function () {
      if (!S.account) return;
      loadMyPosts();
    });
    on('postEditForm', 'submit', function (e) {
      e.preventDefault();
      submitPostEdit();
    });
    on('postEditCancel', 'click', closePostEdit);
    on('postEditDialog', 'click', function (e) {
      if (e.target === $('postEditDialog')) closePostEdit();
    });
    on('postEditDialog', 'close', function () {
      if (Q && Q.closeTagSuggest) Q.closeTagSuggest(false);
    });
    if (Q && Q.attachTagSuggest) Q.attachTagSuggest($('postEditText'));

    on('logoutBtn', 'click', function () { doLogout('login'); });

    on('installBtn', 'click', function () {
      if (window.PWA && typeof window.PWA.install === 'function') window.PWA.install();
      else C.toast('当前浏览器不支持安装，请用 Chrome / Edge 打开');
    });

    // 左侧子菜单用 #profile / #security… 记录位置；通知按钮等也可以 data-goto-panel 切过去。
    window.addEventListener('hashchange', function () {
      if (S.account) showPanel(panelFromHash() || 'courses');
    });
    window.addEventListener('resize', function () {
      syncNotesHeight();
      if (isDesktopAccountNav()) setMobileNavOpen(false);
    });
    window.addEventListener('load', syncNotesHeight);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        refreshMessagesIfStale();
        refreshSignupBadgeIfStale();
      }
    });
    window.addEventListener('focus', function () {
      refreshMessagesIfStale();
      refreshSignupBadgeIfStale();
    });
    window.addEventListener('pageshow', function (e) {
      // 从「查看原文」的帖子详情返回（可能走 bfcache）：清掉节流，马上重拉消息；
      // 在原帖回复过的话，后端已把这条提醒标已读，回来角标就消失。
      if (e && e.persisted) msgLastLoadAt = 0;
      refreshMessagesIfStale();
      refreshSignupBadgeIfStale();
    });
    document.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-goto-panel]') : null;
      if (!t) return;
      e.preventDefault();
      showPanel(t.getAttribute('data-goto-panel'));
    });
  }

  function init() {
    S.next = query('next');
    bind();
    initNavCollapse();
    initMobileNav();
    C.bindEyes(document);
    if (C.readLS(C.TOKEN_KEY)) loadAccount();
    else showAuth(query('reset') === '1' ? 'reset' : 'login');
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
