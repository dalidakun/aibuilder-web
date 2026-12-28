/* 安装到桌面（PWA）
 *
 * 整站是纯静态多页站点，浏览器原生的「安装」就是最接近桌面程序的形态：
 * 装好后有自己的窗口、桌面 / 开始菜单图标，不再显示地址栏，站内链接照常
 * 在这个窗口里打开。这里做三件事：
 *   1. 注册 service worker（Android Chrome 的安装条件，也给断网兜底）；
 *   2. 接住 beforeinstallprompt，供个人账户页 →「安装到桌面」一键触发；
 *   3. 浏览器不提供安装 API 时（iOS Safari / Firefox / 微信等），弹一份
 *      按平台区分的操作步骤。
 *
 * 对外只暴露 window.PWA.install()；manifest 与 sw.js 由 tools/build_site.py
 * 生成，所有页面的 <head> / </body> 也是构建时统一注入，模板里不用写。
 */
(function () {
  'use strict';

  // ---- 站点根目录：从本脚本的地址反推，兼容根目录与 /huideng 子目录部署 ----
  var SCRIPT = document.currentScript;
  if (!SCRIPT) {
    var found = document.querySelectorAll('script[src*="assets/js/pwa.js"]');
    SCRIPT = found.length ? found[found.length - 1] : null;
  }
  var ROOT = './';
  if (SCRIPT && SCRIPT.src) {
    try { ROOT = new URL('../../', SCRIPT.src).href; } catch (e) {}
  }

  var APP_NAME = '本站';
  var appMeta = document.querySelector('meta[name="application-name"]');
  if (appMeta && appMeta.getAttribute('content')) {
    APP_NAME = appMeta.getAttribute('content');
  }

  var deferred = null;      // 浏览器给的安装事件，只能消费一次
  var installed = false;    // 本次会话里刚装完
  var styleAdded = false;
  var toastBox = null;
  var toastTimer = 0;

  // ------------------------------------------------------------ 样式
  var CSS =
    '.pwa-install{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;' +
    'justify-content:center;padding:20px;background:rgba(36,31,22,.5);}' +
    '.pwa-install__box{width:100%;max-width:420px;max-height:calc(100vh - 40px);overflow:auto;' +
    'padding:22px 22px 18px;background:var(--card,#F4EDDA);border:1px solid var(--border,#E1D5B9);' +
    'border-radius:14px;box-shadow:0 24px 60px rgba(36,31,22,.28);color:var(--text,#241F16);' +
    'font-family:var(--font,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif);' +
    'text-align:left;line-height:1.7;}' +
    '.pwa-install__box h2{margin:0 0 8px;font-size:18px;font-weight:600;line-height:1.5;}' +
    '.pwa-install__intro{margin:0 0 14px;font-size:13.5px;color:var(--text-sec,#6B6250);}' +
    '.pwa-install__steps{margin:0;padding:0;list-style:none;counter-reset:pwa;display:grid;gap:8px;}' +
    '.pwa-install__steps li{position:relative;padding-left:26px;font-size:13px;}' +
    '.pwa-install__steps li::before{counter-increment:pwa;content:counter(pwa);position:absolute;' +
    'left:0;top:1px;width:18px;height:18px;display:grid;place-items:center;border-radius:50%;' +
    'background:var(--tint-bg,#ECE2CA);color:var(--accent-deep,#24452B);font-size:11px;font-weight:700;}' +
    '.pwa-install__note{margin:14px 0 0;padding-top:12px;border-top:1px solid var(--border-soft,#E9DFC7);' +
    'font-size:12px;color:var(--text-hint,#A69A82);}' +
    '.pwa-install__actions{display:flex;justify-content:flex-end;margin-top:16px;}' +
    '.pwa-install__ok{height:34px;padding:0 18px;border:0;border-radius:8px;' +
    'background:var(--accent,#305C38);color:#F7F2E6;font:inherit;font-size:13.5px;font-weight:600;' +
    'cursor:pointer;}' +
    '.pwa-install__ok:hover{background:var(--accent-deep,#24452B);}' +
    '.pwa-toast{position:fixed;left:50%;bottom:38px;transform:translateX(-50%);z-index:2147483001;' +
    'max-width:calc(100vw - 40px);padding:9px 16px;border-radius:999px;background:rgba(36,31,22,.9);' +
    'color:#F7F2E6;font-size:13px;line-height:1.5;' +
    'font-family:var(--font,-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif);' +
    'box-shadow:0 10px 30px rgba(36,31,22,.25);opacity:0;transition:opacity .2s ease;}' +
    '.pwa-toast.is-on{opacity:1;}';

  function ensureStyle() {
    if (styleAdded || !document.head) return;
    styleAdded = true;
    var st = document.createElement('style');
    st.id = 'pwa-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function toast(text) {
    if (!document.body) return;
    ensureStyle();
    if (!toastBox) {
      toastBox = document.createElement('div');
      toastBox.className = 'pwa-toast';
      toastBox.setAttribute('role', 'status');
      document.body.appendChild(toastBox);
    }
    toastBox.textContent = text;
    toastBox.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastBox.classList.remove('is-on'); }, 2800);
  }

  // ------------------------------------------------------------ 安装状态
  function isStandalone() {
    if (window.matchMedia) {
      if (window.matchMedia('(display-mode: standalone)').matches) return true;
      if (window.matchMedia('(display-mode: window-controls-overlay)').matches) return true;
    }
    return navigator.standalone === true;
  }

  function platform() {
    var ua = navigator.userAgent || '';
    if (/MicroMessenger|WeChat/i.test(ua)) return 'wechat';
    if (/iPad|iPhone|iPod/.test(ua) ||
        (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'ios';
    if (/Android/i.test(ua)) return 'android';
    if (/Firefox\/|FxiOS/i.test(ua)) return 'firefox';
    if (/Macintosh/i.test(ua) && /Safari\//i.test(ua) &&
        !/Chrome\/|Chromium\/|Edg\//i.test(ua)) return 'safari';
    return 'chromium';
  }

  function guideFor(kind) {
    var name = APP_NAME;
    var host = location.host || '本站';
    if (kind === 'wechat') {
      return {
        intro: '微信内置浏览器不支持直接安装，需要先在系统浏览器里打开。',
        steps: [
          '点右上角「…」→「在浏览器打开」（Android 选 Chrome / 系统浏览器，iPhone 选 Safari）。',
          '打开后点右上角头像进入「个人账户」，再点「安装到桌面」，按提示操作。'
        ],
        note: ''
      };
    }
    if (kind === 'ios') {
      return {
        intro: 'iPhone / iPad 上通过 Safari 添加到主屏幕，打开后是独立窗口，没有地址栏。',
        steps: [
          '用 Safari 打开本站（微信等内置浏览器请先点右上角「…」→「在浏览器打开」）。',
          '点浏览器底部的「分享」按钮（方框带向上箭头）。',
          '在列表里选「添加到主屏幕」，名称保持「' + name + '」，点右上角「添加」。'
        ],
        note: 'iOS 不会自动弹安装提示，只能在分享菜单里添加；加好后主屏幕上的图标就是入口。'
      };
    }
    if (kind === 'android') {
      return {
        intro: '把「' + name + '」加到手机桌面，从桌面打开时全屏显示，更像一个 App。',
        steps: [
          '用 Chrome 或 Edge 打开本页（微信等内置浏览器请先点右上角「…」→「在浏览器打开」）。',
          '点浏览器右上角菜单，选「安装应用」（部分机型显示为「添加到主屏幕」）。',
          '确认「安装」，手机桌面就会出现图标。'
        ],
        note: '如果菜单里只有「添加到主屏幕」、没有「安装应用」，加出来的仍是普通快捷方式，打开时可能带地址栏。'
      };
    }
    if (kind === 'safari') {
      return {
        intro: 'Mac 上的 Safari 可以把本站添加到程序坞，之后像 App 一样打开。',
        steps: [
          '在 Safari 菜单栏点「文件」→「添加到程序坞」。',
          '确认名称后点「添加」，之后从程序坞或启动台打开。'
        ],
        note: '这个菜单项需要 macOS Sonoma 或更新版本；旧系统请改用 Chrome / Edge 安装。'
      };
    }
    if (kind === 'firefox') {
      return {
        intro: 'Firefox 桌面版暂不支持把网站安装成独立程序。',
        steps: [
          '改用 Chrome 或 Edge 打开 ' + host + '，再点右上角头像进入「个人账户」→「安装到桌面」。',
          '在 Chrome / Edge 地址栏右侧点「安装」图标也可以。'
        ],
        note: '把网址拖到桌面只会得到一个浏览器快捷方式，打开时仍有地址栏。'
      };
    }
    return {
      intro: '把「' + name + '」装成桌面程序：桌面和开始菜单会有图标，打开后是自己的窗口，不再显示地址栏。',
      steps: [
        '先看地址栏右侧有没有「安装」图标（一个显示器带下箭头），有就直接点它。',
        '没有的话，打开浏览器右上角菜单（Chrome 是 ⋮，Edge 是 ⋯），选「安装 ' + name +
          '」或「应用 → 安装此站点」；Edge 的入口是「应用 → 将此站点作为应用安装」。',
        '弹窗里可以勾选「创建桌面快捷方式」，然后点「安装」。'
      ],
      note: '装好后双击桌面图标就能打开，和普通程序一样；用网址访问也照旧，两边数据互通。' +
        '如果这两处都找不到安装入口，说明当前浏览器不支持，请改用 Chrome 或 Edge 打开本页。'
    };
  }

  // 浏览器不支持一键安装时，给出当前平台的操作步骤
  function guide() {
    if (!document.body) return;
    ensureStyle();
    var g = guideFor(platform());
    var wrap = document.createElement('div');
    wrap.className = 'pwa-install';
    wrap.innerHTML =
      '<div class="pwa-install__box" role="dialog" aria-modal="true" aria-labelledby="pwaTitle">' +
        '<h2 id="pwaTitle">安装到桌面</h2>' +
        '<p class="pwa-install__intro">' + esc(g.intro) + '</p>' +
        '<ol class="pwa-install__steps">' +
          g.steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') +
        '</ol>' +
        (g.note ? '<p class="pwa-install__note">' + esc(g.note) + '</p>' : '') +
        '<div class="pwa-install__actions">' +
          '<button type="button" class="pwa-install__ok">知道了</button>' +
        '</div>' +
      '</div>';

    var lastFocus = document.activeElement;

    function close() {
      if (wrap.parentNode) wrap.parentNode.removeChild(wrap);
      document.removeEventListener('keydown', onKey, true);
      if (lastFocus && lastFocus.focus) {
        try { lastFocus.focus(); } catch (e) {}
      }
    }
    function onKey(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    }

    wrap.addEventListener('click', function (e) {
      if (e.target === wrap) close();
    });
    wrap.querySelector('.pwa-install__ok').addEventListener('click', close);
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(wrap);
    wrap.querySelector('.pwa-install__ok').focus();
  }

  // ------------------------------------------------------------ 安装入口
  function install() {
    if (installed || isStandalone()) {
      toast('已经在桌面程序里打开了');
      return Promise.resolve('standalone');
    }
    if (deferred) {
      var ev = deferred;
      // 一个事件只能用一次；用户取消后下次再点就是操作指引
      deferred = null;
      try {
        ev.prompt();
      } catch (err) {
        guide();
        return Promise.resolve('guide');
      }
      return ev.userChoice.then(function (choice) {
        if (choice && choice.outcome === 'accepted') {
          installed = true;
          toast('正在安装，完成后从桌面图标打开');
        } else {
          toast('已取消；随时可以在个人账户页里再点「安装到桌面」');
        }
        return choice ? choice.outcome : '';
      }).catch(function () {
        return 'error';
      });
    }
    guide();
    return Promise.resolve('guide');
  }

  // ------------------------------------------------------------ 事件与注册
  window.addEventListener('beforeinstallprompt', function (e) {
    // 不自动弹，等用户点「安装到桌面」时再用
    e.preventDefault();
    deferred = e;
  });

  window.addEventListener('appinstalled', function () {
    installed = true;
    deferred = null;
    toast('已安装到桌面');
  });

  if ('serviceWorker' in navigator) {
    var boot = function () {
      navigator.serviceWorker.register(ROOT + 'sw.js').catch(function () {});
    };
    if (document.readyState === 'complete') boot();
    else window.addEventListener('load', boot, { once: true });
  }

  window.PWA = {
    install: install,
    isStandalone: isStandalone,
    canPrompt: function () { return !!deferred; }
  };
})();
