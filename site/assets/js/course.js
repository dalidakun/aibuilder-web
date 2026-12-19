/* 网课报名（/pages/index.html）
 * 价格规则：期初 500 元；累计满 40 人后每增加 20 人，下一期价格上调 20%。
 * 每一期在期初锁定价格，期内不随报名顺序变化。
 * 报名信息走云函数 api 的 courseSignup，推荐人满 3 人自动获得高级课程资格。
 */
(function () {
  'use strict';

  var CFG = window.__COURSE_API__ || {};

  var BASE_PRICE = 500;
  var FIRST_THRESHOLD = 40;
  var STEP_PEOPLE = 20;
  var STEP_RATE = 1.2;
  var ADVANCED_REFERRALS = 3;
  var SIGNUP_KEY = 'huideng.course.signup.v2';

  var FALLBACK = {
    term: 2,
    termLabel: '第二期',
    deadline: '',
    deadlineText: '暂定',
    registrationOpen: false,
    price: BASE_PRICE,
    priorCount: 37,
    termSignups: 0,
    cumulative: 37,
    nextThreshold: FIRST_THRESHOLD,
    nextTermPrice: BASE_PRICE,
    advancedReferralsRequired: ADVANCED_REFERRALS,
  };

  var info = copy(FALLBACK);
  var busy = false;

  var FORM_MSG = {
    empty_name: '请填写姓名。',
    invalid_phone: '请填写正确的 11 位手机号。',
    empty_referrer_name: '请填写推荐人姓名。',
    invalid_referrer_phone: '请填写正确的推荐人手机号。',
    self_referral: '推荐人不能是本人。',
    already_signed: '这个手机号本期已经提交过报名。',
    not_open: '报名尚未开始。',
  };

  function $(id) {
    return document.getElementById(id);
  }

  function copy(obj) {
    var out = {};
    Object.keys(obj || {}).forEach(function (k) { out[k] = obj[k]; });
    return out;
  }

  function fmtPrice(v) {
    var n = Number(v);
    if (!isFinite(n)) return '--';
    n = Math.round(n * 100) / 100;
    return n % 1 === 0 ? String(n) : n.toFixed(2);
  }

  function priceForCount(count) {
    var n = Math.max(0, Number(count) || 0);
    if (n < FIRST_THRESHOLD) return BASE_PRICE;
    var steps = 1 + Math.floor((n - FIRST_THRESHOLD) / STEP_PEOPLE);
    return Math.round(BASE_PRICE * Math.pow(STEP_RATE, steps) * 100) / 100;
  }

  function localDateString(d) {
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function fmtDeadline(value) {
    var s = String(value || '').trim();
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return s || '暂定';
    // 截止日期选当天时，报名页显示「暂定」。
    if (s === localDateString(new Date())) return '暂定';
    return m[1] + '年' + Number(m[2]) + '月' + Number(m[3]) + '日';
  }

  function api(action, params) {
    if (!CFG.url) return Promise.reject(new Error('接口未配置'));
    var body = { action: action };
    Object.keys(params || {}).forEach(function (k) { body[k] = params[k]; });
    return fetch(CFG.url, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + (CFG.key || ''),
        'x-device-id': 'web',
      },
      body: JSON.stringify(body),
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function setText(id, text) {
    var el = $(id);
    if (el) el.textContent = text;
  }

  function loadSavedSignup() {
    try {
      var raw = localStorage.getItem(SIGNUP_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || !s.name || !s.phone || !s.referrerName || !s.referrerPhone) return null;
      return s;
    } catch (e) {
      return null;
    }
  }

  function rememberSignup(data, term) {
    try {
      localStorage.setItem(SIGNUP_KEY, JSON.stringify({
        name: data.name,
        phone: data.phone,
        referrerName: data.referrerName,
        referrerPhone: data.referrerPhone,
        term: Number(term) || 0,
        at: Date.now(),
      }));
    } catch (e) {}
  }

  function syncViewButton() {
    var btn = $('courseViewSignup');
    if (!btn) return;
    var saved = loadSavedSignup();
    var sameTerm = saved && (!saved.term || !info.term || Number(saved.term) === Number(info.term));
    btn.hidden = !sameTerm;
  }

  function renderSignupInfo(signup) {
    var s = signup || {};
    setText('courseInfoName', s.name || '—');
    setText('courseInfoPhone', s.phone || '—');
    setText('courseInfoReferrerName', s.referrerName || '—');
    setText('courseInfoReferrerPhone', s.referrerPhone || '—');
  }

  function render(next) {
    if (next) {
      Object.keys(next).forEach(function (k) {
        if (next[k] !== undefined && next[k] !== null) info[k] = next[k];
      });
    }
    var cumulative = Number(info.cumulative) || 0;
    var nextThreshold = Number(info.nextThreshold) || FIRST_THRESHOLD;
    var registrationOpen = info.registrationOpen === true;
    setText('courseTermLabel', info.termLabel || '第二期');
    setText('courseKicker', registrationOpen ? '报名中' : '报名未开始');
    var kicker = $('courseKicker');
    if (kicker) kicker.classList.toggle('is-closed', !registrationOpen);
    setText('courseDeadline', fmtDeadline(info.deadline));
    setText('courseTermPrice', fmtPrice(info.price));
    setText('courseCumulative', String(cumulative));
    setText('courseTermSignups', String(Number(info.termSignups) || 0));
    setText('coursePriorCount', String(Number(info.priorCount) || 0));
    setText('courseNextThreshold', String(nextThreshold));
    setText('courseNextPrice', fmtPrice(info.nextTermPrice));
    setText('coursePriceNote',
      '下一期价格按本期结束时的累计人数计算：满 40 人起每增加 20 人，价格在上一档基础上上涨 20%；本期价格固定不变。');
    syncSubmitButton();
    syncViewButton();
  }

  function formMsg(text, kind) {
    var el = $('courseFormMsg');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-err', kind === 'err');
    el.classList.toggle('is-ok', kind === 'ok');
  }

  function value(id) {
    var el = $(id);
    return el ? String(el.value || '').trim() : '';
  }

  function digitsOnly(input) {
    if (!input) return;
    input.addEventListener('input', function () {
      var v = String(input.value || '').replace(/\D+/g, '').slice(0, 11);
      if (input.value !== v) input.value = v;
    });
  }

  function validate(data) {
    if (!data.name) return 'empty_name';
    if (!/^1[3-9]\d{9}$/.test(data.phone)) return 'invalid_phone';
    if (!data.referrerName) return 'empty_referrer_name';
    if (!/^1[3-9]\d{9}$/.test(data.referrerPhone)) return 'invalid_referrer_phone';
    if (data.phone === data.referrerPhone) return 'self_referral';
    return '';
  }

  function syncSubmitButton() {
    var btn = $('courseSubmit');
    if (!btn || busy) return;
    var open = info.registrationOpen === true;
    btn.disabled = !open;
    btn.textContent = open ? '提交报名' : '报名未开始';
  }

  function finishSubmit() {
    busy = false;
    syncSubmitButton();
  }

  function openPayDialog(signup) {
    renderSignupInfo(signup);
    var dlg = $('courseSuccessDialog');
    if (!dlg) return;
    if (typeof dlg.showModal === 'function') {
      if (!dlg.open) dlg.showModal();
    } else {
      dlg.setAttribute('open', '');
    }
  }

  function submit(e) {
    e.preventDefault();
    if (busy) return;
    if (info.registrationOpen !== true) {
      formMsg('报名尚未开始。', 'err');
      return;
    }
    var data = {
      name: value('courseName'),
      phone: value('coursePhone'),
      referrerName: value('courseReferrerName'),
      referrerPhone: value('courseReferrerPhone'),
    };
    var err = validate(data);
    if (err) {
      formMsg(FORM_MSG[err] || '请检查填写内容。', 'err');
      return;
    }
    busy = true;
    var btn = $('courseSubmit');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '提交中…';
    }
    formMsg('', '');

    api('courseSignup', data).then(function (res) {
      if (!res || !res.ok) {
        formMsg(FORM_MSG[res && res.error] || '报名提交失败，请稍后重试。', 'err');
        finishSubmit();
        return;
      }
      rememberSignup(data, res.term || info.term);
      render(res);
      formMsg('', '');
      var form = $('courseForm');
      if (form) form.reset();
      finishSubmit();
      openPayDialog(data);
    }, function () {
      formMsg('网络不稳定，请稍后重试。', 'err');
      finishSubmit();
    });
  }

  function init() {
    render();
    var form = $('courseForm');
    if (form) form.addEventListener('submit', submit);
    var viewBtn = $('courseViewSignup');
    if (viewBtn) {
      viewBtn.addEventListener('click', function () {
        var saved = loadSavedSignup();
        if (!saved) {
          syncViewButton();
          return;
        }
        openPayDialog(saved);
      });
    }
    var dlg = $('courseSuccessDialog');
    var close = $('courseSuccessClose');
    if (close) {
      close.addEventListener('click', function () {
        if (!dlg) return;
        if (dlg.open && dlg.close) dlg.close();
        else dlg.removeAttribute('open');
      });
    }
    if (dlg) {
      dlg.addEventListener('click', function (e) {
        if (e.target !== dlg) return;
        if (dlg.open && dlg.close) dlg.close();
        else dlg.removeAttribute('open');
      });
    }
    digitsOnly($('coursePhone'));
    digitsOnly($('courseReferrerPhone'));
    api('courseInfo').then(function (res) {
      if (res && res.ok) render(res);
    }).catch(function () {
      // 接口暂不可用时保留本地默认期次信息，报名时再提示网络错误。
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
