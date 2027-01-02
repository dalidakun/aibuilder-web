/* 网课报名（/pages/index.html）
 * 不再分期、不设截止时间，随时可以报名；报名需要姓名、手机号、推荐人姓名和手机号。
 * 价格随累计已付费人数逐人上涨：以累计 67 人、720 元为基准，
 * 每多 1 人，新报名价格按上一价上涨 1%（四舍五入到元）。
 * 每天三场（早上 09:00 / 下午 15:00 / 晚上 19:00，每天 1-2 小时、连续 5 天），报名时必选一个场次；
 * 某个场次报满 20 人（已付费）后，在之后的下一个周一对应时间开课；到点后本期截止并
 * 重新累计下一期，人数与开课 / 截止时间由 courseInfo 返回。
 */
(function () {
  'use strict';

  var CFG = window.__COURSE_API__ || {};
  var SIGNUP_KEY = 'huideng.course.signup.v2';

  var SESSION_FALLBACK = [
    { key: 'morning', label: '早上场次', startTime: '09:00', endTime: '10:00' },
    { key: 'afternoon', label: '下午场次', startTime: '15:00', endTime: '16:00' },
    { key: 'evening', label: '晚上场次', startTime: '19:00', endTime: '20:00' },
  ];

  var FALLBACK = {
    price: 720,
    paidCount: 0,
    cumulative: 67,
    openThreshold: 20,
    nextThreshold: 68,
    nextPrice: 727,
    basePrice: 500,
    firstThreshold: 67,
    priceBase: 720,
    priceBaseCount: 67,
    stepPeople: 1,
    increasePct: 1,
    priceStepPeople: 1,
    priceStepPct: 1,
    registrationOpen: true,
    sessionThreshold: 20,
    sessions: SESSION_FALLBACK.map(function (s) {
      return {
        key: s.key,
        label: s.label,
        startTime: s.startTime,
        endTime: s.endTime,
        threshold: 20,
        paidCount: 0,
        remaining: 20,
        filled: false,
        startDate: '',
        started: false,
      };
    }),
  };

  var info = copy(FALLBACK);
  var busy = false;

  var FORM_MSG = {
    empty_name: '请填写姓名。',
    invalid_phone: '请填写正确的 11 位手机号。',
    empty_referrer_name: '请填写推荐人姓名。',
    invalid_referrer_phone: '请填写正确的推荐人手机号。',
    self_referral: '推荐人不能是本人。',
    already_signed: '这个手机号已经提交过报名。',
    not_open: '报名还未开启。',
    empty_session: '请选择上课场次。',
    invalid_session: '请选择有效的上课场次。',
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

  function sessionList() {
    return Array.isArray(info.sessions) && info.sessions.length ? info.sessions : FALLBACK.sessions;
  }

  // 当前报名人数 = 早上 + 下午 + 晚上三个场次的已付费人数合计。
  function sessionPaidTotal() {
    return sessionList().reduce(function (total, s) {
      return total + Math.max(0, Number(s && s.paidCount) || 0);
    }, 0);
  }

  function sessionDef(key) {
    var list = sessionList();
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].key === key) return list[i];
    }
    return null;
  }

  function sessionText(key) {
    var s = sessionDef(key);
    if (!s) return '—';
    return s.label + ' ' + s.startTime + '–' + s.endTime;
  }

  function weekdayLabel(dateKey) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!m) return '';
    var d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (isNaN(d.getTime())) return '';
    return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getUTCDay()];
  }

  function fmtSessionDate(dateKey) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ''));
    if (!m) return String(dateKey || '');
    var nowYear = new Date(Date.now() + 8 * 60 * 60 * 1000).getUTCFullYear();
    var head = Number(m[1]) === nowYear ? '' : m[1] + '年';
    return head + Number(m[2]) + '月' + Number(m[3]) + '日（' + weekdayLabel(dateKey) + '）';
  }

  function renderSessions() {
    sessionList().forEach(function (s) {
      var card = document.querySelector('.course-session[data-session="' + s.key + '"]');
      if (!card) return;
      var threshold = Number(s.threshold) || Number(info.sessionThreshold) || 20;
      var count = Math.max(0, Number(s.paidCount) || 0);
      var filled = s.filled === true || count >= threshold;
      var started = startedSession(s);
      var startTime = s.startTime ? ' ' + s.startTime : '';
      var startText = fmtSessionDate(s.startDate) + startTime;
      var bar = card.querySelector('[data-session-bar]');
      var countEl = card.querySelector('[data-session-count]');
      var stateEl = card.querySelector('[data-session-state]');
      if (bar) bar.style.width = Math.min(100, Math.round((count / threshold) * 100)) + '%';
      if (countEl) {
        countEl.textContent = filled
          ? '已报 ' + count + ' 人 · ' + (started ? '已开课' : '已达开课人数')
          : '已报 ' + count + ' / ' + threshold + ' 人';
      }
      if (stateEl) {
        if (!filled) {
          stateEl.textContent =
            '还差 ' + Math.max(0, threshold - count) + ' 人，满员后下周一' + startTime + ' 开课';
        } else if (s.startDate) {
          stateEl.textContent = started
            ? '已开课 · ' + startText + '起'
            : startText + ' 开课 · 开课前仍可报名';
        } else {
          stateEl.textContent = started
            ? '已开课'
            : '已达开课人数 · 下周一' + startTime + ' 开课，开课前仍可报名';
        }
      }
      card.classList.toggle('is-filled', filled);
      card.classList.toggle('is-started', started);
    });
  }

  // 已满 20 人、但还没到开课时间（下周一对应时间）的场次仍然可以报名。
  function startedSession(session) {
    return session && session.started === true;
  }

  function loadSavedSignup() {
    try {
      var raw = localStorage.getItem(SIGNUP_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || !s.name || !s.phone) return null;
      return s;
    } catch (e) {
      return null;
    }
  }

  function rememberSignup(data) {
    try {
      localStorage.setItem(SIGNUP_KEY, JSON.stringify({
        name: data.name,
        phone: data.phone,
        referrerName: data.referrerName,
        referrerPhone: data.referrerPhone,
        session: data.session,
        at: Date.now(),
      }));
    } catch (e) {}
  }

  function signupDisplayPrice(signup) {
    var s = signup || {};
    // 勾选「已付费」后锁定当时页面上的价格；没勾选就始终跟页面当前价格同步。
    if (s.paid === true && Number(s.lockedPrice) > 0) return Number(s.lockedPrice);
    return Number(info.price);
  }

  function setSignupPaid(paid) {
    var saved = loadSavedSignup();
    if (!saved) return;
    if (paid) {
      saved.paid = true;
      saved.lockedPrice = Number(info.price) || 0;
      saved.paidAt = Date.now();
    } else {
      delete saved.paid;
      delete saved.lockedPrice;
      delete saved.paidAt;
    }
    // 清掉旧版「提交时就记下价格」的字段，未勾选已付费时不再使用旧快照。
    delete saved.price;
    try {
      localStorage.setItem(SIGNUP_KEY, JSON.stringify(saved));
    } catch (e) {}
    renderSignupInfo(saved);
  }

  function openPaidHelp() {
    var help = $('coursePaidHelpDialog');
    if (!help) return;
    if (typeof help.showModal === 'function') {
      if (!help.open) help.showModal();
    } else if (!help.open) {
      help.setAttribute('open', '');
    }
  }

  function closePaidHelp() {
    var help = $('coursePaidHelpDialog');
    if (!help) return;
    if (typeof help.close === 'function') {
      if (help.open) help.close();
    } else {
      help.removeAttribute('open');
    }
  }

  function syncViewButton() {
    var btn = $('courseViewSignup');
    if (!btn) return;
    btn.hidden = !loadSavedSignup();
  }

  function renderSignupInfo(signup) {
    var s = signup || {};
    setText('courseInfoName', s.name || '—');
    setText('courseInfoPhone', s.phone || '—');
    setText('courseInfoSession', sessionText(s.session));
    setText('courseInfoReferrerName', s.referrerName || '—');
    setText('courseInfoReferrerPhone', s.referrerPhone || '—');
    setText('courseInfoPrice', fmtPrice(signupDisplayPrice(s)));
    var paidBtn = $('courseInfoPaid');
    if (paidBtn) {
      paidBtn.setAttribute('aria-pressed', s.paid === true && Number(s.lockedPrice) > 0 ? 'true' : 'false');
    }
  }

  function render(next) {
    if (next) {
      Object.keys(next).forEach(function (k) {
        if (next[k] !== undefined && next[k] !== null) info[k] = next[k];
      });
      var priceCard = $('coursePriceCard');
      if (priceCard) {
        priceCard.classList.remove('is-loading');
        priceCard.removeAttribute('aria-busy');
      }
    }
    // 弹窗开着时（未勾选已付费）价格要与上方当前价格保持同步；已勾选则继续显示锁定价。
    var openDialog = $('courseSuccessDialog');
    if (openDialog && openDialog.open) {
      var openSaved = loadSavedSignup();
      if (openSaved) renderSignupInfo(openSaved);
    }
    setText('coursePrice', fmtPrice(info.price));
    var open = info.registrationOpen === true;
    setText('courseKicker', open ? '正在报名中' : '报名还未开启');
    var kicker = $('courseKicker');
    if (kicker) kicker.classList.toggle('is-closed', !open);
    var currentCount = $('courseCurrentCount');
    if (currentCount) currentCount.hidden = !open;
    var threshold = Number(info.sessionThreshold) || 20;
    var lead = $('courseSignupLead');
    if (lead) {
      lead.innerHTML = open
        ? '每天三个场次，每场连续 5 天、每天 1-2 小时，选一个适合你的时间；<br class="course-signup__lead-break">每场满 ' +
          threshold +
          ' 人后，下周一对应时间开课，到点截止并重新累计下一期。各场次独立计算，每天只上一场。'
        : '报名还未开启，请稍后再来。';
    }
    setText('coursePaidCount', String(sessionPaidTotal()));
    setText('courseCumulative', String(Number(info.cumulative) || 0));
    setText('courseNextThreshold', String(Number(info.nextThreshold) || 68));
    setText('courseNextPrice', fmtPrice(info.nextPrice));
    var priceBaseCount = Number(info.priceBaseCount) || 67;
    var priceBase = Number(info.priceBase) || 720;
    var priceStepPeople = Number(info.priceStepPeople) || 1;
    var priceStepPct = Number(info.priceStepPct) || 1;
    setText('coursePriceNote',
      '年费随累计已付费人数逐人上涨：以累计 ' + priceBaseCount +
      ' 人、' + fmtPrice(priceBase) + ' 元为基准，每增加 ' + priceStepPeople +
      ' 人，新报名价格在上一价基础上上涨 ' + priceStepPct +
      '%（四舍五入到元）。');
    renderSessions();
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
    if (!data.session) return 'empty_session';
    if (!sessionDef(data.session)) return 'invalid_session';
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
    btn.textContent = open ? '提交报名' : '报名还未开启';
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
      formMsg('报名还未开启。', 'err');
      return;
    }
    var selected = document.querySelector('#courseForm input[name="session"]:checked');
    var data = {
      session: selected ? String(selected.value || '') : '',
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
        if (res && res.error === 'not_open') {
          info.registrationOpen = false;
          render();
        }
        formMsg(FORM_MSG[res && res.error] || '报名提交失败，请稍后重试。', 'err');
        finishSubmit();
        return;
      }
      render(res);
      rememberSignup(data);
      syncViewButton();
      formMsg('', '');
      var form = $('courseForm');
      if (form) form.reset();
      finishSubmit();
      openPayDialog(loadSavedSignup() || data);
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
    var paidBtn = $('courseInfoPaid');
    if (paidBtn) {
      paidBtn.addEventListener('click', function () {
        var savedNow = loadSavedSignup();
        if (!savedNow) return;
        var paidNow = savedNow.paid === true && Number(savedNow.lockedPrice) > 0;
        if (!paidNow) setSignupPaid(true);
        openPaidHelp();
      });
    }
    var paidHelp = $('coursePaidHelpDialog');
    var paidHelpClose = $('coursePaidHelpClose');
    var paidHelpOk = $('coursePaidHelpOk');
    if (paidHelpClose) paidHelpClose.addEventListener('click', closePaidHelp);
    if (paidHelpOk) paidHelpOk.addEventListener('click', closePaidHelp);
    if (paidHelp) {
      paidHelp.addEventListener('click', function (e) {
        if (e.target === paidHelp) closePaidHelp();
      });
    }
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
      else setText('coursePriceLoading', '价格暂时无法获取，请刷新页面重试。');
    }).catch(function () {
      setText('coursePriceLoading', '价格暂时无法获取，请刷新页面重试。');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
