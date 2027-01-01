/* 个人账户页 / 成员管理页共用的小工具：云函数请求、提示条、本地登录态。
 * 登录态和首页交易页共用同一组 localStorage key（huideng.trade.*），
 * 在账户页登录后回到首页，模拟练习 / 交易笔记也能直接接着用。 */
(function () {
  'use strict';

  var CFG = window.ACCOUNT_CFG || {};
  var TOKEN_KEY = 'huideng.trade.token';
  var USER_KEY = 'huideng.trade.user';
  var AVATAR_KEY = 'huideng.trade.avatar';

  var MSG = {
    network: '网络异常，请稍后重试',
    unauthorized: '需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007',
    relogin_required: '需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007',
    bad_request: '请求参数不完整',
    bad_block: '内容格式有误，请重新输入',
    not_found: '内容不存在，可能已被删除',
    bad_image: '图片格式不支持，请换 JPG / PNG / WebP',
    too_large: '图片太大，换一张再试',
    review_too_large: '复盘内容太大了，请删掉一些图片再保存',
    watch_not_found: '这只股票已不在观察池里',
    wrong_password: '密码错误，请重新输入',
    account_not_found: '没有找到这个姓名，请核对管理员登记的姓名',
    account_disabled: '该账号已停用，请联系管理员',
    invalid_username: '姓名需为至少 2 位中文、字母、数字或下划线',
    invalid_phone: '请填写正确的 11 位手机号',
    invalid_password: '密码需为 6-64 位',
    invalid_email: '邮箱格式不对，请填正确的邮箱',
    invalid_service_expiry: '服务期限格式不对，请选择有效日期',
    invalid_service_range: '服务期限的截止日期不能早于起始日期',
    service_changed: '服务期限已更新，请刷新页面后再试',
    not_member: '仅管理员开通的学员账号可以发帖、提问、回复和点赞',
    question_not_found: '这条内容不存在，可能已被删除',
    reply_not_found: '要回复的内容不存在，可能已被删除',
    too_long: '内容太长了，请精简一下（最多 2000 字）',
    too_many_images: '最多只能添加 3 张图片',
    image_too_large: '图片太大了，换一张小一点的图',
    username_taken: '这个姓名已经有账号了；如需区分，可在姓名后加数字（如 张伟2）',
    phone_taken: '这个手机号已经登记在别的账号上',
    password_unchanged: '新密码不能和原密码相同',
    password_is_default: '新密码不能是手机号后六位，请换一个',
    reset_mismatch: '姓名和绑定的手机号对不上，请核对后重试',
    phone_not_bound: '这个账号还没有登记手机号，请联系管理员',
    too_many: '尝试次数太多，请 10 分钟后再试',
    too_frequent: '刚发过验证码，请 60 秒后再试',
    send_failed: '验证码发送失败，请稍后再试',
    code_expired: '验证码过期了，请重新获取',
    code_wrong: '验证码不对，请核对后重填',
    email_taken: '这个邮箱已经绑定到别的账号了',
    rate_limited: '操作太频繁，请稍后再试',
    registration_disabled: '本站不开放注册，账号由管理员统一开通',
    forbidden: '没有权限执行这个操作',
    member_not_found: '没有找到这个成员，可能已被删除',
    cannot_remove_self_admin: '不能取消自己的管理员权限',
    cannot_disable_self: '不能停用自己的账号',
    admin_update_failed: '管理员权限修改失败，请稍后再试',
    load_failed: '列表加载失败，请稍后再试',
    server_error: '服务暂时不可用，请稍后再试',
    empty_content: '内容不能为空',
    code_missing: '请先获取邮箱验证码'
  };

  function err(code) {
    var e = new Error(code);
    e.code = code;
    return e;
  }

  function msgOf(code) {
    if (!code) return '操作失败，请重试';
    if (MSG[code]) return MSG[code];
    if (String(code).indexOf('HTTP') === 0) return '服务暂时不可用（' + code + '）';
    return String(code);
  }

  function readLS(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeLS(key, value) {
    try { localStorage.setItem(key, value); } catch (e) {}
    if (key === USER_KEY && window.setHeaderAccountIdentity) {
      window.setHeaderAccountIdentity(value ? { username: value, member: true } : null);
    }
  }
  function dropLS(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  /**
   * 调云函数（和 trade.js / notes.js 同一套纯 fetch 方式）。
   * 登录态自动从 localStorage 取；成功 resolve 整个 { ok: true, ... }，失败 reject 带 .code。
   */
  function api(action, params) {
    var body = { action: action };
    var token = readLS(TOKEN_KEY);
    if (token) body.token = token;
    if (params) {
      Object.keys(params).forEach(function (k) { body[k] = params[k]; });
    }
    return fetch(CFG.api, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + CFG.key,
        'x-device-id': 'web'
      },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) throw err('HTTP ' + res.status);
      return res.json();
    }).then(function (j) {
      if (!j || !j.ok) throw err((j && j.error) || 'unknown');
      if (j.account && window.setHeaderAccountIdentity) {
        window.setHeaderAccountIdentity(j.account);
      }
      return j;
    }, function (e) {
      if (e && e.code) throw e;
      throw err('network');
    });
  }

  var toastTimer = 0;
  function toast(text) {
    var el = document.getElementById('accountToast');
    if (!el) return;
    el.textContent = text;
    el.classList.add('is-on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('is-on'); }, 3000);
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  /** 时间戳 → 2026-12-28 10:30（本地时间）；只有日期时返回日期。 */
  function fmtDate(ts) {
    var n = Number(ts) || 0;
    if (!n) return '';
    var d = new Date(n);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function isEmail(v) {
    return /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/i.test(String(v || '').trim());
  }

  function maskEmail(s) {
    s = String(s || '');
    var at = s.lastIndexOf('@');
    if (at <= 0) return s;
    return s.slice(0, Math.min(2, at)) + '***' + s.slice(at);
  }

  function headerAvatar() {
    return document.querySelector('.topnav__account img');
  }

  /** 换头像后同步右上角头像和本地缓存（和 trade.js 的 applyTradeAvatar 一致）。 */
  function setAvatarCached(src) {
    var img = headerAvatar();
    var fallback = (CFG.rel || '') + 'assets/icon.png';
    if (img) img.src = src || fallback;
    if (src) writeLS(AVATAR_KEY, src);
    else dropLS(AVATAR_KEY);
  }

  function clearLogin() {
    dropLS(TOKEN_KEY);
    dropLS(USER_KEY);
    dropLS(AVATAR_KEY);
    var img = headerAvatar();
    if (img) img.src = (CFG.rel || '') + 'assets/icon.png';
    if (window.setHeaderAccountIdentity) window.setHeaderAccountIdentity(null);
  }

  function hasChanIdentity() {
    return !!(readLS('chan:anno:id') && readLS('chan:anno:secret'));
  }

  /** 密码输入框右边的「显示 / 隐藏」小按钮（用 data-eye 指向 input 的 id）。 */
  function bindEyes(root) {
    Array.prototype.forEach.call((root || document).querySelectorAll('[data-eye]'), function (btn) {
      btn.addEventListener('click', function () {
        var input = document.getElementById(btn.getAttribute('data-eye'));
        if (!input) return;
        var show = input.type === 'password';
        input.type = show ? 'text' : 'password';
        btn.textContent = show ? '隐藏' : '显示';
        btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
      });
    });
  }

  /**
   * 社区里的显示身份：randeng（uid 2083489432081543168）显示为「李艳坤」+ 老师；
   * 预留 role === "coach" 的教练；其他登录账号目前都是学员。
   */
  function userMeta(uid, name, role) {
    var raw = String(name == null ? '' : name).replace(/^@+/, '').trim();
    var r = String(role || '');
    if (!r) {
      if (String(uid || '') === '2083489432081543168' || raw.toLowerCase() === 'randeng') r = 'teacher';
      else r = 'student';
    }
    if (r === 'teacher') return { name: '李艳坤', role: 'teacher', label: '老师' };
    if (r === 'coach') return { name: raw || '教练', role: 'coach', label: '教练' };
    return { name: raw || '学员', role: 'student', label: '学员' };
  }

  window.AccountCommon = {
    CFG: CFG,
    TOKEN_KEY: TOKEN_KEY,
    USER_KEY: USER_KEY,
    AVATAR_KEY: AVATAR_KEY,
    MSG: MSG,
    err: err,
    msgOf: msgOf,
    readLS: readLS,
    writeLS: writeLS,
    dropLS: dropLS,
    api: api,
    toast: toast,
    esc: esc,
    fmtDate: fmtDate,
    isEmail: isEmail,
    maskEmail: maskEmail,
    headerAvatar: headerAvatar,
    setAvatarCached: setAvatarCached,
    clearLogin: clearLogin,
    hasChanIdentity: hasChanIdentity,
    bindEyes: bindEyes,
    userMeta: userMeta
  };
})();
