/* 静态页右上角账户菜单。
 * 与首页同一套菜单结构：头像悬停或点击展开；「我的账户」展开子菜单；
 * 「报名管理」只在 randeng 账号下显示（接口层仍会校验管理员身份）。
 */
(function () {
  'use strict';

  var root = document.querySelector('[data-static-account]');
  if (!root) return;
  var btn = root.querySelector('#btnMenu');
  var menu = root.querySelector('#acctMenu');
  if (!btn || !menu) return;

  var token = '';
  var user = '';
  try {
    token = localStorage.getItem('huideng.trade.token') || '';
    user = localStorage.getItem('huideng.trade.user') || '';
  } catch (e) {}

  var who = root.querySelector('#menuWho');
  if (who) who.textContent = token ? '已登录' + (user ? ' · ' + user : '') : '未登录 · 本机账户';

  var login = root.querySelector('#menuLogin');
  var logout = root.querySelector('#menuLogout');
  if (login) login.hidden = !!token;
  if (logout) logout.hidden = !token;

  var adminLink = root.querySelector('#menuCourseAdmin');
  if (adminLink) {
    adminLink.hidden = !(token && user && String(user).toLowerCase() === 'randeng');
  }

  var messages = root.querySelector('#menuMessages');
  if (messages) {
    var hasChan = false;
    try {
      hasChan = !!(localStorage.getItem('chan:anno:id') && localStorage.getItem('chan:anno:secret'));
    } catch (e) {}
    messages.hidden = !hasChan;
  }

  var avatarImg = btn.querySelector('img');
  function setAvatar(src) {
    if (!avatarImg || !src) return;
    avatarImg.src = src;
    try { localStorage.setItem('huideng.trade.avatar', src); } catch (e) {}
  }
  if (token) {
    try {
      var cachedAvatar = localStorage.getItem('huideng.trade.avatar');
      if (cachedAvatar) setAvatar(cachedAvatar);
    } catch (e) {}
    var apiCfg = window.__SITE_TRADE_API;
    if (apiCfg && apiCfg.url && apiCfg.key) {
      fetch(apiCfg.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + apiCfg.key,
          'x-device-id': 'web',
        },
        body: JSON.stringify({ action: 'tradeAvatarGet', token: token }),
      }).then(function (r) { return r.json(); }).then(function (j) {
        if (j && j.avatar) setAvatar(j.avatar);
      }).catch(function () {});
    }
  } else {
    try { localStorage.removeItem('huideng.trade.avatar'); } catch (e) {}
  }

  var sub = root.querySelector('#accountSub');
  var accountBtn = root.querySelector('#menuAccount');
  function setSub(open) {
    if (sub) sub.hidden = !open;
    if (accountBtn) accountBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (accountBtn) {
    accountBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      setSub(sub && sub.hidden);
    });
  }

  var closeTimer = 0;
  function setOpen(open) {
    clearTimeout(closeTimer);
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (!open) setSub(false);
  }
  function openMenu() {
    setOpen(true);
  }
  function closeLater() {
    clearTimeout(closeTimer);
    closeTimer = setTimeout(function () {
      if (!root.matches(':hover') && !root.contains(document.activeElement)) setOpen(false);
    }, 180);
  }

  btn.addEventListener('click', function (e) {
    e.stopPropagation();
    setOpen(menu.hidden);
  });
  root.addEventListener('mouseenter', openMenu);
  root.addEventListener('mouseleave', closeLater);

  if (logout) {
    logout.addEventListener('click', function () {
      try {
        localStorage.removeItem('huideng.trade.token');
        localStorage.removeItem('huideng.trade.user');
        localStorage.removeItem('huideng.trade.uid');
        localStorage.removeItem('huideng.trade.avatar');
      } catch (e) {}
      window.location.reload();
    });
  }

  var install = root.querySelector('#menuInstall');
  if (install) {
    install.addEventListener('click', function () {
      if (window.PWA && typeof window.PWA.install === 'function') window.PWA.install();
    });
  }

  document.addEventListener('click', function (e) {
    if (root.contains(e.target)) return;
    setOpen(false);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') setOpen(false);
  });
})();
