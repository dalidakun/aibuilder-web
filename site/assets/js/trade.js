/* =============================================================================
 * BTC 行情 · 模拟交易（纯前端）
 *
 * 数据源：Binance 公开行情接口，不需要 API Key。
 *   REST：data-api.binance.vision 优先，api.binance.com / api1~4 作备份。
 *   WS  ：data-stream.binance.vision 优先，stream.binance.com 的两个端口作备份。
 *         （实测国内网络 api.binance.com、stream.binance.com 握手直接超时，
 *           .vision 这两个域正常，所以顺序别改回去。）
 *
 * 断线策略（本文件最容易被改坏的部分，动之前先看 docs/BTC行情页稳定性优化.md）：
 *   1. 握手 5 秒没成、或连着但 12 秒没收到任何帧（假死），都立刻踢掉重连；
 *   2. 重连退避 0.8s→8s 带抖动，不再出现「等 60 秒」的黑屏；
 *   3. WS 不通就降级成轻量轮询（行情 4 秒一次，K 线只取最新 3 根）；
 *   4. 重连、回到前台、发现断档时，用 REST 把最近的 K 线补回来，图上不留洞。
 * 撤源、重连、补数据都在这里闭环，页面只关心「有没有价」。
 *
 * 图表：Lightweight Charts（本地打包，见 assets/js/lightweight-charts.*）
 *
 * 账户：
 *   未登录 → localStorage 本机账户；
 *   登录后 → 云函数 trade* 系列动作，跨设备同步（见 cloudfunctions/api/trade.js）。
 *   两边共用同一套会计模型，所以 UI 逻辑完全一样。
 * ========================================================================== */
(function (global) {
  'use strict';

  // ---------------------------------------------------------------- 常量
  var SYMBOL = 'BTCUSDT';
  var LIMIT = 5000;
  var PAGE = 1000;
  var TF = ['1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '10h', '12h', '1d', '2d', '3d', '4d', '5d', '10d', '1w', '1M'];
  // 一行放不下 20 档时，窄屏优先显示这几个常用周期；用户可以在「⋯」里改
  var TF_FAV_DEFAULT = ['1m', '5m', '15m', '1h', '4h', '1d'];
  var TF_FAV_MAX = 8;
  var LS_TF_FAV = 'huideng.trade.tffav';
  var TfFav = TF_FAV_DEFAULT.slice();
  var TF_LABEL = {
    '1m': '1 分钟', '3m': '3 分钟', '5m': '5 分钟', '15m': '15 分钟', '30m': '30 分钟',
    '1h': '1 小时', '2h': '2 小时', '4h': '4 小时', '6h': '6 小时', '8h': '8 小时',
    '10h': '10 小时', '12h': '12 小时', '1d': '1 天', '2d': '2 天', '3d': '3 天',
    '4d': '4 天', '5d': '5 天', '10d': '10 天',
    '1w': '1 周', '1M': '1 月'
  };
  // 1M 用 28 天，只给「断档补齐」当阈值用，避免月末 31 天被误判成断档
  var TF_MS = {
    '1m': 60000, '3m': 180000, '5m': 300000, '15m': 900000, '30m': 1800000,
    '1h': 3600000, '2h': 7200000, '4h': 14400000, '6h': 21600000,
    '8h': 28800000, '10h': 36000000, '12h': 43200000,
    '1d': 86400000, '2d': 172800000, '3d': 259200000, '4d': 345600000,
    '5d': 432000000, '10d': 864000000,
    '1w': 604800000, '1M': 2419200000
  };
  // 交易所没有 10h / 2d / 4d / 5d / 10d 这些 interval，用 base 周期的 group 根合成：
  // 10h = 5 x 2h，2d / 4d / 5d / 10d = N x 1d（6h、3d Binance 原生就有）。
  var TF_SYNTH = {
    '10h': { iv: '2h', group: 5 },
    '2d': { iv: '1d', group: 2 },
    '4d': { iv: '1d', group: 4 },
    '5d': { iv: '1d', group: 5 },
    '10d': { iv: '1d', group: 10 }
  };
  // 2/3/4/5/10 天这类多日周期，十字线只到月日
  function isMultiDayIv(iv) {
    return iv === '1w' || /^(2|3|4|5|10)d$/.test(iv);
  }
  // 图表右侧留白（根）。换周期还原视口时也按它算最右能到哪。
  var RIGHT_OFFSET = 6;

  var REST_HOSTS = [
    'https://data-api.binance.vision',
    'https://api.binance.com',
    'https://api1.binance.com',
    'https://api2.binance.com',
    'https://api3.binance.com',
    'https://api4.binance.com'
  ];
  var WS_HOSTS = [
    'wss://data-stream.binance.vision',
    'wss://stream.binance.com:9443',
    'wss://stream.binance.com:443'
  ];

  // 模拟盘不收手续费：费率为 0，开平仓、可用余额、最大可开量都不再扣费。
  var FEE = 0;
  // 单子盈亏统一放大 10 倍（保证金/名义价值不变）
  var PNL_MULT = 10;
  var INITIAL_CASH = 100000;
  var MIN_NOTIONAL = 10;
  var MAX_QTY = 1000;
  var MAX_HISTORY = 60;
  var POLL_MS = 4000;          // 降级轮询：行情条
  var KLINE_POLL_MS = 5000;    // 降级轮询：K 线（只取最新几根）
  // 对账间隔：没有限价单、强平只是兜底，5 秒一次纯属浪费云端调用。
  // 半天对一次账，成本约 12 点/月；想更省可改成 24 小时。
  var SYNC_MS = 12 * 60 * 60 * 1000;
  var RENDER_MS = 1000;        // 表格/盈亏重绘节流

  // 连接调优参数
  var REQ_MS = 8000;           // 单个 REST 请求超时
  var REQ_DEADLINE_MS = 15000; // 一次 restGet 的总时限
  var HEDGE_MS = 1400;         // 主源这么久没回就并行开下一个源
  var HOST_COOLDOWN_MS = 60000; // 刚失败的源先晾一分钟
  var WS_OPEN_MS = 5000;       // 单源握手超时
  var WS_STALL_MS = 12000;     // 这么久没收到任何帧 = 假死
  var WS_RETRY_MIN = 800;
  var WS_RETRY_MAX = 8000;
  // 握手就失败的源（境内被墙的 stream.binance.com）晾一分钟再试：
  // 以前每次断线都按顺序轮换，三次里两次撞墙，每次白等 WS_OPEN_MS，
  // 状态条就长时间停在「轮询模式 / 行情源不可用」。
  // 只晾一分钟：网络切好（开代理）后能很快回到可用源。
  var WS_COOLDOWN_MS = 60 * 1000;
  var HEAL_MIN_MS = 3000;      // 两次补数据的最小间隔

  var UP = '#7E1319';
  var DOWN = '#305C38';
  var UP_SOFT = 'rgba(126, 19, 25, 0.55)';
  var DOWN_SOFT = 'rgba(48, 92, 56, 0.55)';

  var LS = {
    token: 'huideng.trade.token',
    user: 'huideng.trade.user',
    guest: 'huideng.trade.guest',
    host: 'huideng.trade.host',
    ws: 'huideng.trade.ws'
  };

  var MSG = {
    unauthorized: '需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007',
    relogin_required: '需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007',
    insufficient_balance: '可用余额不足',
    min_notional: '名义价值需 ≥ 10',
    bad_qty: '仓位不合法',
    bad_price: '价格不合法',
    bad_amount: '重置金额不合法',
    price_deviation: '价格偏离过大，请稍后重试',
    rate_limited: '操作太频繁，请稍后再试',
    registration_disabled: '本站不开放注册，账号由管理员统一开通',
    account_disabled: '该账号已停用，请联系管理员',
    password_is_default: '新密码不能是手机号后六位',
    reset_mismatch: '姓名和绑定的手机号对不上，请核对后重试',
    username_taken: '用户名已被占用',
    account_not_found: '账号或邮箱不存在',
    wrong_password: '密码错误',
    no_password: '该账号还没设置密码，请先在燃灯 App 里设置',
    invalid_username: '账号需为至少 2 位中文、字母、数字或下划线',
    invalid_password: '密码需为 6-64 位',
    not_found: '记录不存在',
    bad_request: '请求参数不完整',
    network: '网络异常，请稍后重试',
    // 邮箱相关
    invalid_email: '邮箱格式不对，请填正确的邮箱',
    email_taken: '这个邮箱已经绑定到别的账号了',
    email_not_bound: '这个邮箱还没绑定账号',
    too_frequent: '刚发过，请 60 秒后再试',
    too_many: '今天发得太多了，明天再试',
    send_failed: '验证码发送失败，请稍后再试',
    code_expired: '验证码过期了，请重新获取',
    code_wrong: '验证码不对，请核对后重填',
    verify_failed: '验证码校验失败，请重新获取',
    bad_image: '图片格式不支持，请换 JPG / PNG',
    too_large: '图片太大，换一张再试'
  };

  var cfg = { api: '', key: '', rel: '' };
  var state = {
    iv: '1m', price: 0, ticker: null, bars: [], firstLoad: true, seq: 0,
    // 模拟盘按 BTC 结算：账户/持仓的估值价永远用这个（BTC ticker），
    // 不能用 state.price —— 那个是当前走势图标的价，看股票时会变成股票价。
    tradePrice: 0,
    lastTick: 0, olderTimer: 0,
    // 换周期时暂存切换前的视口（时间区间），新周期数据到了再还原
    view: null,
    // 走势图当前看的币种（默认 BTC）；模拟交易只做 SYMBOL
    symbol: SYMBOL,
    // 走势图这一根/这一天的涨跌，用来给价格浮标上色（BTC 用行情 ticker，其他币单独拉）
    chartPct: 0,
    // 自选标的（本地保存）与折叠状态
    watch: null,
    watchOpen: true,
    // 各标的 24h 涨跌幅缓存：symbol -> { pct, t }
    pct: {}
  };
  var Account = { mode: 'guest', token: '', username: '', data: null };
  var avatarLoaded = false;
  // 未登录点头像菜单里的「交易笔记」：先弹登录，登录成功后直接跳过去。
  var pendingNotes = false;
  // 从交易页右下角「交易笔记」按钮进入：未登录先弹登录，登录后滑出子页面。
  var pendingNotesSlide = false;

  // ---------------------------------------------------------------- 工具
  function $(id) { return document.getElementById(id); }

  function pad(n) { return n < 10 ? '0' + n : '' + n; }

  function group(n, digits) {
    var neg = n < 0;
    var s = Math.abs(n).toFixed(digits);
    var parts = s.split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return (neg ? '-' : '') + parts.join('.');
  }

  function fmtPrice(n) { return Number.isFinite(+n) ? group(+n, 2) : '--'; }
  /**
   * 走势图价格的小数位：按当前价量级自动加，PEPE 这类低价币不会显示成 0.00。
   * 账户/下单相关的金额仍用 fmtPrice（BTC 两位小数）。
   */
  function chartDigits() {
    var b = state.bars[state.bars.length - 1];
    var a = Math.abs(b ? b.close : state.price);
    if (!Number.isFinite(a) || a <= 0) return 2;
    if (a >= 1000) return 2;
    if (a >= 1) return 4;
    if (a >= 0.1) return 5;
    if (a >= 0.01) return 6;
    if (a >= 0.0001) return 7;
    return 8;
  }
  function fmtAxis(n) { return Number.isFinite(+n) ? group(+n, chartDigits()) : '--'; }
  function fmtQty(n) {
    if (!Number.isFinite(+n)) return '--';
    var v = +n;
    if (v !== 0 && Math.abs(v) < 0.000001) return v.toExponential(2);
    return group(v, 6);
  }
  function fmtPct(n) {
    if (!Number.isFinite(+n)) return '--';
    return (+n > 0 ? '+' : '') + (+n).toFixed(2) + '%';
  }
  function fmtBig(n) {
    n = +n || 0;
    if (n >= 1e8) return (n / 1e8).toFixed(2) + ' 亿';
    if (n >= 1e4) return (n / 1e4).toFixed(2) + ' 万';
    return group(n, 0);
  }
  function fmtClock(ts) {
    var d = new Date(ts || Date.now());
    return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function fmtDateTime(ts) {
    var d = new Date(ts || Date.now());
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function round(n, d) { var f = Math.pow(10, d); return Math.round(n * f) / f; }
  function round6(n) { return round(n, 6); }
  function round2(n) { return round(n, 2); }

  function uid() {
    return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function err(code) { var e = new Error(code); e.code = code; return e; }

  function msgOf(code) {
    if (!code) return '操作失败，请重试';
    return MSG[code] || (String(code).indexOf('HTTP') === 0 ? '服务暂时不可用（' + code + '）' : code);
  }

  function readLS(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }
  function writeLS(key, val) {
    try { localStorage.setItem(key, val); } catch (e) {}
  }
  function dropLS(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }

  var toastTimer = null;
  function toast(text) {
    var t = $('toast');
    if (!t) return;
    t.textContent = text;
    t.classList.add('is-on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('is-on'); }, 2600);
  }

  // ---------------------------------------------------------------- 网络
  // 以前是「一次把 6 个源全打出去」，被墙的源每个要挂 9 秒才超时，
  // 手机上一次轮询就挂着十几个死连接，越刷越卡、越卡越像掉线。
  // 现在只先打上次成功的源，1.4 秒不回才并开下一个，成功即 abort 其余。
  var hostDown = {};

  function fetchJSON(url, ms, ctl) {
    if (!ctl && typeof AbortController !== 'undefined') ctl = new AbortController();
    var timer = setTimeout(function () { if (ctl) { try { ctl.abort(); } catch (e) {} } }, ms || REQ_MS);
    return fetch(url, ctl ? { signal: ctl.signal } : undefined).then(function (res) {
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }, function (e) {
      clearTimeout(timer);
      throw e;
    });
  }

  function cachedHost() {
    try {
      var v = readLS(LS.host);
      return v && REST_HOSTS.indexOf(v) >= 0 ? v : '';
    } catch (e) { return ''; }
  }

  /** 可用源顺序：上次成功的排第一，刚失败的进冷却，全部冷却时重置。 */
  function hostOrder() {
    var good = cachedHost();
    var now = Date.now();
    var out = [];
    REST_HOSTS.forEach(function (h) {
      if (h === good) return;
      if (hostDown[h] && hostDown[h] > now) return;
      out.push(h);
    });
    if (good && !(hostDown[good] && hostDown[good] > now)) out.unshift(good);
    if (!out.length) out = REST_HOSTS.slice();
    return out;
  }

  /** GET <path>：顺序尝试 + 延迟并行（hedging），拿到第一个成功就收工。 */
  function restGet(path) {
    var hosts = hostOrder();
    return new Promise(function (resolve, reject) {
      var settled = false;
      var inflight = [];
      var hedge = null;
      var deadline = null;
      var i = 0;

      function cleanup() {
        if (hedge) { clearTimeout(hedge); hedge = null; }
        if (deadline) { clearTimeout(deadline); deadline = null; }
        inflight.forEach(function (rec) {
          if (rec.ctl) { try { rec.ctl.abort(); } catch (e) {} }
        });
        inflight = [];
      }

      function fail(e) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(e || new Error('all hosts failed'));
      }

      function win(host, data) {
        if (settled) return;
        settled = true;
        cleanup();
        hostDown[host] = 0;
        if (readLS(LS.host) !== host) writeLS(LS.host, host);
        resolve(data);
      }

      function next() {
        if (settled) return;
        if (hedge) { clearTimeout(hedge); hedge = null; }
        if (i >= hosts.length) {
          if (!inflight.length) fail();
          return;
        }

        var host = hosts[i++];
        var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var rec = { host: host, ctl: ctl };
        inflight.push(rec);

        fetchJSON(host + path, REQ_MS, ctl).then(function (data) {
          inflight = inflight.filter(function (x) { return x !== rec; });
          win(host, data);
        }, function (e) {
          inflight = inflight.filter(function (x) { return x !== rec; });
          if (settled) return;
          hostDown[host] = Date.now() + HOST_COOLDOWN_MS;
          // 这个源挂了就立刻换下一个，别干等 hedge 定时器
          if (i >= hosts.length && !inflight.length) fail(e);
          else next();
        });

        if (i < hosts.length) hedge = setTimeout(next, HEDGE_MS);
      }

      deadline = setTimeout(function () { fail(new Error('timeout')); }, REQ_DEADLINE_MS);
      next();
    });
  }

  function klinePath(iv, limit, endTime) {
    var path = '/api/v3/klines?symbol=' + state.symbol + '&interval=' + iv + '&limit=' + (limit || LIMIT);
    if (endTime) path += '&endTime=' + Math.round(endTime);
    return path;
  }
  function tickerPath() {
    return '/api/v3/ticker/24hr?symbol=' + SYMBOL;
  }

  /** 合成周期的历史深度小一些：一次 1000 根要拉 group 倍的 base K 线。 */
  function limitOf(iv) {
    return TF_SYNTH[iv] ? 2000 : LIMIT;
  }

  /**
   * 把 base 周期的原始 K 线压成 bucketSec 一根（10h / 2d / 4d / 5d / 10d 这类交易所没有的周期）。
   * 时间取 bucket 起点；最早那根如果缺了 bucket 前半段就丢掉，等更早的一页
   * 从 bucket 起点往回拉，避免留一根开高低收都不对的历史 K 线。
   */
  function aggregateKlines(rows, bucketSec) {
    var list = (rows || []).slice().sort(function (a, b) { return +a[0] - +b[0]; });
    var out = [];
    var cur = null;
    var firstT = null;
    var prevT = null;
    for (var i = 0; i < list.length; i += 1) {
      var r = list[i];
      var tSec = Math.floor(+r[0] / 1000);
      // 分页边界可能带回重复的一根，跳过，否则成交量会重复累加
      if (tSec === prevT) continue;
      var t = Math.floor(tSec / bucketSec) * bucketSec;
      var close = +r[4];
      if (!Number.isFinite(t) || !Number.isFinite(close)) continue;
      prevT = tSec;
      if (firstT == null) firstT = tSec;
      if (!cur || cur[0] !== t * 1000) {
        cur = [t * 1000, r[1], r[2], r[3], r[4], r[5]];
        out.push(cur);
      } else {
        cur[2] = Math.max(+cur[2], +r[2]);
        cur[3] = Math.min(+cur[3], +r[3]);
        cur[4] = r[4];
        cur[5] = String(+cur[5] + +r[5]);
      }
    }
    if (out.length && firstT != null && firstT > out[0][0] / 1000) out.shift();
    return out;
  }

  /**
   * 统一的 K 线取数：原生周期直接拉；合成周期先拉一页，再按这页最早一根的时间
   * 并行拉前面的页，合并成目标周期。endTime 是毫秒，和 klinePath 一致。
   */
  function fetchKlines(iv, limit, endTime) {
    var spec = TF_SYNTH[iv];
    if (!spec) return restGet(klinePath(iv, limit, endTime));
    var baseStep = TF_MS[spec.iv] || 60000;
    var want = limit * spec.group;
    var firstLimit = Math.min(1000, want);
    return restGet(klinePath(spec.iv, firstLimit, endTime)).then(function (first) {
      first = first || [];
      var pages = [first];
      var rest = want - firstLimit;
      if (rest <= 0 || !first.length) return pages;
      var oldest = +first[0][0];
      var more = [];
      for (var k = 0; k * 1000 < rest; k += 1) {
        var take = Math.min(1000, rest - k * 1000);
        var end = oldest - 1 - k * 1000 * baseStep;
        more.push(restGet(klinePath(spec.iv, take, end)));
      }
      return Promise.all(more).then(function (extra) {
        return pages.concat(extra);
      });
    }).then(function (pages) {
      var rows = [];
      pages.forEach(function (page) { rows = rows.concat(page || []); });
      return aggregateKlines(rows, (TF_MS[iv] || 60000) / 1000);
    });
  }

  function mapKlines(rows) {
    return (rows || []).map(function (k) {
      return {
        time: Math.floor(k[0] / 1000),
        open: +k[1],
        high: +k[2],
        low: +k[3],
        close: +k[4],
        volume: +k[5]
      };
    }).filter(function (b) { return Number.isFinite(b.time) && Number.isFinite(b.close); });
  }

  // ---------------------------------------------------------------- 行情状态
  // 右下角那个小悬浮条只放一行：状态点 + 短状态词（+ 旁边的 24h 成交额）。
  // 完整说法（含数据源主机）挂在 title 上，鼠标悬停能看，不占版面。
  function setSource(kind, text) {
    var dot = $('srcDot');
    var el = $('srcText');
    if (!dot || !el) return;
    dot.className = 'tick__dot' + (kind === 'live' ? ' is-live' : kind === 'lag' ? ' is-lag' : ' is-down');
    var short = String(text == null ? '' : text).split(' · ')[0];
    el.textContent = short;
    el.title = text;
  }

  function hostLabel(host) {
    try { return host.replace(/^wss?:\/\//, '').split('/')[0]; } catch (e) { return host; }
  }

  /** 行情状态文案，跟着 WS / 轮询状态走（右下角悬浮条只显示前段短词）。 */
  function sourceText() {
    if (!state.lastTick) return;
    if (WS.opened) setSource('live', '实时 · ' + hostLabel(WS.host || WS_HOSTS[0]));
    else if (pollTimer) setSource('lag', '轮询模式 · 每 ' + (POLL_MS / 1000) + ' 秒刷新');
    else setSource('lag', '重连中');
  }

  function applyTicker(o) {
    var price = +(o.lastPrice != null ? o.lastPrice : o.c);
    var pct = +(o.priceChangePercent != null ? o.priceChangePercent : o.P);
    var high = +(o.highPrice != null ? o.highPrice : o.h);
    var low = +(o.lowPrice != null ? o.lowPrice : o.l);
    var vol = +(o.quoteVolume != null ? o.quoteVolume : o.q);
    if (!Number.isFinite(price) || price <= 0) return;

    // 这个 ticker 永远是 BTC（WS 只订阅 btcusdt@ticker，REST 也只拉 SYMBOL）：
    // 账户/持仓估值只认它，看股票/别的币时不能被它们的价格带跑。
    state.tradePrice = price;

    // 看股票时 BTC ticker 仍然要更新账户/页头，但别覆盖股票走势图的价格
    if (!isStockSym(state.symbol)) {
      state.price = price;
      if (state.symbol === SYMBOL) state.chartPct = pct;
    }
    state.lastTick = Date.now();
    state.ticker = { price: price, pct: pct, high: high, low: low, vol: vol };

    var eP = $('lastPrice');
    var eC = $('chg24');
    if (eP) eP.textContent = fmtPrice(price);
    if (eC) {
      eC.textContent = fmtPct(pct);
      eC.className = 'tick__chg ' + (pct >= 0 ? 'is-up' : 'is-down');
    }
    if ($('high24')) $('high24').textContent = fmtPrice(high);
    if ($('low24')) $('low24').textContent = fmtPrice(low);
    if ($('vol24')) $('vol24').textContent = fmtBig(vol);
    if ($('updatedAt')) $('updatedAt').textContent = '更新于 ' + fmtClock(state.lastTick);

    maybeSync(price);
    scheduleRender();
    updatePriceTag();
    sourceText(); // 首帧到达时把「正在连接」换成实时/轮询，别等下一次重连
  }

  // 行情推送比界面重绘快（WS 每秒一跳），表格又是整段重建，
  // 直接跟着画会闪。这里收拢成 1 秒一次。
  var renderTimer = 0;
  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(function () {
      renderTimer = 0;
      if (document.hidden) return;
      renderAcct();
      renderTables();
      renderSummary();
      renderEst();
      renderPosCalc();
    }, RENDER_MS);
  }

  /** 每秒刷新「更新于 / X 秒前」，行情停了要一眼看得出来。 */
  var clockTick = 0;
  function startClock() {
    setInterval(function () {
      clockTick += 1;
      // 自选开着时：价格文字每秒对一次（BTC 走实时 ticker），
      // 其余币种每 12 秒强制拉一次最新价和 24h 涨跌。
      if (state.watchOpen && state.watch.length) {
        refreshWatchPrices();
        if (clockTick % 12 === 0) loadPct(state.watch, true);
      }
      var el = $('updatedAt');
      if (!state.lastTick) {
        if (el) el.textContent = '等待行情…';
        return;
      }
      var ago = Math.floor((Date.now() - state.lastTick) / 1000);
      if (el) {
        el.textContent = ago < 3
          ? '更新于 ' + fmtClock(state.lastTick)
          : '更新于 ' + fmtClock(state.lastTick) + ' · 延迟 ' + ago + ' 秒';
      }
      var p = $('lastPrice');
      if (p) {
        if (ago >= 8) p.classList.add('is-stale');
        else p.classList.remove('is-stale');
      }
      if (ago >= WS_STALL_MS / 1000 && WS.opened) {
        // 看门狗最多 4 秒后就会踢掉重连，这里先把状态标出来，别让人以为还在实时
        setSource('lag', '行情延迟，正在重连…');
      }
    }, 1000);
  }

  function byTime(a, b) { return a.time - b.time; }

  /**
   * rows 可能是「整段历史」（replace=true 或首次加载），
   * 也可能是最新的一两根（WS 推送 / 降级轮询）。
   * 单根走 update 快路径，多根才合并重排，避免每秒重建 1000 根数组。
   */
  function applyKlines(rows, replace) {
    if (isStockSym(state.symbol)) return; // 股票 K 线只走腾讯，别让币安的尾巴盖掉
    var bars = mapKlines(rows);
    if (!bars.length) return;
    bars.sort(byTime);

    if (replace || !state.bars.length) {
      state.bars = bars.slice(-limitOf(state.iv));
      chartSet(state.bars);
      // 首次加载铺满全图；换周期则回到切换前的视口（见 settleView）
      settleView();
      hideMsg();
      refreshLegend();
      return;
    }

    var step = (TF_MS[state.iv] || 60000) / 1000;
    var last = state.bars[state.bars.length - 1];
    var fresh = bars.filter(function (b) { return b.time >= last.time; });
    if (!fresh.length) return; // 换周期瞬间旧流的尾巴，直接丢

    // 断档：掉线期间漏掉的 K 线 WS 不会补，用 REST 补一段回来
    if (fresh[0].time - last.time > step) healBars(true);

    if (fresh.length === 1) {
      updateTail(fresh[0]);
      hideMsg();
      refreshLegend();
      return;
    }

    mergeBars(fresh);
    hideMsg();
    refreshLegend();
  }

  function updateTail(b) {
    var tail = state.bars[state.bars.length - 1];
    if (b.time === tail.time) {
      state.bars[state.bars.length - 1] = b;
      chartUpdate(b);
    } else if (b.time > tail.time) {
      state.bars.push(b);
      if (state.bars.length > limitOf(state.iv)) state.bars.shift();
      chartUpdate(b);
    }
  }

  /** 把一批（可能和现有数据重叠的）K 线并进来；能顺接就只 update，不然整段重画。 */
  function mergeBars(fresh) {
    if (!fresh.length) return;
    var step = (TF_MS[state.iv] || 60000) / 1000;
    var last = state.bars[state.bars.length - 1];
    var contiguous = fresh[0].time >= last.time && fresh[0].time - last.time <= step;
    var i;
    for (i = 1; contiguous && i < fresh.length; i++) {
      if (fresh[i].time - fresh[i - 1].time > step) contiguous = false;
    }
    if (contiguous) {
      fresh.forEach(updateTail);
      return;
    }

    var map = {};
    state.bars.forEach(function (b) { map[b.time] = b; });
    fresh.forEach(function (b) { map[b.time] = b; });
    state.bars = Object.keys(map).map(function (k) { return map[k]; }).sort(byTime).slice(-limitOf(state.iv));
    chartSet(state.bars);
    settleView();
  }

  // 补数据：掉线重连 / 回到前台 / 发现断档时调用。
  // 只取最近一段（普通 60 根、断档 300 根），比整段 1000 根轻得多。
  var heal = { timer: 0, at: 0, busy: false, full: false };

  function healBars(full) {
    if (isStockSym(state.symbol)) return; // 股票不补币安的 K 线
    if (full) heal.full = true;
    if (heal.busy) return;
    if (heal.timer) {
      if (!heal.full) return;
      clearTimeout(heal.timer);
      heal.timer = 0;
    }
    heal.timer = setTimeout(runHeal, Math.max(0, HEAL_MIN_MS - (Date.now() - heal.at)));
  }

  function runHeal() {
    heal.timer = 0;
    heal.busy = true;
    heal.at = Date.now();
    var full = heal.full;
    heal.full = false;
    var iv = state.iv;
    fetchKlines(iv, full ? 300 : 60).then(function (rows) {
      if (iv !== state.iv) return;
      var bars = mapKlines(rows);
      if (!bars.length) return;
      if (!state.bars.length) {
        applyKlines(rows, true);
        return;
      }
      mergeBars(bars.sort(byTime));
      hideMsg();
      refreshLegend();
    }).catch(function () {}).then(function () { heal.busy = false; });
  }

  /** 拉最近一页历史（首次加载、切周期），seq 变了就丢弃结果。 */
  function loadBars(iv, seq) {
    if (isStockSym(state.symbol)) return loadStockBars(iv, seq);
    if (state.olderTimer) {
      clearTimeout(state.olderTimer);
      state.olderTimer = 0;
    }
    return fetchKlines(iv, PAGE).then(function (rows) {
      if (iv !== state.iv || seq !== state.seq) return;
      var bars = mapKlines(rows);
      if (!bars.length) return;
      state.bars = bars.sort(byTime).slice(-limitOf(iv));
      chartSet(state.bars);
      hideMsg();
      refreshLegend();
      // 换周期后回到切换前的视口；首次加载才铺满全图
      settleView();
      // 先把最近 1000 根显示出来，再在后台一页页补更早的历史；
      // 补数据时保持当前视口不动，图上不会突然跳。
      if (state.bars.length >= PAGE && state.bars.length < limitOf(iv)) {
        state.olderTimer = setTimeout(function () {
          state.olderTimer = 0;
          loadOlderBars(iv, seq);
        }, 700);
      }
    });
  }

  /** 继续往左补更早的 K 线，直到 limitOf 根或交易所没有更早数据。 */
  function loadOlderBars(iv, seq) {
    if (iv !== state.iv || seq !== state.seq) return;
    if (!state.bars.length || state.bars.length >= limitOf(iv)) return;
    var oldest = state.bars[0].time;
    fetchKlines(iv, PAGE, oldest * 1000 - 1).then(function (rows) {
      if (iv !== state.iv || seq !== state.seq) return;
      var older = mapKlines(rows).filter(function (b) { return b.time < oldest; });
      if (!older.length) return;
      var oldLen = state.bars.length;
      var map = {};
      older.concat(state.bars).forEach(function (b) { map[b.time] = b; });
      state.bars = Object.keys(map).map(function (k) { return map[k]; }).sort(byTime).slice(-limitOf(iv));
      var shift = state.bars.length - oldLen;
      var range = Chart.chart && Chart.chart.timeScale
        ? Chart.chart.timeScale().getVisibleLogicalRange()
        : null;
      chartSet(state.bars);
      if (range && shift > 0 && Chart.chart) {
        try {
          Chart.chart.timeScale().setVisibleLogicalRange({
            from: range.from + shift,
            to: range.to + shift
          });
        } catch (e) {}
      }
      hideMsg();
      refreshLegend();
      if (state.bars.length < limitOf(iv)) {
        state.olderTimer = setTimeout(function () {
          state.olderTimer = 0;
          loadOlderBars(iv, seq);
        }, 250);
      }
    }).catch(function () {
      // 更早的历史拉不到不影响当前行情
    });
  }

  // ---------------------------------------------------------------- WebSocket
  var WS = {
    sock: null, host: '', fails: 0, opened: false,
    retry: null, guard: null, ping: null, lastMsg: 0
  };
  // 握手阶段就失败的源 → 冷却到期时间（见 wsFail）
  var wsDown = {};

  function wsHost() {
    var now = Date.now();
    var last = '';
    try { last = readLS(LS.ws) || ''; } catch (e) {}
    // 上次连通的源优先；它刚失败过就跳过，按顺序取第一个没进冷却的。
    if (last && WS_HOSTS.indexOf(last) >= 0 && !(wsDown[last] > now)) return last;
    for (var i = 0; i < WS_HOSTS.length; i += 1) {
      if (!(wsDown[WS_HOSTS[i]] > now)) return WS_HOSTS[i];
    }
    return WS_HOSTS[0];
  }

  function wsUrl(iv) {
    var s = state.symbol.toLowerCase();
    // ticker 始终订阅 BTC（模拟盘按 BTC 结算），K 线流跟着走势图币种走；
    // 合成周期（10h / 2d / 4d / 5d / 10d）没有对应的 kline 流，只订阅 ticker，K 线走 REST 轮询。
    // 看股票时也只留 BTC ticker，账户 / 页头继续实时，股票 K 线走腾讯。
    var streams = 'btcusdt@ticker';
    if (!isStockSym(state.symbol) && !TF_SYNTH[iv]) streams += '/' + s + '@kline_' + iv;
    return wsHost() + '/stream?streams=' + streams;
  }

  function wsConnect() {
    if (document.hidden) return; // 后台不连，回前台由 visibilitychange 拉起
    if (WS.retry) { clearTimeout(WS.retry); WS.retry = null; }
    wsAbort();

    var url;
    try { url = wsUrl(state.iv); } catch (e) { wsFail(false); return; }
    var ws;
    try { ws = new WebSocket(url); } catch (e) { wsFail(false); return; }

    WS.sock = ws;
    WS.opened = false;
    WS.host = wsHost();
    WS.lastMsg = Date.now();

    // 握手超时：被墙的源经常既不通也不报错，只能自己掐掉换下一个
    WS.guard = setTimeout(function () {
      if (WS.sock !== ws || WS.opened) return;
      wsAbort();
      wsFail(false);
    }, WS_OPEN_MS);

    ws.onopen = function () {
      if (WS.sock !== ws) return;
      WS.opened = true;
      WS.fails = 0;
      WS.lastMsg = Date.now();
      if (WS.guard) { clearTimeout(WS.guard); WS.guard = null; }
      writeLS(LS.ws, WS.host);
      stopPoll();
      startSynthPoll();
      sourceText();
      startPing();
      healBars(); // 断线期间漏的 K 线补回来，图上不留洞
    };

    ws.onmessage = function (e) {
      WS.lastMsg = Date.now();
      var msg;
      try { msg = JSON.parse(e.data); } catch (err) { return; }
      if (msg && msg.result !== undefined) return; // pong
      var data = msg && msg.data ? msg.data : msg;
      if (!data) return;
      if (data.e === '24hrTicker') {
        applyTicker(data);
      } else if (data.e === 'kline' && data.k) {
        var k = data.k;
        if (k.i !== state.iv) return;
        applyKlines([[k.t, k.o, k.h, k.l, k.c, k.v]], false);
      }
    };

    ws.onerror = function () {};

    ws.onclose = function () {
      if (WS.sock !== ws) return;
      var wasOpen = WS.opened;
      WS.sock = null;
      WS.opened = false;
      if (WS.guard) { clearTimeout(WS.guard); WS.guard = null; }
      stopPing();
      wsFail(wasOpen);
    };
  }

  function wsAbort() {
    var ws = WS.sock;
    WS.sock = null;
    WS.opened = false;
    if (WS.guard) { clearTimeout(WS.guard); WS.guard = null; }
    if (ws) {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      try { ws.close(); } catch (e) {}
    }
    stopPing();
  }

  /** 失败后换源重连：0.8s→8s 退避 + 抖动，期间轻量轮询保着行情。
   *  wasOpen=false 表示这次根本没握手成功（多半是被墙/域名不可达），
   *  把该源晾 WS_COOLDOWN_MS，下次直接跳过，不再每次都白等握手超时。 */
  function wsFail(wasOpen) {
    WS.fails += 1;
    WS.opened = false;
    if (!wasOpen && WS.host) wsDown[WS.host] = Date.now() + WS_COOLDOWN_MS;
    startPoll();
    sourceText();
    var wait = Math.min(WS_RETRY_MAX, WS_RETRY_MIN * Math.pow(2, Math.min(WS.fails - 1, 4)));
    wait = Math.round(wait * (0.75 + Math.random() * 0.5));
    if (WS.retry) clearTimeout(WS.retry);
    WS.retry = setTimeout(function () { WS.retry = null; wsConnect(); }, wait);
  }

  function startPing() {
    stopPing();
    WS.ping = setInterval(function () {
      var ws = WS.sock;
      if (ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ method: 'PING', id: 1 })); } catch (e) {}
      }
    }, 45000);
  }

  function stopPing() {
    if (WS.ping) { clearInterval(WS.ping); WS.ping = null; }
  }

  // 假死检测：被路由器 / 运营商中间设备掐断的半开连接不会触发 onclose，
  // 只会「连着但再也不来数据」。以前页面就这么一直显示实时价，其实早就停了。
  function startWatchdog() {
    setInterval(function () {
      var ws = WS.sock;
      if (!ws || ws.readyState !== 1) return;
      if (Date.now() - WS.lastMsg < WS_STALL_MS) return;
      wsAbort();
      wsFail(true); // 是「连着但不来数据」，不是源不可达，不进冷却
    }, 4000);
  }

  // ---------------------------------------------------------------- 降级轮询
  // WS 不通时保底：行情条 4 秒、K 线 5 秒。
  // K 线只取最新 3 根（约 1 KB）；以前每次拉 1000 根（150 KB+）、4 秒一次，
  // 移动网络会被页面自己打满，越刷越卡，看着就像行情断了。
  var pollTimer = null;
  var klinePollTimer = null;

  function startPoll() {
    if (document.hidden) return;
    if (!pollTimer) {
      pollTimer = setInterval(pollTicker, POLL_MS);
      pollTicker();
    }
    if (!klinePollTimer) {
      klinePollTimer = setInterval(pollKlines, KLINE_POLL_MS);
      pollKlines();
    }
    stopSynthPoll(); // 降级轮询已经包含合成周期的 K 线，别重复跑
    sourceText();
  }

  function stopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (klinePollTimer) { clearInterval(klinePollTimer); klinePollTimer = null; }
  }

  function pollTicker() {
    restGet(tickerPath()).then(applyTicker).catch(function () {
      if (!state.lastTick || Date.now() - state.lastTick > WS_STALL_MS) {
        setSource('down', '行情源不可用，正在重试…');
      }
    });
  }

  function pollKlines() {
    if (isStockSym(state.symbol)) return; // 股票 K 线不往币安拉
    var iv = state.iv;
    fetchKlines(iv, state.bars.length ? 3 : PAGE).then(function (rows) {
      if (iv !== state.iv) return;
      applyKlines(rows, !state.bars.length);
    }).catch(function () {});
  }

  // 合成周期（10h / 2d / 4d / 5d / 10d）没有 kline 流：WS 正常时也每 5 秒拉一小段 base K 线回来
  // 合并，最后一根蜡烛跟得上；WS 断了走 startPoll 里的 pollKlines，不重复跑。
  var synthTimer = null;

  function startSynthPoll() {
    stopSynthPoll();
    if (document.hidden || !TF_SYNTH[state.iv]) return;
    synthTimer = setInterval(function () {
      var iv = state.iv;
      var seq = state.seq;
      if (document.hidden || !TF_SYNTH[iv]) return;
      fetchKlines(iv, 3).then(function (rows) {
        if (iv !== state.iv || seq !== state.seq) return;
        applyKlines(rows, !state.bars.length);
      }).catch(function () {});
    }, KLINE_POLL_MS);
  }

  function stopSynthPoll() {
    if (synthTimer) { clearInterval(synthTimer); synthTimer = null; }
  }

  // ---------------------------------------------------------------- 币种搜索 / 切换
  // 走势图可以看任意币安现货 USDT 交易对的 K 线；模拟盘仍然只做 BTCUSDT。
  // 切到别的币时价格浮标、OHLC 图例、均线/MACD 都跟着换，账户与下单仍是 BTC。
  var HOT_SYMBOLS = [
    'BTCUSDT', 'ETHUSDT', 'BNBUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'ADAUSDT',
    'AVAXUSDT', 'LINKUSDT', 'LTCUSDT', 'TRXUSDT', 'DOTUSDT', 'NEARUSDT', 'SUIUSDT',
    'APTUSDT', 'ARBUSDT', 'OPUSDT', 'PEPEUSDT', 'SHIBUSDT', 'TONUSDT'
  ];
  // 常见币的中文名，方便搜「以太坊」「狗狗币」
  var SYM_NAMES = {
    BTC: '比特币', ETH: '以太坊', BNB: '币安币', SOL: 'Solana', XRP: '瑞波',
    DOGE: '狗狗币', ADA: '艾达币', AVAX: '雪崩', LINK: 'Chainlink', LTC: '莱特币',
    TRX: '波场', DOT: '波卡', NEAR: 'Near', SUI: 'Sui', APT: 'Aptos',
    ARB: 'Arbitrum', OP: 'Optimism', PEPE: 'Pepe', SHIB: '柴犬', TON: 'Toncoin',
    BCH: '比特现金', ETC: '以太经典', FIL: 'Filecoin', ATOM: 'Cosmos', UNI: 'Uniswap',
    POL: 'Polygon', MATIC: 'Polygon', AAVE: 'Aave', INJ: 'Injective', TIA: 'Celestia'
  };
  // 常见币的英文别名，方便搜 ethereum / dogecoin 这种全名
  var SYM_ALIAS = {
    BTC: 'bitcoin', ETH: 'ethereum', BNB: 'bnb', SOL: 'solana', XRP: 'ripple',
    DOGE: 'dogecoin', ADA: 'cardano', AVAX: 'avalanche', LINK: 'chainlink', LTC: 'litecoin',
    TRX: 'tron', DOT: 'polkadot', NEAR: 'near', SUI: 'sui', APT: 'aptos',
    ARB: 'arbitrum', OP: 'optimism', PEPE: 'pepe', SHIB: 'shiba inu', TON: 'toncoin',
    BCH: 'bitcoin cash', ETC: 'ethereum classic', FIL: 'filecoin', ATOM: 'cosmos',
    UNI: 'uniswap', POL: 'polygon', MATIC: 'polygon', AAVE: 'aave', INJ: 'injective'
  };
  var LS_SYM = 'huideng.trade.syms';
  var symState = { list: null, loading: false, open: false, tab: 'stock' };

  function isTradingSymbol() { return state.symbol === SYMBOL; }

  function cachedSymbols() {
    try {
      var o = JSON.parse(readLS(LS_SYM) || 'null');
      if (o && o.list && o.list.length && o.list.indexOf('BTCUSDT') >= 0 &&
        o.t && Date.now() - o.t < 24 * 3600 * 1000) return o.list;
    } catch (e) {}
    return null;
  }

  /** 拉一次全量交易对（约 160 KB），只留 USDT 现货；本地缓存 24 小时。 */
  function loadSymbols(done) {
    if (symState.list) { done(); return; }
    var cached = cachedSymbols();
    if (cached) { symState.list = cached; done(); return; }
    if (symState.loading) return;
    symState.loading = true;
    restGet('/api/v3/ticker/price').then(function (rows) {
      var list = (rows || []).filter(function (r) {
        // base 只要 2 位以上：BTC/ETH 这种三位代码不能漏（之前写成 4 位，BTC 自己搜不到）
        return r && typeof r.symbol === 'string' && /^[A-Z0-9]{2,}USDT$/.test(r.symbol);
      }).map(function (r) { return r.symbol; }).sort();
      if (list.length) {
        symState.list = list;
        writeLS(LS_SYM, JSON.stringify({ t: Date.now(), list: list }));
      }
    }).catch(function () {}).then(function () {
      symState.loading = false;
      done();
    });
  }

  /** 搜索：精确代码 > 前缀 > 中文名 / 包含。 */
  function matchSymbols(list, q) {
    q = String(q || '').trim().toUpperCase();
    if (!q) {
      var hot = HOT_SYMBOLS.filter(function (s) { return list === HOT_SYMBOLS || list.indexOf(s) >= 0; });
      return hot.slice(0, 12);
    }
    var seen = {};
    var exact = [];
    var starts = [];
    var other = [];
    function push(arr, sym) {
      if (seen[sym]) return;
      seen[sym] = 1;
      arr.push(sym);
    }
    list.forEach(function (sym) {
      var base = sym.slice(0, -4);
      var name = (SYM_NAMES[base] || '') + ' ' + (SYM_ALIAS[base] || '');
      if (base === q || sym === q) push(exact, sym);
      else if (base.indexOf(q) === 0) push(starts, sym);
      else if (name.toUpperCase().indexOf(q) >= 0 || sym.indexOf(q) >= 0) push(other, sym);
    });
    return exact.concat(starts, other).slice(0, 20);
  }

  /** 走势图换币种后的界面：图例币种、价格浮标、自选高亮；非 BTC 时开仓 / 平仓按钮置灰。 */
  function setSymbolUI() {
    var cfg = autoCfg();
    if (document.body && document.body.classList) document.body.classList.toggle('is-btc-chart', !!cfg);
    // 自动直线只在 BTC / 上证指数上出现；切到别的品种时连弹窗一起收起
    var autoBtn = $('btnAutoLine');
    if (autoBtn) {
      autoBtn.hidden = !cfg;
      autoBtn.title = cfg ? cfg.buttonTitle : '自动直线';
    }
    if (!cfg) closeAutoLineDlg();
    // 每个标的各存一份自动直线 k，切回来时恢复自己的
    if (Draw.autoSymbol !== state.symbol) {
      Draw.autoSymbol = state.symbol;
      closeAutoLineDlg();
      Draw.autoKs = cfg ? loadAutoKs() : [];
    }
    var cs = $('chartSym');
    if (cs) {
      cs.textContent = isStockSym(state.symbol) ? stockLabel(state.symbol) : state.symbol;
      cs.title = isStockSym(state.symbol) ? state.symbol + '（只读走势）' : state.symbol;
    }
    updateOrderUI();
    updatePriceTag();
    renderWatch();
    drawSchedule();
  }

  /** 图例旁边的「重置」：回到 BTCUSDT 的 1 分钟走势。 */
  /** 图例旁边的「重置」：当前周期的走势恢复默认（撤销右侧压扁/拉伸，视图铺满）。 */
  function resetChart() {
    if (!Chart.ready || !Chart.chart) return;
    // 价格轴恢复自动缩放：右侧上下拖拽造成的压扁/拉伸回到默认
    try {
      if (Chart.candle && Chart.candle.priceScale) {
        Chart.candle.priceScale().applyOptions({ autoScale: true });
      }
      if (Chart.chart.priceScale) {
        Chart.chart.priceScale('right').applyOptions({ autoScale: true });
      }
    } catch (e) {}
    // 副图的压扁也一起恢复
    try {
      if (Chart.hist && Chart.hist.priceScale) {
        Chart.hist.priceScale().applyOptions({ autoScale: true });
      }
      if (Chart.macd && Chart.macd.priceScale) {
        Chart.macd.priceScale('right').applyOptions({ autoScale: true });
      }
    } catch (e) {}
    // 时间轴保持当前视图，只把价格轴恢复到自动缩放
    state.view = null;
    state.firstLoad = false;
    // 右边缘长按压扁 / 拉伸过的，也一并回到默认比例
    Scale.squash = 0;
    applyChartMargins();
    drawSchedule();
    toast('已重置当前周期走势');
  }

  /** 换币种先把旧图清掉，别让上一只币的 K 线停在下面。 */
  function chartClear() {
    if (!Chart.ready) return;
    Chart.clearing = true;
    try {
      Chart.candle.setData([]);
      Chart.vol.setData([]);
      Object.keys(Chart.ma).forEach(function (k) { Chart.ma[k].setData([]); });
      if (Chart.dif) {
        Chart.dif.setData([]);
        Chart.dea.setData([]);
        Chart.hist.setData([]);
      }
    } catch (e) {}
    Ind.data = null;
    Ind.times = [];
    // 顶部图例只留「涨跌 / 量」，开高低收不显示
    ['lgChg', 'lgV'].forEach(function (id) {
      var e = $(id);
      if (e) { e.textContent = '--'; e.className = ''; }
    });
    Object.keys(Legend.ma).forEach(function (k) {
      if (Legend.ma[k] && Legend.ma[k].b) Legend.ma[k].b.textContent = '--';
    });
    Draw.measure = null; // 换标的后测距的涨跌幅不再成立
    Draw.pending = null;
    Draw.hover = null;
    paintChartBg();
    updatePriceTag();
    drawSchedule();
  }

  /** 非 BTC 的走势图也要给价格浮标上色，单独拉一次它的 24h 涨跌。 */
  function loadChartPct(sym) {
    restGet('/api/v3/ticker/24hr?symbol=' + sym).then(function (o) {
      if (state.symbol !== sym) return;
      state.chartPct = +(o && o.priceChangePercent) || 0;
      updatePriceTag();
    }).catch(function () {});
  }

  function switchSymbol(sym) {
    sym = String(sym || '').trim().toUpperCase();
    if (!(isStockSym(sym) || /^[A-Z0-9]{5,20}$/.test(sym)) || sym === state.symbol) return;
    if (isStockSym(sym)) { switchStock(sym); return; }
    stopStockPoll();
    if (state.olderTimer) {
      clearTimeout(state.olderTimer);
      state.olderTimer = 0;
    }
    state.symbol = sym;
    state.seq += 1;
    state.firstLoad = true;
    state.chartPct = 0;
    state.bars = [];
    state.view = null;
    chartClear();
    setSymbolUI();
    syncTfButtons();
    showMsg('正在加载 ' + sym + ' K 线…');
    loadBars(state.iv, state.seq).catch(function () {
      if (state.symbol !== sym) return;
      showMsg('K 线加载失败，请重新选择币种');
    });
    if (sym !== SYMBOL) loadChartPct(sym);
    else if (state.ticker) state.chartPct = state.ticker.pct;
    wsConnect(); // kline 流换成新币种，ticker 仍订阅 BTC
  }

  // 自选标的：本地保存，搜索结果点 ☆ 加入，点自选行直接看走势
  var LS_WATCH = 'huideng.trade.watch';

  function watchValid(sym) {
    return typeof sym === 'string' && (isStockSym(sym) || /^[A-Z0-9]{5,20}$/.test(sym));
  }

  function loadWatch() {
    try {
      var arr = JSON.parse(readLS(LS_WATCH) || 'null');
      if (arr && arr.length) {
        var out = arr.filter(watchValid);
        if (out.length) return out;
      }
    } catch (e) {}
    return ['BTCUSDT'];
  }

  /* 选股工具页（短线工具 / 个股比价）的自选是单向同步进来的：
   * 那边写入 stk_watchlist_v1，这边把它并入交易自选；反过来不导。 */
  var LS_STOCK_WATCH = 'stk_watchlist_v1';
  var LS_WATCH_SEEN = 'huideng.trade.watchSeen';
  var LS_WATCH_NAMES = 'huideng.trade.watchNames';

  function readJSONLS(key, fallback) {
    try {
      var raw = readLS(key);
      if (!raw) return fallback;
      var v = JSON.parse(raw);
      return v == null ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  /** 6 位代码 → SH/SZ/BJ 前缀；认不出返回空。 */
  function stockSymFromCode(code) {
    code = String(code || '');
    if (!/^\d{6}$/.test(code)) return '';
    var c = code.charAt(0);
    var pre = (c === '6' || c === '9') ? 'SH' : (c === '4' || c === '8') ? 'BJ' : 'SZ';
    var sym = pre + code;
    return watchValid(sym) ? sym : '';
  }

  function stockCodeFromSym(sym) {
    var m = String(sym || '').match(/^(?:SH|SZ|BJ)(\d{6})$/);
    return m ? m[1] : '';
  }

  /** 交易练习里删掉某只自选时，同步从选股工具的自选里删掉（删除单向回流）。 */
  function removeStockWatchBySym(sym) {
    var code = stockCodeFromSym(sym);
    if (!code) return false;
    var list = readStockWatch();
    if (!list.length) return false;
    var next = list.filter(function (w) { return w.code !== code; });
    if (next.length === list.length) return false;
    writeLS(LS_STOCK_WATCH, JSON.stringify(next.map(function (w) {
      return { code: w.code, name: w.name };
    })));
    // 也从「已处理」里去掉：以后在选股工具里重新加，仍然能再同步一次
    var seen = loadWatchSeen().filter(function (c) { return c !== code; });
    writeLS(LS_WATCH_SEEN, JSON.stringify(seen));
    return true;
  }

  function readStockWatch() {
    var arr = readJSONLS(LS_STOCK_WATCH, []);
    if (!Array.isArray(arr)) return [];
    return arr.map(function (w) {
      return { code: String((w && w.code) || ''), name: String((w && w.name) || '') };
    }).filter(function (w) { return /^\d{6}$/.test(w.code); });
  }

  function loadWatchSeen() {
    var arr = readJSONLS(LS_WATCH_SEEN, []);
    return Array.isArray(arr) ? arr.filter(function (c) { return /^\d{6}$/.test(String(c)); }) : [];
  }

  var watchNamesMem = null;
  function watchNamesMap() {
    if (watchNamesMem) return watchNamesMem;
    var obj = readJSONLS(LS_WATCH_NAMES, {});
    watchNamesMem = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    return watchNamesMem;
  }

  function stockWatchName(sym) {
    var n = watchNamesMap()[sym];
    return typeof n === 'string' ? n : '';
  }

  /* 选股工具页「板块自选」：stk_board_watch_v1 里是 [{code,name}]，这里转成 BK 代码并入自选。 */
  var LS_BOARD_WATCH = 'stk_board_watch_v1';
  var LS_BOARD_SEEN = 'huideng.trade.boardSeen';

  function readBoardWatch() {
    var arr = readJSONLS(LS_BOARD_WATCH, []);
    if (!Array.isArray(arr)) return [];
    return arr.map(function (w) {
      return { code: String((w && w.code) || ''), name: String((w && w.name) || '') };
    }).filter(function (w) { return /^\d{6}$/.test(w.code); });
  }

  function loadBoardSeen() {
    var arr = readJSONLS(LS_BOARD_SEEN, []);
    return Array.isArray(arr) ? arr.filter(function (c) { return /^\d{6}$/.test(String(c)); }) : [];
  }

  /** 把选股工具页加的板块并入交易自选（只进不出，规则和股票自选一致）。 */
  function importBoardWatch(opts) {
    opts = opts || {};
    var list = readBoardWatch();
    if (!list.length) {
      var emptySeen = loadBoardSeen();
      if (emptySeen.length) writeLS(LS_BOARD_SEEN, '[]');
      return 0;
    }
    ensureBoardNames();
    var seen = loadBoardSeen();
    var seenSet = {};
    seen.forEach(function (c) { seenSet[c] = 1; });
    var current = {};
    list.forEach(function (w) { current[w.code] = 1; });
    var nextSeen = seen.filter(function (c) { return current[c]; });
    var added = 0;
    list.forEach(function (w) {
      var sym = boardSym(w.code);
      if (!sym) return;
      if (w.name) BOARD_NAMES[w.code] = w.name;
      if (!seenSet[w.code]) {
        if (state.watch.indexOf(sym) < 0) {
          state.watch.push(sym);
          added += 1;
        }
        nextSeen.push(w.code);
      }
    });
    writeLS(LS_BOARD_SEEN, JSON.stringify(nextSeen));
    if (added) {
      saveWatch();
      if (opts.render !== false) renderWatch();
      if (opts.toast !== false) toast('已同步 ' + added + ' 个板块到模拟练习');
    }
    return added;
  }

  /** 交易自选里删掉板块时，同步从选股工具的板块自选里删掉。 */
  function removeBoardWatchBySym(sym) {
    if (!isBoardSym(sym)) return false;
    var code = boardCode(sym);
    var list = readBoardWatch();
    if (!list.length) return false;
    var next = list.filter(function (w) { return w.code !== code; });
    if (next.length === list.length) return false;
    writeLS(LS_BOARD_WATCH, JSON.stringify(next.map(function (w) {
      return { code: w.code, name: w.name };
    })));
    var seen = loadBoardSeen().filter(function (c) { return c !== code; });
    writeLS(LS_BOARD_SEEN, JSON.stringify(seen));
    return true;
  }

  /**
   * 把选股工具页的自选并入交易自选（只进不出）。
   * seen 记录已经处理过的代码：交易里手动删掉后，刷新不会又被加回来；
   * 选股工具里删掉某只时，seen 也把它去掉，之后再加还能重新导入。
   */
  function importStockWatch(opts) {
    opts = opts || {};
    var list = readStockWatch();
    if (!list.length) {
      var emptySeen = loadWatchSeen();
      if (emptySeen.length) writeLS(LS_WATCH_SEEN, '[]');
      return 0;
    }
    var seen = loadWatchSeen();
    var seenSet = {};
    seen.forEach(function (c) { seenSet[c] = 1; });
    var current = {};
    list.forEach(function (w) { current[w.code] = 1; });
    var nextSeen = seen.filter(function (c) { return current[c]; });
    var added = 0;
    list.forEach(function (w) {
      var sym = stockSymFromCode(w.code);
      if (!seenSet[w.code]) {
        if (sym && state.watch.indexOf(sym) < 0) {
          state.watch.push(sym);
          added += 1;
        }
        if (sym && w.name && watchNamesMap()[sym] !== w.name) {
          watchNamesMap()[sym] = w.name;
          writeLS(LS_WATCH_NAMES, JSON.stringify(watchNamesMap()));
        }
        nextSeen.push(w.code);
      }
    });
    writeLS(LS_WATCH_SEEN, JSON.stringify(nextSeen));
    if (added) {
      saveWatch();
      if (opts.render !== false) renderWatch();
      if (opts.toast !== false) toast('已同步 ' + added + ' 只自选到模拟练习');
    }
    return added;
  }

  var watchCloudTimer = 0;

  /** 登录账号时把自选推一份到云端，换设备/手机电脑之间同步。 */
  function cloudWatchPush() {
    if (Account.mode !== 'cloud' || !Account.token) return;
    if (watchCloudTimer) clearTimeout(watchCloudTimer);
    watchCloudTimer = setTimeout(function () {
      watchCloudTimer = 0;
      if (Account.mode !== 'cloud' || !Account.token) return;
      api('tradeWatchSet', { watch: state.watch }).catch(function () {});
    }, 450);
  }

  /** 登录后拉云端自选；和本地合并（并集），避免一端列表少时把另一端覆盖掉。 */
  function cloudWatchPull() {
    if (Account.mode !== 'cloud' || !Account.token) return;
    api('tradeWatchGet').then(function (j) {
      var cloud = Array.isArray(j.watch) ? j.watch.filter(watchValid) : [];
      var merged = cloud.slice();
      state.watch.forEach(function (sym) {
        if (watchValid(sym) && merged.indexOf(sym) < 0) merged.push(sym);
      });
      if (!merged.length) return;
      state.watch = merged;
      writeLS(LS_WATCH, JSON.stringify(merged));
      renderWatch();
      // 本地有云端没有的标的 → 补推上去，另一端下次拉取就能拿到
      if (merged.length !== cloud.length) cloudWatchPush();
    }).catch(function () {});
  }

  function saveWatch() {
    writeLS(LS_WATCH, JSON.stringify(state.watch));
    cloudWatchPush();
  }

  function inWatch(sym) { return state.watch.indexOf(sym) >= 0; }

  // 各标的 24h 涨跌幅：自选/搜索结果里显示，批量拉、缓存 60 秒
  var PCT_TTL = 60 * 1000;
  var pctWant = [];
  var pctForce = false;
  var pctTimer = 0;

  function pctOf(sym) {
    // BTC 有 WebSocket 实时 ticker，直接用它的 24h 涨跌，比 60 秒缓存的新
    if (sym === SYMBOL && state.ticker && Number.isFinite(+state.ticker.pct)) return +state.ticker.pct;
    var e = state.pct[sym];
    return e && Number.isFinite(e.pct) ? e.pct : null;
  }

  function pctText(sym) {
    var p = pctOf(sym);
    return p == null ? '--' : fmtPct(p);
  }

  function pctClass(sym) {
    var p = pctOf(sym);
    if (p == null) return '';
    return p > 0 ? 'is-up' : p < 0 ? 'is-down' : '';
  }

  /** 价格小数位：按这个币自己的价位决定，和走势图当前看的币无关。 */
  function priceDigits(v) {
    var a = Math.abs(+v);
    if (!Number.isFinite(a) || a <= 0) return 2;
    if (a >= 10) return 2;
    if (a >= 1) return 4;
    if (a >= 0.1) return 5;
    if (a >= 0.01) return 6;
    if (a >= 0.0001) return 7;
    return 8;
  }

  /** 自选里的最新价：BTC 走实时 ticker，其余用批量 24h ticker 的 lastPrice。 */
  function priceOf(sym) {
    if (sym === SYMBOL && state.ticker && state.ticker.price) return +state.ticker.price;
    var e = state.pct[sym];
    return e && Number.isFinite(e.last) ? e.last : null;
  }

  function priceText(sym) {
    var v = priceOf(sym);
    if (!Number.isFinite(v)) return '--';
    return group(v, priceDigits(v));
  }

  /** 批量补 24h 涨跌幅 + 最新价（一次最多 100 个），拿不到就保持 --。 */
  function ensurePct(symbols, done, force) {
    var now = Date.now();
    var need = [];
    symbols.forEach(function (s) {
      if (!s || isStockSym(s)) return; // 股票走 qt.gtimg.cn，不进币安批量接口
      var e = state.pct[s];
      if (force || !e || now - e.t > PCT_TTL) {
        if (need.indexOf(s) < 0) need.push(s);
      }
    });
    if (!need.length) { if (done) done(false); return; }
    var url = '/api/v3/ticker/24hr?symbols=' + encodeURIComponent(JSON.stringify(need.slice(0, 100)));
    restGet(url).then(function (rows) {
      var list = Object.prototype.toString.call(rows) === '[object Array]' ? rows : [rows];
      var hit = false;
      list.forEach(function (o) {
        if (!o || !o.symbol) return;
        var p = parseFloat(o.priceChangePercent);
        if (!Number.isFinite(p)) return;
        var last = parseFloat(o.lastPrice);
        state.pct[o.symbol] = { pct: p, last: Number.isFinite(last) ? last : null, t: Date.now() };
        hit = true;
      });
      if (done) done(hit);
    }).catch(function () { if (done) done(false); });
  }

  /** 防抖合并请求，回来重画自选 / 搜索结果。force = 跳过 60 秒缓存。 */
  function loadPct(symbols, force) {
    var now = Date.now();
    var stocks = (symbols || []).filter(function (s) {
      if (!isStockSym(s)) return false;
      var e = state.pct[s];
      return force || !e || now - e.t > PCT_TTL;
    });
    if (stocks.length) {
      fetchStockQuotes(stocks, function () {
        renderWatch();
        if (symState.open) renderSymResults();
      });
    }
    pctWant = pctWant.concat((symbols || []).filter(function (s) { return !isStockSym(s); }));
    if (force) pctForce = true;
    if (pctTimer) return;
    pctTimer = setTimeout(function () {
      pctTimer = 0;
      var want = pctWant;
      var forced = pctForce;
      pctWant = [];
      pctForce = false;
      ensurePct(want, function (changed) {
        if (!changed) return;
        renderWatch();
        if (symState.open) renderSymResults();
      }, forced);
    }, 260);
  }

  /** 自选开着时每秒把价格文字对一遍：BTC 是秒级实时，其它币种等 12 秒一次的批量刷新。 */
  function refreshWatchPrices() {
    var listEl = $('watchList');
    if (!listEl || !state.watchOpen || !listEl.querySelectorAll) return;
    Array.prototype.forEach.call(listEl.querySelectorAll('[data-price]'), function (el) {
      var sym = el.getAttribute('data-price');
      var txt = priceText(sym);
      if (el.textContent !== txt) el.textContent = txt;
    });
  }

  function toggleWatch(sym) {
    var i = state.watch.indexOf(sym);
    if (i >= 0) {
      state.watch.splice(i, 1);
      var alsoStocks = removeStockWatchBySym(sym);
      var alsoBoards = removeBoardWatchBySym(sym);
      saveWatch();
      renderWatch();
      if (alsoStocks) toast('已同步移出选股工具自选');
      else if (alsoBoards) toast('已同步移出选股工具板块自选');
      if (symState.open) renderSymResults();
      return;
    }
    state.watch.push(sym);
    saveWatch();
    renderWatch();
    if (symState.open) renderSymResults();
  }

  /** DOGEUSDT → DOGE / USDT；认不出计价币就整串当名字。股票显示中文名。 */
  var SYM_QUOTES = ['USDT', 'USDC', 'FDUSD', 'TUSD', 'BUSD', 'BTC', 'ETH', 'BNB', 'EUR', 'TRY', 'BRL'];
  function splitSymbol(sym) {
    var m = stockMarket(sym);
    if (m) {
      return {
        base: stockName(sym) || stockCodeText(sym),
        quote: stockMarketLabel(m)
      };
    }
    var s = String(sym || '');
    for (var i = 0; i < SYM_QUOTES.length; i += 1) {
      var q = SYM_QUOTES[i];
      if (s.length > q.length && s.slice(-q.length) === q) {
        return { base: s.slice(0, -q.length), quote: q };
      }
    }
    return { base: s, quote: '' };
  }

  function renderWatch() {
    var listEl = $('watchList');
    var box = $('watchBox');
    var empty = $('watchEmpty');
    var toggle = $('watchToggle');
    var dock = document.querySelector('.watch-dock');
    var fab = $('watchFab');
    var mobile = window.matchMedia ? window.matchMedia('(max-width: 900px)').matches : false;
    if (box) box.hidden = !state.watchOpen;
    if (toggle) toggle.setAttribute('aria-expanded', state.watchOpen ? 'true' : 'false');
    if (dock) {
      if (mobile) dock.classList.toggle('is-open', state.watchOpen);
      else dock.classList.remove('is-open');
    }
    if (fab) fab.classList.toggle('is-on', mobile && state.watchOpen);
    if (empty) empty.hidden = state.watch.length > 0;
    if (!listEl) return;
    // 自选里有板块但板块名还没加载（比如直接读的本地自选）：补一次名字再重画
    if (!boardNamesRerender) {
      var needNames = state.watch.some(function (s) {
        return isBoardSym(s) && !BOARD_NAMES[boardCode(s)];
      });
      if (needNames) {
        boardNamesRerender = true;
        ensureBoardNames().then(function () { renderWatch(); });
      }
    }
    listEl.innerHTML = '';
    state.watch.forEach(function (sym, idx) {
      var sp = splitSymbol(sym);
      var row = document.createElement('div');
      row.className = 'watch-row';
      var pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'watch-row__sym' + (sym === state.symbol ? ' is-on' : '');
      pick.setAttribute('data-sym', sym);
      // 只显示标的简称（不带计价货币后缀），板块标签紧跟名字，价格和 24h 涨跌靠右
      var kindTag = isBoardSym(sym) ? '<em class="watch-row__tag">板块</em>' : '';
      pick.innerHTML = '<span class="watch-row__title"><b>' + sp.base + '</b>' + kindTag + '</span>' +
        '<em class="watch-row__price" data-price="' + sym + '">' + priceText(sym) + '</em>' +
        '<em class="sym-chg ' + pctClass(sym) + '">' + pctText(sym) + '</em>';
      row.setAttribute('data-row-sym', sym);
      var del = document.createElement('button');
      del.type = 'button';
      del.className = 'watch-row__del';
      del.setAttribute('data-del', sym);
      del.setAttribute('aria-label', '移出自选');
      del.textContent = '★';
      row.appendChild(pick);
      row.appendChild(del);
      listEl.appendChild(row);
    });
    loadPct(state.watch);
  }

  /** 搜索结果：点行看走势，点 ☆ 加入 / 移出自选。 */
  function symGroup(label) {
    var h = document.createElement('div');
    h.className = 'symsearch__group';
    h.textContent = label;
    return h;
  }

  function symRowEl(sym) {
    var stock = isStockSym(sym);
    var row = document.createElement('div');
    row.className = 'sym-row';
    var pick = document.createElement('button');
    pick.type = 'button';
    pick.className = 'sym-row__pick';
    pick.setAttribute('data-sym', sym);
    // 币只写简称；股票写中文名 + 代码（港股 00700 / 美股 AAPL.OQ）
    var base = stock ? (stockName(sym) || stockCodeText(sym)) : sym.slice(0, -4);
    var sub = stock ? stockCodeText(sym) : '';
    pick.innerHTML = '<b>' + base + '</b>' +
      (sub ? '<span>' + sub + '</span>' : '') +
      '<em class="sym-chg ' + pctClass(sym) + '">' + pctText(sym) + '</em>';
    var star = document.createElement('button');
    star.type = 'button';
    star.className = 'sym-row__star' + (inWatch(sym) ? ' is-on' : '');
    star.setAttribute('data-star', sym);
    star.setAttribute('aria-label', inWatch(sym) ? '移出自选' : '加入自选');
    star.textContent = inWatch(sym) ? '★' : '☆';
    row.appendChild(pick);
    row.appendChild(star);
    return row;
  }

  function symEmpty(box, text) {
    var empty = document.createElement('div');
    empty.className = 'symsearch__empty';
    empty.textContent = text;
    box.appendChild(empty);
  }

  function renderSymResults() {
    var input = $('symInput');
    var listEl = $('symList');
    var panel = $('symPanel');
    if (!input || !listEl || !panel) return;
    if (panel.hidden) {
      symState.open = false;
      return;
    }
    var q = input.value.trim();
    listEl.innerHTML = '';
    if (symState.tab === 'crypto') {
      var items = matchSymbols(symState.list || HOT_SYMBOLS, input.value).slice(0, 14);
      if (!items.length) {
        symEmpty(listEl, symState.loading ? '币种列表加载中…' : '没找到，换个关键词试试');
      } else {
        if (!q) listEl.appendChild(symGroup('热门 Crypto'));
        items.forEach(function (sym) { listEl.appendChild(symRowEl(sym)); });
      }
      loadPct(items);
    } else {
      var market = symTabMarket(symState.tab);
      var stocks = (stockState.results || []).filter(function (s) {
        return stockMarket(s) === market;
      }).slice(0, 12);
      if (!stocks.length) {
        symEmpty(listEl, stockState.loading ? '股票搜索中…' : '没找到，换个关键词试试');
      } else {
        if (!q) listEl.appendChild(symGroup('热门 ' + stockMarketLabel(market)));
        stocks.forEach(function (sym) { listEl.appendChild(symRowEl(sym)); });
      }
      loadPct(stocks);
    }
    symState.open = true;
  }

  function closeSymResults() {
    symState.open = false;
  }

  /** Crypto / A股 / 港股 / 美股 四个 tab 的选中态和输入框提示。 */
  function syncSymTabs() {
    var tabs = $('symTabs');
    if (tabs) {
      Array.prototype.forEach.call(tabs.querySelectorAll('[data-tab]'), function (b) {
        var on = b.getAttribute('data-tab') === symState.tab;
        b.classList.toggle('is-on', on);
        b.setAttribute('aria-selected', on ? 'true' : 'false');
      });
    }
    var input = $('symInput');
    if (input) {
      var ph = '搜索币种，看走势 / 加自选';
      if (symState.tab === 'stock') ph = '搜索 A 股 / 指数名称 / 代码，看走势';
      else if (symState.tab === 'hk') ph = '搜索港股名称 / 代码，看走势';
      else if (symState.tab === 'us') ph = '搜索美股名称 / 代码，看走势（行情可能延迟）';
      input.placeholder = ph;
    }
  }

  function setSymTab(tab) {
    if (['crypto', 'stock', 'hk', 'us'].indexOf(tab) < 0) return;
    symState.tab = tab;
    syncSymTabs();
    var input = $('symInput');
    if (input) input.value = '';
    // 先按新 tab 刷一次，别等异步搜索回来才换列表
    renderSymResults();
    if (tab === 'crypto') {
      loadSymbols(renderSymResults);
      renderSymResults();
    } else {
      scheduleStockSearch();
    }
    if (input) { try { input.focus(); } catch (e) {} }
  }

  /** 面板贴在右侧一列左边；手机上贴底、左右各留 10px。 */
  function positionSymPanel() {
    var panel = $('symPanel');
    if (!panel) return;
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var mobile = DRAW_DEV === 'm' || vw <= 980;
    if (mobile) {
      panel.style.left = '10px';
      panel.style.right = '10px';
      panel.style.top = 'auto';
      panel.style.bottom = '10px';
      panel.style.width = 'auto';
      panel.style.maxHeight = Math.round(Math.min(660, vh * 0.78)) + 'px';
      return;
    }
    var aside = $('deskSide');
    var r = aside && aside.getBoundingClientRect ? aside.getBoundingClientRect() : null;
    var sideLeft = r && r.width ? r.left : vw - 300;
    var sideBottom = r && r.height ? r.bottom : vh - 40;
    var width = Math.min(540, Math.max(340, Math.round(sideLeft - 40)));
    panel.style.left = Math.max(12, Math.round(sideLeft - width - 14)) + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = Math.max(12, Math.round(vh - sideBottom + 12)) + 'px';
    panel.style.top = 'auto';
    panel.style.width = width + 'px';
    panel.style.maxHeight = Math.min(660, Math.max(360, vh - 120)) + 'px';
  }

  /** 点自选条右侧的搜索图标：从右侧一列左边弹出一整块搜索面板。 */
  function openSymbolSearch() {
    var panel = $('symPanel');
    var back = $('symBackdrop');
    var input = $('symInput');
    var btn = $('watchSearchBtn');
    var aside = $('deskSide');
    if (!panel || !input) return;
    if (aside && aside.classList && aside.classList.contains('is-hidden')) return;
    positionSymPanel();
    panel.hidden = false;
    if (back) back.hidden = false;
    if (btn) {
      btn.classList.add('is-on');
      btn.setAttribute('aria-expanded', 'true');
    }
    syncSymTabs();
    if (symState.tab === 'crypto') {
      loadSymbols(renderSymResults);
      renderSymResults();
    } else {
      scheduleStockSearch();
    }
    try { input.focus(); } catch (e) {}
  }

  function closeSymbolSearch() {
    var panel = $('symPanel');
    var back = $('symBackdrop');
    var input = $('symInput');
    var btn = $('watchSearchBtn');
    if (panel) panel.hidden = true;
    if (back) back.hidden = true;
    if (btn) {
      btn.classList.remove('is-on');
      btn.setAttribute('aria-expanded', 'false');
    }
    if (input) {
      input.value = '';
      try { input.blur(); } catch (e) {}
    }
    closeSymResults();
  }

  function pickSymbol(sym) {
    closeSymbolSearch();
    switchSymbol(sym);
    // 手机上搜索面板贴底，选完后把走势图滚回顶部，别停在半截图上
    if (DRAW_DEV === 'm') {
      try { window.scrollTo({ top: 0, behavior: 'auto' }); } catch (e) { window.scrollTo(0, 0); }
    }
  }

  function bindSymbolSearch() {
    var input = $('symInput');
    var listEl = $('symList');
    var watchList = $('watchList');
    var toggle = $('watchToggle');
    var searchBtn = $('watchSearchBtn');
    var closeBtn = $('symClose');
    var back = $('symBackdrop');
    var tabs = $('symTabs');
    var head = $('watchHead');
    var panel = $('symPanel');
    if (!input || !listEl) return;

    function load() {
      if (symState.list || symState.loading) return;
      loadSymbols(renderSymResults);
    }

    if (searchBtn) {
      searchBtn.addEventListener('click', function () {
        if (panel && !panel.hidden) {
          closeSymbolSearch();
        } else {
          var mobile = window.matchMedia && window.matchMedia('(max-width: 900px)').matches;
          if (mobile && state.watchOpen) {
            state.watchOpen = false;
            renderWatch();
          }
          openSymbolSearch();
        }
      });
    }
    if (closeBtn) closeBtn.addEventListener('click', closeSymbolSearch);
    if (back) back.addEventListener('click', closeSymbolSearch);
    if (tabs) {
      tabs.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('[data-tab]') : null;
        if (b) setSymTab(b.getAttribute('data-tab'));
      });
    }

    input.addEventListener('focus', function () {
      load();
      if (symState.tab !== 'crypto' && !(stockState.results || []).length) scheduleStockSearch();
      else renderSymResults();
    });
    input.addEventListener('input', function () {
      load();
      if (symState.tab !== 'crypto') scheduleStockSearch();
      else renderSymResults();
    });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeSymbolSearch();
      else if (e.key === 'Enter') {
        e.preventDefault();
        var first = listEl.querySelector('.sym-row__pick');
        if (first) pickSymbol(first.getAttribute('data-sym'));
      }
    });
    listEl.addEventListener('click', function (e) {
      var star = e.target && e.target.closest ? e.target.closest('button[data-star]') : null;
      if (star) {
        // 收藏会重渲染列表，目标节点被移除；别让这次点击继续冒泡到「点外面关闭」
        e.stopPropagation();
        toggleWatch(star.getAttribute('data-star'));
        return;
      }
      var b = e.target && e.target.closest ? e.target.closest('button[data-sym]') : null;
      if (b) pickSymbol(b.getAttribute('data-sym'));
    });
    if (watchList) {
      var watchDrag = null;
      var watchDragMoved = false;
      watchList.addEventListener('click', function (e) {
        if (watchDragMoved) { watchDragMoved = false; return; }
        var del = e.target && e.target.closest ? e.target.closest('button[data-del]') : null;
        if (del) { toggleWatch(del.getAttribute('data-del')); return; }
        var b = e.target && e.target.closest ? e.target.closest('button[data-sym]') : null;
        if (b) switchSymbol(b.getAttribute('data-sym'));
      });

      // 按住自选行上下拖，直接改顺序；点一下仍然是切换标的
      watchList.addEventListener('pointerdown', function (e) {
        /* 手机：让位给原生上下滚动。这里如果接管指针（preventDefault + setPointerCapture），
           手指按在行上往下滑就会被当成拖拽排序，自选列表滑不动、看不到最下面的标的。 */
        if (e.pointerType === 'touch') return;
        var pick = e.target && e.target.closest ? e.target.closest('.watch-row__sym') : null;
        if (!pick) return;
        if (e.button != null && e.button !== 0) return;
        var row = pick.closest('.watch-row');
        if (!row) return;
        watchDrag = { row: row, pick: pick, y: e.clientY, moved: false, id: e.pointerId };
        try { pick.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
      }, true);
      watchList.addEventListener('pointermove', function (e) {
        if (!watchDrag || e.pointerId !== watchDrag.id) return;
        var dy = e.clientY - watchDrag.y;
        if (!watchDrag.moved && Math.abs(dy) < 5) return;
        watchDrag.moved = true;
        watchDrag.row.classList.add('is-dragging');
        e.preventDefault();
        var rows = Array.prototype.slice.call(watchList.querySelectorAll('.watch-row'));
        if (!rows.length) return;
        var step = rows[0].getBoundingClientRect().height + 2;
        var listTop = watchList.getBoundingClientRect().top;
        var target = Math.floor((e.clientY - listTop) / step);
        target = Math.max(0, Math.min(rows.length - 1, target));
        var current = rows.indexOf(watchDrag.row);
        if (target === current) return;
        if (target < current) watchList.insertBefore(watchDrag.row, rows[target]);
        else watchList.insertBefore(watchDrag.row, rows[target].nextSibling);
      }, true);
      function endWatchDrag(e) {
        if (!watchDrag) return;
        var d = watchDrag;
        watchDrag = null;
        d.row.classList.remove('is-dragging');
        try { d.pick.releasePointerCapture(e.pointerId); } catch (err) {}
        if (!d.moved) return;
        watchDragMoved = true;
        state.watch = Array.prototype.slice.call(watchList.querySelectorAll('.watch-row'))
          .map(function (r) { return r.getAttribute('data-row-sym'); })
          .filter(Boolean);
        saveWatch();
        renderWatch();
        setTimeout(function () { watchDragMoved = false; }, 300);
      }
      watchList.addEventListener('pointerup', endWatchDrag, true);
      watchList.addEventListener('pointercancel', endWatchDrag, true);
    }
    if (toggle) {
      toggle.addEventListener('click', function () {
        state.watchOpen = !state.watchOpen;
        var mobile = window.matchMedia && window.matchMedia('(max-width: 900px)').matches;
        if (state.watchOpen && mobile) setPosCalcOpen(false);
        renderWatch();
      });
    }
    var watchFab = $('watchFab');
    if (watchFab) {
      watchFab.addEventListener('click', function () {
        state.watchOpen = !state.watchOpen;
        if (state.watchOpen) setPosCalcOpen(false);
        renderWatch();
      });
    }
    document.addEventListener('click', function (e) {
      if (!symState.open) return;
      var t = e.target;
      if (panel && panel.contains && panel.contains(t)) return;
      if (head && head.contains && head.contains(t)) return;
      closeSymbolSearch();
    });
    window.addEventListener('resize', function () {
      if (symState.open) positionSymPanel();
    });
    renderWatch();
    if (panel) panel.hidden = true;
    if (back) back.hidden = true;
    closeSymResults();
  }


  // ---------------------------------------------------------------- 股票搜索 / 走势
  // 只读：搜索走腾讯 smartbox（script 标签绕 CORS），报价 / K 线走腾讯公开接口（ACAO *）。
  // A 股 20 档周期；港股 / 美股腾讯只给日线、周线，所以只开放 1d/2d/3d/4d/5d/10d/1w/1M。
  // 选中股票只换走势图，模拟盘仍然只做 BTCUSDT。
  var STOCK_PERIOD = {
    '1m': { p: 'm1', kind: 'min', count: 640, g: 1 },
    '3m': { p: 'm1', kind: 'min', count: 640, g: 3 },
    '5m': { p: 'm5', kind: 'min', count: 640, g: 1 },
    '15m': { p: 'm15', kind: 'min', count: 640, g: 1 },
    '30m': { p: 'm30', kind: 'min', count: 640, g: 1 },
    '1h': { p: 'm60', kind: 'min', count: 640, g: 1 },
    '2h': { p: 'm60', kind: 'min', count: 640, g: 2 },
    '4h': { p: 'm60', kind: 'min', count: 640, g: 4 },
    '6h': { p: 'm60', kind: 'min', count: 640, g: 6 },
    '8h': { p: 'm60', kind: 'min', count: 640, g: 8 },
    '10h': { p: 'm60', kind: 'min', count: 640, g: 10 },
    '12h': { p: 'm60', kind: 'min', count: 640, g: 12 },
    '1d': { p: 'day', kind: 'day', count: 640, g: 1 },
    '2d': { p: 'day', kind: 'day', count: 640, g: 2 },
    '3d': { p: 'day', kind: 'day', count: 640, g: 3 },
    '4d': { p: 'day', kind: 'day', count: 640, g: 4 },
    '5d': { p: 'day', kind: 'day', count: 640, g: 5 },
    '10d': { p: 'day', kind: 'day', count: 640, g: 10 },
    '1w': { p: 'week', kind: 'week', count: 640, g: 1 },
    '1M': { p: 'day', kind: 'day', count: 640, g: 'month' }
  };
  // 港股 / 美股：腾讯只有日线（而且不复权，拆股会断崖），
  // 统一取日线后在本地对齐拆股、再合并 2d/3d/4d/5d/10d/周/月
  var STOCK_PERIOD_OVERSEAS = {
    '1d': { p: 'day', kind: 'day', count: 640, g: 1 },
    '2d': { p: 'day', kind: 'day', count: 640, g: 2 },
    '3d': { p: 'day', kind: 'day', count: 640, g: 3 },
    '4d': { p: 'day', kind: 'day', count: 640, g: 4 },
    '5d': { p: 'day', kind: 'day', count: 640, g: 5 },
    '10d': { p: 'day', kind: 'day', count: 640, g: 10 },
    '1w': { p: 'day', kind: 'day', count: 640, g: 'week' },
    '1M': { p: 'day', kind: 'day', count: 640, g: 'month' }
  };
  // 同花顺行业板块：免费接口只有 30 分钟 / 日 / 周 / 月四套原始数据，
  // 其余周期（1h、2h、4h…、2d…10d）都在本地合并；1/3/5/15 分钟没有板块数据。
  var BOARD_PERIOD = {
    '30m': { path: '40', year: true },
    '1h': { path: '40', year: true, g: 2 },
    '2h': { path: '40', year: true, g: 4 },
    '4h': { path: '40', year: true, g: 8 },
    '6h': { path: '40', year: true, g: 12 },
    '8h': { path: '40', year: true, g: 16 },
    '10h': { path: '40', year: true, g: 20 },
    '12h': { path: '40', year: true, g: 24 },
    // 日线及以上：同花顺板块日线 last.js 只给 140 根，这里合并最近 12 个年份文件
    // （约 1950 根、8 年），再在本地合成 2~10 日 / 周 / 月，根数才够看。
    '1d': { daily: true },
    '2d': { daily: true, g: 2 },
    '3d': { daily: true, g: 3 },
    '4d': { daily: true, g: 4 },
    '5d': { daily: true, g: 5 },
    '10d': { daily: true, g: 10 },
    '1w': { daily: true, g: 'week' },
    '1M': { daily: true, g: 'month' }
  };
  var BOARD_DAILY_YEARS = 12;
  var boardDailyCache = {};
  // 同花顺开放接口：10jqka 静态文件现在校验同站 Referer，浏览器直连会 403；
  // 板块日线改用访问者自己的同花顺 API Key 兜底（和选股工具共用 stk_ths_key_v1，那边存的是 JSON 字符串）。
  var THS_INDEX_BASE = 'https://fuyao.aicubes.cn';
  var THS_INDEX_KEY_LS = 'stk_ths_key_v1';
  var THS_INDEX_MAX_DAYS = 1820;
  function thsIndexKey() {
    var raw = readLS(THS_INDEX_KEY_LS);
    if (!raw) return '';
    try {
      var v = JSON.parse(raw);
      return typeof v === 'string' ? v.trim() : '';
    } catch (e) {
      // 旧数据 / 手动写入的可能不是 JSON 字符串
      return String(raw).replace(/^"|"$/g, '').trim();
    }
  }
  function thsIndexFetch(path, params, timeoutMs) {
    var key = thsIndexKey();
    if (!key) return Promise.reject(new Error('没有同花顺 API Key'));
    var qs = Object.keys(params || {}).map(function (k) {
      return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]);
    }).join('&');
    var opts = { headers: { 'X-api-key': key }, cache: 'no-store' };
    var ctl = null;
    var timer = 0;
    try {
      ctl = new AbortController();
      opts.signal = ctl.signal;
      timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, timeoutMs || 30000);
    } catch (e) {}
    function clean() { if (timer) { clearTimeout(timer); timer = 0; } }
    return fetch(THS_INDEX_BASE + path + '?' + qs, opts).then(function (r) {
      return r.json();
    }).then(function (j) {
      clean();
      if (!j || Number(j.code) !== 0) throw new Error((j && j.message) || '同花顺接口返回异常');
      return j.data;
    }, function (e) {
      clean();
      throw e;
    });
  }
  var STOCK_HOT = ['SH600519', 'SZ000001', 'SZ300750', 'SH601318', 'SH600036',
    'SZ000858', 'SZ002594', 'SH601899', 'SH600900', 'SH688981'];
  var STOCK_HOT_HK = ['HK00700', 'HK09988', 'HK03690', 'HK01810', 'HK00005'];
  var STOCK_HOT_US = ['US.AAPL.OQ', 'US.MSFT.OQ', 'US.NVDA.OQ', 'US.TSLA.OQ', 'US.BABA.N'];
  var STOCK_HOT_NAMES = {
    SH600519: '贵州茅台', SZ000001: '平安银行', SZ300750: '宁德时代',
    SH601318: '中国平安', SH600036: '招商银行', SZ000858: '五粮液',
    SZ002594: '比亚迪', SH601899: '紫金矿业', SH600900: '长江电力',
    SH688981: '中芯国际',
    HK00700: '腾讯控股', HK09988: '阿里巴巴', HK03690: '美团', HK01810: '小米集团', HK00005: '汇丰控股',
    'US.AAPL.OQ': '苹果', 'US.MSFT.OQ': '微软', 'US.NVDA.OQ': '英伟达',
    'US.TSLA.OQ': '特斯拉', 'US.BABA.N': '阿里巴巴'
  };
  var STOCK_NAMES = {};
  /* 同花顺行业板块：BK+6 位代码 → 板块名，第一次用到时加载一次静态目录。 */
  var BOARD_NAMES = {};
  var boardNamesOnce = null;
  var boardNamesRerender = false;
  function ensureBoardNames() {
    if (boardNamesOnce) return boardNamesOnce;
    boardNamesOnce = fetch('assets/data/stock-boards.json', { cache: 'force-cache' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        (j && j.boards ? j.boards : []).forEach(function (b) {
          if (b && b.code) BOARD_NAMES[b.code] = String(b.name || '');
        });
        return BOARD_NAMES;
      })
      .catch(function () { return BOARD_NAMES; });
    return boardNamesOnce;
  }
  var stockState = { results: [], token: 0, timer: 0, loading: false, poll: 0 };

  /** A 股 / 港股 / 美股 / 同花顺行业板块（BK+6 位代码）四类；空串表示不是股票/板块。 */
  function stockMarket(sym) {
    sym = String(sym || '');
    if (/^(SH|SZ|BJ)\d{6}$/.test(sym)) return 'A';
    if (/^HK\d{5}$/.test(sym)) return 'HK';
    if (/^US\.[A-Z0-9]+\.[A-Z0-9]+$/.test(sym)) return 'US';
    if (/^BK\d{6}$/.test(sym)) return 'BK';
    return '';
  }
  function isBoardSym(sym) { return stockMarket(sym) === 'BK'; }
  function boardCode(sym) { return String(sym || '').slice(2); }
  function boardSym(code) { return /^\d{6}$/.test(String(code || '')) ? 'BK' + code : ''; }
  function isStockSym(sym) { return !!stockMarket(sym); }
  function txCode(sym) { return String(sym || '').toLowerCase(); }
  /** 报价代码：A/港 lowercase；美股去掉交易所后缀（US.AAPL.OQ → usAAPL）。 */
  function quoteCode(sym) {
    var m = stockMarket(sym);
    if (m === 'US') {
      var parts = String(sym).split('.');
      return 'us' + String(parts[1] || '').toUpperCase();
    }
    return String(sym || '').toLowerCase();
  }
  /** K 线代码：A/港 lowercase；美股保留后缀（US.AAPL.OQ → usAAPL.OQ）。 */
  function klineCode(sym) {
    var m = stockMarket(sym);
    if (m === 'US') return 'us' + String(sym).slice(3);
    return String(sym || '').toLowerCase();
  }
  function stockCodeText(sym) {
    return stockMarket(sym) === 'US' ? String(sym).slice(3) : String(sym).slice(2);
  }
  function stockName(sym) {
    if (isBoardSym(sym)) return BOARD_NAMES[boardCode(sym)] || '';
    return STOCK_NAMES[sym] || STOCK_HOT_NAMES[sym] || stockWatchName(sym) || '';
  }
  function stockLabel(sym) {
    var n = stockName(sym);
    return n ? n + ' ' + stockCodeText(sym) : String(sym);
  }
  function symTabMarket(tab) {
    return tab === 'stock' ? 'A' : tab === 'hk' ? 'HK' : tab === 'us' ? 'US' : '';
  }
  function stockMarketLabel(market) {
    return market === 'HK' ? '港股' : market === 'US' ? '美股' : market === 'BK' ? '板块' : 'A股';
  }
  function stockHotList() {
    var m = symTabMarket(symState.tab);
    return m === 'HK' ? STOCK_HOT_HK.slice() : m === 'US' ? STOCK_HOT_US.slice() : STOCK_HOT.slice();
  }
  /** 当前标的可用的周期表；A 股 20 档，港美 8 档，板块 16 档（1/3/5/15 分钟不显示）。 */
  function stockPeriodOf(iv, sym) {
    var m = stockMarket(sym || state.symbol);
    if (m === 'BK') return BOARD_PERIOD[iv] || null;
    var table = m === 'A' ? STOCK_PERIOD : STOCK_PERIOD_OVERSEAS;
    var p = table[iv] || null;
    // A 股周线 / 月线改用腾讯原生 week / month：分别能拿 700 / 300+ 根，
    // 比用日线合并（640 根日线只能合出 ~30 根月线）多得多；
    // 港股 / 美股仍走日线合并，保留拆股对齐逻辑。
    if (m === 'A' && p) {
      if (iv === '1w') return { p: 'week', kind: 'day', count: 700, g: 1 };
      if (iv === '1M') return { p: 'month', kind: 'day', count: 320, g: 1 };
    }
    return p;
  }

  /** smartbox 的返回是 v_hint="sh~600519~贵州茅台~gzmt~GP-A^hk~00700~腾讯控股~txkg~GP^..."。 */
  function parseStockHint(raw) {
    var out = [];
    var seen = {};
    String(raw || '').split('^').forEach(function (part) {
      var f = String(part || '').split('~');
      if (f.length < 5) return;
      var market = f[0];
      var code = f[1];
      var name = f[2];
      var type = f[4];
      // 只要个股 / 指数：ETF / 基金 / 期权 / 债券 / REIT 这些名字先排掉
      if (/(ETF|基金|做多|做空|期权|债券|REIT|信托|LOF|ETN)/i.test(name)) return;
      var sym = '';
      if (/^(sh|sz|bj)$/.test(market) && type === 'GP-A' && /^\d{6}$/.test(code)) {
        sym = market.toUpperCase() + code;
      } else if ((market === 'sh' || market === 'sz') && type === 'ZS' && /^\d{6}$/.test(code)) {
        // 上证指数 / 深证成指 / 沪深300 这类大盘指数
        sym = market.toUpperCase() + code;
      } else if (market === 'hk' && type === 'GP' && /^\d{5}$/.test(code)) {
        sym = 'HK' + code;
      } else if (market === 'us' && type === 'GP' && /^[a-z0-9]+\.[a-z]{1,2}$/.test(code) && !/\.ps$/.test(code)) {
        // aapl.oq / ibm.n / baba.n；交易所后缀有 .OQ 也有 .N（一位），.ps 是 ADR，先不收
        sym = 'US.' + code.toUpperCase();
      }
      if (!sym || seen[sym]) return;
      seen[sym] = 1;
      if (name) STOCK_NAMES[sym] = String(name).replace(/\s+/g, '');
      out.push(sym);
    });
    return out;
  }

  /** 用 script 标签拿 smartbox（接口不带 CORS，但会设置全局 v_hint）。 */
  function searchStocks(q, done) {
    var token = ++stockState.token;
    var s = document.createElement('script');
    s.src = 'https://smartbox.gtimg.cn/s3/?v=2&q=' + encodeURIComponent(q) + '&t=all&c=1&r=' + token;
    s.onload = function () {
      var list = token === stockState.token ? parseStockHint(window.v_hint).slice(0, 20) : [];
      if (s.parentNode) s.parentNode.removeChild(s);
      if (token !== stockState.token) return;
      stockState.results = list;
      if (done) done(list);
    };
    s.onerror = function () {
      if (s.parentNode) s.parentNode.removeChild(s);
      if (token === stockState.token && done) done([]);
    };
    document.head.appendChild(s);
  }

  function scheduleStockSearch() {
    var input = $('symInput');
    if (!input) return;
    var q = input.value.trim();
    if (stockState.timer) { clearTimeout(stockState.timer); stockState.timer = 0; }
    if (!q) {
      stockState.loading = false;
      stockState.results = stockHotList();
      renderSymResults();
      fetchStockQuotes(stockState.results, function () { renderSymResults(); });
      return;
    }
    stockState.loading = true;
    stockState.results = [];
    renderSymResults();
    stockState.timer = setTimeout(function () {
      stockState.timer = 0;
      searchStocks(q, function () {
        stockState.loading = false;
        renderSymResults();
        fetchStockQuotes(stockState.results, function () {
          renderSymResults();
          renderWatch();
        });
      });
    }, 260);
  }

  /** 腾讯报价是 GBK；只需要数字时用 TextDecoder('gbk') 解一下。map 是报价代码 → 页面代码。 */
  function parseTxQuoteText(text, map) {
    var out = [];
    String(text || '').split(';').forEach(function (seg) {
      var m = /v_([a-z]{2})([A-Za-z0-9.]+)="/.exec(seg);
      if (!m) return;
      var q = m[1] + m[2];
      var sym = map && map[q];
      if (!sym) return;
      var at = seg.indexOf('="');
      if (at < 0) return;
      var f = seg.slice(at + 2).replace(/"\s*$/, '').split('~');
      if (f.length < 33) return;
      var price = parseFloat(f[3]);
      var pct = parseFloat(f[32]);
      if (f[1]) STOCK_NAMES[sym] = String(f[1]).replace(/\s+/g, '');
      out.push({ sym: sym, price: price, pct: pct });
    });
    return out;
  }

  function fetchStockQuotes(symbols, done) {
    var syms = (symbols || []).filter(isStockSym);
    var boards = syms.filter(isBoardSym);
    var stocks = syms.filter(function (s) { return !isBoardSym(s); });
    var pending = (boards.length ? 1 : 0) + (stocks.length ? 1 : 0);
    var rows = [];
    function finish(list) {
      rows = rows.concat(list || []);
      pending -= 1;
      if (pending <= 0 && done) done(rows);
    }
    if (boards.length) fetchBoardQuotes(boards, finish);
    if (!stocks.length) {
      if (!boards.length && done) done([]);
      return;
    }
    var map = {};
    var codes = stocks.map(function (s) {
      var q = quoteCode(s);
      map[q] = s;
      return q;
    });
    var url = 'https://qt.gtimg.cn/q=' + codes.join(',');
    fetch(url, { cache: 'no-store' }).then(function (r) {
      return r.arrayBuffer();
    }).then(function (buf) {
      var text = '';
      try { text = new TextDecoder('gbk').decode(buf); } catch (e) { text = ''; }
      var list = parseTxQuoteText(text, map);
      list.forEach(function (o) {
        state.pct[o.sym] = {
          pct: Number.isFinite(o.pct) ? o.pct : null,
          last: Number.isFinite(o.price) ? o.price : null,
          t: Date.now()
        };
      });
      var cur = list.filter(function (o) { return o.sym === state.symbol; })[0];
      if (cur) {
        if (Number.isFinite(cur.price)) state.price = cur.price;
        if (Number.isFinite(cur.pct)) state.chartPct = cur.pct;
        updatePriceTag();
        refreshLegend();
      }
      finish(list);
    }).catch(function () { finish([]); });
  }

  /** 同花顺指数行情快照：10jqka realhead 被 Referer 挡住时兜底板块实时价 / 涨跌幅。 */
  function boardQuotesFromThs(symbols) {
    var list = (symbols || []).filter(isBoardSym);
    if (!list.length || !thsIndexKey()) return Promise.resolve([]);
    return thsIndexFetch('/api/a-share-index/prices/snapshot', {
      thscodes: list.map(function (sym) { return boardCode(sym) + '.TI'; }).join(',')
    }, 15000).then(function (data) {
      var byCode = {};
      ((data && data.item) || []).forEach(function (x) {
        var code = String(x.thscode || '').split('.')[0];
        var price = +x.last_price;
        var pct = +x.price_change_ratio_pct;
        if (code && Number.isFinite(price) && price > 0) {
          byCode[code] = { price: price, pct: Number.isFinite(pct) ? pct : null };
        }
      });
      var out = [];
      list.forEach(function (sym) {
        var v = byCode[boardCode(sym)];
        if (!v) return;
        state.pct[sym] = { pct: v.pct, last: v.price, t: Date.now() };
        out.push({ sym: sym, price: v.price, pct: v.pct });
      });
      return out;
    }).catch(function () { return []; });
  }

  /** 板块实时价 / 涨跌幅：先走 10jqka realhead，拿不到再用同花顺指数快照兜底。 */
  function fetchBoardQuotes(symbols, done) {
    var list = (symbols || []).filter(isBoardSym);
    if (!list.length) { if (done) done([]); return; }
    Promise.all(list.map(function (sym) {
      var url = 'https://d.10jqka.com.cn/v6/realhead/bk_' + boardCode(sym) + '/last.js';
      return fetch(url, { cache: 'no-store' }).then(function (r) { return r.text(); }).then(function (text) {
        var m = String(text || '').match(/\(([\s\S]*)\)\s*;?\s*$/);
        if (!m) return null;
        var j;
        try { j = JSON.parse(m[1]); } catch (e) { return null; }
        var it = (j && j.items) || {};
        var price = +it['10'];
        var pct = +it['199112'];
        if (!Number.isFinite(price) || price <= 0) return null;
        var row = { sym: sym, price: price, pct: Number.isFinite(pct) ? pct : null };
        state.pct[sym] = { pct: row.pct, last: price, t: Date.now() };
        return row;
      }).catch(function () { return null; });
    })).then(function (rows) {
      var hit = rows.filter(Boolean);
      var missing = list.filter(function (sym) {
        return !hit.some(function (o) { return o.sym === sym; });
      });
      return (missing.length ? boardQuotesFromThs(missing) : Promise.resolve([])).then(function (extra) {
        var all = hit.concat(extra);
        var cur = all.filter(function (o) { return o.sym === state.symbol; })[0];
        if (cur) {
          state.price = cur.price;
          if (Number.isFinite(cur.pct)) state.chartPct = cur.pct;
          updatePriceTag();
          refreshLegend();
        }
        if (done) done(all);
      });
    });
  }

  function startStockPoll() {
    stopStockPoll();
    if (!isStockSym(state.symbol)) return;
    function tick() {
      var list = [state.symbol].concat(state.watch.filter(isStockSym));
      fetchStockQuotes(list, function () {
        renderWatch();
        refreshLegend();
      });
    }
    tick();
    stockState.poll = setInterval(tick, 6000);
  }
  function stopStockPoll() {
    if (stockState.poll) { clearInterval(stockState.poll); stockState.poll = 0; }
  }

  /** 腾讯 K 线 → 统一 bar。分钟接口返回 [时间, 开, 收, 高, 低, 量]，日/周是 [日期, 开, 收, 高, 低, 量]。 */
  function parseStockBars(j, sym, p) {
    var code = klineCode(sym);
    var d = j && j.data ? j.data[code] : null;
    if (!d) return [];
    var rows = p.kind === 'min' ? (d[p.p] || []) : (d[p.p] || d['qfq' + p.p] || []);
    var out = [];
    rows.forEach(function (r) {
      var t;
      var o;
      var c;
      var h;
      var l;
      var v;
      if (p.kind === 'min') {
        var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(r[0] || ''));
        if (!m) return;
        t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime() / 1000;
        o = +r[1]; c = +r[2]; h = +r[3]; l = +r[4]; v = +r[5] || 0;
      } else {
        t = Date.parse(String(r[0] || '') + 'T00:00:00+08:00') / 1000;
        o = +r[1]; c = +r[2]; h = +r[3]; l = +r[4]; v = +r[5] || 0;
      }
      if (![t, o, c, h, l].every(Number.isFinite)) return;
      // 前复权的早期周线可能出现负价（分红累计超过股价），画上去会把 Y 轴拉坏，直接丢掉
      if (o <= 0 || c <= 0 || h <= 0 || l <= 0) return;
      out.push({ time: Math.round(t), open: o, high: h, low: l, close: c, volume: v });
    });
    return out.sort(byTime);
  }

  /**
   * 腾讯港美日线是不复权的，拆股会画成断崖（NVDA 10:1 从 1208 跳到 120）。
   * 这里只做拆股对齐：相邻收盘比接近 1/2、1/3、…、1/10、2、3、…、10 倍时，
   * 把更早的 K 线按同样比例缩放；分红缺口不动。量按反比缩放。
   */
  function adjustStockSplits(bars) {
    var n = bars.length;
    if (n < 2) return bars;
    var ratios = [0.5, 1 / 3, 0.25, 0.2, 0.1, 0.05, 0.04, 0.02,
      2, 3, 4, 5, 10, 20, 25, 50];
    function fit(r) {
      for (var k = 0; k < ratios.length; k += 1) {
        var x = ratios[k];
        if (Math.abs(r - x) / x <= 0.12) return x;
      }
      return 0;
    }
    var scale = new Array(n);
    scale[n - 1] = 1;
    for (var i = n - 2; i >= 0; i -= 1) {
      var r = bars[i + 1].close / bars[i].close;
      scale[i] = scale[i + 1] * (r > 0 && fit(r) ? r : 1);
    }
    for (i = 0; i < n; i += 1) {
      var s = scale[i];
      if (!s || Math.abs(s - 1) < 1e-9) continue;
      bars[i].open *= s;
      bars[i].high *= s;
      bars[i].low *= s;
      bars[i].close *= s;
      if (bars[i].volume) bars[i].volume /= s;
    }
    return bars;
  }

  /**
   * 腾讯只给 1/5/15/30/60 分钟、日、周；其余周期用基础周期合并：
   * 3m = 3 根 1m，2h…12h = N 根 60m，2d/3d/4d/5d/10d = N 根日线，1月 = 按自然月合并日线，
   * 港美的周线 = 按自然周合并日线。
   */
  function groupStockBars(bars, g) {
    if (!g || g === 1) return bars;
    var out = [];
    var i;
    if (g === 'week') {
      var wcur = null;
      var wkey = 0;
      for (i = 0; i < bars.length; i += 1) {
        var wb = bars[i];
        var wd = new Date(wb.time * 1000);
        var dow = (wd.getDay() + 6) % 7; // 周一 = 0
        var monday = new Date(wd.getFullYear(), wd.getMonth(), wd.getDate() - dow);
        var mk = monday.getTime();
        if (!wcur || mk !== wkey) {
          if (wcur) out.push(wcur);
          wcur = {
            time: wb.time, open: wb.open, high: wb.high, low: wb.low,
            close: wb.close, volume: wb.volume
          };
          wkey = mk;
        } else {
          if (wb.high > wcur.high) wcur.high = wb.high;
          if (wb.low < wcur.low) wcur.low = wb.low;
          wcur.close = wb.close;
          wcur.volume += wb.volume || 0;
        }
      }
      if (wcur) out.push(wcur);
      return out;
    }
    if (g === 'month') {
      var cur = null;
      var key = '';
      for (i = 0; i < bars.length; i += 1) {
        var b = bars[i];
        var d = new Date(b.time * 1000);
        var k = d.getFullYear() * 12 + d.getMonth();
        if (!cur || k !== key) {
          if (cur) out.push(cur);
          cur = {
            time: b.time, open: b.open, high: b.high, low: b.low,
            close: b.close, volume: b.volume
          };
          key = k;
        } else {
          if (b.high > cur.high) cur.high = b.high;
          if (b.low < cur.low) cur.low = b.low;
          cur.close = b.close;
          cur.volume += b.volume || 0;
        }
      }
      if (cur) out.push(cur);
      return out;
    }
    for (i = 0; i < bars.length; i += g) {
      var chunk = bars.slice(i, i + g);
      var first = chunk[0];
      var high = first.high;
      var low = first.low;
      var vol = 0;
      for (var j = 0; j < chunk.length; j += 1) {
        if (chunk[j].high > high) high = chunk[j].high;
        if (chunk[j].low < low) low = chunk[j].low;
        vol += chunk[j].volume || 0;
      }
      out.push({
        time: first.time,
        open: first.open,
        high: high,
        low: low,
        close: chunk[chunk.length - 1].close,
        volume: vol
      });
    }
    return out;
  }

  /** 同花顺板块 K 线："时间,开,高,低,收,量,额" → 统一 bar（时间为秒）。 */
  function parseBoardLine(text) {
    var m = String(text || '').match(/\(([\s\S]*)\)\s*;?\s*$/);
    if (!m) return [];
    var j;
    try { j = JSON.parse(m[1]); } catch (e) { return []; }
    var out = [];
    String(j && j.data ? j.data : '').split(';').forEach(function (x) {
      if (!x) return;
      var p = x.split(',');
      if (p.length < 6) return;
      var s = String(p[0] || '');
      if (s.length < 8) return;
      var y = +s.slice(0, 4);
      var mo = +s.slice(4, 6) - 1;
      var d = +s.slice(6, 8);
      var hh = s.length >= 12 ? +s.slice(8, 10) : 0;
      var mi = s.length >= 12 ? +s.slice(10, 12) : 0;
      if (!(y > 1990 && mo >= 0 && mo <= 11 && d >= 1 && d <= 31)) return;
      out.push({
        time: new Date(y, mo, d, hh, mi).getTime() / 1000,
        open: +p[1],
        high: +p[2],
        low: +p[3],
        close: +p[4],
        volume: +p[5] || 0
      });
    });
    out.sort(function (a, b) { return a.time - b.time; });
    return out;
  }

  /** 同花顺指数日线（带开高低收）：10jqka 静态日线被 Referer 挡住时兜底（约 5 年）。 */
  function boardDailyFromThs(sym) {
    if (!thsIndexKey()) return Promise.resolve([]);
    var now = Date.now();
    var start = new Date(now - THS_INDEX_MAX_DAYS * 86400000);
    start.setHours(0, 0, 0, 0);
    var end = new Date(now);
    end.setHours(23, 59, 59, 999);
    return thsIndexFetch('/api/a-share-index/prices/historical-batch', {
      thscodes: boardCode(sym) + '.TI',
      interval: '1d',
      start: start.getTime(),
      end: end.getTime()
    }, 30000).then(function (data) {
      var group = (data && data.item ? data.item : [])[0];
      var bars = (group && group.item ? group.item : []).map(function (x) {
        return {
          time: Math.round(Number(x.date_ms) / 1000),
          open: Number(x.open_price),
          high: Number(x.high_price),
          low: Number(x.low_price),
          close: Number(x.close_price),
          volume: Number(x.volume) || 0
        };
      }).filter(function (b) {
        return Number.isFinite(b.time) && b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0;
      }).sort(byTime);
      if (bars.length) boardDailyCache[sym] = { t: Date.now(), bars: bars };
      return bars;
    }).catch(function () { return []; });
  }

  /** 板块日线：先用 10jqka 最近 12 个年份文件（约 8 年 / 1900+ 根）；被 Referer 403 挡住时
   *  用同花顺指数日线（访问者自己的 Key）兜底。按板块缓存 10 分钟。 */
  function boardDailyHistory(sym) {
    var hit = boardDailyCache[sym];
    if (hit && Date.now() - hit.t < 10 * 60 * 1000) return Promise.resolve(hit.bars);
    var code = boardCode(sym);
    var nowYear = new Date().getFullYear();
    var urls = [];
    for (var i = 0; i < BOARD_DAILY_YEARS; i += 1) {
      urls.push('https://d.10jqka.com.cn/v6/line/bk_' + code + '/01/' + (nowYear - i) + '.js');
    }
    return Promise.all(urls.map(function (u, idx) {
      // 当年文件盘中会更新：加时间戳绕开 CDN 缓存；往年文件保持缓存
      var url = idx === 0 ? u + '?t=' + Date.now() : u;
      return fetch(url, { cache: idx === 0 ? 'no-store' : 'force-cache' })
        .then(function (r) { return r.ok ? r.text() : ''; })
        .then(function (txt) { return txt ? parseBoardLine(txt) : []; })
        .catch(function () { return []; });
    })).then(function (lists) {
      var map = {};
      lists.forEach(function (list) {
        list.forEach(function (b) { map[b.time] = b; });
      });
      var bars = Object.keys(map).map(function (k) { return map[k]; })
        .sort(function (a, b) { return a.time - b.time; });
      if (bars.length) {
        boardDailyCache[sym] = { t: Date.now(), bars: bars };
        return bars;
      }
      return boardDailyFromThs(sym);
    });
  }

  function fetchBoardBars(sym, iv) {
    var p = BOARD_PERIOD[iv];
    if (!p) return Promise.reject(new Error('unsupported period'));
    if (p.daily) return boardDailyHistory(sym);
    var base = 'https://d.10jqka.com.cn/v6/line/bk_' + boardCode(sym) + '/' + p.path + '/';
    // 30 分钟系列用「当年文件」拿全年的，拿不到再退回最近 140 根
    var urls = p.year
      ? [base + new Date().getFullYear() + '.js', base + 'last.js']
      : [base + 'last.js'];
    return new Promise(function (resolve) {
      var i = 0;
      function next() {
        if (i >= urls.length) { resolve([]); return; }
        var url = urls[i++];
        fetch(url, { cache: 'no-store' })
          .then(function (r) { return r.text(); })
          .then(function (text) {
            var bars = parseBoardLine(text);
            if (bars.length) resolve(bars);
            else next();
          })
          .catch(next);
      }
      next();
    });
  }

  function loadBoardBars(iv, seq, sym) {
    var p = BOARD_PERIOD[iv] || {};
    return fetchBoardBars(sym, iv).then(function (bars) {
      if (iv !== state.iv || seq !== state.seq || state.symbol !== sym) return;
      // 10jqka 分钟静态文件也被 Referer 拦住：同花顺指数接口只有日线，
      // 有 Key 时直接退回日线并把周期按钮切到日线，别让用户卡在「正在加载」。
      if (!bars.length && !p.daily && thsIndexKey()) {
        state.iv = '1d';
        applyChartTimeFormat('1d');
        syncTfButtons();
        showMsg('正在加载 ' + stockLabel(sym) + ' 日线…');
        toast('板块分钟线暂不可用，已切到日线');
        return loadBoardBars('1d', seq, sym);
      }
      if (p.g) bars = groupStockBars(bars, p.g);
      if (!bars.length) throw new Error('empty');
      state.bars = bars.slice(-limitOf(iv));
      if (state.bars.length < PAGE / 2) {
        state.view = null;
        state.firstLoad = true;
      }
      chartSet(state.bars);
      hideMsg();
      refreshLegend();
      settleView();
    });
  }

  /** 合并周期（2d/3d/4d/5d/10d）要多拿几页日线，否则根数只有日线的 1/N。 */
  var stockDailyCache = {};
  var STOCK_DAY_BAR = 640;
  function fetchStockDailyPages(sym, pages) {
    var key = sym + ':' + pages;
    var hit = stockDailyCache[key];
    if (hit && Date.now() - hit.t < 10 * 60 * 1000) return Promise.resolve(hit.bars);
    var code = klineCode(sym);
    var want = Math.max(1, Math.min(12, pages));
    var today = Date.now();
    var jobs = [];
    for (var k = 0; k < want; k += 1) {
      // 一页 640 根日线≈2.3 年；按 840 天往后推，页与页之间留一点重叠，避免接缝处丢几天
      var d = new Date(today - k * 840 * 86400000);
      var endDate = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      var url = 'https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=' +
        code + ',day,,' + endDate + ',' + STOCK_DAY_BAR;
      jobs.push(fetch(url, { cache: 'no-store' })
        .then(function (r) { return r.json(); })
        .then(function (j) { return parseStockBars(j, sym, { p: 'day', kind: 'day' }); })
        .catch(function () { return []; }));
    }
    return Promise.all(jobs).then(function (lists) {
      var map = {};
      lists.forEach(function (list) {
        (list || []).forEach(function (b) { map[b.time] = b; });
      });
      var bars = Object.keys(map).map(function (t) { return map[t]; })
        .sort(function (a, b) { return a.time - b.time; });
      if (bars.length) stockDailyCache[key] = { t: Date.now(), bars: bars };
      return bars;
    });
  }

  function loadStockBars(iv, seq) {
    var sym = state.symbol;
    if (isBoardSym(sym)) return loadBoardBars(iv, seq, sym);
    var p = stockPeriodOf(iv, sym);
    if (!p) return Promise.reject(new Error('unsupported period'));
    // 上证指数月线直接用腾讯的 month 字段，能拿到 1990 年以来的全历史；
    // 自动直线的 1992 / 2013 / 2015 参考点要靠它才看得到。
    if (sym === 'SH000001' && iv === '1M') {
      p = { p: 'month', kind: 'day', count: 500, g: 1 };
    }
    var code = klineCode(sym);
    // 合并周期：按 g 多拉几页日线，让 2d~10d 的根数和日线差不多
    var multiPage = p.p === 'day' && typeof p.g === 'number' && p.g > 1;
    var barsPromise = multiPage
      ? fetchStockDailyPages(sym, Math.min(10, Math.round(p.g)))
      : fetch(
        p.kind === 'min'
          ? 'https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=' + code + ',' + p.p + ',,' + p.count
          : 'https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=' + code + ',' + p.p + ',,,' + p.count,
        { cache: 'no-store' }
      ).then(function (r) { return r.json(); }).then(function (j) { return parseStockBars(j, sym, p); });

    return barsPromise.then(function (raw) {
      if (iv !== state.iv || seq !== state.seq || state.symbol !== sym) return;
      var bars = raw;
      // 港美日线不复权，先对齐拆股，再合并周/月/2d/3d/4d/5d/10d
      if (stockMarket(sym) !== 'A') bars = adjustStockSplits(bars);
      bars = groupStockBars(bars, p.g);
      if (!bars.length) throw new Error('empty');
      state.bars = bars.slice(-limitOf(iv));
      // 合并周期根数少（3m/2h/…/1M 都不到半页），旧视口还原不了，
      // 直接丢掉，让 settleView 铺满全图，别把几十根挤在最右边
      if (state.bars.length < PAGE / 2) {
        state.view = null;
        state.firstLoad = true;
      }
      chartSet(state.bars);
      hideMsg();
      refreshLegend();
      settleView();
    });
  }

  function switchStock(sym) {
    if (sym === state.symbol && state.bars.length) return;
    if (state.olderTimer) { clearTimeout(state.olderTimer); state.olderTimer = 0; }
    stopPoll();
    wsAbort();
    stopSynthPoll();
    stopStockPoll();
    state.symbol = sym;
    state.seq += 1;
    state.firstLoad = true;
    state.chartPct = 0;
    state.bars = [];
    state.view = null;
    // 兜底：周期不在该市场的表里就退回日线（港股/美股只有 8 档）
    if (!stockPeriodOf(state.iv, sym)) {
      state.iv = '1d';
      applyChartTimeFormat(state.iv);
    }
    chartClear();
    setSymbolUI();
    syncTfButtons();
    // 股票只保留 BTC ticker（账户/页头继续实时），K 线走腾讯
    wsConnect();
    showMsg('正在加载 ' + stockLabel(sym) + ' K 线…');
    loadStockBars(state.iv, state.seq).catch(function () {
      if (state.symbol !== sym) return;
      if (isBoardSym(sym)) {
        showMsg(thsIndexKey()
          ? '板块 K 线加载失败，请到选股工具检查同花顺 API Key 后重试'
          : '板块 K 线需要同花顺 API Key：请先在选股工具里设置');
      } else {
        showMsg('股票 K 线加载失败，请重新选择');
      }
    });
    fetchStockQuotes([sym], function () { renderWatch(); refreshLegend(); });
    startStockPoll();
    var market = stockMarket(sym);
    if (market === 'BK') {
      // 板块名要等静态目录回来，到了再刷一次标题 / 自选
      ensureBoardNames().then(function () { setSymbolUI(); renderWatch(); });
      toast('板块走势只读（60 分钟 / 日 / 周 / 月），模拟下单仍只做 BTCUSDT');
      return;
    }
    toast(market === 'A'
      ? '股票走势只读，模拟下单仍只做 BTCUSDT'
      : (market === 'HK' ? '港股' : '美股') + '走势只读，暂只支持日/周线；模拟下单仍只做 BTCUSDT');
  }

  function tfBtnOf(iv) {
    var box = $('tf');
    return box ? box.querySelector('button[data-iv="' + iv + '"]') : null;
  }

  function loadTfFav() {
    var raw = readLS(LS_TF_FAV);
    var list = [];
    if (raw) {
      try {
        var p = JSON.parse(raw);
        if (Array.isArray(p)) list = p;
      } catch (e) {}
    }
    var out = [];
    list.forEach(function (iv) {
      if (TF.indexOf(iv) < 0 || out.indexOf(iv) >= 0) return;
      out.push(iv);
    });
    if (!out.length) out = TF_FAV_DEFAULT.slice();
    TfFav = out.slice(0, TF_FAV_MAX);
  }

  function saveTfFav() {
    writeLS(LS_TF_FAV, JSON.stringify(TfFav));
  }

  /**
   * 周期一行放不下时，只显示「常用周期 + 当前周期」，其余收进「⋯」。
   * 先全部显示量一遍宽度，再按可用宽度挑能放下的，绝不换行、不横向滚。
   */
  function layoutTf() {
    var tf = $('tf');
    if (!tf) return;
    var btns = Array.prototype.slice.call(tf.querySelectorAll('button[data-iv]'));
    if (!btns.length) return;

    // 量宽度时临时全部显示；tf 本身 overflow:hidden，不会闪到工具上
    btns.forEach(function (b) { b.classList.remove('is-ovf'); });
    var widths = {};
    var usable = [];
    btns.forEach(function (b) {
      var iv = b.getAttribute('data-iv');
      if (b.hidden || b.disabled) return;
      widths[iv] = b.offsetWidth || 0;
      if (widths[iv] > 0) usable.push(iv);
    });
    if (!usable.length) return;

    var gap = 2;
    // 可用宽度看整行（周期 + ⋯ 的格子），不能看已经收缩后的 tf，
    // 否则收起几档后 tf 变窄、下一轮又少显示几档，会来回抖。
    var row = document.querySelector('.chart-tf-row');
    var more = $('tfMoreBtn');
    var avail = (row ? row.clientWidth : tf.clientWidth) -
      (more ? (more.offsetWidth || 0) : 0) - 4 - 4; // 行内 gap + tf padding
    if (!(avail > 0)) return;
    var total = 0;
    usable.forEach(function (iv) { total += widths[iv]; });
    total += gap * Math.max(0, usable.length - 1);
    if (total <= avail) return; // 全放得下：保持 20 档全显示

    // 只显示常用周期；当前周期不在常用里时也塞进来，别让用户看不到自己选的那档
    var fitOrder = TfFav.slice();
    if (fitOrder.indexOf(state.iv) < 0) fitOrder.unshift(state.iv);
    var visible = [];
    var used = 0;
    fitOrder.forEach(function (iv) {
      var w = widths[iv];
      if (!w || visible.indexOf(iv) >= 0) return;
      var need = w + (visible.length ? gap : 0);
      if (used + need <= avail) {
        visible.push(iv);
        used += need;
      }
    });

    // 常用周期放完后还有剩余宽度：按自然顺序把其余周期补进来，
    // 能塞几个塞几个，仍然不换行；这样宽屏不会只显示 8 个后面留一大片空白。
    usable.forEach(function (iv) {
      if (visible.indexOf(iv) >= 0) return;
      var w = widths[iv];
      if (!w) return;
      var need = w + (visible.length ? gap : 0);
      if (used + need <= avail) {
        visible.push(iv);
        used += need;
      }
    });

    var keep = {};
    visible.forEach(function (iv) { keep[iv] = 1; });
    btns.forEach(function (b) {
      b.classList.toggle('is-ovf', !keep[b.getAttribute('data-iv')]);
    });
  }

  function selectPeriod(iv) {
    if (!iv) return;
    if (iv === state.iv) { closeMenus(); return; }
    switchInterval(iv);
  }

  /** 周期按钮：A 股 20 档全开；港股/美股只留 1d/2d/3d/4d/5d/10d/1w/1M，其余置灰。 */
  function syncTfButtons() {
    var box = $('tf');
    if (!box) return;
    var stock = isStockSym(state.symbol);
    var board = isBoardSym(state.symbol);
    Array.prototype.forEach.call(box.querySelectorAll('button[data-iv]'), function (b) {
      var iv = b.getAttribute('data-iv');
      var ok = !stock || !!stockPeriodOf(iv, state.symbol);
      b.disabled = !ok;
      b.classList.toggle('is-on', iv === state.iv);
      b.classList.toggle('is-off', !ok);
      // 板块没有 1/3/5/15 分钟数据：这几档直接不显示（而不是置灰）；
      // 6 小时以上的分钟数据只有今年，根数会明显少，加个悬停说明
      var hide = board && !ok;
      b.hidden = hide;
      if (board && ok && (iv === '6h' || iv === '8h' || iv === '10h' || iv === '12h')) {
        b.title = '板块的分钟数据只有今年这 10 个月左右，这几档 K 线根数会偏少';
      } else b.removeAttribute('title');
    });
    layoutTf();
  }

  /** 「⋯」菜单：20 档周期 + 常用周期星标；极窄屏时文字工具也收在这里。 */
  function buildTfMore() {
    var pop = $('tfMore');
    if (!pop) return;
    pop.innerHTML = '';
    var head = document.createElement('div');
    head.className = 'tf-more__head';
    head.textContent = '周期';
    pop.appendChild(head);

    var grid = document.createElement('div');
    grid.className = 'tf-more__grid';
    TF.forEach(function (iv) {
      var b = tfBtnOf(iv);
      var off = !b || b.hidden || b.disabled;
      var cell = document.createElement('div');
      cell.className = 'tf-more__cell';

      var pick = document.createElement('button');
      pick.type = 'button';
      pick.className = 'tf-more__pick' + (iv === state.iv ? ' is-on' : '') + (off ? ' is-off' : '');
      pick.textContent = b ? b.textContent : iv;
      pick.disabled = off;
      pick.setAttribute('data-iv', iv);
      pick.onclick = function () {
        closeMenus();
        selectPeriod(iv);
      };
      cell.appendChild(pick);

      var fav = document.createElement('button');
      fav.type = 'button';
      fav.className = 'tf-more__fav' + (TfFav.indexOf(iv) >= 0 ? ' is-fav' : '');
      fav.setAttribute('data-fav', iv);
      fav.innerHTML = tfFavIcon(TfFav.indexOf(iv) >= 0);
      fav.title = TfFav.indexOf(iv) >= 0 ? '取消常用（窄屏周期栏不再优先显示）' : '固定到常用（窄屏优先显示）';
      fav.setAttribute('aria-label', fav.title);
      fav.disabled = off;
      fav.onclick = function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggleTfFav(iv);
      };
      cell.appendChild(fav);
      grid.appendChild(cell);
    });
    pop.appendChild(grid);

    var tip = document.createElement('p');
    tip.className = 'tf-more__tip';
    tip.textContent = '点书签图标固定常用周期；一行放不下时优先显示这些。';
    pop.appendChild(tip);

    // 320px 这类极窄屏，+均线 / 力度 / 重置 会从顶部收进这里
    var tools = document.createElement('div');
    tools.className = 'tf-more__tools';
    [['+均线', 'maToggle'], ['力度', 'btnForce'], ['重置', 'btnReset']].forEach(function (item) {
      var tb = document.createElement('button');
      tb.type = 'button';
      tb.textContent = item[0];
      tb.onclick = function () {
        closeMenus();
        var target = $(item[1]);
        if (target) target.click();
      };
      tools.appendChild(tb);
    });
    pop.appendChild(tools);
  }

  /** 常用周期标记：小书签图标，选中填色、未选中描边，比星星低调。 */
  function tfFavIcon(on) {
    return '<svg viewBox="0 0 24 24" aria-hidden="true" ' +
      (on
        ? 'fill="currentColor"'
        : 'fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"') +
      '><path d="M7 3h10a1 1 0 0 1 1 1v17l-6-4-6 4V4a1 1 0 0 1 1-1z"/></svg>';
  }

  function toggleTfFav(iv) {
    var at = TfFav.indexOf(iv);
    if (at >= 0) {
      if (TfFav.length <= 1) { toast('至少保留一个常用周期'); return; }
      TfFav.splice(at, 1);
    } else {
      if (TfFav.length >= TF_FAV_MAX) { toast('最多固定 ' + TF_FAV_MAX + ' 个常用周期'); return; }
      TfFav.push(iv);
    }
    saveTfFav();
    layoutTf();
    var pop = $('tfMore');
    var star = pop && pop.querySelector ? pop.querySelector('.tf-more__fav[data-fav="' + iv + '"]') : null;
    if (star) {
      var on = TfFav.indexOf(iv) >= 0;
      star.innerHTML = tfFavIcon(on);
      star.classList.toggle('is-fav', on);
      star.title = on ? '取消常用（窄屏周期栏不再优先显示）' : '固定到常用（窄屏优先显示）';
      star.setAttribute('aria-label', star.title);
    }
  }

  function openTfMore() {
    var pop = $('tfMore');
    var btn = $('tfMoreBtn');
    if (!pop || !btn) return;
    if (!pop.hidden) { closeMenus(); return; }
    closeMenus();
    buildTfMore();
    placePop(pop, btn);
    btn.setAttribute('aria-expanded', 'true');
  }

  // ---------------------------------------------------------------- 技术指标
  // 均线可改周期、可增删（右键 K 线上的均线也能删），MACD / 成交量副图可开关。
  // 指标全部在本地算，不额外请求行情接口。
  var MA_PRESETS = [5, 10, 20, 30, 60, 120];
  // MA5 原来的橙黄色在米色底上不明显，改成高对比度的玫红
  var MA5_COLOR = '#D6336C';
  var MA_PALETTE = [MA5_COLOR, '#2F6F8F', '#8E5A9E', '#6B7A4F', '#B08A2E', '#8C5A6B'];
  var MA_MAX = 6;
  var MA_MIN_P = 2;
  var MA_MAX_P = 250;
  var MACD = { fast: 12, slow: 26, signal: 9 };
  // 趋势力度固定用 MA5 / MA10（和用户自己增删的那几条均线无关）
  var FORCE_FAST = 5;
  var FORCE_SLOW = 10;
  // 只算 / 只画最近 10 段：5000 根 1 分钟 K 线会有五六百个交叉，
  // 全画一遍在小配置电脑上会卡死；10 段够看当前这一波趋势，开销仍然固定。
  var FORCE_KEEP = 10;
  var LS_IND = 'huideng.trade.ind';
  var LS_MA5_COLOR = 'huideng.trade.ma5c';
  var DIF_COLOR = '#B5651D';
  var DEA_COLOR = '#2F6F8F';

  // ---------------------------------------------------------------- 走势图背景
  // 右上角截图按钮后面的「背景」按钮：素白 / 墨黑 / 米黄（默认）。
  // 只换走势图这一块的底色，页面其余部分照旧是米黄纸面；选择存 localStorage。
  // 每个主题就是一组颜色：画布、坐标轴、十字线用上面的字段；画线层用 halo / labelBg。
  var LS_CHART_BG = 'huideng.trade.chartbg';
  var CHART_BG_DEFAULT = 'paper';
  var CHART_BG_LIST = [
    {
      id: 'white', name: '素白', desc: '净白纸面，K 线更醒目', dark: false,
      kBg: '#FFFDF7', emptyBg: '#F5EFDF',
      text: '#6B6250', axisText: 'rgba(107, 98, 80, 0.86)', axisGrid: 'rgba(107, 98, 80, 0.18)',
      border: '#E5DAC1', macdGrid: '#E8DEC8', zeroLine: '#C9BFA6',
      crosshair: '#9E9E9E', crosshairLabelBg: '#1C1C1C', priceLine: '#8A7F68',
      up: UP, down: DOWN, upSoft: UP_SOFT, downSoft: DOWN_SOFT,
      dif: DIF_COLOR, dea: DEA_COLOR,
      halo: 'rgba(255, 255, 255, 0.9)', dotRing: 'rgba(255, 255, 255, 0.92)',
      labelBg: 'rgba(255, 253, 246, 0.96)', labelBgSoft: 'rgba(255, 253, 246, 0.95)',
      crossDraw: 'rgba(36, 31, 22, .32)', ink: '#1A1A1A',
      force: {
        fillUp: 'rgba(126, 19, 25, 0.14)', fillDown: 'rgba(48, 92, 56, 0.14)',
        openUp: 'rgba(126, 19, 25, 0.24)', openDown: 'rgba(48, 92, 56, 0.24)',
        line: 'rgba(28, 28, 28, 0.42)'
      }
    },
    {
      id: 'dark', name: '墨黑', desc: '深墨底，夜里看盘更沉静', dark: true,
      kBg: '#1C2420', emptyBg: '#121815',
      text: '#B8B19E', axisText: 'rgba(216, 206, 180, 0.72)', axisGrid: 'rgba(226, 216, 190, 0.12)',
      border: 'rgba(226, 216, 190, 0.18)', macdGrid: 'rgba(226, 216, 190, 0.10)', zeroLine: 'rgba(226, 216, 190, 0.30)',
      crosshair: 'rgba(226, 216, 190, 0.42)', crosshairLabelBg: '#3A453F', priceLine: '#8C948A',
      up: '#F06B6B', down: '#4DBB8E',
      upSoft: 'rgba(240, 107, 107, 0.55)', downSoft: 'rgba(77, 187, 142, 0.55)',
      dif: '#E6A255', dea: '#6CB7E3',
      halo: 'rgba(11, 16, 13, 0.92)', dotRing: 'rgba(14, 20, 17, 0.94)',
      labelBg: 'rgba(20, 27, 23, 0.95)', labelBgSoft: 'rgba(20, 27, 23, 0.85)',
      crossDraw: 'rgba(226, 216, 190, .32)', ink: '#E8E1CF',
      force: {
        fillUp: 'rgba(240, 107, 107, 0.16)', fillDown: 'rgba(77, 187, 142, 0.16)',
        openUp: 'rgba(240, 107, 107, 0.26)', openDown: 'rgba(77, 187, 142, 0.26)',
        line: 'rgba(226, 216, 190, 0.34)'
      }
    },
    {
      id: 'paper', name: '米黄', desc: '原来的米黄纸底', dark: false,
      kBg: '#EEE7D4', emptyBg: '#F4ECD9',
      text: '#6B6250', axisText: 'rgba(107, 98, 80, 0.9)', axisGrid: 'rgba(107, 98, 80, 0.22)',
      border: '#E1D5B9', macdGrid: '#EADFC7', zeroLine: '#C9BFA6',
      crosshair: '#B8B8B8', crosshairLabelBg: '#1C1C1C', priceLine: '#8A7F68',
      up: UP, down: DOWN, upSoft: UP_SOFT, downSoft: DOWN_SOFT,
      dif: DIF_COLOR, dea: DEA_COLOR,
      halo: 'rgba(255, 255, 255, 0.9)', dotRing: 'rgba(255, 255, 255, 0.92)',
      labelBg: 'rgba(255, 253, 246, 0.96)', labelBgSoft: 'rgba(255, 253, 246, 0.95)',
      crossDraw: 'rgba(36, 31, 22, .32)', ink: '#1A1A1A',
      force: {
        fillUp: 'rgba(126, 19, 25, 0.14)', fillDown: 'rgba(48, 92, 56, 0.14)',
        openUp: 'rgba(126, 19, 25, 0.24)', openDown: 'rgba(48, 92, 56, 0.24)',
        line: 'rgba(28, 28, 28, 0.42)'
      }
    }
  ];
  var CHART_BG_MAP = {};
  CHART_BG_LIST.forEach(function (b) { CHART_BG_MAP[b.id] = b; });
  var ChartBg = { id: CHART_BG_DEFAULT };

  function chartTheme() {
    return CHART_BG_MAP[ChartBg.id] || CHART_BG_MAP[CHART_BG_DEFAULT];
  }

  function rgbToHsl(r, g, b) {
    var max = Math.max(r, g, b);
    var min = Math.min(r, g, b);
    var h = 0;
    var s = 0;
    var l = (max + min) / 2;
    if (max !== min) {
      var d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h, s, l];
  }

  function hslToRgb(h, s, l) {
    if (!s) return [l, l, l];
    var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    var p = 2 * l - q;
    var f = function (t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    return [f(h + 1 / 3), f(h), f(h - 1 / 3)];
  }

  /**
   * 深色底上把偏暗的线色提亮（只影响显示，不改用户存的颜色、也不改画线数据）。
   * 原来的均线 / 自动直线配色是按米黄纸底挑的深色，直接放在墨黑底上会看不清。
   */
  function chartInk(color) {
    if (!chartTheme().dark) return color;
    var s = String(color || '');
    var hex = '';
    if (/^#[0-9a-f]{6}$/i.test(s)) hex = s.slice(1);
    else if (/^#[0-9a-f]{3}$/i.test(s)) {
      hex = s.charAt(1) + s.charAt(1) + s.charAt(2) + s.charAt(2) + s.charAt(3) + s.charAt(3);
    }
    if (!hex) return color;
    var hsl = rgbToHsl(
      parseInt(hex.slice(0, 2), 16) / 255,
      parseInt(hex.slice(2, 4), 16) / 255,
      parseInt(hex.slice(4, 6), 16) / 255
    );
    if (hsl[2] >= 0.64) return color;
    if (hsl[1] > 0.04) hsl[1] = Math.min(1, hsl[1] + 0.06);
    hsl[2] = 0.66;
    var rgb = hslToRgb(hsl[0], hsl[1], hsl[2]);
    var hx = function (v) {
      var n = Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16);
      return n.length < 2 ? '0' + n : n;
    };
    return '#' + hx(rgb[0]) + hx(rgb[1]) + hx(rgb[2]);
  }

  function loadChartBg() {
    var saved = readLS(LS_CHART_BG);
    ChartBg.id = CHART_BG_MAP[saved] ? saved : CHART_BG_DEFAULT;
    if (document.documentElement) document.documentElement.setAttribute('data-chart-bg', ChartBg.id);
    syncBgBtnTitle();
  }

  function defaultMa() {
    return [
      { p: 5, c: MA_PALETTE[0], hidden: false },
      { p: 10, c: MA_PALETTE[1], hidden: false },
      { p: 20, c: MA_PALETTE[2], hidden: false }
    ];
  }

  var Ind = {
    ma: defaultMa(),
    macd: true,
    vol: true,
    // '' 关 | 'area' 趋势力度（面积） | 'avg' 平均力度（面积 ÷ 时间）
    forceMode: '',
    times: [],
    data: null,
    syncing: false,
    editing: 0
  };

  function forceOn() { return !!Ind.forceMode; }
  var FORCE_MODE_LABEL = { area: '趋势力度', avg: '平均力度' };

  // 趋势力度那两条竖线用的鼠标位置（画线层坐标系，和图表 pane 对齐）；
  // label 是开口段小牌的绘制参数，等用户画线画完再补，保证小牌压在线上面
  var Force = { hoverX: null, label: null, labels: [] };

  // 图内数值浮层的 DOM 引用，建一次，之后只改文字。
  var Legend = { ma: {}, dif: null, dea: null, hist: null, histCell: null };

  function normPeriod(v) {
    v = Math.round(+v);
    if (!Number.isFinite(v)) return 0;
    if (v < MA_MIN_P || v > MA_MAX_P) return 0;
    return v;
  }

  function maLabel(p) { return 'MA' + p; }

  // 选颜色时给的色板：白/黄/红/蓝放在最前面，后面是原来那组耐看的深色
  var MA_SWATCHES = [
    '#FFFFFF', '#F2C53D', '#D64545', MA5_COLOR, '#3B82D6',
    '#B5651D', '#2F6F8F', '#8E5A9E', '#6B7A4F',
    '#B08A2E', '#8C5A6B', '#2C7A7B', '#5B6B8C'
  ];

  function normColor(c) {
    c = String(c || '').trim();
    return /^#[0-9a-f]{6}$/i.test(c) ? c.toLowerCase() : '';
  }

  function maByPeriod(p) {
    for (var i = 0; i < Ind.ma.length; i += 1) {
      if (Ind.ma[i].p === +p) return Ind.ma[i];
    }
    return null;
  }

  function nextMaColor() {
    var used = {};
    Ind.ma.forEach(function (m) { used[m.c] = 1; });
    for (var i = 0; i < MA_PALETTE.length; i += 1) {
      if (!used[MA_PALETTE[i]]) return MA_PALETTE[i];
    }
    return MA_PALETTE[Ind.ma.length % MA_PALETTE.length];
  }

  function smaOf(values, n) {
    var out = new Array(values.length);
    var sum = 0;
    for (var i = 0; i < values.length; i += 1) {
      sum += values[i];
      if (i >= n) sum -= values[i - n];
      out[i] = i >= n - 1 ? sum / n : null;
    }
    return out;
  }

  /** EMA 用首值做种子，和常见看盘软件一致；前几根会抖，属正常。 */
  function emaOf(values, n) {
    var out = new Array(values.length);
    if (!values.length) return out;
    var k = 2 / (n + 1);
    out[0] = values[0];
    for (var i = 1; i < values.length; i += 1) {
      out[i] = values[i] * k + out[i - 1] * (1 - k);
    }
    return out;
  }

  /**
   * 返回与 bars 等长的数组：
   *   ma[p]  —— 当前打开的周期，前 p-1 根为 null；
   *   dif / dea / hist —— MACD 三件套，长度与 bars 相同。
   */
  function computeIndicators(bars) {
    var closes = [];
    var i;
    for (i = 0; i < bars.length; i += 1) closes.push(bars[i].close);

    var res = { ma: {}, dif: [], dea: [], hist: [] };
    Ind.ma.forEach(function (m) { res.ma[m.p] = smaOf(closes, m.p); });

    // 趋势力度：固定 MA5 / MA10，和用户列表里的均线互不影响
    res.force = buildForce(smaOf(closes, FORCE_FAST), smaOf(closes, FORCE_SLOW));

    var fast = emaOf(closes, MACD.fast);
    var slow = emaOf(closes, MACD.slow);
    for (i = 0; i < closes.length; i += 1) res.dif[i] = fast[i] - slow[i];
    res.dea = emaOf(res.dif, MACD.signal);
    for (i = 0; i < closes.length; i += 1) res.hist[i] = (res.dif[i] - res.dea[i]) * 2;
    return res;
  }

  /** 序列在逻辑下标 x 处的值；x 可以带小数（两条均线之间按直线插值）。 */
  function forceValueAt(arr, x) {
    var n = arr.length;
    if (!n) return null;
    if (x <= 0) return arr[0];
    if (x >= n - 1) return arr[n - 1];
    var i = Math.floor(x);
    var f = x - i;
    var a = arr[i];
    var b = arr[i + 1];
    if (a == null || b == null) return null;
    return a + (b - a) * f;
  }

  /**
   * 两条均线差值在 [x0, x1] 上的积分：面积 = ∫(MA5 − MA10)dt。
   * 图上的两条线是折线，逐根用梯形累加就是精确值，不用抽样近似。
   */
  function forceArea(d, x0, x1) {
    var n = d.length;
    if (n < 2) return 0;
    if (x1 > n - 1) x1 = n - 1;
    if (!(x1 > x0)) return 0;
    var total = 0;
    var x = Math.max(0, x0);
    while (x < x1 - 1e-12) {
      var i = Math.floor(x);
      if (i > n - 2) i = n - 2;
      var e = Math.min(x1, i + 1);
      // 防呆：数据长度对不上时也不允许原地打转
      if (!(e > x)) break;
      var ya = forceValueAt(d, x);
      var yb = forceValueAt(d, e);
      if (ya == null || yb == null) return null;
      total += (ya + yb) / 2 * (e - x);
      x = e;
    }
    return total;
  }

  /**
   * 交叉点 + 每段面积。
   * 交叉点用相邻两根的 D 做线性插值（x 带小数），它就是这一段的起点；
   * 段里 D 不变号，面积的正负只决定颜色，界面上不再显示正负号。
   * 只保留最近 FORCE_KEEP 段（外加开那段所需的边界），面积也只算这几段。
   */
  function buildForce(maFast, maSlow) {
    var n = maFast.length;
    var d = new Array(n);
    var i;
    for (i = 0; i < n; i += 1) {
      d[i] = (maFast[i] == null || maSlow[i] == null) ? null : maFast[i] - maSlow[i];
    }
    var cross = [];
    var maxCross = FORCE_KEEP + 1;
    for (i = 1; i < n; i += 1) {
      var a = d[i - 1];
      var b = d[i];
      if (a == null || b == null) continue;
      if (a === 0) {
        if (b !== 0) {
          cross.push(i - 1);
          if (cross.length > maxCross) cross.shift();
        }
        continue;
      }
      if (a * b < 0) {
        cross.push((i - 1) + a / (a - b));
        if (cross.length > maxCross) cross.shift();
      }
    }
    var segs = [];
    for (i = 0; i + 1 < cross.length; i += 1) {
      var s = cross[i];
      var e = cross[i + 1];
      if (e - s < 1e-9) continue;
      var area = forceArea(d, s, e);
      if (area == null) continue;
      // 平均力度 = 面积 ÷ 这段的根数（也就是面积 ÷ 总时间，按当前周期的时间单位）
      segs.push({ a: s, b: e, area: area, avg: e > s ? area / (e - s) : 0 });
    }
    return { maFast: maFast, maSlow: maSlow, d: d, cross: cross, segs: segs };
  }

  /** 从「最近一次交叉」到 x 的开口段（x 是带小数的逻辑下标）。 */
  function forceOpen(f, x) {
    if (!f || !f.cross.length || !(x > 0)) return null;
    var a = f.cross[0];
    if (x <= a + 1e-9) return null;
    for (var k = 1; k < f.cross.length; k += 1) {
      if (f.cross[k] <= x) a = f.cross[k];
      else break;
    }
    if (x - a < 1e-9) return null;
    var area = forceArea(f.d, a, x);
    if (area == null) return null;
    return { a: a, b: x, area: area, avg: (x - a) > 1e-9 ? area / (x - a) : 0 };
  }

  /** 力度 / 平均力度的数字格式：大数取整，小数按价位精度留位数，别四舍五入成 0。
   *  不用千分位逗号（1,234 看起来像 1.234），四位数直接写 1234。 */
  function forceNum(v) {
    var a = Math.abs(v || 0);
    var d;
    if (a >= 100) d = 0;
    else if (a >= 10) d = 1;
    else if (a >= 1) d = 2;
    else d = Math.min(8, Math.max(2, chartDigits()));
    var s = a.toFixed(d);
    // 非零但被当前位数吃成 0.00 的，再加位，保证“有面积就一定不是 0”
    if (a > 0 && parseFloat(s) === 0 && d < 8) {
      d = Math.min(8, Math.ceil(-Math.log10(a)) + 1);
      s = a.toFixed(d);
    }
    return s;
  }

  /** 当前模式下的读数：面积 or 平均力度（面积 ÷ 根数）。 */
  function forceMetric(seg, mode) {
    var v = mode === 'avg' ? seg.avg : seg.area;
    var abs = Math.abs(v || 0);
    var text = (mode === 'avg' ? '平均 ' : '力度 ') + forceNum(abs);
    return { value: abs, text: text };
  }

  function pointsOf(bars, values) {
    var out = [];
    for (var i = 0; i < bars.length; i += 1) {
      var v = values[i];
      if (v != null && Number.isFinite(v)) out.push({ time: bars[i].time, value: v });
    }
    return out;
  }

  function histPointsOf(bars, values) {
    var out = [];
    var t = chartTheme();
    for (var i = 0; i < bars.length; i += 1) {
      var v = values[i];
      if (v == null || !Number.isFinite(v)) continue;
      out.push({ time: bars[i].time, value: v, color: v >= 0 ? t.upSoft : t.downSoft });
    }
    return out;
  }

  function fmtInd(v) {
    if (!Number.isFinite(+v)) return '--';
    return (+v > 0 ? '+' : '') + group(+v, chartDigits());
  }

  function indexOfTime(t) {
    var arr = Ind.times;
    var lo = 0;
    var hi = arr.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] === t) return mid;
      if (arr[mid] < t) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  function barAt(t) {
    var i = indexOfTime(t);
    return i >= 0 ? state.bars[i] : null;
  }

  /**
   * 图例只画一个时间点：鼠标悬停时停在悬停那根，没悬停时跟最后一根。
   * 每秒的行情推送不能把悬停读数冲掉，否则鼠标一停数字就乱跳。
   */
  function refreshLegend() {
    var b = Chart.hover && Chart.hover.time != null ? barAt(Chart.hover.time) : null;
    if (!b) b = state.bars[state.bars.length - 1];
    if (b) showLegend(b);
  }

  function showInd(i) {
    var ind = Ind.data;
    if (!ind || !Ind.times.length) return;
    if (i == null || i < 0 || i >= Ind.times.length) i = Ind.times.length - 1;

    Ind.ma.forEach(function (m) {
      var cell = Legend.ma[m.p];
      if (!cell) return;
      var v = ind.ma[m.p] ? ind.ma[m.p][i] : null;
      cell.b.textContent = v == null || !Number.isFinite(v) ? '--' : fmtAxis(v);
    });

    if (Legend.dif) Legend.dif.textContent = fmtInd(ind.dif[i]);
    if (Legend.dea) Legend.dea.textContent = fmtInd(ind.dea[i]);
    if (Legend.hist) Legend.hist.textContent = fmtInd(ind.hist[i]);
    if (Legend.histCell) Legend.histCell.className = ind.hist[i] >= 0 ? 'is-up' : 'is-down';
  }

  function loadIndPrefs() {
    // 一次性把老的 MA5 橙黄色迁到新的高对比度玫红；只迁一次，
    // 之后用户自己再选橙色就按用户的选择保留。
    var ma5Migrated = readLS(LS_MA5_COLOR) === 'v2';
    if (!ma5Migrated) writeLS(LS_MA5_COLOR, 'v2');
    var raw = readLS(LS_IND);
    if (!raw) return;
    try {
      var p = JSON.parse(raw);
      if (p && p.ma && p.ma.length != null) {
        var list = [];
        p.ma.forEach(function (x) {
          var period = normPeriod(typeof x === 'number' ? x : x && x.p);
          if (!period) return;
          for (var k = 0; k < list.length; k += 1) if (list[k].p === period) return;
          var color = normColor(x && x.c) || MA_PALETTE[list.length % MA_PALETTE.length];
          if (!ma5Migrated && period === 5 && color === '#b5651d') color = MA5_COLOR;
          list.push({
            p: period,
            c: color,
            hidden: !!(x && x.hidden)
          });
        });
        // 空数组也认：用户把均线全删了，刷新后就别再塞回来
        Ind.ma = list.slice(0, MA_MAX);
      }
      if (p && typeof p.macd === 'boolean') Ind.macd = p.macd;
      if (p && typeof p.vol === 'boolean') Ind.vol = p.vol;
      if (p && (p.forceMode === 'area' || p.forceMode === 'avg')) Ind.forceMode = p.forceMode;
      // 老版本只存了布尔值：true 当作「趋势力度（面积）」
      else if (p && p.force === true) Ind.forceMode = 'area';
    } catch (e) {
      // 存坏了就用默认值，不影响图表
    }
  }

  function saveIndPrefs() {
    var ma = Ind.ma.map(function (m) { return { p: m.p, c: m.c, hidden: !!m.hidden }; });
    writeLS(LS_IND, JSON.stringify({
      ma: ma, macd: !!Ind.macd, vol: !!Ind.vol,
      force: !!Ind.forceMode, forceMode: Ind.forceMode
    }));
  }

  /** 「力度对比」按钮的状态（和 localStorage 里的 forceMode 同步）。 */
  function syncForceBtn() {
    var b = $('btnForce');
    if (!b) return;
    b.classList.toggle('is-on', forceOn());
    b.setAttribute('aria-pressed', forceOn() ? 'true' : 'false');
  }

  /** 「力度对比」下拉：趋势力度（面积）/ 平均力度，二选一，再点已选中的项就关掉。 */
  function renderForceMenu() {
    var menu = $('forcePop');
    if (!menu) return;
    menu.innerHTML = '';
    ctxLabel(menu, '力度对比');
    ['area', 'avg'].forEach(function (mode) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = Ind.forceMode === mode ? 'is-on' : '';
      b.textContent = (Ind.forceMode === mode ? '✓ ' : '') + FORCE_MODE_LABEL[mode];
      b.onclick = function () {
        Ind.forceMode = Ind.forceMode === mode ? '' : mode;
        syncForceBtn();
        saveIndPrefs();
        menu.hidden = true;
        var btn = $('btnForce');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        drawSchedule();
        toast(Ind.forceMode ? '已显示' + FORCE_MODE_LABEL[Ind.forceMode] : '已隐藏力度对比');
      };
      menu.appendChild(b);
    });
  }

  // ---------------------------------------------------------------- 走势图背景菜单

  /** 背景菜单里的小样：52×36，左 3/4 是已走出的 K 线区，右边是未来空区，画几根迷你蜡烛和一条均线。 */
  function bgSwatchSvg(bg) {
    var grid = bg.dark ? 'rgba(226,216,190,.16)' : 'rgba(107,98,80,.13)';
    var ma = bg.dark ? '#EE86A7' : '#D6336C';
    return '<svg viewBox="0 0 52 36" aria-hidden="true">' +
      '<rect width="37" height="36" fill="' + bg.kBg + '"/>' +
      '<rect x="37" width="15" height="36" fill="' + bg.emptyBg + '"/>' +
      '<path d="M0 12h52M0 24h52" stroke="' + grid + '" stroke-width="1"/>' +
      '<path d="M3 27C9 27 12 20 18 18S27 12 33 12S43 8 50 8" fill="none" stroke="' + ma + '" stroke-width="1.4" stroke-linecap="round"/>' +
      '<g stroke="' + bg.down + '" stroke-width="1.4" stroke-linecap="round">' +
        '<path d="M9 9v19"/><rect x="7" y="14" width="4" height="9" fill="' + bg.down + '" stroke="none"/>' +
      '</g>' +
      '<g stroke="' + bg.up + '" stroke-width="1.4" stroke-linecap="round">' +
        '<path d="M17 5v20"/><rect x="15" y="10" width="4" height="10" fill="' + bg.up + '" stroke="none"/>' +
        '<path d="M25 7v15"/><rect x="23" y="12" width="4" height="7" fill="' + bg.up + '" stroke="none"/>' +
      '</g>' +
      '<g stroke="' + bg.down + '" stroke-width="1.4" stroke-linecap="round">' +
        '<path d="M33 8v12"/><rect x="31" y="11" width="4" height="6" fill="' + bg.down + '" stroke="none"/>' +
      '</g>' +
      '</svg>';
  }

  function syncBgBtnTitle() {
    var b = $('btnBg');
    if (!b) return;
    var name = chartTheme().name;
    b.title = '走势图背景：' + name + '（点击切换）';
    b.setAttribute('aria-label', '走势图背景，当前' + name);
  }

  function renderBgMenu() {
    var menu = $('bgPop');
    if (!menu) return;
    menu.innerHTML = '';
    ctxLabel(menu, '走势图背景');
    var list = document.createElement('div');
    list.className = 'bg-pop__list';
    CHART_BG_LIST.forEach(function (bg) {
      var on = ChartBg.id === bg.id;
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'bg-opt' + (on ? ' is-on' : '');
      b.setAttribute('data-bg', bg.id);
      b.setAttribute('role', 'menuitemradio');
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      var sw = document.createElement('span');
      sw.className = 'bg-opt__swatch';
      sw.innerHTML = bgSwatchSvg(bg);
      var text = document.createElement('span');
      text.className = 'bg-opt__text';
      var name = document.createElement('b');
      name.textContent = bg.name;
      var desc = document.createElement('small');
      desc.textContent = bg.desc;
      text.appendChild(name);
      text.appendChild(desc);
      var tick = document.createElement('span');
      tick.className = 'bg-opt__tick';
      tick.setAttribute('aria-hidden', 'true');
      tick.textContent = '✓';
      b.appendChild(sw);
      b.appendChild(text);
      b.appendChild(tick);
      b.onclick = function () {
        var changed = setChartBg(bg.id);
        menu.hidden = true;
        var btn = $('btnBg');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        toast(changed ? '已切换为「' + bg.name + '」' : '当前已是「' + bg.name + '」');
      };
      list.appendChild(b);
    });
    menu.appendChild(list);
  }

  /** 把当前主题的颜色同步给 Lightweight Charts（图表画布透明，底色由 paintChartBg 画在容器上）。 */
  function recolorChartForTheme() {
    if (!Chart.ready) return;
    var t = chartTheme();
    try {
      if (Chart.chart) {
        Chart.chart.applyOptions({
          layout: { textColor: t.text },
          timeScale: { borderColor: t.border },
          crosshair: {
            vertLine: { color: t.crosshair, labelBackgroundColor: t.crosshairLabelBg },
            horzLine: { color: t.crosshair }
          }
        });
      }
      if (Chart.macd) {
        Chart.macd.applyOptions({
          layout: { textColor: t.text },
          grid: { horzLines: { color: t.macdGrid } },
          timeScale: { borderColor: t.border },
          crosshair: {
            vertLine: { color: t.crosshair, labelBackgroundColor: t.crosshairLabelBg }
          }
        });
      }
    } catch (e) {}
    try {
      if (Chart.candle) {
        Chart.candle.applyOptions({
          upColor: t.up, downColor: t.down,
          borderUpColor: t.up, borderDownColor: t.down,
          wickUpColor: t.up, wickDownColor: t.down,
          priceLineColor: t.priceLine
        });
        var last = state.bars[state.bars.length - 1];
        if (last) {
          Chart.candle.applyOptions({ priceLineColor: last.close >= last.open ? t.up : t.down });
        }
      }
      Ind.ma.forEach(function (m) {
        var s = Chart.ma[m.p];
        if (s && s.applyOptions) s.applyOptions({ color: chartInk(m.c) });
        var cell = Legend.ma[m.p];
        if (cell && cell.i) cell.i.style.color = chartInk(m.c);
        var btn = document.querySelector ? document.querySelector('#maTools .ma-btn[data-ma="' + m.p + '"]') : null;
        if (btn) btn.style.color = chartInk(m.c);
      });
      if (Chart.dif) Chart.dif.applyOptions({ color: t.dif });
      if (Chart.dea) Chart.dea.applyOptions({ color: t.dea });
      if (Chart.zero && Chart.zero.applyOptions) Chart.zero.applyOptions({ color: t.zeroLine });
      if (Chart.vol && state.bars.length) {
        Chart.vol.setData(state.bars.map(function (b) {
          return { time: b.time, value: b.volume, color: volColor(b) };
        }));
      }
      if (Chart.hist && Ind.data && Ind.data.hist && state.bars.length) {
        Chart.hist.setData(histPointsOf(state.bars, Ind.data.hist));
      }
    } catch (e) {}
    paintChartBg();
    updatePriceTag();
    drawSchedule();
  }

  /** 切背景：换 CSS 变量 + 图表库颜色 + 画布重绘；返回是否真的变了。 */
  function setChartBg(id) {
    if (!CHART_BG_MAP[id] || ChartBg.id === id) return false;
    ChartBg.id = id;
    writeLS(LS_CHART_BG, id);
    if (document.documentElement) document.documentElement.setAttribute('data-chart-bg', id);
    syncBgBtnTitle();
    recolorChartForTheme();
    return true;
  }

  function mkCell(box, label, color) {
    var sp = document.createElement('span');
    var i = document.createElement('i');
    i.textContent = label;
    if (color) i.style.color = color;
    var b = document.createElement('b');
    b.textContent = '--';
    sp.appendChild(i);
    sp.appendChild(b);
    box.appendChild(sp);
    return { span: sp, i: i, b: b };
  }

  /** 图例里的均线读数：一直显示（隐藏的也是，按 is-off 变淡），点一下改周期 / 颜色 / 隐藏 / 删除。 */
  function buildMaLegend() {
    var box = $('maLegend');
    if (!box) return;
    box.innerHTML = '';
    Legend.ma = {};
    Ind.ma.forEach(function (m) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ma-chip' + (m.hidden ? ' is-off' : '');
      chip.setAttribute('data-ma', String(m.p));
      chip.title = (m.hidden ? '已隐藏 · ' : '') + '点击设置 ' + maLabel(m.p);
      var i = document.createElement('i');
      i.textContent = maLabel(m.p);
      i.style.color = chartInk(m.c);
      var b = document.createElement('b');
      b.textContent = '--';
      chip.appendChild(i);
      chip.appendChild(b);
      chip.onclick = function (e) {
        // 别让 document 上的「点空白处关浮层」立刻把它关上
        if (e && e.stopPropagation) e.stopPropagation();
        openMaPop(m.p, chip);
      };
      chip.oncontextmenu = function (e) {
        e.preventDefault();
        e.stopPropagation();
        // 手机上长按图例不再弹编辑页：点一下数值就能打开
        if (DRAW_DEV === 'm') return;
        openMaPop(m.p, chip);
      };
      box.appendChild(chip);
      Legend.ma[m.p] = { span: chip, i: i, b: b };
    });
  }

  function setMaHidden(period, on) {
    var m = maByPeriod(period);
    if (!m) return;
    m.hidden = !!on;
    var s = Chart.ma[m.p];
    if (s) {
      try { s.applyOptions({ visible: !m.hidden }); } catch (e) {}
    }
    var row = Legend.ma[m.p];
    if (row) {
      row.span.classList.toggle('is-off', !!m.hidden);
      row.span.title = (m.hidden ? '已隐藏 · ' : '') + '点击设置 ' + maLabel(m.p);
    }
    syncMaHideBtn();
    saveIndPrefs();
    refreshLegend();
  }

  function syncMaHideBtn() {
    var btn = $('maHide');
    if (!btn) return;
    var m = Ind.editing ? maByPeriod(Ind.editing) : null;
    btn.hidden = !m;
    if (m) btn.textContent = m.hidden ? '显示这条均线' : '隐藏这条均线';
  }

  function fillLegends() {
    buildMaLegend();

    var mb = $('macdLegend');
    if (mb) {
      mb.innerHTML = '';
      var title = document.createElement('span');
      title.className = 'chart__ind-title';
      title.textContent = 'MACD';
      var params = document.createElement('i');
      params.className = 'chart__ind-params';
      params.textContent = '(' + MACD.fast + ',' + MACD.slow + ',' + MACD.signal + ')';
      title.appendChild(params);
      mb.appendChild(title);
      Legend.dif = mkCell(mb, 'DIF', null).b;
      Legend.dea = mkCell(mb, 'DEA', null).b;
      var h = mkCell(mb, '柱', null);
      Legend.hist = h.b;
      Legend.histCell = h.span;
    }
  }

  /** 工具条上的均线按钮：点一下改周期，不是开关。 */
  function renderMaTools() {
    var box = $('maTools');
    if (!box) return;
    box.innerHTML = '';
    Ind.ma.forEach(function (m) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'ma-btn' + (m.hidden ? ' is-off' : '');
      b.setAttribute('data-ma', String(m.p));
      b.style.color = chartInk(m.c);
      b.textContent = maLabel(m.p);
      b.title = (m.hidden ? '已隐藏 · ' : '') + '点击修改 ' + maLabel(m.p);
      box.appendChild(b);
    });
    var add = document.createElement('button');
    add.type = 'button';
    add.className = 'ma-add';
    add.id = 'maAdd';
    add.textContent = '＋';
    add.title = '添加均线';
    add.setAttribute('aria-label', '添加均线');
    box.appendChild(add);
  }

  // ---------------------------- 浮层 / 右键菜单 ----------------------------

  /** 窄屏时「+均线 / 力度」按钮在「⋯」菜单里、本体是 display:none，
      浮层改用可见的「⋯」按钮定位，别飞到页面左上角。 */
  function visiblePopAnchor(anchor, fallback) {
    if (anchor && anchor.getBoundingClientRect) {
      var r = anchor.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return anchor;
    }
    var more = $('tfMoreBtn');
    if (more && more.getBoundingClientRect) {
      var mr = more.getBoundingClientRect();
      if (mr.width > 0 && mr.height > 0) return more;
    }
    return fallback || $('chart') || anchor;
  }

  function placePop(pop, anchor) {
    if (!pop || !anchor || !anchor.getBoundingClientRect) return;
    pop.hidden = false;
    anchor = visiblePopAnchor(anchor, $('chart'));
    var r = anchor.getBoundingClientRect();
    var w = pop.offsetWidth || 238;
    var h = pop.offsetHeight || 190;
    // 按钮挪到走势图右上角后，浮层别再压到右边的账户栏：限制在图内
    var pane = document.querySelector ? document.querySelector('.pane--main') : null;
    var pr = pane && pane.getBoundingClientRect ? pane.getBoundingClientRect() : null;
    var maxRight = pr ? pr.right - 8 : (window.innerWidth || 1024) - 8;
    var left = Math.min(Math.max(8, r.left), maxRight - w);
    if (left < 8) left = 8;
    var top = r.bottom + 6;
    if (top + h > (window.innerHeight || 768) - 8) top = Math.max(8, r.top - h - 6);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function placeCtx(menu, x, y) {
    menu.hidden = false;
    var w = menu.offsetWidth || 180;
    var h = menu.offsetHeight || 200;
    var left = Math.min(Math.max(8, x), (window.innerWidth || 1024) - w - 8);
    var top = Math.min(Math.max(8, y), (window.innerHeight || 768) - h - 8);
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function closeMenus(except) {
    ['maPop', 'ctxMenu', 'acctMenu', 'lineMenu', 'forcePop', 'tfMore', 'bgPop'].forEach(function (id) {
      var el = $(id);
      if (el && el !== except) el.hidden = true;
    });
    var openBtn = document.querySelector ? document.querySelector('.ma-chip.is-open') : null;
    if (openBtn) openBtn.classList.remove('is-open');
    var btn = $('btnMenu');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    var fbtn = $('btnForce');
    if (fbtn) fbtn.setAttribute('aria-expanded', 'false');
    var tfb = $('tfMoreBtn');
    if (tfb) tfb.setAttribute('aria-expanded', 'false');
    var bgb = $('btnBg');
    if (bgb) bgb.setAttribute('aria-expanded', 'false');
    Ind.editing = 0;
  }

  // 手机上软键盘弹出会触发 scroll / resize；此时不能把正在输入的均线浮层关掉
  function isMaInputActive() {
    var ae = document.activeElement;
    return !!(
      ae &&
      (ae.id === 'maCustom' || (ae.closest && ae.closest('#maPop')))
    );
  }

  function renderMaChips() {
    var box = $('maChips');
    if (!box) return;
    box.innerHTML = '';
    var cur = Ind.editing;
    var list = MA_PRESETS.slice();
    if (cur && list.indexOf(cur) < 0) list.unshift(cur);
    list.forEach(function (p) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = maLabel(p);
      if (p === cur) b.className = 'is-cur';
      if (p !== cur && maByPeriod(p)) b.disabled = true;
      b.onclick = function () {
        if (cur) changeMaPeriod(cur, p);
        else addMa(p);
      };
      box.appendChild(b);
    });
  }

  function renderMaColors(p) {
    var wrap = $('maColorWrap');
    if (wrap) wrap.hidden = !p;
    var box = $('maColors');
    if (!box) return;
    box.innerHTML = '';
    var m = p ? maByPeriod(p) : null;
    var cur = m ? normColor(m.c) : '';
    MA_SWATCHES.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch' + (c === cur ? ' is-cur' : '');
      b.style.background = c;
      b.title = c;
      b.setAttribute('aria-label', '颜色 ' + c);
      b.onclick = function () {
        if (!Ind.editing) return;
        setMaColor(Ind.editing, c);
        renderMaColors(Ind.editing);
      };
      box.appendChild(b);
    });

    var input = document.createElement('input');
    input.type = 'color';
    input.className = 'swatch swatch--custom';
    input.value = cur || MA_SWATCHES[0];
    input.title = '自定义颜色';
    input.setAttribute('aria-label', '自定义颜色');
    input.onchange = function () {
      if (!Ind.editing) return;
      setMaColor(Ind.editing, input.value);
      renderMaColors(Ind.editing);
    };
    box.appendChild(input);
  }

  function setMaColor(period, color) {
    var c = normColor(color);
    if (!c) return;
    var m = maByPeriod(period);
    if (!m) return;
    m.c = c;
    var s = Chart.ma[m.p];
    if (s) {
      try { s.applyOptions({ color: chartInk(c) }); } catch (e) {}
    }
    var cell = Legend.ma[m.p];
    if (cell && cell.i) cell.i.style.color = chartInk(c);
    var btn = document.querySelector ? document.querySelector('#maTools .ma-btn[data-ma="' + m.p + '"]') : null;
    if (btn) btn.style.color = chartInk(c);
    saveIndPrefs();
  }

  function openMaPop(p, btn) {
    closeMenus();
    Ind.editing = p || 0;
    var pop = $('maPop');
    if (!pop) return;
    if (btn && btn.classList) btn.classList.add('is-open');
    var title = $('maPopTitle');
    if (title) title.textContent = p ? '均线 ' + maLabel(p) : '添加均线';
    var del = $('maDelete');
    if (del) del.hidden = !p;
    syncMaHideBtn();
    renderMaChips();
    renderMaColors(p || 0);
    var input = $('maCustom');
    if (input) {
      input.value = '';
      input.placeholder = p ? '改成…（2-250）' : '自定义（2-250）';
    }
    pop.hidden = false;
    placePop(pop, btn || $('chart'));
  }

  function ctxItem(menu, label, fn, cls, disabled) {
    var b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (cls) b.className = cls;
    if (disabled) b.disabled = true;
    b.onclick = function () { if (!disabled) fn(); };
    menu.appendChild(b);
  }

  function ctxLabel(menu, text) {
    var d = document.createElement('div');
    d.className = 'ctx__label';
    d.textContent = text;
    menu.appendChild(d);
  }

  function ctxSep(menu) {
    var d = document.createElement('div');
    d.className = 'ctx__sep';
    menu.appendChild(d);
  }

  function maAtPoint(x, y) {
    if (!Ind.data || !Chart.chart) return null;
    var ts = Chart.chart.timeScale();
    if (!ts || typeof ts.coordinateToTime !== 'function') return null;
    var t = ts.coordinateToTime(x);
    if (t == null) return null;
    var i = indexOfTime(t);
    if (i < 0) return null;
    var best = null;
    var bestD = 7;
    Ind.ma.forEach(function (m) {
      var s = Chart.ma[m.p];
      if (!s || typeof s.priceToCoordinate !== 'function') return;
      var v = Ind.data.ma[m.p] ? Ind.data.ma[m.p][i] : null;
      if (v == null || !Number.isFinite(v)) return;
      var py = s.priceToCoordinate(v);
      if (py == null) return;
      var d = Math.abs(py - y);
      if (d < bestD) {
        bestD = d;
        best = m;
      }
    });
    return best;
  }

  function openCtx(x, y, hit) {
    closeMenus();
    var menu = $('ctxMenu');
    if (!menu) return;
    menu.innerHTML = '';
    ctxLabel(menu, '副图');
    ctxItem(menu, (Ind.vol ? '隐藏' : '显示') + '成交量', function () { setVolVisible(!Ind.vol); }, '', false);
    ctxItem(menu, (Ind.macd ? '隐藏' : '显示') + ' MACD', function () { setMacdVisible(!Ind.macd); }, '', false);
    menu.hidden = false;
    placeCtx(menu, x, y);
  }

  function onChartCtx(e) {
    if (!Chart.ready || !Chart.chart) return;
    e.preventDefault();
    // 右键在直线上：直线菜单（删除 / 锁定 / 颜色）；否则是均线菜单
    var ln = lineAtPoint(e.clientX, e.clientY);
    if (DRAW_DEV === 'm') {
      // 手机长按：直线上仍给直线菜单；空白处弹出副图指标
      if (ln && !Draw.active) openLineCtx(e.clientX, e.clientY, ln);
      else {
        var autoM = autoLineAtPoint(e.clientX, e.clientY);
        if (autoM) openAutoLineCtx(e.clientX, e.clientY, autoM);
        else openCtx(e.clientX, e.clientY, null);
      }
      return;
    }
    if (ln) { openLineCtx(e.clientX, e.clientY, ln); return; }
    var auto = autoLineAtPoint(e.clientX, e.clientY);
    if (auto) { openAutoLineCtx(e.clientX, e.clientY, auto); return; }
    var box = $('chart');
    if (!box) return;
    var r = box.getBoundingClientRect();
    openCtx(e.clientX, e.clientY, maAtPoint(e.clientX - r.left, e.clientY - r.top));
  }

  // ---------------------------- 增删改 ----------------------------

  function syncMaSeries() {
    if (!Chart.ready || !Chart.chart) return;
    var wanted = {};
    Ind.ma.forEach(function (m) { wanted[m.p] = 1; });
    Object.keys(Chart.ma).forEach(function (k) {
      if (wanted[+k]) return;
      try { Chart.chart.removeSeries(Chart.ma[k]); } catch (e) {}
      delete Chart.ma[k];
    });
    var added = false;
    Ind.ma.forEach(function (m) {
      if (!Chart.ma[m.p]) {
        Chart.ma[m.p] = Chart.chart.addLineSeries({
          color: chartInk(m.c),
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          visible: !m.hidden
        });
        added = true;
      } else {
        try { Chart.ma[m.p].applyOptions({ color: chartInk(m.c), visible: !m.hidden }); } catch (e) {}
      }
    });
    if (added) rebuildCandleSeries();
  }

  function refreshAfterMaChange() {
    syncMaSeries();
    renderMaTools();
    buildMaLegend();
    if (Chart.ready && state.bars.length) applyIndicators(state.bars, true);
    saveIndPrefs();
    refreshLegend();
  }

  function addMa(period) {
    period = normPeriod(period);
    if (!period) { toast('周期要填 2-250 的整数'); return; }
    if (maByPeriod(period)) { toast('已经有 ' + maLabel(period) + ' 了'); return; }
    if (Ind.ma.length >= MA_MAX) { toast('最多同时显示 ' + MA_MAX + ' 条均线'); return; }
    Ind.ma.push({ p: period, c: nextMaColor() });
    refreshAfterMaChange();
    closeMenus();
    toast('已添加 ' + maLabel(period));
  }

  function removeMa(period) {
    var i = -1;
    for (var k = 0; k < Ind.ma.length; k += 1) {
      if (Ind.ma[k].p === +period) { i = k; break; }
    }
    if (i < 0) return;
    var label = maLabel(Ind.ma[i].p);
    Ind.ma.splice(i, 1);
    refreshAfterMaChange();
    closeMenus();
    toast('已删除 ' + label);
  }

  function changeMaPeriod(oldP, newP) {
    newP = normPeriod(newP);
    if (!newP) { toast('周期要填 2-250 的整数'); return; }
    var m = maByPeriod(oldP);
    if (!m) return;
    if (m.p === newP) { closeMenus(); return; }
    if (maByPeriod(newP)) { toast('已经有 ' + maLabel(newP) + ' 了'); return; }
    var oldLabel = maLabel(m.p);
    m.p = newP;
    refreshAfterMaChange();
    closeMenus();
    toast(oldLabel + ' 已改为 ' + maLabel(newP));
  }

  function resetMa() {
    Ind.ma = defaultMa();
    refreshAfterMaChange();
    closeMenus();
    toast('已恢复默认均线');
  }

  function applyMaInput() {
    var input = $('maCustom');
    var p = normPeriod(input ? input.value : '');
    if (!p) { toast('周期要填 2-250 的整数'); return; }
    if (Ind.editing) changeMaPeriod(Ind.editing, p);
    else addMa(p);
  }

  // ---------------------------- 账户菜单 ----------------------------

  /** 交易页右下角的「交易笔记」子页面：从右侧滑入，左侧留一段走势图。 */
  function openNotesSlide() {
    if (Account.mode !== 'cloud') {
      pendingNotesSlide = true;
      openModal();
      return;
    }
    var slide = $('notesSlide');
    var frame = $('notesFrame');
    var btn = $('btnNotes');
    if (!slide) return;
    if (frame && !frame.getAttribute('src')) {
      frame.setAttribute('src', (cfg.rel || '') + 'notes/index.html?embed=1');
    }
    slide.classList.add('is-open');
    slide.setAttribute('aria-hidden', 'false');
    if (btn) {
      btn.classList.add('is-on');
      btn.setAttribute('aria-expanded', 'true');
    }
    closeMenus();
  }

  function closeNotesSlide() {
    var slide = $('notesSlide');
    var btn = $('btnNotes');
    if (!slide) return;
    slide.classList.remove('is-open');
    slide.setAttribute('aria-hidden', 'true');
    if (btn) {
      btn.classList.remove('is-on');
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function resetNotesFrame() {
    var frame = $('notesFrame');
    if (frame) frame.removeAttribute('src');
  }

  function toggleNotesSlide() {
    var slide = $('notesSlide');
    if (slide && slide.classList.contains('is-open')) closeNotesSlide();
    else openNotesSlide();
  }

  function applyTradeAvatar(src) {
    var img = document.querySelector('.topnav__account img');
    if (img) img.src = src || ((cfg.rel || '') + 'assets/icon.png');
    try {
      if (src) localStorage.setItem('huideng.trade.avatar', src);
      else localStorage.removeItem('huideng.trade.avatar');
    } catch (e) {}
  }

  function loadTradeAvatar(force) {
    if (Account.mode !== 'cloud') {
      avatarLoaded = false;
      applyTradeAvatar('');
      return;
    }
    if (avatarLoaded && !force) return;
    avatarLoaded = true;
    api('tradeAvatarGet', {})
      .then(function (j) {
        if (j && j.avatar) applyTradeAvatar(j.avatar);
      })
      .catch(function () {});
  }

  function compressAvatar(file) {
    return new Promise(function (resolve, reject) {
      if (!file || !/^image\/(jpeg|png|webp)$/i.test(file.type || '')) {
        reject(err('bad_image'));
        return;
      }
      if (file.size > 25 * 1024 * 1024) {
        reject(err('too_large'));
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
          reject(err('bad_image'));
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(err('bad_image'));
      };
      img.src = url;
    });
  }

  function setTradeAvatar(file) {
    compressAvatar(file)
      .then(function (dataUrl) {
        if (dataUrl.length > 60000) throw err('too_large');
        return api('tradeAvatarSet', { avatar: dataUrl }).then(function () {
          avatarLoaded = true;
          applyTradeAvatar(dataUrl);
          toast('头像已更新');
        });
      })
      .catch(function (e) {
        toast(msgOf(e && e.code));
      });
  }

  // 头像下拉菜单整个搬到 /account/（个人账户页）了；首页只负责把云端头像
  // 同步到右上角头像，以及兼容旧链接里的 ?login=1。
  function renderAccountMenu() {
    loadTradeAvatar(false);
  }

  /** 兼容旧链接：?account=1 / ?messages=1 去个人账户页，?login=1 打开登录框。 */
  function applyEntryQuery() {
    var q;
    try { q = new URLSearchParams(window.location.search); } catch (e) { return; }
    var wantLogin = q.get('login') === '1';
    var wantMessages = q.get('messages') === '1';
    var wantAccount = q.get('account') === '1';
    if (!wantLogin && !wantMessages && !wantAccount) return;
    if (wantAccount || wantMessages) {
      window.location.replace((cfg.rel || '') + 'account/index.html');
      return;
    }
    q.delete('login');
    var qs = q.toString();
    try {
      history.replaceState(null, '', window.location.pathname + (qs ? '?' + qs : '') + window.location.hash);
    } catch (e) {}
    if (wantLogin && Account.mode !== 'cloud') openModal();
  }

  var chanMsgTimer = 0;
  var chanMsgBusy = false;
  var chanMsgItems = [];

  function chanMsgCreds() {
    var id = readLS('chan:anno:id');
    var secret = readLS('chan:anno:secret');
    return id && secret ? { clientId: id, clientSecret: secret } : null;
  }

  function setChanMessageBadge(n) {
    n = Math.max(0, Number(n) || 0);
    var text = n > 99 ? '99+' : String(n);
    ['menuAvatarBadge', 'menuMessagesBadge'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      el.textContent = text;
      el.hidden = n <= 0;
    });
  }

  function refreshChanMessages() {
    var creds = chanMsgCreds();
    var item = $('menuMessages');
    if (!creds) {
      if (item) item.hidden = true;
      setChanMessageBadge(0);
      return;
    }
    if (chanMsgBusy) return;
    chanMsgBusy = true;
    api('getChanMessageInbox', creds).then(function (j) {
      var items = (j && j.items) || [];
      chanMsgItems = items;
      if (item) item.hidden = false;
      setChanMessageBadge(items.length);
      if (!msgPanelHidden()) renderMsgPanel(false);
    }).catch(function () {
      if (item) item.hidden = true;
      setChanMessageBadge(0);
    }).then(function () {
      chanMsgBusy = false;
    });
  }

  function msgPanelHidden() {
    var panel = $('msgPanel');
    return !panel || panel.hidden;
  }

  function msgEl(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  /** 交易页内的消息汇总小弹层：只展示消息，不切走页面。 */
  function renderMsgPanel(loading) {
    var list = $('msgPanelList');
    if (!list) return;
    list.innerHTML = '';
    var items = chanMsgItems.slice();
    if (!items.length) {
      list.appendChild(msgEl('p', 'msg-empty', loading ? '正在加载消息…' : '暂无待处理消息'));
      return;
    }
    items.forEach(function (item) {
      var card = msgEl('article', 'msg-item');
      var head = msgEl('div', 'msg-item__head');
      var who = String(item.name || '匿名读者').replace(/^@+/, '');
      head.appendChild(msgEl('span', 'msg-item__avatar', who.charAt(0) || '匿'));
      var meta = msgEl('div', 'msg-item__meta');
      meta.appendChild(msgEl('b', '', who));
      meta.appendChild(msgEl('span', '', '第 ' + item.lessonNo + ' 课 · ' + fmtDateTime(item.createdAt)));
      head.appendChild(meta);
      card.appendChild(head);

      if (item.replyToName) {
        card.appendChild(msgEl('p', 'msg-item__replyto', '回复 ' + String(item.replyToName).replace(/^@+/, '')));
      }
      if (item.content) {
        card.appendChild(msgEl('p', 'msg-item__body', item.content));
      }
      if (item.images && item.images.length) {
        card.appendChild(msgEl('p', 'msg-item__note', '含 ' + item.images.length + ' 张图片，查看原文可见'));
      } else if (item.imagesHidden) {
        card.appendChild(msgEl('p', 'msg-item__note', '还有图片，查看原文可见'));
      }

      var acts = msgEl('div', 'msg-item__acts');
      var mark = msgEl('button', '', '标记已读');
      mark.type = 'button';
      mark.addEventListener('click', function () { markMsgItemRead(item, mark); });
      var open = msgEl('button', 'is-primary', '查看原文');
      open.type = 'button';
      open.addEventListener('click', function () { jumpToChanMsg(item); });
      acts.appendChild(mark);
      acts.appendChild(open);
      card.appendChild(acts);
      list.appendChild(card);
    });
  }

  function openMsgPanel() {
    var creds = chanMsgCreds();
    if (!creds) {
      toast('当前浏览器还没有读书会身份');
      return;
    }
    var panel = $('msgPanel');
    if (!panel) return;
    panel.hidden = false;
    renderMsgPanel(chanMsgItems.length ? false : true);
    api('getChanMessageInbox', creds).then(function (j) {
      var items = (j && j.items) || [];
      chanMsgItems = items;
      setChanMessageBadge(items.length);
      renderMsgPanel(false);
    }).catch(function (e) {
      if (chanMsgItems.length) renderMsgPanel(false);
      else {
        var list = $('msgPanelList');
        if (list) {
          list.innerHTML = '';
          list.appendChild(msgEl('p', 'msg-empty', '消息加载失败，稍后再试'));
        }
      }
    });
  }

  function closeMsgPanel() {
    var panel = $('msgPanel');
    if (panel) panel.hidden = true;
  }

  function markMsgItemRead(item, btn) {
    var creds = chanMsgCreds();
    if (!creds || !item) return;
    if (btn) { btn.disabled = true; btn.textContent = '标记中…'; }
    api('markChanInboxRead', {
      clientId: creds.clientId, clientSecret: creds.clientSecret, messageId: item.id
    }).then(function () {
      chanMsgItems = chanMsgItems.filter(function (x) { return x.id !== item.id; });
      setChanMessageBadge(chanMsgItems.length);
      renderMsgPanel(false);
      toast('已标记已读');
    }).catch(function (e) {
      if (btn) { btn.disabled = false; btn.textContent = '标记已读'; }
      toast('标记失败，请稍后再试');
    });
  }

  /** 只有点「查看原文」才跳去缠论菜单，并定位到对应的第 N 课 / 楼层。 */
  function jumpToChanMsg(item) {
    if (!item) return;
    closeMsgPanel();
    setPane(1, true);
    var frame = $('chanFrame');
    var tries = 0;
    function tryGo() {
      if (!frame) {
        toast('消息页还没加载好，请稍后再试');
        return;
      }
      try {
        var w = frame.contentWindow;
        var box = w && (w.ChanInbox || w.ChanAdminInbox);
        if (box && typeof box.go === 'function') {
          box.go(item);
          return;
        }
      } catch (e) {}
      tries += 1;
      if (tries < 35) window.setTimeout(tryGo, 220);
      else toast('消息页还没加载好，请稍后再试');
    }
    window.setTimeout(tryGo, 260);
  }

  /** 从个人账户页「查看原文」跳回来：sessionStorage 里带着要定位的消息。 */
  function openPendingChanMsg() {
    var raw = '';
    try {
      raw = sessionStorage.getItem('huideng.pendingChanMsg') || '';
      if (raw) sessionStorage.removeItem('huideng.pendingChanMsg');
    } catch (e) {
      return;
    }
    if (!raw) return;
    var item = null;
    try { item = JSON.parse(raw); } catch (e) {}
    if (!item || !item.lessonNo) return;
    jumpToChanMsg(item);
  }

  function startChanMessagePolling() {
    refreshChanMessages();
    if (!chanMsgTimer) chanMsgTimer = window.setInterval(refreshChanMessages, 25000);
    window.addEventListener('message', function (e) {
      if (e && e.data && e.data.type === 'chan-inbox-changed') {
        refreshChanMessages();
      }
    });
  }

  // ---------------------------------------------------------------- 图表
  var Chart = {
    chart: null, candle: null, vol: null,
    macd: null, hist: null, dif: null, dea: null, zero: null,
    ma: {}, ready: false, hover: null, clearing: false
  };

  // 鼠标当前所在的十字线像素位置（数据更新后把横线钉回这里，避免价格轴自动缩放让它漂走）
  var Cross = { on: false, mx: 0, my: 0, re: false, timer: 0 };

  function crosshairReanchor() {
    if (!Cross.on || !Chart.chart || !Chart.candle || !Draw.canvas) return;
    try {
      var r = Draw.canvas.getBoundingClientRect();
      var vx = r.left + Cross.mx;
      var vy = r.top + Cross.my;
      var el = document.elementFromPoint ? document.elementFromPoint(vx, vy) : null;
      var target = el && el.dispatchEvent ? el : Draw.canvas;
      // 用一次真实的 mousemove 让库在鼠标像素处重画十字线，
      // 比 setCrosshairPosition 精确：不会把竖线吸到 K 线上
      Cross.re = true;
      try {
        target.dispatchEvent(new MouseEvent('mousemove', { clientX: vx, clientY: vy, bubbles: true }));
      } finally {
        Cross.re = false;
      }
    } catch (e) {
      Cross.re = false;
    }
  }

  // ---------------------------------------------------------------- 画线
  // 覆盖在 K 线上的 canvas：存 (时间, 价格) 而不是像素，缩放/平移后能跟着走。
  var Draw = {
    canvas: null, ctx: null, lines: [], undo: [],
    active: false, drawing: null, drag: null, raf: 0,
    tool: 'free', measure: null, pending: null, hover: null,
    showTrades: false, trades: [], flash: null, flashTimer: 0,
    hidden: false, autoKs: [], autoSymbol: ''
  };

  // 当前是手机还是电脑：手机上只显示手机上画的线，电脑上只显示电脑上画的线。
  // 手绘笔画存的是画布相对位置，跨屏幕尺寸本来就对不齐，分开存反而更干净。
  var DRAW_DEV = (function () {
    var nav = (typeof navigator !== 'undefined' && navigator) || {};
    var ua = nav.userAgent || '';
    var coarse = false;
    try {
      coarse = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
    } catch (e) {}
    var touch = (nav.maxTouchPoints || 0) > 1;
    // iPadOS 的 UA 伪装成 Mac，靠 pointer:coarse + 多点触控认出来
    return /Android|iPhone|iPad|iPod|Windows Phone|HarmonyOS|Mobile/i.test(ua) || (coarse && touch) ? 'm' : 'd';
  })();

  /** 一条线属于哪个设备；老数据没有 dev，按电脑（手机端一律不显示它们）。 */
  function lineDev(ln) {
    return ln && ln.dev === 'm' ? 'm' : 'd';
  }

  // 手机上挂个 <html class="mob">：横屏全屏后宽度会超过 760px，
  // 只靠媒体查询会退回到桌面样式，这几个手机专属样式按设备走更稳。
  try {
    if (DRAW_DEV === 'm' && document.documentElement && document.documentElement.classList) {
      document.documentElement.classList.add('mob');
    }
  } catch (e) {}

  // 手机端：双指捏合只缩放走势图，别把整页（字号、按钮、工具栏）一起放大。
  // viewport 的 user-scalable=no 和 CSS 的 touch-action 已经挡住大部分浏览器，
  // 但 iOS Safari 这两样都不认，这里再用多指 touchmove / 私有 gesture 事件兜底。
  // 只拦默认行为、不 stopPropagation，图表库自己的 pinch 缩放照常收到事件。
  try {
    var blockDefault = function (e) { e.preventDefault(); };
    document.addEventListener('gesturestart', blockDefault, { passive: false });
    document.addEventListener('gesturechange', blockDefault, { passive: false });
    document.addEventListener('touchmove', function (e) {
      if (e.touches && e.touches.length > 1) e.preventDefault();
    }, { passive: false });
  } catch (e) {}

  // 历史开平仓点统一用黑色
  var TRADE_COLOR = '#1A1A1A';

  function drawPoint(e) {
    if (!Chart.chart || !Chart.candle || !Draw.canvas) return null;
    var r = Draw.canvas.getBoundingClientRect();
    var x = e.clientX - r.left;
    var y = e.clientY - r.top;
    var ts = Chart.chart.timeScale();
    var t = ts.coordinateToTime(x);
    var l = ts.coordinateToLogical ? ts.coordinateToLogical(x) : null;
    var x0 = t != null ? ts.timeToCoordinate(t) : null;
    var dx = x0 != null ? x - x0 : 0;
    var p = Chart.candle.coordinateToPrice(y);
    if (t == null || p == null || !Number.isFinite(p)) return null;
    // 自由画必须保存「柱时间 + 柱心到鼠标的小数像素偏移 dx」。
    // 只存时间/逻辑下标会被吸附到 K 线柱子上，重绘后立刻变成锯齿。
    return {
      x: x, y: y, t: t, p: p, l: l, dx: dx,
      u: r.width ? x / r.width : 0,
      v: r.height ? y / r.height : 0
    };
  }

  /** 绘图区宽度（不含右侧价格轴）：画线层铺满整个 pane，坐标得按绘图区算。 */
  function plotWidth() {
    var w = 0;
    try { w = Chart.chart && Chart.chart.paneSize ? Chart.chart.paneSize().width : 0; } catch (e) {}
    if (!w) {
      w = Draw.canvas ? Draw.canvas.clientWidth : 0;
      try {
        var ps = Chart.chart.priceScale('right');
        if (ps && ps.width) w -= ps.width() || 0;
      } catch (e) {}
    }
    return w;
  }

  /**
   * 逻辑下标 → 画线层上的像素 x。
   * 用图表库自己的刻度标定两根可见 K 线再线性外推：视野外的点也能算出真实 x
   * （库的 logicalToCoordinate 会把左侧越界坐标夹成 0），而且和蜡烛严丝合缝。
   * 以前直接拿「整块画布宽度」乘以逻辑比例，右侧价格轴那 78px 没扣掉，
   * 越靠右的端点偏得越多（桌面端最右能差 70-80px，正好一根 K 线的位置就错了）。
   */
  function logicalToX(ts, idx, w) {
    var bars = state.bars || [];
    var r = null;
    try { r = ts.getVisibleLogicalRange ? ts.getVisibleLogicalRange() : null; } catch (e) {}
    if (r && bars.length && Number.isFinite(r.from) && Number.isFinite(r.to) && r.to > r.from) {
      var i0 = Math.max(0, Math.ceil(r.from));
      var i1 = Math.min(bars.length - 1, Math.floor(r.to));
      if (i1 > i0) {
        var x0 = null;
        var x1 = null;
        try {
          x0 = ts.timeToCoordinate(bars[i0].time);
          x1 = ts.timeToCoordinate(bars[i1].time);
        } catch (e) {}
        if (x0 != null && x1 != null) {
          return x0 + (idx - i0) * ((x1 - x0) / (i1 - i0));
        }
      }
      if (w) return (idx - r.from) / (r.to - r.from) * w;
    }
    try { return ts.logicalToCoordinate(idx); } catch (e) { return null; }
  }

  /** 直线端点存的是 (时间, 价格) 图表坐标，平移/缩放/换周期时跟着走。 */
  function lineCoord(pt) {
    if (!pt || !Chart.chart || !Chart.candle || !state.bars.length) return null;
    var ts = Chart.chart.timeScale();
    var step = (TF_MS[state.iv] || 60000) / 1000;
    var idx = logicalAtTime(state.bars, step, pt.t);
    var x = logicalToX(ts, idx, plotWidth());
    var y = Chart.candle.priceToCoordinate(pt.p);
    if (x == null || y == null) return null;
    return { x: x, y: y };
  }

  /** 测距只关心价位：右侧空白区没有时间也能量。 */
  function drawMeasurePoint(e) {
    if (!Chart.chart || !Chart.candle || !Draw.canvas) return null;
    var r = Draw.canvas.getBoundingClientRect();
    var x = e.clientX - r.left;
    var y = e.clientY - r.top;
    var p = Chart.candle.coordinateToPrice(y);
    if (p == null || !Number.isFinite(p)) return null;
    return {
      x: x, y: y, p: p,
      t: Chart.chart.timeScale().coordinateToTime(x),
      u: r.width ? x / r.width : 0,
      v: r.height ? y / r.height : 0
    };
  }

  // 画线持久化：本地 + 登录后同步到云端（换设备/换浏览器还在）
  var LS_DRAW = 'huideng.trade.draw';
  var DRAW_KEEP = 60;
  var DRAW_BUDGET = 3000;
  var drawCloudTimer = 0;

  function serializeDrawings() {
    var out = [];
    // 手机、电脑各算各的额度，互不挤占
    var budget = { m: DRAW_BUDGET, d: DRAW_BUDGET };
    Draw.lines.forEach(function (ln) {
      if (!ln || !ln.points || ln.points.length < 2) return;
      var dev = lineDev(ln);
      var pts = [];
      if (ln.infinite) {
        ln.points.slice(0, 2).forEach(function (p) {
          if (!isFinite(p.t) || !isFinite(p.p)) return;
          var o = { t: p.t, p: p.p };
          if (p.note) o.note = String(p.note).slice(0, 80);
          pts.push(o);
        });
      } else {
        var stride = Math.max(1, Math.ceil(ln.points.length / Math.max(1, budget[dev])));
        ln.points.forEach(function (p, i) {
          if (i % stride === 0) {
            if (isFinite(p.t) && isFinite(p.p) && isFinite(p.dx)) {
              pts.push({ t: p.t, p: p.p, dx: p.dx });
            } else if (isFinite(p.l) && isFinite(p.p)) {
              pts.push({ l: p.l, p: p.p });
            } else if (isFinite(p.t) && isFinite(p.p)) {
              pts.push({ t: p.t, p: p.p });
            } else {
              pts.push({ u: p.u, v: p.v });
            }
          }
        });
        budget[dev] -= pts.length;
      }
      if (pts.length < 2) return;
      out.push({
        infinite: !!ln.infinite,
        points: pts,
        color: ln.color || '',
        locked: !!ln.locked,
        tfs: ln.tfs && ln.tfs.length ? ln.tfs : null,
        dev: dev
      });
    });
    // 每台设备各留最近 DRAW_KEEP 条：手机画线不会把电脑上的挤掉
    var kept = [];
    ['d', 'm'].forEach(function (dev) {
      var mine = out.filter(function (o) { return o.dev === dev; });
      if (mine.length > DRAW_KEEP) mine = mine.slice(mine.length - DRAW_KEEP);
      kept = kept.concat(mine);
    });
    return kept;
  }

  function parseDrawings(arr) {
    if (!arr || !arr.length) return [];
    var out = [];
    arr.forEach(function (o) {
      if (!o || !o.points || o.points.length < 2) return;
      var ln = {
        infinite: !!o.infinite,
        points: [],
        color: o.color || '',
        locked: !!o.locked,
        tfs: o.tfs || null,
        dev: o.dev === 'm' ? 'm' : 'd'
      };
      o.points.forEach(function (p) {
        if (!p) return;
        if (ln.infinite) {
          if (!isFinite(p.t) || !isFinite(p.p)) return;
          var pt = { t: +p.t, p: +p.p };
          if (p.note) pt.note = String(p.note).slice(0, 80);
          ln.points.push(pt);
        } else if (isFinite(p.t) && isFinite(p.p) && isFinite(p.dx)) {
          ln.points.push({ t: +p.t, p: +p.p, dx: +p.dx });
        } else if (isFinite(p.l) && isFinite(p.p)) {
          ln.points.push({ l: +p.l, p: +p.p });
        } else if (isFinite(p.t) && isFinite(p.p)) {
          ln.points.push({ t: +p.t, p: +p.p });
        } else if (isFinite(p.u) && isFinite(p.v)) {
          ln.points.push({ u: +p.u, v: +p.v });
        }
      });
      if (ln.points.length >= 2) out.push(ln);
    });
    return out;
  }

  function saveDrawings() {
    var arr = [];
    try {
      arr = serializeDrawings();
      writeLS(LS_DRAW, JSON.stringify(arr));
    } catch (e) {}
    cloudDrawPush(false);
  }

  function loadDrawings() {
    var raw = readLS(LS_DRAW);
    if (!raw) return [];
    var arr = null;
    try { arr = JSON.parse(raw); } catch (e) { return []; }
    return parseDrawings(arr);
  }

  /** 登录后拉云端画线；云端为空而本地有，就把本地上传上去。 */
  function cloudDrawPull() {
    if (Account.mode !== 'cloud' || !Account.token) return;
    api('tradeDrawGet', {}).then(function (j) {
      var arr = j && j.drawings;
      if (Array.isArray(arr) && arr.length) {
        Draw.lines = parseDrawings(arr);
        try { writeLS(LS_DRAW, JSON.stringify(serializeDrawings())); } catch (e) {}
        if (Chart.ready) drawRedraw();
      } else if (Draw.lines.length) {
        cloudDrawPush(true);
      }
    }).catch(function () {});
  }

  /** 画线改动后合并成一次上传，避免每拖一下就发请求。 */
  function cloudDrawPush(now) {
    if (Account.mode !== 'cloud' || !Account.token) return;
    if (drawCloudTimer) {
      clearTimeout(drawCloudTimer);
      drawCloudTimer = 0;
    }
    var run = function () {
      drawCloudTimer = 0;
      try {
        api('tradeDrawSet', { drawings: serializeDrawings() }).catch(function () {});
      } catch (e) {}
    };
    if (now) run();
    else drawCloudTimer = setTimeout(run, 1500);
  }

  /** 关页面 / 退出登录时立即把画线推到云端（keepalive，减少被中断）。 */
  function cloudDrawFlush() {
    if (Account.mode !== 'cloud' || !Account.token) return;
    if (drawCloudTimer) {
      clearTimeout(drawCloudTimer);
      drawCloudTimer = 0;
    }
    try {
      var body = JSON.stringify({ action: 'tradeDrawSet', token: Account.token, drawings: serializeDrawings() });
      fetch(cfg.api, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + cfg.key,
          'x-device-id': 'web'
        },
        body: body,
        keepalive: true
      }).catch(function () {});
    } catch (e) {}
  }

  function strokePath(ctx, pts, color) {
    if (!pts || pts.length < 2) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = chartTheme().halo;
    ctx.lineWidth = 4;
    ctx.beginPath();
    pts.forEach(function (pt, i) {
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.stroke();
    ctx.strokeStyle = chartInk(color || '#1E5AA8');
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    pts.forEach(function (pt, i) {
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.stroke();
    ctx.restore();
  }

  function drawDot(ctx, x, y, color, r, ring) {    if (ring) {
      ctx.beginPath();
      ctx.arc(x, y, r + 5, 0, Math.PI * 2);
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.beginPath();
    ctx.arc(x, y, r + 1.6, 0, Math.PI * 2);
    ctx.fillStyle = chartTheme().dotRing;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = chartInk(color);
    ctx.fill();
  }

  // 测距：两点之间的涨跌幅（按两点的价格算，和画线一样存画布相对位置）
  var DRAW_UP = '#7E1319';
  var DRAW_DOWN = '#305C38';

  function measurePct(p1, p2) {
    return p1 ? (p2 - p1) / p1 * 100 : 0;
  }

  /** 两点直线延长到画布四边（返回 [x1,y1,x2,y2]）。 */
  function extendLine(x1, y1, x2, y2, w, h) {
    var dx = x2 - x1;
    var dy = y2 - y1;
    if (!dx && !dy) return null;
    var tMin = -1e9;
    var tMax = 1e9;
    function clip(p, d, lo, hi) {
      if (Math.abs(d) < 1e-9) return;
      var a = (lo - p) / d;
      var b = (hi - p) / d;
      if (a > b) { var t = a; a = b; b = t; }
      if (a > tMin) tMin = a;
      if (b < tMax) tMax = b;
    }
    clip(x1, dx, 0, w);
    clip(y1, dy, 0, h);
    if (tMin > tMax) return null;
    return [x1 + dx * tMin, y1 + dy * tMin, x1 + dx * tMax, y1 + dy * tMax];
  }

  // 自动直线：不同标的各有一套固定交叉点 / 月份数 / 斜率倍率。
  // x 是月份数，0 表示交叉点所在月份。
  var AUTO_LINE_COLORS = ['#8E5A9E', '#B08A2E', '#1E5AA8', '#7E1319', '#305C38'];
  var AUTO_LINE_MAX = 20;
  var AUTO_CONFIGS = {
    BTCUSDT: {
      y0: 1242,
      scale: 1500,
      x1: 91,
      x2: 129,
      epochY: 2013,
      epochM: 10,
      origin: '2013-11',
      date1: '2021-06',
      date2: '2024-08',
      lsKey: 'huideng.trade.autoline',
      buttonTitle: '自动直线（仅 BTC）：输入斜率 k，直线经过 2013-11 的 1242（当月K线最高点），按 y=1242+1500×k×x 计算',
      placeholder: '输入斜率 k，例如 11/32'
    },
    SH000001: {
      y0: 1429,
      scale: 30,
      x1: 253,
      x2: 277,
      epochY: 1992,
      epochM: 4,
      origin: '1992-05',
      date1: '2013-06',
      date2: '2015-06',
      lsKey: 'huideng.trade.autoline.sh',
      buttonTitle: '自动直线（仅上证指数）：输入斜率 k，直线经过 1992-05 的 1429（当月K线最高点），按 y=1429+30×k×x 计算',
      placeholder: '输入斜率 k，例如 6/64'
    }
  };

  function autoCfg() {
    return AUTO_CONFIGS[state.symbol] || null;
  }

  function autoLineValue(x, k) {
    var c = autoCfg();
    return c ? c.y0 + c.scale * k * x : NaN;
  }

  /** x（月数，0=交叉点月份）→ 该月月初的 UTC 时间戳（秒）。 */
  function autoMonthTime(x) {
    var c = autoCfg();
    if (!c) return null;
    return Math.floor(Date.UTC(c.epochY, c.epochM + x, 1) / 1000);
  }

  /** 解析斜率：支持 11/32、-0.5、k=0.25 这几种写法。 */
  function parseSlope(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(/\s+/g, '');
    s = s.replace(/^[kK]=/, '');
    if (!s) return NaN;
    var parts = s.split('/');
    if (parts.length > 1) {
      if (parts.length !== 2) return NaN;
      var a = parseFloat(parts[0]);
      var b = parseFloat(parts[1]);
      if (!isFinite(a) || !isFinite(b) || b === 0) return NaN;
      return a / b;
    }
    var n = parseFloat(s);
    return isFinite(n) ? n : NaN;
  }

  function fmtSlope(k) {
    var s = Number(k).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return s === '-0' ? '0' : s;
  }

  /** 保留用户输入的分数写法（去掉 k= 和空格），右键菜单直接显示它。 */
  function normalizeSlopeRaw(raw) {
    var s = String(raw == null ? '' : raw).trim().replace(/^[kK]\s*=\s*/, '');
    return s.replace(/\s+/g, '');
  }

  /** 旧数据只存了小数：尽量还原成最简分数（分母 ≤128），找不到就保留小数。 */
  function fractionOf(k) {
    if (!isFinite(k)) return fmtSlope(k);
    if (Math.abs(k - Math.round(k)) < 1e-9) return String(Math.round(k));
    var sign = k < 0 ? '-' : '';
    var a = Math.abs(k);
    for (var d = 2; d <= 128; d += 1) {
      var n = Math.round(a * d);
      if (n < 1) continue;
      if (Math.abs(a - n / d) < 1e-9) return sign + n + '/' + d;
    }
    return fmtSlope(k);
  }

  /** 自动直线存 {k, raw}：k 用来算，raw 保留用户输入的分数写法。 */
  function autoSlopeOf(e) {
    return e && typeof e === 'object' ? +e.k : +e;
  }

  function autoRawOf(e) {
    var k = autoSlopeOf(e);
    return e && typeof e === 'object' && e.raw ? String(e.raw) : fractionOf(k);
  }

  function autoIndexOfK(k) {
    for (var i = 0; i < Draw.autoKs.length; i += 1) {
      if (Math.abs(autoSlopeOf(Draw.autoKs[i]) - k) < 1e-12) return i;
    }
    return -1;
  }

  function loadAutoKsForKey(key) {
    var raw = readLS(key);
    if (!raw) return [];
    var list = [];
    try {
      var o = JSON.parse(raw);
      if (Array.isArray(o)) list = o;
      else if (o && Array.isArray(o.ks)) list = o.ks;
      else if (o && typeof o === 'object') list = [o];
      else list = [o];
    } catch (e) {
      list = [parseFloat(raw)];
    }
    var out = [];
    list.forEach(function (v) {
      var k = autoSlopeOf(v);
      if (!isFinite(k) || out.length >= AUTO_LINE_MAX) return;
      for (var i = 0; i < out.length; i += 1) {
        if (Math.abs(out[i].k - k) < 1e-12) return;
      }
      out.push({ k: k, raw: autoRawOf(v) });
    });
    return out;
  }

  function loadAutoKs() {
    var c = autoCfg();
    return c ? loadAutoKsForKey(c.lsKey) : [];
  }

  function saveAutoKs(ks) {
    var c = autoCfg();
    if (!c) return;
    if (!ks || !ks.length) {
      dropLS(c.lsKey);
      return;
    }
    var out = ks.slice(0, AUTO_LINE_MAX).map(function (e) {
      return { k: autoSlopeOf(e), raw: autoRawOf(e) };
    });
    try { writeLS(c.lsKey, JSON.stringify({ ks: out })); } catch (e) {}
  }

  /** 月份数 → 图表逻辑下标（月线上一格就是一个月）。 */
  function autoLogicalAtMonth(month) {
    if (!state.bars.length) return null;
    var t = autoMonthTime(month);
    if (t == null) return null;
    var step = (TF_MS[state.iv] || 60000) / 1000;
    return logicalAtTime(state.bars, step, t);
  }

  /**
   * 公共交叉点的逻辑下标。用后面两个已知月份反推，
   * 而不是拿交叉点月份去按 30 天一个月外推，避免月长不等造成的偏移。
   */
  function autoOriginLogical() {
    var c = autoCfg();
    if (!c) return null;
    var l1 = autoLogicalAtMonth(c.x1);
    var l2 = autoLogicalAtMonth(c.x2);
    if (l1 == null || l2 == null) return null;
    return l1 + (l2 - l1) * (0 - c.x1) / (c.x2 - c.x1);
  }

  function autoLinePixelLogical(l, p) {
    if (l == null || !Chart.chart || !Chart.candle) return null;
    var x = logicalToX(Chart.chart.timeScale(), l, plotWidth());
    var y = Chart.candle.priceToCoordinate(p);
    if (x == null || y == null || !isFinite(x) || !isFinite(y)) return null;
    return { x: x, y: y };
  }

  /** 月份数 + 价格 → 画线层像素（按固定日期换算，不随周期跳）。 */
  function autoLinePixel(month, p) {
    return autoLinePixelLogical(autoLogicalAtMonth(month), p);
  }

  /** 自动直线只属于 BTC / 上证指数：其它标的（股票、板块、山寨币）一律不画、不响应。 */
  function autoLineAllowed() {
    return !!autoCfg();
  }

  /** 自动直线是按「月」定位的长期线：只在日线及以上周期显示，分钟/小时图上不画也不参与价格轴。 */
  function autoLinePeriodOk() {
    return (TF_MS[state.iv] || 0) >= 86400000;
  }

  /**
   * 把自动直线在当前可视区间里的价格并进价格轴，否则放大走势后
   * 价格轴只按可见 K 线缩放，直线跑到画面外就看不见了。
   */
  function autoScaleInfo() {
    var c = autoCfg();
    if (!c || !Draw.autoKs.length || !Chart.chart || !state.bars.length) return null;
    if (!autoLinePeriodOk()) return null;
    var lr = null;
    try { lr = Chart.chart.timeScale().getVisibleLogicalRange(); } catch (e) {}
    if (!lr || !isFinite(lr.from) || !isFinite(lr.to)) return null;
    var i0 = Math.max(0, Math.ceil(lr.from));
    var i1 = Math.min(state.bars.length - 1, Math.floor(lr.to));
    if (i1 < i0) return null;
    function monthsAt(t) {
      var d = new Date(t * 1000);
      return (d.getFullYear() - c.epochY) * 12 + (d.getMonth() - c.epochM) + (d.getDate() - 1) / 30;
    }
    var xs = [monthsAt(state.bars[i0].time), monthsAt(state.bars[i1].time)];
    var min = Infinity;
    var max = -Infinity;
    Draw.autoKs.forEach(function (entry) {
      var k = autoSlopeOf(entry);
      if (!isFinite(k)) return;
      xs.forEach(function (x) {
        var v = c.y0 + c.scale * k * x;
        if (!isFinite(v)) return;
        if (v < min) min = v;
        if (v > max) max = v;
      });
    });
    if (!isFinite(min) || !isFinite(max)) return null;
    return { minValue: min, maxValue: max };
  }

  /** 让价格轴重新算一次（加了 / 删了自动直线之后调用）。 */
  function refreshAutoScale() {
    try {
      var ts = Chart.chart && Chart.chart.timeScale();
      if (!ts) return;
      var r = ts.getVisibleLogicalRange();
      if (r && ts.setVisibleLogicalRange) ts.setVisibleLogicalRange(r);
    } catch (e) {}
  }

  /** 右键命中自动直线：只在射线上、离鼠标 9px 内算命中。 */
  function autoLineAtPoint(clientX, clientY) {
    var c = autoCfg();
    if (!c || !autoLinePeriodOk() || Draw.hidden || !Draw.autoKs.length || !Draw.canvas) return null;
    var origin = autoLinePixelLogical(autoOriginLogical(), c.y0);
    if (!origin) return null;
    var r = Draw.canvas.getBoundingClientRect();
    var px = clientX - r.left;
    var py = clientY - r.top;
    var best = null;
    var bestD = 9;
    Draw.autoKs.forEach(function (entry, idx) {
      var k = autoSlopeOf(entry);
      var b = autoLinePixel(c.x2, autoLineValue(c.x2, k));
      if (!b) return;
      var dx = b.x - origin.x;
      var dy = b.y - origin.y;
      var len2 = dx * dx + dy * dy;
      if (!len2) return;
      var t = ((px - origin.x) * dx + (py - origin.y) * dy) / len2;
      if (t < 0) return; // 只命中交叉点右边的射线
      var cx = origin.x + dx * t;
      var cy = origin.y + dy * t;
      var d = Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
      if (d < bestD) {
        bestD = d;
        best = { idx: idx, k: k, raw: autoRawOf(entry) };
      }
    });
    return best;
  }

  /** 所有自动直线都从各自标的的交叉点向右发射。 */
  function drawAutoLines(w, h) {
    var c = autoCfg();
    if (!c || !autoLineAllowed() || !autoLinePeriodOk() || !Draw.autoKs.length) return;
    var l0 = autoOriginLogical();
    var origin = autoLinePixelLogical(l0, c.y0);
    Draw.autoKs.forEach(function (entry, i) {
      var k = autoSlopeOf(entry);
      if (!isFinite(k) || !origin) return;
      var b = autoLinePixel(c.x2, autoLineValue(c.x2, k));
      if (!b) return;
      var dx = b.x - origin.x;
      var dy = b.y - origin.y;
      var len = Math.sqrt(dx * dx + dy * dy);
      if (!len) return;
      // 从交叉点出发，经过后面的参考点，一直射到画布外
      var far = (w + h) * 4 / len;
      drawAutoRay(origin, { x: origin.x + dx * far, y: origin.y + dy * far }, chartInk(AUTO_LINE_COLORS[i % AUTO_LINE_COLORS.length]));
    });
    // 交叉点落在画布里时画一个标记，方便确认所有线都从这里出发
    if (origin && origin.x >= -24 && origin.x <= w + 24 && origin.y >= -24 && origin.y <= h + 24) {
      drawDot(Draw.ctx, origin.x, origin.y, chartTheme().ink, 3.4, true);
      Draw.ctx.save();
      Draw.ctx.font = '600 10px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
      Draw.ctx.fillStyle = chartTheme().ink;
      Draw.ctx.textBaseline = 'bottom';
      Draw.ctx.fillText('交叉点 ' + c.origin + ' · ' + c.y0, origin.x + 8, origin.y - 4);
      Draw.ctx.restore();
    }
  }

  /** 自动直线用射线画，保证所有线从同一个交叉点出发。 */
  function drawAutoRay(a, b, color) {
    if (!Draw.ctx || !a || !b) return;
    var ctx = Draw.ctx;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = chartTheme().halo;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.strokeStyle = chartInk(color || '#8E5A9E');
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.stroke();
    ctx.restore();
  }

  /** 「直线」工具画的是无限直线，两个端点可拖动调整；命中返回 {line, idx}。 */
  function lineHandleAt(x, y) {
    if (!Draw.canvas) return null;
    for (var i = Draw.lines.length - 1; i >= 0; i--) {
      var ln = Draw.lines[i];
      if (!ln.infinite || ln.locked || !lineShown(ln)) continue;
      for (var j = 0; j < ln.points.length && j < 2; j++) {
        var c = lineCoord(ln.points[j]);
        if (!c) continue;
        var dx = x - c.x;
        var dy = y - c.y;
        if (dx * dx + dy * dy <= 144) return { line: ln, idx: j };
      }
    }
    return null;
  }

  var LINE_COLORS = ['#1E5AA8', '#7E1319', '#305C38', '#B08A2E', '#8E5A9E', '#1A1A1A'];

  /** 直线在当前周期是否可见（tfs 为空表示所有周期都显示）；设备不对的一律不显示。 */
  function lineShown(ln) {
    if (Draw.hidden) return false;
    if (lineDev(ln) !== DRAW_DEV) return false;
    return !ln.tfs || !ln.tfs.length || ln.tfs.indexOf(state.iv) >= 0;
  }

  var LineDlg = { mode: '', line: null, idx: 0, sel: {} };

  function renderLineTfs() {
    var box = $('lineDlgTfs');
    if (!box) return;
    box.innerHTML = '';
    TF.forEach(function (iv) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'line-dlg__tf' + (LineDlg.sel[iv] ? ' is-on' : '');
      b.textContent = TF_LABEL[iv] || iv;
      b.setAttribute('data-tf', iv);
      b.onclick = function () {
        if (LineDlg.sel[iv]) delete LineDlg.sel[iv];
        else LineDlg.sel[iv] = 1;
        renderLineTfs();
      };
      box.appendChild(b);
    });
  }

  /** 直线的弹窗：mode='price' 输入价位；mode='tfs' 选可见周期。 */
  function openLineDlg(mode, line, idx) {
    var dlg = $('lineDlg');
    if (!dlg || !line) return;
    var pt = line.points[idx == null ? 0 : idx];
    if (!pt) return;
    LineDlg.mode = mode;
    LineDlg.line = line;
    LineDlg.idx = idx == null ? 0 : idx;
    var title = $('lineDlgTitle');
    var hint = $('lineDlgHint');
    var field = $('lineDlgField');
    var noteWrap = $('lineDlgNoteWrap');
    var noteInput = $('lineDlgNote');
    var tfs = $('lineDlgTfs');
    var quick = $('lineDlgQuick');
    if (mode === 'price') {
      if (title) title.textContent = '输入价位';
      if (hint) hint.textContent = '给直线第 ' + (LineDlg.idx + 1) + ' 个定点设置价位。设置后它会固定在这个价格上，平移、缩放都跟着走势走。';
      if (field) field.hidden = false;
      if (noteWrap) noteWrap.hidden = false;
      if (tfs) tfs.hidden = true;
      if (quick) quick.hidden = true;
      var input = $('lineDlgInput');
      if (input) input.value = fmtAxis(pt.p);
      if (noteInput) noteInput.value = pt.note || '';
    } else {
      if (title) title.textContent = '可见周期';
      if (hint) hint.textContent = '勾选的周期会显示这条直线，取消勾选的周期上不显示。';
      if (field) field.hidden = true;
      if (noteWrap) noteWrap.hidden = true;
      if (tfs) tfs.hidden = false;
      if (quick) quick.hidden = false;
      LineDlg.sel = {};
      // 默认只勾选「画线所在的周期」，其他周期浅色，可再勾选
      var vis = line.tfs && line.tfs.length ? line.tfs : [state.iv];
      vis.forEach(function (k) { LineDlg.sel[k] = 1; });
      renderLineTfs();
    }
    dlg.hidden = false;
    if (mode === 'price') {
      var inp = $('lineDlgInput');
      setTimeout(function () { try { inp.focus(); inp.select(); } catch (e) {} }, 30);
    }
  }

  function closeLineDlg() {
    var dlg = $('lineDlg');
    if (dlg) dlg.hidden = true;
    LineDlg.mode = '';
    LineDlg.line = null;
  }

  function confirmLineDlg() {
    var line = LineDlg.line;
    if (!line) { closeLineDlg(); return; }
    if (LineDlg.mode === 'price') {
      var pt = line.points[LineDlg.idx];
      if (!pt) { closeLineDlg(); return; }
      var input = $('lineDlgInput');
      var raw = input ? input.value : '';
      var price = parseFloat(String(raw).replace(/,/g, ''));
      if (!isFinite(price) || price <= 0) { toast('价格格式不对'); return; }
      pt.p = price;
      var noteEl = $('lineDlgNote');
      pt.note = noteEl && noteEl.value ? String(noteEl.value).trim().slice(0, 80) : '';
      saveDrawings();
      closeLineDlg();
      drawRedraw();
      toast('已把点 ' + (LineDlg.idx + 1) + ' 设到 ' + fmtAxis(price));
      return;
    }
    var sel = Object.keys(LineDlg.sel);
    line.tfs = sel.length >= TF.length ? null : sel;
    saveDrawings();
    closeLineDlg();
    drawRedraw();
    toast(sel.length ? '这条直线只在 ' + sel.length + ' 个周期显示' : '这条直线已全部隐藏');
  }

  // 自动直线弹窗：只保留输入框 + 取消 / 添加两个按钮
  function openAutoLineDlg() {
    var c = autoCfg();
    if (!c) return;
    var dlg = $('autoLineDlg');
    if (!dlg) return;
    var input = $('autoLineInput');
    if (input) {
      input.value = '';
      input.placeholder = c.placeholder;
    }
    var err = $('autoLineErr');
    if (err) err.textContent = '';
    dlg.hidden = false;
    if (input) {
      setTimeout(function () {
        try { input.focus(); input.select(); } catch (e) {}
      }, 30);
    }
  }

  function closeAutoLineDlg() {
    var dlg = $('autoLineDlg');
    if (dlg) dlg.hidden = true;
  }

  function confirmAutoLine() {
    var input = $('autoLineInput');
    var rawInput = input ? input.value : '';
    var k = parseSlope(rawInput);
    var raw = normalizeSlopeRaw(rawInput) || fmtSlope(k);
    var err = $('autoLineErr');
    if (!isFinite(k)) {
      if (err) err.textContent = '斜率格式不对，请输入数字或分数，例如 11/32。';
      return;
    }
    if (autoIndexOfK(k) >= 0) {
      if (err) err.textContent = '这条斜率已经画过了，删掉旧的再加。';
      return;
    }
    if (Draw.autoKs.length >= AUTO_LINE_MAX) {
      if (err) err.textContent = '最多同时保留 ' + AUTO_LINE_MAX + ' 条自动直线，请先删几条。';
      return;
    }
    if (err) err.textContent = '';
    // 画线藏着的时候先显示出来，避免输入完看不到线
    if (Draw.hidden) setDrawHidden(false, true);
    Draw.autoKs.push({ k: k, raw: raw });
    saveAutoKs(Draw.autoKs);
    closeAutoLineDlg();
    refreshAutoScale();
    if (Chart.ready) drawRedraw();
    toast('已添加自动直线：k=' + raw);
  }

  /** 命中直线本体（右键菜单用），锁定的也算。 */
  function lineAtPoint(clientX, clientY) {
    if (!Draw.canvas) return null;
    var r = Draw.canvas.getBoundingClientRect();
    var x = clientX - r.left;
    var y = clientY - r.top;
    for (var i = Draw.lines.length - 1; i >= 0; i--) {
      var ln = Draw.lines[i];
      if (!ln.infinite || !ln.points.length || !lineShown(ln)) continue;
      var ca = lineCoord(ln.points[0]);
      var cb = lineCoord(ln.points[1] || ln.points[0]);
      if (!ca || !cb) continue;
      var dx = cb.x - ca.x;
      var dy = cb.y - ca.y;
      var len = Math.sqrt(dx * dx + dy * dy);
      if (!len) continue;
      var d = Math.abs(dy * x - dx * y + cb.x * ca.y - cb.y * ca.x) / len;
      if (d <= 8) return ln;
    }
    return null;
  }

  /** 自动直线的右键菜单：删除这一条。 */
  function openAutoLineCtx(x, y, hit) {
    if (!hit) return;
    closeMenus();
    var menu = $('lineMenu');
    if (!menu) return;
    menu.innerHTML = '';
    var raw = hit.raw || fmtSlope(hit.k);
    ctxLabel(menu, '自动直线 k = ' + raw);
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'is-danger';
    del.textContent = '删除自动直线';
    del.onclick = function () {
      var pos = hit.idx;
      if (pos == null || pos < 0 || pos >= Draw.autoKs.length ||
          Math.abs(autoSlopeOf(Draw.autoKs[pos]) - hit.k) >= 1e-12) {
        pos = autoIndexOfK(hit.k);
      }
      if (pos >= 0) Draw.autoKs.splice(pos, 1);
      saveAutoKs(Draw.autoKs);
      closeMenus();
      refreshAutoScale();
      drawRedraw();
      toast('已删除自动直线 k=' + raw);
    };
    menu.appendChild(del);
    menu.hidden = false;
    placeCtx(menu, x, y);
  }

  /** 直线的右键菜单：删除 / 锁定 / 输入价位 / 可见周期 / 颜色。 */
  function openLineCtx(x, y, line, idx) {
    if (!line) return;
    closeMenus();
    var menu = $('lineMenu');
    if (!menu) return;
    menu.innerHTML = '';
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'is-danger';
    del.textContent = '删除直线';
    del.onclick = function () {
      Draw.lines = Draw.lines.filter(function (ln) { return ln !== line; });
      Draw.undo = Draw.undo.filter(function (a) { return !(a.type === 'add' && a.line === line); });
      saveDrawings();
      closeMenus();
      drawRedraw();
      toast('已删除直线');
    };
    menu.appendChild(del);
    var lock = document.createElement('button');
    lock.type = 'button';
    lock.textContent = line.locked ? '解锁直线' : '锁定直线';
    lock.onclick = function () {
      line.locked = !line.locked;
      saveDrawings();
      closeMenus();
      drawRedraw();
      toast(line.locked ? '直线已锁定，不能拖动' : '直线已解锁');
    };
    menu.appendChild(lock);
    // 输入价位：默认取离右键位置最近的那个端点
    var targetIdx = idx;
    if (targetIdx == null && Draw.canvas) {
      var cr = Draw.canvas.getBoundingClientRect();
      var best = 0;
      var bestD = Infinity;
      line.points.forEach(function (pt, i) {
        var c = lineCoord(pt);
        if (!c) return;
        var dx = c.x + cr.left - x;
        var dy = c.y + cr.top - y;
        var d = dx * dx + dy * dy;
        if (d < bestD) { bestD = d; best = i; }
      });
      targetIdx = best;
    }
    var priceBtn = document.createElement('button');
    priceBtn.type = 'button';
    priceBtn.textContent = '输入价位';
    priceBtn.onclick = function () {
      closeMenus();
      promptLinePrice(line, targetIdx);
    };
    menu.appendChild(priceBtn);
    var tfBtn = document.createElement('button');
    tfBtn.type = 'button';
    tfBtn.textContent = '可见周期' + (line.tfs && line.tfs.length ? '（' + line.tfs.length + '）' : '');
    tfBtn.onclick = function () {
      closeMenus();
      openLineDlg('tfs', line, targetIdx);
    };
    menu.appendChild(tfBtn);
    ctxSep(menu);
    ctxLabel(menu, '颜色');
    var row = document.createElement('div');
    row.className = 'line-ctx__colors';
    var cur = normColor(line.color || '') || LINE_COLORS[0];
    LINE_COLORS.forEach(function (c) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'line-ctx__swatch' + (c === cur ? ' is-on' : '');
      b.style.background = c;
      b.title = c;
      b.onclick = function () {
        line.color = c;
        saveDrawings();
        closeMenus();
        drawRedraw();
      };
      row.appendChild(b);
    });
    menu.appendChild(row);
    menu.hidden = false;
    placeCtx(menu, x, y);
  }

  /** 端点上的价格标签。 */
  function drawPriceLabel(ctx, x, y, text, color) {
    var cw = Draw.canvas.clientWidth || 0;
    var t = chartTheme();
    color = chartInk(color);
    ctx.save();
    ctx.font = '600 11px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
    var tw = ctx.measureText(text).width;
    var bx = Math.min(x + 9, cw - tw - 18);
    var by = Math.max(2, y - 22);
    ctx.fillStyle = t.labelBg;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + 12, 18, 5);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(bx, by, tw + 12, 18);
      ctx.strokeRect(bx, by, tw + 12, 18);
    }
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 6, by + 9.5);
    ctx.restore();
  }

  /** 测距时的十字虚线，方便对齐位置。 */
  function drawCrosshair(x, y, w, h) {
    var ctx = Draw.ctx;
    ctx.save();
    ctx.setLineDash([4, 5]);
    ctx.strokeStyle = chartTheme().crossDraw;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, h);
    ctx.stroke();
    ctx.restore();
  }

  /** 测距端点上的价位小牌。 */
  function drawMeasureTag(x, y, text, color, above) {
    var ctx = Draw.ctx;
    if (!ctx) return;
    var t = chartTheme();
    color = chartInk(color);
    var cw = Draw.canvas.clientWidth || 0;
    var ch = Draw.canvas.clientHeight || 0;
    ctx.save();
    ctx.font = '600 11px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
    var tw = ctx.measureText(text).width;
    var bw = tw + 12;
    var bh = 18;
    var bx = Math.max(3, Math.min(x - bw / 2, cw - bw - 3));
    var by = above ? y - bh - 7 : y + 7;
    if (by < 3) by = y + 7;
    if (by + bh > ch - 3) by = y - bh - 7;
    ctx.fillStyle = t.labelBg;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx, by, bw, bh);
    }
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 6, by + bh / 2);
    ctx.restore();
  }

  function drawMeasure(m) {
    if (!m || !Draw.ctx || !Draw.canvas) return;
    var w = Draw.canvas.clientWidth || 0;
    var h = Draw.canvas.clientHeight || 0;
    if (!w || !h) return;
    var ts = Chart.chart ? Chart.chart.timeScale() : null;
    var x1 = m.t1 != null && ts ? ts.timeToCoordinate(m.t1) : m.u1 * w;
    var y1 = m.p1 != null && Chart.candle ? Chart.candle.priceToCoordinate(m.p1) : m.v1 * h;
    var x2 = m.t2 != null && ts ? ts.timeToCoordinate(m.t2) : m.u2 * w;
    var y2 = m.p2 != null && Chart.candle ? Chart.candle.priceToCoordinate(m.p2) : m.v2 * h;
    if (x1 == null || y1 == null || x2 == null || y2 == null) return;
    var pct = measurePct(m.p1, m.p2);
    var color = chartInk(pct >= 0 ? DRAW_UP : DRAW_DOWN);
    var ctx = Draw.ctx;
    var t = chartTheme();
    ctx.save();
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = t.halo;
    ctx.lineWidth = 3.6;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.setLineDash([]);
    drawDot(ctx, x1, y1, color, 3.2);
    drawDot(ctx, x2, y2, color, 3.2);
    // 两端显示价位，方便看测的是哪两个价格
    drawMeasureTag(x1, y1, fmtAxis(m.p1), color, true);
    drawMeasureTag(x2, y2, fmtAxis(m.p2), color, false);
    var label = (pct > 0 ? '+' : '') + pct.toFixed(2) + '%';
    ctx.font = '600 12px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
    var tw = ctx.measureText(label).width;
    var bx = (x1 + x2) / 2 + 10;
    var by = (y1 + y2) / 2 - 12;
    bx = Math.max(4, Math.min(w - tw - 22, bx));
    by = Math.max(4, Math.min(h - 28, by));
    ctx.fillStyle = t.labelBg;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + 16, 24, 6);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(bx, by, tw + 16, 24);
      ctx.strokeRect(bx, by, tw + 16, 24);
    }
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + 8, by + 12.5);
    ctx.restore();
  }

  /** 开平仓时间是毫秒时间戳，吸到最近的一根 K 线上，坐标才换得出来。 */
  function nearestBarTime(sec) {
    var arr = Ind.times;
    if (!arr.length) return 0;
    var lo = 0;
    var hi = arr.length - 1;
    while (lo <= hi) {
      var mid = (lo + hi) >> 1;
      if (arr[mid] === sec) return sec;
      if (arr[mid] < sec) lo = mid + 1;
      else hi = mid - 1;
    }
    var a = arr[Math.max(0, lo - 1)];
    var b = arr[Math.min(arr.length - 1, lo)];
    return Math.abs(a - sec) <= Math.abs(b - sec) ? a : b;
  }

  function drawTradesOn(trips, flashing) {
    var ts = Chart.chart.timeScale();
    var pulse = flashing ? 7 + 2.5 * Math.sin(Date.now() / 80) : 3.6;
    trips.forEach(function (t, i) {
      if (!t || t.entry == null || !t.openAt) return;
      var t1 = nearestBarTime(t.openAt / 1000);
      var t2 = nearestBarTime(t.at / 1000);
      if (!t1 || !t2) return;
      var x1 = ts.timeToCoordinate(t1);
      var y1 = Chart.candle.priceToCoordinate(t.entry);
      var x2 = ts.timeToCoordinate(t2);
      var y2 = Chart.candle.priceToCoordinate(t.exit);
      if (x1 == null || y1 == null || x2 == null || y2 == null) return;
      var color = chartTheme().ink;
      Draw.ctx.save();
      Draw.ctx.globalAlpha = flashing ? 0.85 : 0.45;
      Draw.ctx.strokeStyle = color;
      Draw.ctx.lineWidth = 1.2;
      Draw.ctx.beginPath();
      Draw.ctx.moveTo(x1, y1);
      Draw.ctx.lineTo(x2, y2);
      Draw.ctx.stroke();
      Draw.ctx.globalAlpha = 1;
      drawDot(Draw.ctx, x1, y1, color, pulse, flashing);
      drawDot(Draw.ctx, x2, y2, color, pulse, flashing);
      Draw.ctx.restore();
    });
  }

  // ---------------------------------------------------------------- 趋势力度
  // MA5 / MA10 交叉之间围起来的面积，按方向铺色（红涨绿跌，不写正负号）。
  // 再加一段「开口段」：最近一次交叉 → 鼠标竖线（没悬停时就是最后一根），
  // 这块面积随当前 K 线实时变动，竖线落点就是它的右边界。
  // 铺色 / 分割线按当前背景取色（见 chartTheme().force）
  var FORCE_FONT = '';
  var FORCE_MINI_FONT = '';

  /** 逻辑下标 → 像素 x；一次取两根可见 K 线标定后线性外推，比逐点调库快。 */
  function forceXMap(ts, n) {
    var r = null;
    try { r = ts.getVisibleLogicalRange ? ts.getVisibleLogicalRange() : null; } catch (e) {}
    if (r && isFinite(r.from) && isFinite(r.to) && r.to > r.from && n > 1) {
      var i0 = Math.max(0, Math.ceil(r.from));
      var i1 = Math.min(n - 1, Math.floor(r.to));
      if (i1 > i0) {
        var x0 = null;
        var x1 = null;
        try {
          x0 = ts.timeToCoordinate(state.bars[i0].time);
          x1 = ts.timeToCoordinate(state.bars[i1].time);
        } catch (e) {}
        if (x0 != null && x1 != null) {
          var k = (x1 - x0) / (i1 - i0);
          return function (l) { return x0 + (l - i0) * k; };
        }
      }
      var w = plotWidth();
      if (w) return function (l) { return (l - r.from) / (r.to - r.from) * w; };
    }
    return function (l) {
      try { return ts.logicalToCoordinate(l); } catch (e) { return null; }
    };
  }

  /**
   * 把 [a, b] 这一段两条均线之间的区域铺色。
   * 两条线在相邻 K 线之间是直的，所以只取整数下标 + 两端交点就够，形状严丝合缝。
   */
  function fillForceBand(ctx, f, a, b, color, map) {
    var n = state.bars.length;
    var s = Math.max(a, 0);
    var e = Math.min(b, n - 1);
    if (!(e > s)) return;
    var xs = [s];
    var i;
    for (i = Math.ceil(s + 1e-9); i <= Math.floor(e - 1e-9); i += 1) xs.push(i);
    xs.push(e);
    var top = [];
    var bot = [];
    for (i = 0; i < xs.length; i += 1) {
      var x = map(xs[i]);
      var v5 = forceValueAt(f.maFast, xs[i]);
      var v10 = forceValueAt(f.maSlow, xs[i]);
      if (x == null || v5 == null || v10 == null) return;
      var y5 = Chart.candle.priceToCoordinate(v5);
      var y10 = Chart.candle.priceToCoordinate(v10);
      if (y5 == null || y10 == null) return;
      top.push([x, y5]);
      bot.push([x, y10]);
    }
    if (top.length < 2) return;
    ctx.beginPath();
    ctx.moveTo(top[0][0], top[0][1]);
    for (i = 1; i < top.length; i += 1) ctx.lineTo(top[i][0], top[i][1]);
    for (i = bot.length - 1; i >= 0; i -= 1) ctx.lineTo(bot[i][0], bot[i][1]);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
  }

  /** 开口段右边界上的面积小牌。 */
  function drawForceTag(ctx, f, open, x, h) {
    var w = Draw.canvas.clientWidth || 0;
    var v5 = forceValueAt(f.maFast, open.b);
    var v10 = forceValueAt(f.maSlow, open.b);
    if (v5 == null || v10 == null) return;
    var y5 = Chart.candle.priceToCoordinate(v5);
    var y10 = Chart.candle.priceToCoordinate(v10);
    if (y5 == null || y10 == null) return;
    var color = chartInk(open.area >= 0 ? '#7E1319' : '#305C38');
    // 刚交叉的头一根里面积和平均力度都接近 0，直接写「刚交叉」，别让人以为是坏了
    var text = (open.b - open.a) < 1 ? '刚交叉' : forceMetric(open, Ind.forceMode).text;
    ctx.save();
    // 字体每次重绘都查 getComputedStyle 太贵（鼠标一动就重绘），缓存一次
    if (!FORCE_FONT) FORCE_FONT = '600 11px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
    ctx.font = FORCE_FONT;
    var tw = ctx.measureText(text).width;
    var bw = tw + 14;
    var bh = 19;
    var bx = x - bw - 10;
    if (bx < 4) bx = x + 10;
    if (bx + bw > w - 4) bx = Math.max(4, w - bw - 4);
    var cy = (y5 + y10) / 2;
    var by = Math.max(4, Math.min(h - bh - 4, cy - bh / 2));
    // 手机上绘图区一直铺到屏幕右边，实时价那块黑牌也在右边缘：
    // 小牌挨得太近会互相压住，往下让一格
    var axisW = 0;
    try { axisW = Chart.chart.priceScale('right').width() || 0; } catch (e) {}
    if (axisW < 12 && x > w - 160) by = Math.min(h - bh - 4, by + 30);
    ctx.fillStyle = chartTheme().labelBgSoft;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 5);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx, by, bw, bh);
    }
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(text, bx + 7, by + bh / 2 + 0.5);
    ctx.restore();
  }

  /** 闭合段中间的小读数（10 段里每段一个，窄段不画）。 */
  function drawForceMiniLabel(ctx, l, h) {
    var w = Draw.canvas.clientWidth || 0;
    var color = chartInk(l.color);
    if (!FORCE_MINI_FONT) FORCE_MINI_FONT = '600 10px ' + (getComputedStyle(document.body).fontFamily || 'sans-serif');
    ctx.save();
    ctx.font = FORCE_MINI_FONT;
    var tw = ctx.measureText(l.text).width;
    var bw = tw + 10;
    var bh = 16;
    var bx = Math.max(3, Math.min(l.x - bw / 2, w - bw - 3));
    var by = Math.max(3, Math.min(h - bh - 3, l.y - bh / 2));
    ctx.fillStyle = chartTheme().labelBgSoft;
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    if (ctx.roundRect) {
      ctx.beginPath();
      ctx.roundRect(bx, by, bw, bh, 4);
      ctx.fill();
      ctx.stroke();
    } else {
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeRect(bx, by, bw, bh);
    }
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(l.text, bx + 5, by + bh / 2 + 0.5);
    ctx.restore();
  }

  function paintForce() {
    if (!forceOn() || !Ind.data || !Ind.data.force) return;
    if (!Draw.ctx || !Draw.canvas || !Chart.chart || !Chart.candle) return;
    if (!state.bars.length) return;
    var f = Ind.data.force;
    var n = state.bars.length;
    var h = Draw.canvas.clientHeight || 0;
    var cw = Draw.canvas.clientWidth || 0;
    if (!h) return;
    var ts = Chart.chart.timeScale();
    var map = forceXMap(ts, n);
    var vr = null;
    try { vr = ts.getVisibleLogicalRange(); } catch (e) {}
    var from = vr && isFinite(vr.from) ? vr.from - 1 : -1;
    var to = vr && isFinite(vr.to) ? vr.to + 1 : n + 1;
    var ctx = Draw.ctx;
    Force.labels = [];
    var fc = chartTheme().force;

    for (var i = 0; i < f.segs.length; i += 1) {
      var s = f.segs[i];
      if (s.b < from || s.a > to) continue;
      fillForceBand(ctx, f, s.a, s.b, s.area >= 0 ? fc.fillUp : fc.fillDown, map);
      // 每段中间挂一个读数（太窄的段不挂，避免糊成一片）
      var xa = map(s.a);
      var xb = map(s.b);
      if (xa == null || xb == null || xb - xa < 70) continue;
      var mid = (s.a + s.b) / 2;
      var mx = map(mid);
      var m5 = forceValueAt(f.maFast, mid);
      var m10 = forceValueAt(f.maSlow, mid);
      if (mx == null || m5 == null || m10 == null) continue;
      if (mx < 8 || mx > cw - 8) continue;
      var y5 = Chart.candle.priceToCoordinate(m5);
      var y10 = Chart.candle.priceToCoordinate(m10);
      if (y5 == null || y10 == null) continue;
      var cy = (y5 + y10) / 2;
      if (cy < 4 || cy > h - 4) continue;
      Force.labels.push({
        x: mx,
        y: cy,
        text: forceMetric(s, Ind.forceMode).text,
        color: s.area >= 0 ? '#7E1319' : '#305C38'
      });
    }

    // 开口段：鼠标竖线落在哪根，就算到哪根；没悬停时算到最后一根。
    // 数据刚换、Ind.data 还没重算的那一帧，长度可能对不上，按短的那份封顶。
    var target = Math.min(n - 1, f.d.length - 1);
    if (Force.hoverX != null) {
      try {
        var lx = ts.coordinateToLogical ? ts.coordinateToLogical(Force.hoverX) : null;
        if (lx != null && isFinite(lx)) target = Math.max(0, Math.min(target, lx));
      } catch (e) {}
    }
    var open = forceOpen(f, target);
    if (!open) {
      Force.label = null;
      return;
    }
    fillForceBand(ctx, f, open.a, open.b, open.area >= 0 ? fc.openUp : fc.openDown, map);
    var x = map(open.b);
    if (x == null) {
      Force.label = null;
      return;
    }
    // 悬停时图表自带的竖向十字线就是分割线；没悬停才补一条
    if (Force.hoverX == null) {
      ctx.save();
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = fc.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
      ctx.restore();
    }
    // 小牌先记下来，等用户画线都画完再单独补（不然会被画线盖住）
    Force.label = { open: open, x: x };
  }

  function drawRedraw() {
    if (!Draw.ctx || !Draw.canvas || !Chart.chart) return;
    // 切周期清数据的那一瞬间不要碰图表坐标，等新数据回来再画
    if (!state.bars.length) return;
    var w = Draw.canvas.clientWidth || 0;
    var h = Draw.canvas.clientHeight || 0;
    Draw.ctx.clearRect(0, 0, w, h);
    // 趋势力度铺在用户画线 / 交易点下面，不抢线条
    paintForce();
    var ts = Chart.chart.timeScale();
    var w = Draw.canvas.clientWidth || 0;
    var h = Draw.canvas.clientHeight || 0;
    Draw.lines.forEach(function (ln) {
      // 设备不对（电脑上画的线跑到手机上，或反过来）就直接跳过
      if (!lineShown(ln)) return;
      if (ln.infinite) {
        // 直线：存的是 (时间, 价格)，和走势图一起平移/缩放
        var ca = lineCoord(ln.points[0]);
        var cb = lineCoord(ln.points[1]);
        if (!ca || !cb) return;
        var lc = ln.color || '#1E5AA8';
        var ext = extendLine(ca.x, ca.y, cb.x, cb.y, w, h);
        if (ext) strokePath(Draw.ctx, [{ x: ext[0], y: ext[1] }, { x: ext[2], y: ext[3] }], lc);
        // 直线的两个定位点：拖动它们可以调整直线的位置和角度
        drawDot(Draw.ctx, ca.x, ca.y, lc, ln.locked ? 2.6 : 3.4);
        drawDot(Draw.ctx, cb.x, cb.y, lc, ln.locked ? 2.6 : 3.4);
        return;
      }
      var pts = [];
      ln.points.forEach(function (pt) {
        var x = null;
        var y = null;
        if (pt.t != null && pt.p != null && pt.dx != null) {
          x = ts.timeToCoordinate(pt.t);
          if (x != null) x += pt.dx;
          y = Chart.candle.priceToCoordinate(pt.p);
        } else if (pt.l != null && pt.p != null) {
          x = ts.logicalToCoordinate ? ts.logicalToCoordinate(pt.l) : null;
          if (x == null && pt.t != null) x = ts.timeToCoordinate(pt.t);
          y = Chart.candle.priceToCoordinate(pt.p);
        } else if (pt.t != null && pt.p != null) {
          x = ts.timeToCoordinate(pt.t);
          y = Chart.candle.priceToCoordinate(pt.p);
          if (x != null && ts.coordinateToLogical) pt.l = ts.coordinateToLogical(x);
        } else {
          x = pt.u != null ? pt.u * w : null;
          y = pt.v != null ? pt.v * h : null;
          // 旧版自由画存的是画布相对位置，换算成逻辑坐标后跟着 K 线走。
          if (x != null && y != null) {
            var pp = Chart.candle.coordinateToPrice(y);
            if (pp != null) {
              pt.p = pp;
              if (ts.coordinateToLogical) pt.l = ts.coordinateToLogical(x);
            }
          }
        }
        if (x == null || y == null) return;
        pts.push({ x: x, y: y });
      });
      if (pts.length > 1) strokePath(Draw.ctx, pts);
    });
    // 自动直线：只在 BTC 图上画；隐藏画线时一起藏起来
    if (!Draw.hidden) drawAutoLines(w, h);
    if (!Draw.hidden && Draw.drawing && Draw.drawing.points.length > 1 && Draw.tool !== 'measure') {
      strokePath(Draw.ctx, Draw.drawing.points);
    }
    // 直线的第一个点已定：预览一条穿过起点和鼠标的无限直线
    if (!Draw.hidden && Draw.pending) {
      var pa = lineCoord(Draw.pending);
      if (pa) {
        var pb = Draw.hover ? lineCoord(Draw.hover) : null;
        if (pb) {
          var pext = extendLine(pa.x, pa.y, pb.x, pb.y, w, h);
          if (pext) strokePath(Draw.ctx, [{ x: pext[0], y: pext[1] }, { x: pext[2], y: pext[3] }]);
        }
        drawDot(Draw.ctx, pa.x, pa.y, '#1E5AA8', 3.4);
        if (pb && (pb.x !== pa.x || pb.y !== pa.y)) drawCrosshair(pb.x, pb.y, w, h);
      }
    }
    if (!Draw.hidden && Draw.measure) drawMeasure(Draw.measure);
    if (!Draw.hidden && Draw.drawing && Draw.tool === 'measure') {
      var mc = Draw.drawing.points[Draw.drawing.points.length - 1];
      drawCrosshair(mc.x, mc.y, w, h);
      if (Draw.drawing.points.length > 1) {
        var ma = Draw.drawing.points[0];
        drawMeasure({ u1: ma.u, v1: ma.v, p1: ma.p, u2: mc.u, v2: mc.v, p2: mc.p });
      }
    }
    if (Draw.showTrades && Draw.trades.length && isTradingSymbol()) drawTradesOn(Draw.trades, false);
    if (Draw.flash) drawTradesOn([Draw.flash.trip], true);
    // 力度读数最后画：压在用户画线和交易点上面，不会被挡
    if (forceOn()) {
      for (var li = 0; li < Force.labels.length; li += 1) {
        drawForceMiniLabel(Draw.ctx, Force.labels[li], h);
      }
      if (Force.label && Ind.data && Ind.data.force) {
        drawForceTag(Draw.ctx, Ind.data.force, Force.label.open, Force.label.x, h);
      }
    }
    syncHandles();
  }

  function drawSchedule() {
    if (!Draw.ctx || Draw.raf) return;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    Draw.raf = raf(function () {
      Draw.raf = 0;
      drawRedraw();
    });
  }

  function drawResize() {
    if (!Draw.canvas || !Draw.ctx) return;
    var dpr = window.devicePixelRatio || 1;
    var w = Draw.canvas.clientWidth || 0;
    var h = Draw.canvas.clientHeight || 0;
    if (!w || !h) return;
    var cw = Math.round(w * dpr);
    var ch = Math.round(h * dpr);
    if (Draw.canvas.width !== cw || Draw.canvas.height !== ch) {
      Draw.canvas.width = cw;
      Draw.canvas.height = ch;
    }
    Draw.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawRedraw();
    positionVolSplit();
  }

  /**
   * 暂时隐藏 / 恢复所有画线：只影响画布显示，不删数据、也不改云端同步。
   * noPaint 给 setDrawActive 用，避免同一次操作里连着重画两遍。
   */
  function setDrawHidden(on, noPaint) {
    Draw.hidden = !!on;
    var btn = $('btnHideDraw');
    if (btn) {
      btn.classList.toggle('is-active', Draw.hidden);
      btn.setAttribute('aria-pressed', Draw.hidden ? 'true' : 'false');
      btn.title = Draw.hidden
        ? '显示画线：把刚才藏起来的画线重新显示'
        : '隐藏画线：暂时藏起走势图上的所有画线，再点一次恢复显示';
      btn.setAttribute('aria-label', Draw.hidden ? '显示画线' : '隐藏画线');
    }
    if (!noPaint && Chart.ready) drawRedraw();
  }

  function toggleDrawHidden() {
    if (!Draw.hidden) {
      // 先退出画线 / 测距，免得工具还开着却看不到笔迹
      if (Draw.active) setDrawActive(false);
      setDrawHidden(true);
      toast('已隐藏所有画线，再点一次恢复显示');
      return;
    }
    setDrawHidden(false);
    toast('画线已重新显示');
  }

  function setDrawActive(on, tool) {
    if (on && Draw.hidden) setDrawHidden(false, true);
    Draw.active = !!on;
    if (tool) Draw.tool = tool;
    if (!on) {
      Draw.drawing = null;
      Draw.drag = null;
      Draw.pending = null;
      Draw.hover = null;
    }
    var map = { btnDraw: 'free', btnLine: 'line', btnMeasure: 'measure' };
    Object.keys(map).forEach(function (id) {
      var b = $(id);
      var now = Draw.active && Draw.tool === map[id];
      if (b) {
        b.classList.toggle('is-active', now);
        b.setAttribute('aria-pressed', now ? 'true' : 'false');
      }
    });
    var pane = document.querySelector ? document.querySelector('.pane--main') : null;
    if (pane) pane.classList.toggle('is-drawing', Draw.active);
    if (!Draw.active && Draw.canvas) Draw.canvas.style.cursor = '';
    if (Chart.ready) drawRedraw();
  }

  function setHistActive(on) {
    Draw.showTrades = !!on;
    var btn = $('btnHist');
    if (btn) {
      btn.classList.toggle('is-active', Draw.showTrades);
      btn.setAttribute('aria-pressed', Draw.showTrades ? 'true' : 'false');
    }
    if (Draw.showTrades) Draw.trades = roundTrips();
    drawRedraw();
  }

  /** 把当前 chartwrap 里所有可见 canvas 合成为一张截图（K 线、坐标轴、画线、交易点都在）。 */
  function captureChartCanvas() {
    var wrap = document.querySelector ? document.querySelector('.chartwrap') : null;
    if (!wrap) return null;
    var rect = wrap.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    var dpr = Math.min(2, +(global.devicePixelRatio || 1));
    var out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(rect.width * dpr));
    out.height = Math.max(1, Math.round(rect.height * dpr));
    var ctx = out.getContext('2d');
    if (!ctx) return null;
    // 底色和屏幕上看到的一致：先铺满「未来空区」的底色，再把已走出 K 线的区域按分界线盖上去
    var t = chartTheme();
    ctx.fillStyle = t.emptyBg;
    ctx.fillRect(0, 0, out.width, out.height);
    try {
      var edge = chartBgEdge($('chart') || wrap, Chart.chart);
      if (edge > 0) {
        ctx.fillStyle = t.kBg;
        ctx.fillRect(0, 0, Math.round(edge * dpr), out.height);
      }
    } catch (e) {}

    var canvases = wrap.querySelectorAll('canvas');
    for (var i = 0; i < canvases.length; i += 1) {
      var c = canvases[i];
      var cs = null;
      try { cs = global.getComputedStyle(c); } catch (e) {}
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || +cs.opacity === 0)) continue;
      var cr = c.getBoundingClientRect();
      if (!cr.width || !cr.height) continue;
      try {
        ctx.drawImage(
          c,
          (cr.left - rect.left) * dpr,
          (cr.top - rect.top) * dpr,
          cr.width * dpr,
          cr.height * dpr
        );
      } catch (e) {}
    }
    return out;
  }

  function screenshotChart() {
    var btn = $('btnShot');
    var canvas = captureChartCanvas();
    if (!canvas) {
      toast('走势图还没准备好，稍后再试');
      return;
    }
    if (btn) btn.disabled = true;
    function finish() {
      if (btn) btn.disabled = false;
    }
    function download(blob) {
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'chart-' + Date.now() + '.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      toast('浏览器不支持复制图片，截图已下载');
      finish();
    }
    canvas.toBlob(function (blob) {
      if (!blob) {
        toast('截图生成失败，请重试');
        finish();
        return;
      }
      if (global.navigator && global.navigator.clipboard &&
          global.navigator.clipboard.write && global.ClipboardItem) {
        try {
          var item = new global.ClipboardItem({ 'image/png': blob });
          global.navigator.clipboard.write([item]).then(function () {
            toast('截图已复制，按 Ctrl+V 粘贴到交易笔记');
            finish();
          }, function () {
            download(blob);
          });
          return;
        } catch (e) {}
      }
      download(blob);
    }, 'image/png');
  }

  /** 点成交记录某一行：把那一笔的开/平仓点在图上闪一下。 */
  function flashTrade(trip) {
    if (!trip) return;
    Draw.flash = { trip: trip, until: Date.now() + 2400 };
    if (Draw.flashTimer) return;
    Draw.flashTimer = setInterval(function () {
      if (!Draw.flash || Date.now() > Draw.flash.until) {
        clearInterval(Draw.flashTimer);
        Draw.flashTimer = 0;
        Draw.flash = null;
      }
      drawRedraw();
    }, 60);
  }

  function onDrawDown(e) {
    if (!Draw.active || !Draw.ctx) return;
    if (e.button != null && e.button > 0) return; // 右键留给直线菜单
    var pt = Draw.tool === 'measure' ? drawMeasurePoint(e) : drawPoint(e);
    if (!pt) return;
    // 直线：两点式。第一次点确定起点并实时预览，第二次点定下直线；
    // 端点随时可以拖（先判断是不是抓住了已有直线的端点）。
    if (Draw.tool === 'line') {
      var r = Draw.canvas.getBoundingClientRect();
      var hit = lineHandleAt(e.clientX - r.left, e.clientY - r.top);
      if (hit) {
        e.preventDefault();
        Draw.drag = hit;
        if (Draw.canvas.setPointerCapture) {
          try { Draw.canvas.setPointerCapture(e.pointerId); } catch (err) {}
        }
        return;
      }
      e.preventDefault();
      if (!Draw.pending) {
        Draw.pending = { t: pt.t, p: pt.p };
        Draw.hover = { t: pt.t, p: pt.p };
        drawRedraw();
        return;
      }
      var pa = lineCoord(Draw.pending);
      if (pa && (Math.abs(pa.x - pt.x) + Math.abs(pa.y - pt.y) >= 4)) {
        var seg = { points: [{ t: Draw.pending.t, p: Draw.pending.p }, { t: pt.t, p: pt.p }], infinite: true, tfs: [state.iv], dev: DRAW_DEV };
        Draw.lines.push(seg);
        Draw.undo.push({ type: 'add', line: seg });
        if (Draw.undo.length > 200) Draw.undo.shift();
        saveDrawings();
      }
      Draw.pending = null;
      Draw.hover = null;
      // 画完两个点自动退出工具，鼠标恢复正常；端点热区仍然可以拖
      setDrawActive(false);
      drawRedraw();
      return;
    }
    e.preventDefault();
    Draw.drawing = { points: [pt] };
    if (Draw.canvas.setPointerCapture) {
      try { Draw.canvas.setPointerCapture(e.pointerId); } catch (err) {}
    }
    drawRedraw();
  }

  function onDrawMove(e) {
    if (Draw.active && Draw.tool === 'line' && Draw.canvas) {
      var hr = Draw.canvas.getBoundingClientRect();
      Draw.canvas.style.cursor = lineHandleAt(e.clientX - hr.left, e.clientY - hr.top) ? 'default' : 'crosshair';
    }
    if (Draw.pending) {
      var hpt = drawPoint(e);
      if (!hpt) return;
      Draw.hover = { t: hpt.t, p: hpt.p };
      drawRedraw();
      return;
    }
    if (Draw.drag) {
      var dpt = drawPoint(e);
      if (!dpt) return;
      var handle = Draw.drag.line.points[Draw.drag.idx];
      handle.t = dpt.t;
      handle.p = dpt.p;
      drawRedraw();
      return;
    }
    if (!Draw.drawing) return;
    var pt = Draw.tool === 'measure' ? drawMeasurePoint(e) : drawPoint(e);
    if (!pt) return;
    var pts = Draw.drawing.points;
    if (Draw.tool !== 'free' || e.shiftKey) {
      // 直线 / 测距 / Shift 自由画：只留起点和当前点
      Draw.drawing.points = [pts[0], pt];
    } else {
      var last = pts[pts.length - 1];
      var dx = pt.x - last.x;
      var dy = pt.y - last.y;
      if (dx * dx + dy * dy >= 4) pts.push(pt);
    }
    drawRedraw();
  }

  function onDrawUp(e) {
    if (Draw.drag) {
      Draw.drag = null;
      saveDrawings();
      drawRedraw();
      return;
    }
    if (!Draw.drawing) return;
    var pts = Draw.drawing.points;
    var first = pts[0];
    var last = pts[pts.length - 1];
    var pt = (Draw.tool === 'measure' ? drawMeasurePoint(e) : drawPoint(e)) || last;
    var moved = (Math.abs(pt.x - first.x) + Math.abs(pt.y - first.y)) >= 4;

    // 直线：按下拖到终点，松手成一条两点直线（渲染时延长到整块画布）
    if (Draw.tool === 'line') {
      Draw.drawing = null;
      if (moved) {
        var seg = { points: [{ t: first.t, p: first.p }, { t: pt.t, p: pt.p }], infinite: true, dev: DRAW_DEV };
        Draw.lines.push(seg);
        Draw.undo.push({ type: 'add', line: seg });
        if (Draw.undo.length > 200) Draw.undo.shift();
      }
      setDrawActive(false);
      drawRedraw();
      return;
    }

    // 测距：松手后保留这条测距线，显示两点之间的涨跌幅
    if (Draw.tool === 'measure') {
      Draw.drawing = null;
      if (moved) {
        Draw.measure = { t1: first.t, t2: pt.t, u1: first.u, v1: first.v, p1: first.p, u2: pt.u, v2: pt.v, p2: pt.p };
      }
      setDrawActive(false);
      drawRedraw();
      return;
    }

    if (e.shiftKey) {
      pts = [first, pt];
    } else if (pt.x !== last.x || pt.y !== last.y) {
      pts.push(pt);
    }
    Draw.drawing = null;

    var minX = Infinity;
    var maxX = -Infinity;
    var minY = Infinity;
    var maxY = -Infinity;
    pts.forEach(function (p) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    });

    if (pts.length >= 2 && (maxX - minX) + (maxY - minY) >= 4) {
      var line = {
        points: pts.map(function (p) {
          return { t: p.t, p: p.p, dx: p.dx, l: p.l, u: p.u, v: p.v };
        }),
        dev: DRAW_DEV
      };
      Draw.lines.push(line);
      Draw.undo.push({ type: 'add', line: line });
      if (Draw.undo.length > 200) Draw.undo.shift();
      saveDrawings();
      setDrawActive(false); // 画完一笔自动退出，下一次要重新点
    }
    drawRedraw();
  }

  function onDrawCancel() {
    if (!Draw.drawing) return;
    Draw.drawing = null;
    drawRedraw();
  }

  /** 给某个端点输入价位（走页面内弹窗，不再用系统 prompt）。 */
  function promptLinePrice(line, idx) {
    openLineDlg('price', line, idx);
  }

  function bindLineDlg() {
    var dlg = $('lineDlg');
    if (!dlg) return;
    var cancel = $('lineDlgCancel');
    if (cancel) cancel.addEventListener('click', closeLineDlg);
    var ok = $('lineDlgOk');
    if (ok) ok.addEventListener('click', confirmLineDlg);
    var input = $('lineDlgInput');
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); confirmLineDlg(); }
      });
    }
    var quick = $('lineDlgQuick');
    if (quick) {
      quick.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('[data-tfq]') : null;
        if (!b) return;
        var q = b.getAttribute('data-tfq');
        LineDlg.sel = {};
        if (q === 'all') TF.forEach(function (k) { LineDlg.sel[k] = 1; });
        else LineDlg.sel[state.iv] = 1;
        renderLineTfs();
      });
    }
  }

  function bindAutoLineDlg() {
    var dlg = $('autoLineDlg');
    if (!dlg) return;
    var cancel = $('autoLineCancel');
    if (cancel) cancel.addEventListener('click', closeAutoLineDlg);
    var ok = $('autoLineOk');
    if (ok) ok.addEventListener('click', confirmAutoLine);
    var input = $('autoLineInput');
    if (input) {
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); confirmAutoLine(); }
      });
    }
  }

  /** 端点热区：按下就拖，右键出直线菜单。 */
  function onHandleDown(e) {
    var el = e.currentTarget;
    var line = el && el._line;
    if (!line || line.locked) return;
    if (e.button != null && e.button > 0) return;
    e.preventDefault();
    e.stopPropagation();
    Draw.drag = { line: line, idx: el._idx };
    if (el.setPointerCapture) {
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
    }
  }

  function onHandleCtx(e) {
    var el = e.currentTarget;
    if (!el || !el._line) return;
    e.preventDefault();
    e.stopPropagation();
    openLineCtx(e.clientX, e.clientY, el._line, el._idx);
  }

  /** 把直线的两个端点同步成 DOM 热区（这样工具没激活也能悬停/拖动）。 */
  function syncHandles() {
    var layer = $('lineHandles');
    if (!layer) return;
    var items = [];
    Draw.lines.forEach(function (ln) {
      if (!ln.infinite || !lineShown(ln)) return;
      ln.points.forEach(function (pt, idx) {
        items.push({ ln: ln, idx: idx, c: lineCoord(pt) });
      });
    });
    while (layer.children.length < items.length) {
      var d = document.createElement('div');
      d.className = 'line-handle';
      d.addEventListener('pointerdown', onHandleDown);
      d.addEventListener('contextmenu', onHandleCtx);
      layer.appendChild(d);
    }
    while (layer.children.length > items.length) layer.removeChild(layer.lastChild);
    items.forEach(function (it, i) {
      var el = layer.children[i];
      el._line = it.ln;
      el._idx = it.idx;
      el.classList.toggle('is-locked', !!it.ln.locked);
      el.style.display = it.c ? 'block' : 'none';
      if (it.c) {
        el.style.left = (it.c.x - 9) + 'px';
        el.style.top = (it.c.y - 9) + 'px';
      }
    });
  }

  /** 画线层上的右键：命中直线就开直线菜单。 */
  function onCanvasCtx(e) {
    if (!Draw.canvas) return;
    e.preventDefault();
    var ln = lineAtPoint(e.clientX, e.clientY);
    if (ln) { openLineCtx(e.clientX, e.clientY, ln); return; }
    var auto = autoLineAtPoint(e.clientX, e.clientY);
    if (auto) { openAutoLineCtx(e.clientX, e.clientY, auto); return; }
    closeMenus();
  }

  function eraseDrawings() {
    // 画线藏着的时候先显示出来，避免看不见就擦掉
    if (Draw.hidden) {
      setDrawHidden(false);
      toast('画线已显示，再点一次擦除');
      return;
    }
    // 只擦当前这台设备上的画线，另一台设备的原样留着
    var mine = Draw.lines.filter(function (ln) { return lineDev(ln) === DRAW_DEV; });
    var free = mine.filter(function (ln) { return !ln.infinite; });
    if (!free.length && !Draw.measure) {
      if (mine.length) toast('直线请右键删除');
      else toast('还没有画线');
      return;
    }
    if (free.length) Draw.undo.push({ type: 'clear', lines: free });
    Draw.lines = Draw.lines.filter(function (ln) {
      return ln.infinite || lineDev(ln) !== DRAW_DEV;
    });
    Draw.measure = null;
    saveDrawings();
    drawRedraw();
    toast('已擦除自由画线');
  }

  function undoDrawings() {
    var act = Draw.undo.pop();
    if (!act) {
      toast('没有可撤销的操作');
      return;
    }
    if (act.type === 'add') {
      var i = Draw.lines.indexOf(act.line);
      if (i >= 0) Draw.lines.splice(i, 1);
    } else if (act.type === 'clear') {
      // 只把擦掉的这些补回来，别把另一台设备的画线覆盖掉
      act.lines.forEach(function (ln) {
        if (Draw.lines.indexOf(ln) < 0) Draw.lines.push(ln);
      });
    }
    saveDrawings();
    drawRedraw();
  }

  function onDrawKey(e) {
    var tag = (document.activeElement && document.activeElement.tagName) || '';
    if (/INPUT|TEXTAREA|SELECT/.test(tag)) return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      if (!Draw.undo.length && !Draw.lines.length) return;
      e.preventDefault();
      if (Draw.hidden) {
        setDrawHidden(false);
        toast('画线已显示，再按一次撤销');
        return;
      }
      undoDrawings();
      return;
    }
    if (e.key === 'Escape') setDrawActive(false);
  }

  /** 点画布别处 / 页面其他区域，测距自动消失（不必点橡皮擦）。 */
  function onDocPointerDown() {
    if (!Draw.measure) return;
    Draw.measure = null;
    drawRedraw();
  }

  function drawInit() {
    Draw.canvas = $('drawLayer');
    if (!Draw.canvas || !Chart.chart || typeof Draw.canvas.getContext !== 'function') return;
    Draw.ctx = Draw.canvas.getContext('2d');
    if (!Draw.ctx) return;
    drawResize();
    if (window.ResizeObserver) {
      try {
        new ResizeObserver(function () { drawResize(); }).observe($('chart'));
      } catch (e) {}
    }
    window.addEventListener('resize', drawResize);
    Draw.canvas.addEventListener('pointerdown', onDrawDown);
    Draw.canvas.addEventListener('contextmenu', onCanvasCtx);
    window.addEventListener('pointermove', onDrawMove);
    window.addEventListener('pointerup', onDrawUp);
    window.addEventListener('pointercancel', onDrawCancel);
    document.addEventListener('keydown', onDrawKey);
    document.addEventListener('pointerdown', onDocPointerDown, true);
  }

  function showMsg(text) {
    var m = $('chartMsg');
    if (!m) return;
    m.textContent = text;
    m.hidden = false;
  }
  function hideMsg() {
    var m = $('chartMsg');
    if (m) m.hidden = true;
  }

  function showLegend(bar) {
    if (!bar) return;
    var up = bar.close >= bar.open;
    var cls = up ? 'is-up' : 'is-down';
    // 顶部图例不再显示开高低收，只留涨跌幅和成交量
    set('lgChg', fmtPct(bar.open ? (bar.close - bar.open) / bar.open * 100 : 0), cls);
    set('lgV', fmtQty(bar.volume), '');
    function set(id, text, cls) {
      var e = $(id);
      if (!e) return;
      e.textContent = text;
      e.className = cls;
    }
    // 均线 / MACD 的数值跟着同一个时间点走，悬停和最新一根都走这里
    showInd(indexOfTime(bar.time));
  }

  function volColor(bar) {
    var t = chartTheme();
    return bar.close >= bar.open ? t.upSoft : t.downSoft;
  }

  /**
   * K 线主 series。图表库没有公开的 series z-order 选项，同一价格轴上按创建顺序叠层，
   * 所以主图总是先建均线、后建 K 线：蜡烛压在均线上层，均线在 K 线下面一层。
   */
  function createCandleSeries() {
    var t = chartTheme();
    return Chart.chart.addCandlestickSeries({
      upColor: t.up,
      downColor: t.down,
      borderUpColor: t.up,
      borderDownColor: t.down,
      wickUpColor: t.up,
      wickDownColor: t.down,
      // 当前实时价：一条虚线横穿图表；价格标签用页面自定义的 #priceTag，别让库再画一个
      priceLineVisible: true,
      priceLineWidth: 1,
      priceLineStyle: (LightweightCharts.LineStyle && LightweightCharts.LineStyle.Dashed) || 2,
      priceLineColor: t.priceLine,
      lastValueVisible: false,
      // 自动直线（BTC / 上证指数，且只在日线及以上）也算进价格轴，放大后不会跑出画面；
      // 但绝不允许它把价格轴撑得离谱地把 K 线压扁
      autoscaleInfoProvider: function (baseFn) {
        var base = null;
        try { base = typeof baseFn === 'function' ? baseFn() : null; } catch (e) { base = null; }
        if (!base || !base.priceRange) return base;
        var bLo = base.priceRange.minValue;
        var bHi = base.priceRange.maxValue;
        var span = Math.max(1e-9, bHi - bLo);
        var extra = null;
        try { extra = autoScaleInfo(); } catch (e) { extra = null; }
        if (!extra) return base;
        // 线离可见 K 线超过 3 倍波动区间，或并入后区间被撑大 2.2 倍以上，都不并入
        if (extra.maxValue < bLo - span * 3 || extra.minValue > bHi + span * 3) return base;
        var lo = Math.min(bLo, extra.minValue);
        var hi = Math.max(bHi, extra.maxValue);
        if (hi - lo > span * 2.2) return base;
        return { priceRange: { minValue: lo, maxValue: hi }, margins: base.margins };
      }
    });
  }

  /** 新增均线后把 K 线重建一次：新均线是后建的会跑到上层，重建后 K 线重新压回它上面。 */
  function rebuildCandleSeries() {
    if (!Chart.chart || !Chart.candle) return;
    var range = null;
    try { range = Chart.chart.timeScale().getVisibleLogicalRange(); } catch (e) {}
    try { Chart.chart.removeSeries(Chart.candle); } catch (e) {}
    Chart.candle = createCandleSeries();
    if (state.bars.length) {
      try {
        Chart.candle.setData(state.bars);
        var last = state.bars[state.bars.length - 1];
        var t = chartTheme();
        Chart.candle.applyOptions({ priceLineColor: last.close >= last.open ? t.up : t.down });
      } catch (e) {}
    }
    if (range) { try { Chart.chart.timeScale().setVisibleLogicalRange(range); } catch (e) {} }
    applyChartMargins();
    paintChartBg();
    updatePriceTag();
  }

  /**
   * K 线主 series。图表库没有公开的 series z-order 选项，同一价格轴上按创建顺序叠层，
   * 所以主图总是先建均线、后建 K 线：蜡烛压在均线上层，均线在 K 线下面一层。
   */
  function createCandleSeries() {
    return Chart.chart.addCandlestickSeries({
      upColor: UP,
      downColor: DOWN,
      borderUpColor: UP,
      borderDownColor: DOWN,
      wickUpColor: UP,
      wickDownColor: DOWN,
      // 当前实时价：一条虚线横穿图表；价格标签用页面自定义的 #priceTag，别让库再画一个
      priceLineVisible: true,
      priceLineWidth: 1,
      priceLineStyle: (LightweightCharts.LineStyle && LightweightCharts.LineStyle.Dashed) || 2,
      priceLineColor: '#8A7F68',
      lastValueVisible: false,
      // 自动直线（BTC / 上证指数，且只在日线及以上）也算进价格轴，放大后不会跑出画面；
      // 但绝不允许它把价格轴撑得离谱地把 K 线压扁
      autoscaleInfoProvider: function (baseFn) {
        var base = null;
        try { base = typeof baseFn === 'function' ? baseFn() : null; } catch (e) { base = null; }
        if (!base || !base.priceRange) return base;
        var bLo = base.priceRange.minValue;
        var bHi = base.priceRange.maxValue;
        var span = Math.max(1e-9, bHi - bLo);
        var extra = null;
        try { extra = autoScaleInfo(); } catch (e) { extra = null; }
        if (!extra) return base;
        // 线离可见 K 线超过 3 倍波动区间，或并入后区间被撑大 2.2 倍以上，都不并入
        if (extra.maxValue < bLo - span * 3 || extra.minValue > bHi + span * 3) return base;
        var lo = Math.min(bLo, extra.minValue);
        var hi = Math.max(bHi, extra.maxValue);
        if (hi - lo > span * 2.2) return base;
        return { priceRange: { minValue: lo, maxValue: hi }, margins: base.margins };
      }
    });
  }

  /** 新增均线后把 K 线重建一次：新均线是后建的会跑到上层，重建后 K 线重新压回它上面。 */
  function rebuildCandleSeries() {
    if (!Chart.chart || !Chart.candle) return;
    var range = null;
    try { range = Chart.chart.timeScale().getVisibleLogicalRange(); } catch (e) {}
    try { Chart.chart.removeSeries(Chart.candle); } catch (e) {}
    Chart.candle = createCandleSeries();
    if (state.bars.length) {
      try {
        Chart.candle.setData(state.bars);
        var last = state.bars[state.bars.length - 1];
        Chart.candle.applyOptions({ priceLineColor: last.close >= last.open ? UP : DOWN });
      } catch (e) {}
    }
    if (range) { try { Chart.chart.timeScale().setVisibleLogicalRange(range); } catch (e) {} }
    applyChartMargins();
    paintChartBg();
    updatePriceTag();
  }

  function chartInit() {
    var box = $('chart');
    if (!box) return;
    if (typeof LightweightCharts === 'undefined') {
      showMsg('图表组件加载失败，请刷新重试。行情数据仍然可用。');
      return;
    }
    // 手机：右侧那 78px 透明价格轴纯属留白，直接收掉，K 线一直画到屏幕右边；
    // 上下压扁/拉伸改由右边缘长按拖动接手（见 bindScaleStrip）。
    var mobileChart = DRAW_DEV === 'm';
    var rightOffset = mobileChart ? 4 : RIGHT_OFFSET;
    var fontFamily = getComputedStyle(document.body).fontFamily;
    var tickFmt = function (time, type) {
      var d = new Date(time * 1000);
      if (state.iv === '1M') return type === 0 ? String(d.getFullYear()) : (d.getFullYear() % 100) + '/' + (d.getMonth() + 1);
      // type：0 年 / 1 月 / 2 日 / 3 时 / 4 时分秒。日线以上只给日期，长区间才看得清
      if (type === 0) return String(d.getFullYear());
      if (type === 1 || type === 2) return (d.getMonth() + 1) + '/' + d.getDate();
      return pad(d.getHours()) + ':' + pad(d.getMinutes());
    };
    // 十字线的时间标签：月线只到年月，2/3/4/5/10 日线和周线只到月日
    var crossTime = function (t) {
      var d = new Date(t * 1000);
      if (state.iv === '1M') return d.getFullYear() + '/' + (d.getMonth() + 1);
      if (isMultiDayIv(state.iv)) {
        return (d.getMonth() + 1) + '/' + d.getDate();
      }
      return fmtDateTime(t * 1000);
    };
    var ct = chartTheme();

    try {
      Chart.chart = LightweightCharts.createChart(box, {
        autoSize: true,
        layout: {
          // 画布透明，底色交给 #chart 容器的渐变：
          // 已经走出 K 线的区域 / 右侧还没走势的空区，颜色由 paintChartBg 按 chartTheme() 画。
          background: { type: 'solid', color: 'rgba(238, 231, 212, 0)' },
          textColor: ct.text,
          fontSize: 12,
          fontFamily: fontFamily,
          attributionLogo: false
        },
        // 横向网格线由页面自己画（见 drawPriceAxis），这样刻度疏密可控
        grid: {
          vertLines: { color: 'rgba(0, 0, 0, 0)' },
          horzLines: { color: 'rgba(0, 0, 0, 0)' }
        },
        // 右侧价格轴：桌面留 96px（70px 刻度 + 26px 右边距，
        // 给右下角固定的 TRADE 竖条 / 当前价浮标让位），库自带的刻度关掉（太密）。
        // 手机不占宽度（右边缘长按那条手势带负责压扁）。
        rightPriceScale: {
          visible: !mobileChart,
          borderVisible: false,
          ticksVisible: false,
          textColor: mobileChart ? 'rgba(0,0,0,0)' : 'rgba(0,0,0,0)',
          entireTextOnly: true,
          alignLabels: true,
          minimumWidth: mobileChart ? 0 : 96,
          // 顶部让出图内那两行（周期 / 读数），K 线不要钻到字下面；
          // 手机上多一行工具，留得更深一点
          scaleMargins: { top: mobileChart ? 0.23 : 0.11, bottom: 0.26 }
        },
        timeScale: {
          borderColor: ct.border,
          timeVisible: true,
          secondsVisible: false,
          rightOffset: rightOffset,
          // 有副图时时间轴只画在副图上，两个图共用一条
          visible: !Ind.macd,
          tickMarkFormatter: tickFmt
        },
        crosshair: {
          // Normal：十字线严格跟着鼠标，横纵交点就在指针上；Magnet 会把横线吸到收盘价
          mode: (LightweightCharts.CrosshairMode && LightweightCharts.CrosshairMode.Normal) || 0,
          vertLine: { color: ct.crosshair, width: 1, style: 3, labelBackgroundColor: ct.crosshairLabelBg },
          // 横线价格标签由页面自己画（#hoverTag），关掉库自带标签，避免灰色标签外再套一层黑色
          horzLine: { color: ct.crosshair, width: 1, style: 3, labelVisible: false }
        },
        localization: {
          locale: 'zh-CN',
          priceFormatter: function (p) { return fmtAxis(p); },
          // 图表库传进来的是秒；月/周线只显示到月或日
          timeFormatter: crossTime
        },
        // 右侧价格轴上下拖拽可以压扁/拉伸走势（时间轴拖拽不开）
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: { time: false, price: true }, mouseWheel: true, pinch: true }
      });

      // 主图均线先建、K 线后建：图表库按 series 创建顺序叠层，
      // 均线落在 K 线下面一层，蜡烛画在均线上层。
      Ind.ma.forEach(function (m) {
        Chart.ma[m.p] = Chart.chart.addLineSeries({
          color: chartInk(m.c),
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          visible: !m.hidden
        });
      });

      Chart.candle = createCandleSeries();

      Chart.vol = Chart.chart.addHistogramSeries({
        priceFormat: { type: 'volume' },
        priceScaleId: '',
        priceLineVisible: false,
        lastValueVisible: false,
        visible: !!Ind.vol
      });
      Chart.chart.priceScale('').applyOptions({ scaleMargins: { top: 0.76, bottom: 0 } });
    } catch (e) {
      showMsg('图表初始化失败：' + (e && e.message));
      return;
    }

    // 副图 MACD：单独一个 chart 实例，主图把时间轴让给它。
    // 建失败也不影响主图，只是没有副图。
    try {
      Chart.macd = LightweightCharts.createChart($('chartMacd'), {
        autoSize: true,
        layout: {
          background: { type: 'solid', color: 'rgba(238, 231, 212, 0)' },
          textColor: ct.text,
          fontSize: 12,
          fontFamily: fontFamily,
          // 主图左下角已经有一个 TradingView 标识，副图不再重复
          attributionLogo: false
        },
        grid: {
          vertLines: { color: 'rgba(0, 0, 0, 0)' },
          horzLines: { color: ct.macdGrid, style: (LightweightCharts.LineStyle && LightweightCharts.LineStyle.Dashed) || 2 }
        },
        rightPriceScale: {
          visible: !mobileChart,
          borderVisible: false,
          ticksVisible: false,
          textColor: 'rgba(0,0,0,0)',
          scaleMargins: { top: 0.16, bottom: 0.12 }
        },
        timeScale: {
          borderColor: ct.border,
          timeVisible: true,
          secondsVisible: false,
          rightOffset: rightOffset,
          tickMarkFormatter: tickFmt
        },
        crosshair: {
          // 和主图一样用 Normal，副图的纵线才不会跳格；横线不画
          mode: (LightweightCharts.CrosshairMode && LightweightCharts.CrosshairMode.Normal) || 0,
          // 副图不显示横向价格线，只借它的竖向准星和时间标签
          vertLine: { color: ct.crosshair, width: 1, style: 3, labelBackgroundColor: ct.crosshairLabelBg },
          horzLine: { visible: false, labelVisible: false }
        },
        localization: {
          locale: 'zh-CN',
          priceFormatter: function (p) { return fmtAxis(p); },
          timeFormatter: crossTime
        },
        // 副图同样支持右侧价格轴上下拖拽缩放
        handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
        handleScale: { axisPressedMouseMove: { time: false, price: true }, mouseWheel: true, pinch: true }
      });

      Chart.hist = Chart.macd.addHistogramSeries({
        priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
        priceLineVisible: false,
        lastValueVisible: false,
        // 让 0 轴始终在可见范围内，柱子才有正负的分界
        autoscaleInfoProvider: function (original) {
          var r = original();
          if (!r || !r.priceRange) return r;
          r.priceRange.minValue = Math.min(r.priceRange.minValue, 0);
          r.priceRange.maxValue = Math.max(r.priceRange.maxValue, 0);
          return r;
        }
      });
      try {
        Chart.zero = Chart.hist.createPriceLine({
          price: 0,
          color: ct.zeroLine,
          lineWidth: 1,
          lineStyle: (LightweightCharts.LineStyle && LightweightCharts.LineStyle.Dashed) || 2,
          axisLabelVisible: false,
          title: ''
        });
      } catch (e) {}

      Chart.dif = Chart.macd.addLineSeries({
        color: ct.dif, lineWidth: 1,
        priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
      });
      Chart.dea = Chart.macd.addLineSeries({
        color: ct.dea, lineWidth: 1,
        priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
      });
    } catch (e) {
      Chart.macd = null;
      Chart.zero = null;
      Chart.hist = null;
      Chart.dif = null;
      Chart.dea = null;
    }

    // 十字线联动：主图 ↔ 副图，同一根 K 线两边同时对齐
    Chart.chart.subscribeCrosshairMove(function (param) {
      if (Ind.syncing) return;
      if (!Cross.re) Cross.on = !!(param && param.point);
      handleCrosshair(param, true);
      mirrorCrosshair(Chart.macd, param && param.time, 0, Chart.dif);
    });
    // 记录鼠标真实像素位置：滚轮缩放时用它把十字线钉回光标处（capture 先于图表库的监听）
    if (Chart.chart) {
      var pane = document.querySelector ? document.querySelector('.pane--main') : null;
      if (pane && pane.addEventListener) {
        pane.addEventListener('mousemove', function (e) {
          if (!Draw.canvas) return;
          var r = Draw.canvas.getBoundingClientRect();
          Cross.mx = e.clientX - r.left;
          Cross.my = e.clientY - r.top;
        }, true);
        pane.addEventListener('mouseleave', function () {
          Cross.on = false;
          // 力度对比：鼠标离开走势图，开口段回到最后一根 K 线
          Force.hoverX = null;
          if (forceOn()) drawSchedule();
        });
      }
    }
    if (Chart.macd) {
      Chart.macd.subscribeCrosshairMove(function (param) {
        if (Ind.syncing) return;
        handleCrosshair(param, false);
        // 不再把副图时间反写回主图：反写时只能拿到收盘价，会导致主图横线
        // 在拖动过程中先吸到 K 线又弹回鼠标，表现为横线来回跳。
      });
    }

    linkCharts();
    applyChartTimeFormat(state.iv);

    Chart.ready = true;
    // 分界线（已走 / 未走区域）要跟着最后一根 K 线走
    var scaleApi = Chart.chart.timeScale();
    if (scaleApi && typeof scaleApi.subscribeVisibleLogicalRangeChange === 'function') {
      scaleApi.subscribeVisibleLogicalRangeChange(paintChartBg);
      // 走势图左右平移/缩放时，画线层必须按新的时间坐标重画，否则线会停在原地
      scaleApi.subscribeVisibleLogicalRangeChange(function () {
        if (Chart.ready && !Chart.clearing) drawRedraw();
      });
      // 滚轮缩放/平移后，等图表这一帧画完，再把十字线钉回鼠标像素位置
      scaleApi.subscribeVisibleLogicalRangeChange(function () {
        if (!Cross.on) return;
        if (Cross.timer) clearTimeout(Cross.timer);
        Cross.timer = setTimeout(function () {
          Cross.timer = 0;
          crosshairReanchor();
        }, 30);
      });
    }

    setMacdVisible(Ind.macd, false);
    applyChartMargins();
    drawInit();
    paintChartBg();
  }

  function applyTimeAxis() {
    if (!Chart.chart) return;
    var withMacd = !!(Chart.macd && Ind.macd);
    try {
      Chart.chart.applyOptions({ timeScale: { visible: !withMacd } });
    } catch (e) {}
  }

  /**
   * 时间轴/十字线的格式跟周期绑定。图表库会按时间点缓存刻度文字，
   * 只在初始化时塞一个读 state.iv 的闭包，切到周/月线时会留下旧格式，
   * 所以每次换周期都重新 apply 一个新的 formatter。
   */
  function applyChartTimeFormat(iv) {
    if (!Chart.chart) return;
    var tick = function (time, type) {
      var d = new Date(time * 1000);
      if (iv === '1M') return type === 0 ? String(d.getFullYear()) : (d.getFullYear() % 100) + '/' + (d.getMonth() + 1);
      if (type === 0) return String(d.getFullYear());
      if (type === 1 || type === 2) return (d.getMonth() + 1) + '/' + d.getDate();
      return pad(d.getHours()) + ':' + pad(d.getMinutes());
    };
    var cross = function (t) {
      var d = new Date(t * 1000);
      if (iv === '1M') return d.getFullYear() + '/' + (d.getMonth() + 1);
      if (isMultiDayIv(iv)) return (d.getMonth() + 1) + '/' + d.getDate();
      return fmtDateTime(t * 1000);
    };
    try {
      Chart.chart.applyOptions({ timeScale: { tickMarkFormatter: tick }, localization: { timeFormatter: cross } });
    } catch (e) {}
    if (Chart.macd) {
      try {
        Chart.macd.applyOptions({ timeScale: { tickMarkFormatter: tick }, localization: { timeFormatter: cross } });
      } catch (e) {}
    }
  }

  function handleCrosshair(param, onMain) {
    updateHoverTag(param, !!onMain);
    // 力度对比的「开口段」右边界跟着鼠标竖线走；鼠标离开图表时回到最后一根
    if (onMain) {
      Force.hoverX = (param && param.point && isFinite(param.point.x)) ? param.point.x : null;
      if (forceOn()) drawSchedule();
    }
    if (!param || !param.time || !param.seriesData) {
      Chart.hover = null;
      var last = state.bars[state.bars.length - 1];
      if (last) showLegend(last);
      return;
    }
    var d = param.seriesData.get(Chart.candle);
    if (d && d.open != null) {
      Chart.hover = d;
      showLegend({ time: d.time, open: d.open, high: d.high, low: d.low, close: d.close, volume: 0 });
      var vd = param.seriesData.get(Chart.vol);
      var lg = $('lgV');
      if (lg && vd) lg.textContent = fmtQty(vd.value);
      return;
    }
    // 悬停在副图上：主图没有蜡烛数据，按时间找那一根
    var i = indexOfTime(param.time);
    if (i >= 0) {
      Chart.hover = state.bars[i];
      showLegend(state.bars[i]);
    }
  }

  /** 把一边的十字线放到另一边；Ind.syncing 防止两边互相回调成死循环。 */
  function mirrorCrosshair(target, time, price, series) {
    if (!Ind.macd || !target || !series) return;
    Ind.syncing = true;
    try {
      if (time == null) target.clearCrosshairPosition();
      else target.setCrosshairPosition(price || 0, time, series);
    } catch (e) {}
    Ind.syncing = false;
  }

  function linkCharts() {
    if (!Chart.chart || !Chart.macd) return;
    var lock = false;
    function mirror(src, dst) {
      if (!src || !dst || typeof src.subscribeVisibleLogicalRangeChange !== 'function') return;
      src.subscribeVisibleLogicalRangeChange(function (range) {
        // 切周期清数据的那一瞬间不做同步，避免往空图里写可见范围
        if (lock || !range || !state.bars.length || Chart.clearing) return;
        lock = true;
        try { dst.setVisibleLogicalRange(range); } catch (e) {}
        lock = false;
      });
    }
    mirror(Chart.chart.timeScale(), Chart.macd.timeScale());
    mirror(Chart.macd.timeScale(), Chart.chart.timeScale());
  }

  /** 副图重新显示或切换周期后，把主图的可见区间套过去。 */
  function syncRangeFromMain() {
    if (!Chart.chart || !Chart.macd || !Ind.macd) return;
    var ts = Chart.chart.timeScale();
    var mt = Chart.macd.timeScale();
    if (!mt || typeof ts.getVisibleLogicalRange !== 'function') return;
    var r = null;
    try { r = ts.getVisibleLogicalRange(); } catch (e) {}
    if (!r) return;
    try { mt.setVisibleLogicalRange(r); } catch (e) {}
  }

  // 右边缘长按拖动：手机上用来压扁 / 拉伸走势（squash 越大，K 线越扁）
  var Scale = { squash: 0, active: false, timer: 0, startY: 0, startSquash: 0, hintShown: false };
  // 成交量带占主图高度的比例（可拖，默认 26%）；volSplit 拖的就是它
  var Vol = { frac: 0.26, drag: null };
  var LS_VOL_FRAC = 'huideng.trade.volFrac';

  /** 顶部留给图内那几行读数：按实际高度算，宽屏两行、窄屏三行都刚好不让 K 线钻到字下面。 */
  function chartTopMargin() {
    var box = $('chart');
    var inds = $('chartInds');
    var h = box ? box.clientHeight : 0;
    var ih = inds ? inds.offsetHeight : 0;
    if (!(h > 0) || !(ih > 0)) return 0.11;
    // 上下各留 5px 呼吸位，别让字贴着最上面一根 K 线
    return Math.max(0.05, Math.min(0.42, (ih + 10) / h));
  }

  /** 成交量筒收起时，把主图下方空出来的位置还给 K 线；同时叠上用户压扁/拉伸的量。 */
  function applyChartMargins() {
    // 先把顶部读数区的实际高度写给 CSS：悬浮交易面板 / 持仓小卡片默认落在它下面
    var indsEl = $('chartInds');
    if (indsEl) {
      var host = document.querySelector ? document.querySelector('.desk-chart') : null;
      if (host) host.style.setProperty('--chart-head-h', (indsEl.offsetHeight || 64) + 'px');
    }
    if (!Chart.chart) return;
    var s = Math.max(0, Math.min(0.34, Scale.squash || 0));
    // 顶部基础留白跟着图内读数的实际高度走，再叠上压扁量
    var baseTop = chartTopMargin();
    var top = Math.min(0.5, baseTop + s);
    var volFrac = Ind.vol ? Vol.frac : 0.06;
    var bottom = Math.min(0.5, volFrac + s);
    if (top + bottom > 0.82) {
      var over = top + bottom - 0.82;
      top -= over / 2;
      bottom -= over / 2;
    }
    var opts = { scaleMargins: { top: top, bottom: bottom } };
    try {
      // 真正生效的是 K 线自己那条价格轴：图表级 rightPriceScale 只是默认值，
      // 改了不会动到已经建好的 series（原来成交量收起时的让位就一直没生效）。
      if (Chart.candle && Chart.candle.priceScale) Chart.candle.priceScale().applyOptions(opts);
      else Chart.chart.applyOptions({ rightPriceScale: opts });
    } catch (e) {}
    // 成交量自己的叠加轴：上沿跟着可拖的比例走，底边贴底
    if (Chart.vol) {
      try {
        Chart.chart.priceScale('').applyOptions({
          scaleMargins: { top: Math.max(0.05, 1 - volFrac), bottom: 0 }
        });
      } catch (e) {}
    }
    positionVolSplit();
  }

  function setVolVisible(on, persist) {
    Ind.vol = !!on;
    if (Chart.vol) {
      try { Chart.vol.applyOptions({ visible: !!Ind.vol }); } catch (e) {}
    }
    applyChartMargins();
    paintChartBg();
    if (persist !== false) saveIndPrefs();
  }

  function setMacdVisible(on, persist) {
    Ind.macd = !!on;
    var pane = $('macdPane');
    if (pane) pane.hidden = !Ind.macd || !Chart.macd;
    var split = $('paneSplit');
    if (split) split.hidden = !Ind.macd || !Chart.macd;
    if (Ind.macd && Chart.macd) {
      // PaneSplit.h 还是 0 说明 loadPaneSplit 还没跑（首屏），先保留 CSS 默认高度
      if (PaneSplit.h) applyPaneSplit(PaneSplit.h, false);
      schedulePaneRepaint();
    }
    applyTimeAxis();
    paintChartBg();
    if (Chart.macd && Ind.macd) {
      setTimeout(function () {
        syncRangeFromMain();
        paintChartBg();
      }, 0);
    }
    if (persist !== false) saveIndPrefs();
  }

  // ---------------------------------------------------------------- 副图高度拖动
  // 主图和 MACD 之间一条横向分隔条：按住上下拖，改 MACD 区高度；
  // 往下拖 MACD 变矮、主图变高（小屏幕可以多留 K 线），高度记 localStorage。
  var PaneSplit = { h: 0, drag: null, raf: 0, arm: null, timer: 0 };
  var LS_MACD_H = 'huideng.trade.macdH';

  function paneSplitBounds() {
    var wrap = $('chartWrap');
    var total = (wrap && wrap.clientHeight) || 0;
    var min = 76;
    // 主图至少留 200px（含成交量带），再小就没法看了
    var max = Math.max(min, total - 200);
    return { min: min, max: max };
  }

  function applyPaneSplit(h, persist) {
    var pane = $('macdPane');
    if (!pane) return;
    var b = paneSplitBounds();
    h = Math.round(Math.max(b.min, Math.min(b.max, +h || 0)));
    PaneSplit.h = h;
    pane.style.flex = '0 0 ' + h + 'px';
    if (persist) writeLS(LS_MACD_H, String(h));
  }

  function loadPaneSplit() {
    // 只有用户真的拖过（存了高度）才写死；没存过就用 CSS 默认，
    // 这样窗口变高/变矮时还能跟着 @media 的默认值走。
    var h = parseFloat(readLS(LS_MACD_H));
    if (h > 0) applyPaneSplit(h, false);
  }

  /** 拖动时主图 / 副图都要重量、重画背景和右侧价格轴，收拢到一帧一次。 */
  function schedulePaneRepaint() {
    if (PaneSplit.raf) return;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    PaneSplit.raf = raf(function () {
      PaneSplit.raf = 0;
      paintChartBg();
      drawResize();
    });
  }

  function bindPaneSplit() {
    var split = $('paneSplit');
    var pane = $('macdPane');
    if (!split || !pane) return;

    function stopArm() {
      if (PaneSplit.timer) {
        clearTimeout(PaneSplit.timer);
        PaneSplit.timer = 0;
      }
      PaneSplit.arm = null;
    }

    split.addEventListener('pointerdown', function (e) {
      if (pane.hidden) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      stopArm();
      PaneSplit.arm = { y: e.clientY, h: pane.getBoundingClientRect().height, id: e.pointerId };
      // 长按 220ms 才进入拖动，单击 / 误触不改变高度
      PaneSplit.timer = setTimeout(function () {
        PaneSplit.timer = 0;
        if (!PaneSplit.arm) return;
        PaneSplit.drag = { y: PaneSplit.arm.y, h: PaneSplit.arm.h };
        split.classList.add('is-drag');
        try { split.setPointerCapture(PaneSplit.arm.id); } catch (err) {}
      }, 220);
    });
    split.addEventListener('pointermove', function (e) {
      if (!PaneSplit.drag) {
        if (PaneSplit.arm && Math.abs(e.clientY - PaneSplit.arm.y) > 8) stopArm();
        return;
      }
      e.preventDefault();
      // 往下拖 → MACD 变矮、主图变高
      applyPaneSplit(PaneSplit.drag.h - (e.clientY - PaneSplit.drag.y), false);
      schedulePaneRepaint();
    });
    function end() {
      stopArm();
      if (!PaneSplit.drag) return;
      PaneSplit.drag = null;
      split.classList.remove('is-drag');
      applyPaneSplit(PaneSplit.h, true);
      schedulePaneRepaint();
    }
    split.addEventListener('pointerup', end);
    split.addEventListener('pointercancel', end);

    split.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      var step = e.shiftKey ? 40 : 10;
      applyPaneSplit(PaneSplit.h + (e.key === 'ArrowUp' ? step : -step), true);
      schedulePaneRepaint();
    });

    window.addEventListener('resize', function () {
      // 用户拖过才需要按新窗口高度重新夹一下；没拖过就继续用 CSS 默认
      if (!pane.hidden && PaneSplit.h) applyPaneSplit(PaneSplit.h, false);
    });
  }

  // ---------------------------------------------------------------- 成交量高度拖动
  // 成交量带的上沿一条横线：按住上下拖，改成交量占主图高度的比例。
  function applyVolSplit(frac, persist) {
    frac = Math.max(0.08, Math.min(0.45, +frac || 0));
    Vol.frac = frac;
    applyChartMargins();
    positionVolSplit();
    if (persist) writeLS(LS_VOL_FRAC, String(Math.round(frac * 1000) / 1000));
  }

  function loadVolSplit() {
    var f = parseFloat(readLS(LS_VOL_FRAC));
    if (f > 0) Vol.frac = Math.max(0.08, Math.min(0.45, f));
    applyChartMargins();
    positionVolSplit();
  }

  /** 把成交量上沿的拖拽条放在「成交量带顶部」，宽度让开右侧价格轴。 */
  /** 成交量带右侧的竖向拖拽区：跟着成交量带的顶/底走。 */
  function positionVolSplit() {
    var split = $('volSplit');
    if (!split) return;
    var on = !!Ind.vol && !!Chart.chart;
    split.hidden = !on;
    if (!on) return;
    var h = chartPlotHeight();
    if (!h) { split.hidden = true; return; }
    var axisW = 0;
    try { axisW = Chart.chart.priceScale('right').width() || 0; } catch (e) {}
    split.style.right = Math.max(0, Math.round(axisW)) + 'px';
    split.style.top = Math.round(h * (1 - Vol.frac)) + 'px';
    split.style.height = Math.max(24, Math.round(h * Vol.frac)) + 'px';
  }

  function bindVolSplit() {
    var split = $('volSplit');
    if (!split) return;

    split.addEventListener('pointerdown', function (e) {
      if (!Ind.vol) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      e.preventDefault();
      Vol.drag = { y: e.clientY, frac: Vol.frac, h: chartPlotHeight() || 1 };
      split.classList.add('is-drag');
      try { split.setPointerCapture(e.pointerId); } catch (err) {}
    });
    split.addEventListener('pointermove', function (e) {
      if (!Vol.drag) return;
      e.preventDefault();
      // 往下拖 → 成交量带变矮
      applyVolSplit(Vol.drag.frac - (e.clientY - Vol.drag.y) / Vol.drag.h, false);
    });
    function end() {
      if (!Vol.drag) return;
      Vol.drag = null;
      split.classList.remove('is-drag');
      applyVolSplit(Vol.frac, true);
    }
    split.addEventListener('pointerup', end);
    split.addEventListener('pointercancel', end);

    split.addEventListener('keydown', function (e) {
      if (!Ind.vol) return;
      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
      e.preventDefault();
      var step = e.shiftKey ? 0.06 : 0.02;
      applyVolSplit(Vol.frac + (e.key === 'ArrowUp' ? step : -step), true);
    });
  }

  function bindChartTools() {
    var tools = $('maTools');
    if (tools) {
      tools.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('button') : null;
        if (!b) return;
        if (b.id === 'maAdd') {
          openMaPop(0, b);
          return;
        }
        var p = b.getAttribute('data-ma');
        if (p != null) openMaPop(+p, b);
      });
    }

    var chartBox = $('chart');
    if (chartBox) chartBox.addEventListener('contextmenu', onChartCtx);

    var macdBox = $('chartMacd');
    if (macdBox) {
      macdBox.addEventListener('contextmenu', function (e) {
        e.preventDefault();
        // 手机上长按也只弹副图指标
        openCtx(e.clientX, e.clientY, null);
      });
    }

    var apply = $('maApply');
    if (apply) apply.addEventListener('click', applyMaInput);

    var resetBtn = $('btnReset');
    if (resetBtn) resetBtn.addEventListener('click', resetChart);

    // 力度对比：点开是两个选项（趋势力度 / 平均力度），再点已选中的项就关掉
    var forceBtn = $('btnForce');
    if (forceBtn) {
      forceBtn.addEventListener('click', function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        var menu = $('forcePop');
        if (!menu) return;
        if (!menu.hidden) {
          menu.hidden = true;
          forceBtn.setAttribute('aria-expanded', 'false');
          return;
        }
        closeMenus(menu);
        renderForceMenu();
        menu.hidden = false;
        placePop(menu, forceBtn);
        forceBtn.setAttribute('aria-expanded', 'true');
      });
    }

    var hideMa = $('maHide');
    if (hideMa) {
      hideMa.addEventListener('click', function () {
        if (!Ind.editing) return;
        var m = maByPeriod(Ind.editing);
        if (m) setMaHidden(m.p, !m.hidden);
      });
    }

    var del = $('maDelete');
    if (del) del.addEventListener('click', function () {
      if (Ind.editing) removeMa(Ind.editing);
    });

    var input = $('maCustom');
    if (input) {
      // 软键盘 / 图表手势不要抢走输入框的焦点
      input.addEventListener('pointerdown', function (e) {
        e.stopPropagation();
      });
      input.addEventListener('touchstart', function (e) {
        e.stopPropagation();
      }, { passive: true });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          applyMaInput();
        }
      });
    }

    // 均线数值已经挪到图例里了，这个按钮只剩「添加一条均线」；开着时再点一次收起
    var maToggle = $('maToggle');
    if (maToggle) {
      maToggle.addEventListener('click', function (e) {
        e.stopPropagation();
        var pop = $('maPop');
        if (pop && !pop.hidden && !Ind.editing) {
          closeMenus();
          return;
        }
        openMaPop(0, maToggle);
      });
    }

    // 历史开平仓点 / 画线 / 擦除 / 截图
    var histBtn = $('btnHist');
    if (histBtn) histBtn.addEventListener('click', function () { setHistActive(!Draw.showTrades); });
    var shotBtn = $('btnShot');
    if (shotBtn) shotBtn.addEventListener('click', screenshotChart);
    // 走势图背景：素白 / 墨黑 / 米黄，点按钮在图内右上角弹出选项
    var bgBtn = $('btnBg');
    if (bgBtn) bgBtn.addEventListener('click', function (e) {
      if (e && e.stopPropagation) e.stopPropagation();
      var menu = $('bgPop');
      if (!menu) return;
      if (!menu.hidden) {
        menu.hidden = true;
        bgBtn.setAttribute('aria-expanded', 'false');
        return;
      }
      closeMenus(menu);
      renderBgMenu();
      placePop(menu, bgBtn);
      bgBtn.setAttribute('aria-expanded', 'true');
    });
    var drawBtn = $('btnDraw');
    if (drawBtn) drawBtn.addEventListener('click', function () {
      setDrawActive(!(Draw.active && Draw.tool === 'free'), 'free');
    });
    var lineBtn = $('btnLine');
    if (lineBtn) lineBtn.addEventListener('click', function () {
      // 可以画多条直线，重新点按钮只是切换工具，不清空旧直线
      var on = Draw.active && Draw.tool === 'line';
      setDrawActive(!on, 'line');
      if (!on) toast('点图上两个点画直线');
    });
    var measureBtn = $('btnMeasure');
    if (measureBtn) measureBtn.addEventListener('click', function () {
      setDrawActive(!(Draw.active && Draw.tool === 'measure'), 'measure');
    });
    var autoBtn = $('btnAutoLine');
    if (autoBtn) autoBtn.addEventListener('click', openAutoLineDlg);
    bindLineDlg();
    bindAutoLineDlg();
    // 手机双击不再作为添加均线入口
    var eraseBtn = $('btnErase');
    if (eraseBtn) eraseBtn.addEventListener('click', eraseDrawings);
    var hideBtn = $('btnHideDraw');
    if (hideBtn) hideBtn.addEventListener('click', toggleDrawHidden);
  }

  // ---------------------------- 手机手势 ----------------------------

  /** 手机：双击走势图打开「添加均线」（长按已经不再弹菜单）。 */
  function bindDoubleTapAddMa() {
    var wrap = $('chartWrap');
    if (!wrap || DRAW_DEV !== 'm') return;
    var last = 0;
    var lx = 0;
    var ly = 0;
    wrap.addEventListener('pointerup', function (e) {
      if (e.pointerType && e.pointerType !== 'touch') return;
      if (Draw.active) return; // 画线 / 测距时两次点击另有含义
      var t = e.target;
      if (t && t.closest && t.closest(
        'button, a, input, textarea, select, #chartInds, .pane-tools, .scale-strip, ' +
        '#maPop, #ctxMenu, #lineMenu, #lineDlg, .modal'
      )) return;
      var pop = $('maPop');
      if (pop && !pop.hidden) return;
      var now = Date.now();
      if (now - last < 340 && Math.abs(e.clientX - lx) < 44 && Math.abs(e.clientY - ly) < 44) {
        last = 0;
        openMaPop(0, $('maToggle') || wrap);
        return;
      }
      last = now;
      lx = e.clientX;
      ly = e.clientY;
    });
  }

  /** 手机：右边缘长按后上下拖，压扁 / 拉伸走势（顶替原来那条看不见的价格轴）。 */
  function bindScaleStrip() {
    var strip = $('scaleStrip');
    if (!strip || DRAW_DEV !== 'm') return;
    var pid = null;

    function stopArm() {
      if (Scale.timer) { clearTimeout(Scale.timer); Scale.timer = 0; }
    }

    function end() {
      stopArm();
      if (!Scale.active) return;
      Scale.active = false;
      strip.classList.remove('is-active');
      pid = null;
      drawSchedule();
    }

    strip.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button > 0) return;
      e.preventDefault();
      e.stopPropagation();
      pid = e.pointerId;
      Scale.startY = e.clientY;
      Scale.startSquash = Scale.squash || 0;
      try { if (strip.setPointerCapture) strip.setPointerCapture(pid); } catch (err) {}
      stopArm();
      Scale.timer = setTimeout(function () {
        Scale.timer = 0;
        Scale.active = true;
        strip.classList.add('is-active');
        if (!Scale.hintShown) {
          Scale.hintShown = true;
          toast('按住后上下拖动，可以压扁 / 拉伸走势');
        }
      }, 200);
    });

    strip.addEventListener('pointermove', function (e) {
      if (!Scale.active) {
        // 还没长按就滑走了：当滑动，不触发压扁
        if (Scale.timer && Math.abs(e.clientY - Scale.startY) > 10) stopArm();
        return;
      }
      e.preventDefault();
      var dy = e.clientY - Scale.startY;
      Scale.squash = Math.max(0, Math.min(0.34, Scale.startSquash + dy / 520));
      applyChartMargins();
      paintChartBg();
      drawSchedule();
    });

    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (type) {
      strip.addEventListener(type, end);
    });
  }

  // 全屏看盘：优先真·全屏（能顺便锁横屏），不支持就用固定层铺满视口
  var FS = { on: false, home: null };

  /** 全屏对象是 .desk-chart：顶部周期栏 + 走势图一起进全屏，横屏后还能选周期。 */
  function fsTarget() {
    var el = document.querySelector ? document.querySelector('.desk-chart') : null;
    return el || $('chartWrap');
  }

  /** iOS 这类没有元素全屏的浏览器：先挂到 body 再 fixed，免得被 .page-track 的 transform 和 overflow 困住。 */
  function fsDetach(el) {
    if (!el || !el.parentNode || FS.home || !document.body) return;
    FS.home = { parent: el.parentNode, next: el.nextSibling };
    try { document.body.appendChild(el); } catch (e) { FS.home = null; }
  }

  function fsAttach(el) {
    if (!FS.home) return;
    try {
      if (FS.home.parent) FS.home.parent.insertBefore(el, FS.home.next || null);
    } catch (e) {}
    FS.home = null;
  }

  function unlockOrientation() {
    try {
      var so = window.screen && window.screen.orientation;
      if (so && typeof so.unlock === 'function') so.unlock();
    } catch (e) {}
  }

  function lockLandscape() {
    try {
      var so = window.screen && window.screen.orientation;
      if (so && typeof so.lock === 'function') {
        var p = so.lock('landscape');
        if (p && p.catch) p.catch(function () {});
      }
    } catch (e) {}
  }

  function fsSync(on) {
    FS.on = !!on;
    if (!FS.on) fsAttach(fsTarget());
    var wrap = fsTarget();
    if (wrap) wrap.classList.toggle('is-fs', FS.on);
    if (document.body && document.body.classList) document.body.classList.toggle('is-fs', FS.on);
    var btn = $('btnFs');
    if (btn) {
      btn.classList.toggle('is-on', FS.on);
      btn.setAttribute('aria-pressed', FS.on ? 'true' : 'false');
      btn.setAttribute('aria-label', FS.on ? '退出全屏' : '全屏查看走势图');
      btn.title = FS.on ? '退出全屏' : '全屏查看走势图';
    }
    // 尺寸变了：图表、背景、画线层都要重新量一次
    setTimeout(function () {
      drawResize();
      paintChartBg();
      syncRangeFromMain();
      syncRightPad();
    }, 60);
    setTimeout(function () {
      drawResize();
      paintChartBg();
      syncRightPad();
    }, 260);
  }

  function toggleChartFullscreen() {
    var el = fsTarget();
    if (!el) return;
    var realFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    if (FS.on) {
      if (realFs) {
        var exit = document.exitFullscreen || document.webkitExitFullscreen;
        try { if (exit) exit.call(document); } catch (e) {}
      }
      fsAttach(el);
      unlockOrientation();
      fsSync(false);
      return;
    }
    var req = el.requestFullscreen || el.webkitRequestFullscreen;
    if (!req) {
      // iOS Safari 没有元素全屏：挂到 body 上再用固定定位铺满，横屏靠用户自己转
      fsDetach(el);
      fsSync(true);
      return;
    }
    try {
      var p = req.call(el, { navigationUI: 'hide' });
      if (p && p.then) {
        p.then(function () { fsSync(true); lockLandscape(); }).catch(function () {
          fsDetach(el);
          fsSync(true);
        });
      } else {
        fsSync(true);
        lockLandscape();
      }
    } catch (e) {
      fsDetach(el);
      fsSync(true);
    }
  }

  function bindFullscreen() {
    var btn = $('btnFs');
    if (btn) {
      btn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        toggleChartFullscreen();
      });
    }
    function sync() {
      var on = !!(document.fullscreenElement || document.webkitFullscreenElement);
      if (on === FS.on) return;
      if (!on) unlockOrientation();
      fsSync(on);
    }
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape' || !FS.on) return;
      // 真全屏时浏览器自己会退出并触发 fullscreenchange
      if (document.fullscreenElement || document.webkitFullscreenElement) return;
      unlockOrientation();
      fsSync(false);
    });
  }

  function bindChartGestures() {
    bindScaleStrip();
    bindFullscreen();
    // 缩放时保持右边那点留白的像素宽度
    if (DRAW_DEV === 'm' && Chart.chart && Chart.chart.timeScale) {
      var ts = Chart.chart.timeScale();
      if (ts.subscribeVisibleLogicalRangeChange) ts.subscribeVisibleLogicalRangeChange(syncRightPad);
    }
  }

  /** 把指标数组画上去：整段就 setData，单根就 update 最后一个点。 */
  function applyIndicators(bars, full) {
    if (!Chart.ready) return;
    var ind = computeIndicators(bars);
    Ind.data = ind;
    Ind.times = [];
    for (var i = 0; i < bars.length; i += 1) Ind.times.push(bars[i].time);

    Ind.ma.forEach(function (m) {
      var s = Chart.ma[m.p];
      if (!s) return;
      var pts = pointsOf(bars, ind.ma[m.p]);
      try {
        if (full) s.setData(pts);
        else if (pts.length) s.update(pts[pts.length - 1]);
      } catch (e) {}
    });

    var dif = pointsOf(bars, ind.dif);
    var dea = pointsOf(bars, ind.dea);
    var hist = histPointsOf(bars, ind.hist);
    if (!Chart.dif) { Chart.clearing = false; return; }
    try {
      if (full) {
        Chart.dif.setData(dif);
        Chart.dea.setData(dea);
        Chart.hist.setData(hist);
      } else if (dif.length) {
        Chart.dif.update(dif[dif.length - 1]);
        Chart.dea.update(dea[dea.length - 1]);
        Chart.hist.update(hist[hist.length - 1]);
      }
    } catch (e) {}
    Chart.clearing = false;
    drawSchedule();
  }

  /**
   * 主图和副图是两张独立的图，右侧价格轴各按自己的刻度文字算宽度：
   * 主图「78,105.58」→ 78px，副图「-35.45」→ 58px，绘图区宽度就差 20px。
   * 同一个时间点在两张图上的 x 因此差十几像素，竖直的十字线接不上 MACD 柱子。
   * 给两边同一个 minimumWidth，绘图区就等宽了。返回 true 表示这次真的改了宽度。
   */
  function syncPaneWidths() {
    if (!Chart.chart || !Chart.macd) return false;
    try {
      var a = Chart.chart.priceScale('right');
      var b = Chart.macd.priceScale('right');
      var wa = a.width();
      var wb = b.width();
      if (!(wa >= 0) || !(wb >= 0)) return false;
      if (Math.abs(wa - wb) < 1) return false;
      var w = Math.max(wa, wb);
      a.applyOptions({ minimumWidth: w });
      b.applyOptions({ minimumWidth: w });
      return true;
    } catch (e) {}
    return false;
  }

  /**
   * 图表底色：已走出 K 线的区域 #EEE7D4，右侧还没有走势的空区用页面底 #F4ECD9，
   * 分界就是最后一根（正在走的那根）K 线的右边缘。
   * 主图和副图各画一条，两张图的横坐标一致，分界线也就对得上。
   */
  function paintChartBg() {
    var widthsChanged = syncPaneWidths();
    paintPaneBg('chart', Chart.chart);
    paintPaneBg('chartMacd', Chart.macd);
    // 缩放/平移时实时价标签要立刻跟着价格轴走，不能等下一次行情刷新
    updatePriceTag();
    schedulePriceTag();
    drawSchedule();
    drawPriceAxis();
    positionVolSplit();
    if (widthsChanged) {
      // 价格轴宽度变了，绘图区要等库重排一帧，再补一次底色和浮标
      setTimeout(function () {
        paintPaneBg('chart', Chart.chart);
        paintPaneBg('chartMacd', Chart.macd);
        updatePriceTag();
        drawSchedule();
        drawPriceAxis();
        positionVolSplit();
      }, 60);
    }
  }

  // 图表库自己渲染/自动缩放是在下一帧，等它画完再补一次价格标签位置
  var tagRaf = 0;
  function schedulePriceTag() {
    if (tagRaf) return;
    var raf = window.requestAnimationFrame || function (fn) { return setTimeout(fn, 16); };
    tagRaf = raf(function () {
      tagRaf = raf(function () {
        tagRaf = 0;
        updatePriceTag();
        drawPriceAxis();
      });
    });
  }

  /**
   * 右侧价格刻度：自己画横向虚线和价格数字，控制在 5～6 条，不要像库自带那样挤满。
   * 数字写在右侧那条价格轴的宽度里；那条轴本身还是上下拖拽的压扁 / 拉伸区。
   */
  function nicePriceStep(raw) {
    if (!(raw > 0)) return 0;
    var p = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var n = raw / p;
    var m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
    return m * p;
  }

  function drawPriceAxis() {
    var cv = $('axisLayer');
    if (!cv || typeof cv.getContext !== 'function' || !Chart.ready || !Chart.chart || !Chart.candle) return;
    var box = $('chart');
    if (!box) return;
    var w = Math.max(1, box.clientWidth || 0);
    var h = Math.max(1, box.clientHeight || 0);
    var dpr = window.devicePixelRatio || 1;
    var pw = Math.round(w * dpr);
    var ph = Math.round(h * dpr);
    if (cv.width !== pw || cv.height !== ph) {
      cv.width = pw;
      cv.height = ph;
    }
    var ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    var scaleW = 0;
    try {
      scaleW = Chart.chart.priceScale('right').width() || 0;
    } catch (e) {}
    if (scaleW < 30) return; // 手机上不画（右边缘是手势带）
    var plotW = Math.max(1, w - scaleW);

    var top;
    var bottom;
    try {
      top = Chart.candle.coordinateToPrice(0);
      bottom = Chart.candle.coordinateToPrice(h);
    } catch (e) {
      return;
    }
    if (!Number.isFinite(top) || !Number.isFinite(bottom) || top <= bottom) return;

    var step = nicePriceStep((top - bottom) / 5);
    if (!(step > 0)) return;

    // 工具已经贴到最右边，价格轴顶端那 1 条刻度会被工具图标压住，直接不画
    var headBottom = 0;
    var inds = $('chartInds');
    if (inds) {
      try {
        headBottom = inds.getBoundingClientRect().bottom - box.getBoundingClientRect().top;
      } catch (e) {}
    }
    var minY = Math.max(12, headBottom + 4);

    ctx.save();
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.lineWidth = 1;
    var start = Math.ceil(bottom / step) * step;
    var t = chartTheme();
    for (var v = start; v <= top + step * 1e-6; v += step) {
      var y = Chart.candle.priceToCoordinate(v);
      if (y == null || !Number.isFinite(y) || y < minY || y > h - 10) continue;
      var yy = Math.round(y) + 0.5;
      ctx.strokeStyle = t.axisGrid;
      ctx.setLineDash([3, 4]);
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(plotW, yy);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = t.axisText;
      ctx.fillText(fmtAxis(v), plotW + 7, yy);
    }
    ctx.restore();
  }

  /** 已走出 K 线的区域右边界（最后一根 K 线的右沿），背景分界和截图底色都用它。 */
  function chartBgEdge(box, chart) {
    var w = (box && box.clientWidth) || 0;
    var edge = 0;
    var bars = state.bars || [];
    if (chart && bars.length) {
      var ts = chart.timeScale();
      var x = ts && typeof ts.timeToCoordinate === 'function'
        ? ts.timeToCoordinate(bars[bars.length - 1].time)
        : null;
      if (x != null) {
        var opts = ts.options ? ts.options() : null;
        var bs = (opts && opts.barSpacing) || 6;
        edge = Math.round(x + bs / 2);
      }
    }
    if (edge < 0) edge = 0;
    if (edge > w) edge = w;
    return edge;
  }

  function paintPaneBg(id, chart) {
    var box = $(id);
    if (!box || !chart) return;
    var t = chartTheme();
    var edge = chartBgEdge(box, chart);
    var bg = 'linear-gradient(90deg, ' + t.kBg + ' 0, ' + t.kBg + ' ' + edge +
      'px, ' + t.emptyBg + ' ' + edge + 'px)';
    if (box.style.background !== bg) box.style.background = bg;
  }

  /**
   * 右侧价格轴隐藏后，用图表内的浮层标签显示「当前价」和「十字线价格」。
   * 标签贴着绘图区右边界，不占宽度，横轴能多看好几根 K 线。
   */
  function chartBoxHeight() {
    var box = $('chart');
    return (box && box.clientHeight) || 0;
  }

  /** 绘图区高度：扣掉主图底部的时间轴，浮标不要盖到时间刻度上。 */
  function chartPlotHeight() {
    var h = chartBoxHeight();
    if (!h) return 0;
    try {
      var ts = Chart.chart && Chart.chart.timeScale();
      var th = ts && typeof ts.height === 'function' ? ts.height() : 0;
      if (th > 0 && th < h) h -= th;
    } catch (e) {}
    return h;
  }

  function placeChartTag(tag, y) {
    var h = chartPlotHeight();
    if (!h || !Number.isFinite(y) || y < 0 || y > h) { tag.hidden = true; return false; }
    tag.hidden = false;
    tag.style.top = Math.max(9, Math.min(h - 9, y)) + 'px';
    return true;
  }

  function updatePriceTag() {
    var tag = $('priceTag');
    if (!tag) return;
    var last = state.bars[state.bars.length - 1];
    var price = last ? +last.close : 0;
    if (!Chart.candle || typeof Chart.candle.priceToCoordinate !== 'function' || !price) {
      tag.hidden = true;
      return;
    }
    var y = null;
    try { y = Chart.candle.priceToCoordinate(price); } catch (e) {}
    if (y == null || !Number.isFinite(y) || !placeChartTag(tag, y)) return;
    tag.textContent = fmtAxis(price);
    var pct = +state.chartPct || 0;
    tag.classList.toggle('is-up', pct >= 0);
    tag.classList.toggle('is-down', pct < 0);
  }

  /**
   * 十字线价格浮标：鼠标在主图上就显示，包括右侧还没走出 K 线的空白区。
   * 空白区没有 time / seriesData，但有鼠标坐标，价格直接用坐标换算，
   * 这样「未来区」也能看到指针所在位置的价位。
   */
  function updateHoverTag(param, onMain) {
    var tag = $('hoverTag');
    if (!tag) return;
    var priceTag = $('priceTag');
    if (!onMain || !param || !param.point || !Chart.candle) {
      tag.hidden = true;
      if (priceTag) updatePriceTag();
      return;
    }
    var price = null;
    try { price = Chart.candle.coordinateToPrice(param.point.y); } catch (e) {}
    if (!Number.isFinite(price) || !placeChartTag(tag, param.point.y)) {
      tag.hidden = true;
      if (priceTag) updatePriceTag();
      return;
    }
    if (priceTag) priceTag.hidden = false;
    tag.textContent = fmtAxis(price);
  }

  // ---------------------------------------------------------------- 视口保持
  // 换周期时图表默认会 fitContent：把新周期的 1000 根全塞进屏幕，K 线缩成一条条
  // 细线一直铺到右边界，用户之前放大的位置就丢了。这里在切换前记下「可见根数」
  //（宽度不变时它就等于蜡烛宽度）和「右边界时间」，新周期数据到了按这两样还原：
  // 根数不变 → 蜡烛宽度不变；右边界时间不变 → 看到的位置不跳。
  // 贴着最新价时额外记住右侧留白，切完仍是「最新一根 + 同样多根空位」。

  /** 逻辑下标 → 时间（秒）；下标落在数据外时按周期步长外推，右侧留白也算得出来。 */
  function barTimeAt(bars, step, idx) {
    var last = bars.length - 1;
    if (idx <= 0) return bars[0].time + idx * step;
    if (idx >= last) return bars[last].time + (idx - last) * step;
    var i = Math.floor(idx);
    return bars[i].time + (idx - i) * step;
  }

  /** 时间（秒）→ 逻辑下标，允许小数和越界（数据外的部分按步长外推）。 */
  function logicalAtTime(bars, step, t) {
    var last = bars.length - 1;
    if (t <= bars[0].time) return (t - bars[0].time) / step;
    if (t >= bars[last].time) return last + (t - bars[last].time) / step;
    var lo = 0;
    var hi = last;
    while (hi - lo > 1) {
      var mid = (lo + hi) >> 1;
      if (bars[mid].time <= t) lo = mid;
      else hi = mid;
    }
    return lo + (t - bars[lo].time) / step;
  }

  /** 切换周期前调一次：记下可见根数、右边界时间、右侧留白。 */
  function captureView() {
    if (!Chart.chart || state.bars.length < 3) return null;
    var r = null;
    try { r = Chart.chart.timeScale().getVisibleLogicalRange(); } catch (e) {}
    if (!r || !Number.isFinite(r.from) || !Number.isFinite(r.to) || r.to <= r.from) return null;
    var step = (TF_MS[state.iv] || 60000) / 1000;
    var last = state.bars.length - 1;
    return {
      count: r.to - r.from,           // 可见根数 = 蜡烛宽度
      to: barTimeAt(state.bars, step, r.to),
      atEnd: r.to >= last,            // 右边界在最新一根或它右侧的留白里
      // 右侧留白按实际根数记：用户可以拖出很大的留白，不能夹到 rightOffset
      offset: Math.max(0, r.to - last)
    };
  }

  /**
   * 新周期数据画上去之后调：根数不变、右边界停在原来的时间上。
   * 返回 false 表示没有待还原的视口（首次加载照旧铺满全图）。
   */
  function applyViewRestore() {
    if (!state.view) return false;
    // 历史是整页拉回来的（PAGE 根）。不足半页多半是换周期后 WS 先推来的一两根，
    // 拿它换算时间没有意义，先留着视口，等整页数据到了再还原。
    if (!Chart.chart) return false;
    if (state.bars.length < PAGE / 2) {
      // 这个周期本来就没几根（月线/多日线）：旧视口比数据还宽，
      // 留着只会得到「左边一大片空地」，直接丢掉让 settleView 铺满
      state.view = null;
      return false;
    }
    var v = state.view;
    state.view = null; // 只还原一次；之后 WS 推送、补历史仍按原来的逻辑保持视口

    var step = (TF_MS[state.iv] || 60000) / 1000;
    var last = state.bars.length - 1;

    // 视口宽度（根数）按原样保留：它就是蜡烛宽度，不能因为数据不够就先改它
    var count = v.count;
    // 上一个周期的视口比这个周期全部数据还宽（比如 1 分钟切月线），
    // 还原出来左边是一大片空地、K 线挤在右边，不如直接铺满
    if (!(count > 0) || count > state.bars.length) return false;
    var to;
    if (v.atEnd) {
      // 右边界原来在最新一根右侧：把这段留白按同样的根数搬过来，
      // 拖出几十根留白也照搬，最后一根到右边界的距离（像素）才不变
      to = last + v.offset;
    } else {
      to = logicalAtTime(state.bars, step, v.to);
    }
    var from = to - count;

    // 目标时间比已拉到的第一根还早：右边界整段落在数据外，先贴住最早的数据显示，
    // 不然是一张空白图（更早的历史补上来后 loadOlderBars 会右移视口）。
    if (to < 0) {
      from = 0;
      to = Math.min(count, last + RIGHT_OFFSET);
    }
    if (to <= from) return false;

    var ts = Chart.chart.timeScale();
    var pin = function () {
      try { ts.setVisibleLogicalRange({ from: from, to: to }); } catch (e) {}
    };
    pin();
    // setData 之后图表还可能自动贴到最新一根定位一帧，同步设置的视口会被盖掉，下一帧再钉一次
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(pin);
    return true;
  }

  /**
   * 手机右侧留白按「像素」算：约 22px，缩放时换算成对应的根数改 rightOffset。
   * 用根数写死不行——放大后同样根数会变成一大块空白，缩小后又会贴边。
   */
  var RightPad = { px: 22, busy: false };

  function syncRightPad() {
    if (DRAW_DEV !== 'm' || !Chart.chart || RightPad.busy) return;
    var ts = Chart.chart.timeScale();
    var opts = ts.options ? ts.options() : null;
    if (!opts || !opts.barSpacing) return;
    var want = Math.max(2, Math.min(240, Math.round(RightPad.px / opts.barSpacing)));
    if (Math.abs(want - (+opts.rightOffset || 0)) < 2) return;
    RightPad.busy = true;
    try { ts.applyOptions({ rightOffset: want }); } catch (e) {}
    RightPad.busy = false;
  }

  /** 图表换了一批数据之后：换周期就回到原视口，首次加载才铺满全图。 */
  function settleView() {
    if (!Chart.chart || !state.bars.length) return;
    if (applyViewRestore()) {
      state.firstLoad = false;
      return;
    }
    // 视口还在等整页数据（见 applyViewRestore 的 PAGE/2 门槛）：先别铺满全图，
    // 否则会先闪一下整页、再跳回原视口。
    if (state.view) return;
    if (state.firstLoad && state.bars.length > 2) {
      Chart.chart.timeScale().fitContent();
      state.firstLoad = false;
      // fitContent 会一路铺到右边界；手机上补一段留白，K 线不要贴着屏幕边
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(syncRightPad);
      else syncRightPad();
    }
  }

  function chartSet(bars) {
    if (!Chart.ready || !bars.length) return;
    try {
      Chart.candle.setData(bars);
      Chart.vol.setData(bars.map(function (b) {
        return { time: b.time, value: b.volume, color: volColor(b) };
      }));
      var last = bars[bars.length - 1];
      var ct = chartTheme();
      Chart.candle.applyOptions({ priceLineColor: last.close >= last.open ? ct.up : ct.down });
      applyIndicators(bars, true);
      refreshLegend();
    } catch (e) {
      // 极端情况下时间重复/乱序，别把整个图卡死
    }
    paintChartBg();
    updatePriceTag();
    crosshairReanchor();
  }

  function chartUpdate(bar) {
    if (!Chart.ready) return;
    try {
      Chart.candle.update(bar);
      Chart.vol.update({ time: bar.time, value: bar.volume, color: volColor(bar) });
      var ct = chartTheme();
      Chart.candle.applyOptions({ priceLineColor: bar.close >= bar.open ? ct.up : ct.down });
      // 指标要跟着最后一根重算（EMA 是递推的，不能只改这一根）
      applyIndicators(state.bars, false);
    } catch (e) {
      // update 只接受不早于最后一根的时间，顺序被打乱就整段重画
      chartSet(state.bars);
    }
    paintChartBg();
    updatePriceTag();
    crosshairReanchor();
  }

  // ---------------------------------------------------------------- 账户
  function newGuest() {
    return {
      cash: INITIAL_CASH,
      baseCash: INITIAL_CASH,
      totalTrades: 0,
      positions: [],
      orders: [],
      history: [],
      lastPrice: 0
    };
  }

  function loadGuest() {
    var raw = readLS(LS.guest);
    if (raw) {
      try {
        var a = JSON.parse(raw);
        if (a && typeof a.cash === 'number') {
          a.positions = a.positions || [];
          a.orders = a.orders || [];
          a.history = a.history || [];
          normalizePositions(a);
          // 老账户没有这两个字段：本金按 10 万算，累计单数用历史补上
          if (!Number.isFinite(+a.baseCash) || +a.baseCash <= 0) a.baseCash = INITIAL_CASH;
          if (!Number.isFinite(+a.totalTrades)) {
            a.totalTrades = a.history.filter(function (h) {
              return h && (h.type === 'close' || h.type === 'liquidated');
            }).length;
          }
          return a;
        }
      } catch (e) {}
    }
    return newGuest();
  }

  /**
   * 同一方向只留一单：老版本把每次开仓都存成独立持仓，这里在读取时合并，
   * 数量与保证金相加，开仓价改成「总成本 / 总数量」的加权均价。
   */
  function normalizePositions(a) {
    var groups = {};
    var out = [];
    (a.positions || []).forEach(function (p) {
      if (!p || (p.side !== 'long' && p.side !== 'short')) return;
      var g = groups[p.side];
      if (!g) {
        g = groups[p.side] = {
          id: p.id, side: p.side, qty: 0, entry: p.entry || 0,
          margin: 0, openFee: 0, openedAt: p.openedAt || 0, cost: 0
        };
        out.push(g);
      }
      var q = +p.qty || 0;
      g.qty += q;
      g.margin += +p.margin || 0;
      g.openFee += +p.openFee || 0;
      g.cost += (+p.entry || 0) * q;
      if (p.openedAt && (!g.openedAt || p.openedAt < g.openedAt)) g.openedAt = p.openedAt;
    });
    out.forEach(function (g) {
      g.qty = round6(g.qty);
      g.margin = round6(g.margin);
      g.openFee = round6(g.openFee);
      g.entry = g.qty > 0 ? round(g.cost / g.qty, 8) : g.entry;
      delete g.cost;
    });
    a.positions = out;
  }

  function saveAccount() {
    if (Account.mode === 'guest') {
      writeLS(LS.guest, JSON.stringify(Account.data));
    }
  }

  // 云端账户最近一次成功快照：网络短暂中断时先用它顶上，避免页面显示成本机
  // 账户的 100,000 / 0 单，看起来像“登录了但数据全丢了”。
  var LS_CACHE = 'huideng.trade.cache';

  function cacheCloud() {
    if (Account.mode !== 'cloud' || !Account.data) return;
    try {
      writeLS(LS_CACHE, JSON.stringify({
        u: Account.username || '',
        at: Date.now(),
        data: Account.data
      }));
    } catch (e) {}
  }

  function loadCloudCache() {
    if (Account.mode !== 'cloud') return;
    var raw = readLS(LS_CACHE);
    if (!raw) return;
    try {
      var c = JSON.parse(raw);
      if (c && c.u === (Account.username || '') && c.data && typeof c.data.cash === 'number') {
        c.data.positions = c.data.positions || [];
        c.data.orders = c.data.orders || [];
        c.data.history = c.data.history || [];
        Account.data = c.data;
      }
    } catch (e) {}
  }

  function api(action, params) {
    var body = { action: action, token: Account.token };
    if (params) Object.keys(params).forEach(function (k) { body[k] = params[k]; });
    return fetch(cfg.api, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + cfg.key,
        'x-device-id': 'web'
      },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) throw err('HTTP ' + res.status);
      return res.json();
    }).then(function (j) {
      if (!j.ok) throw err(j.error);
      return j;
    }, function (e) {
      if (e && e.code) throw e;
      throw err('network');
    });
  }

  /** 拉云端账户；网络抖动自动重试 3 次，失败时保留本地缓存快照。 */
  function loadCloudState(announce) {
    function attempt(n) {
      return api('tradeState', {}).then(function (j) {
        Account.data = j.account;
        renderAll();
        cloudDrawPull();
        cloudWatchPull();
        if (announce) toast('交易记录已同步');
      }).catch(function (e) {
        if (e && e.code === 'unauthorized') {
          dropAuth();
          toast('需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007');
          return;
        }
        if (e && e.code === 'network' && n < 3) {
          return new Promise(function (resolve) {
            setTimeout(resolve, 700 * (n + 1));
          }).then(function () { return attempt(n + 1); });
        }
        toast('交易记录同步失败：' + msgOf(e && e.code) + '，可在「交易复盘」页点「同步交易记录」');
      });
    }
    return attempt(0);
  }

  function syncAccount() {
    if (Account.mode !== 'cloud') {
      toast('当前是本机账户，无需同步');
      return;
    }
    toast('正在同步交易记录…');
    loadCloudState(true);
    // 复盘页的「同步交易记录」按钮也在用这条路径，同步完成后让它重读一次
    window.setTimeout(function () { tellReview('review:refresh'); }, 1800);
  }

  /**
   * 账户 / 持仓的估值价：模拟盘只做 BTC，永远用 BTC ticker 的价。
   * 不能退回 state.price —— 看股票时它是股票价，会把 BTC 持仓的收益率算成天文数字。
   */
  function tradeMark() {
    var p = +state.tradePrice;
    if (Number.isFinite(p) && p > 0) return p;
    return state.symbol === SYMBOL ? (+state.price || 0) : 0;
  }

  function unrealized(pos, mark) {
    if (!mark) return 0;
    var diff = pos.side === 'short' ? (pos.entry - mark) : (mark - pos.entry);
    return diff * pos.qty * PNL_MULT;
  }

  function equity(mark) {
    var a = Account.data;
    if (!a) return 0;
    var sum = a.cash;
    (a.positions || []).forEach(function (p) { sum += p.margin + unrealized(p, mark || tradeMark()); });
    return sum;
  }

  // ---- 本机账户：与 cloudfunctions/api/trade.js 完全同一套规则 ----

  /**
   * 同方向还没平仓的持仓合并成一单：数量、保证金、手续费相加，
   * 开仓价按「总成本 / 总数量」算加权均价，并保留第一次开仓的 posId。
   */
  function localAddPosition(a, side, qty, price, margin, fee) {
    var existing = null;
    for (var i = 0; i < a.positions.length; i += 1) {
      if (a.positions[i].side === side) { existing = a.positions[i]; break; }
    }
    if (existing) {
      var total = round6(existing.qty + qty);
      if (total > 0) {
        existing.entry = round((existing.entry * existing.qty + price * qty) / total, 8);
      }
      existing.qty = total;
      existing.margin = round6((+existing.margin || 0) + margin);
      existing.openFee = round6((+existing.openFee || 0) + fee);
      return existing.id;
    }
    var posId = uid();
    a.positions.push({
      id: posId,
      side: side,
      qty: qty,
      entry: price,
      margin: margin,
      openFee: fee,
      openedAt: Date.now()
    });
    return posId;
  }

  function localPlace(o) {
    var a = Account.data;
    var qty = round6(o.qty);
    var price = round2(o.price);
    if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) throw err('bad_qty');
    if (!Number.isFinite(price) || price <= 0) throw err('bad_price');
    if (price * qty < MIN_NOTIONAL) throw err('min_notional');

    if (o.kind === 'limit') {
      a.orders.push({ id: uid(), side: o.side, price: price, qty: qty, createdAt: Date.now() });
      saveAccount();
      return;
    }

    var fee = price * qty * FEE;
    var margin = price * qty;
    // 100% 时价格可能在点击后跳了一点：差额在 0.5% 内就按可用余额截一下，直接成交
    if (a.cash < margin + fee) {
      var maxQ = Math.floor((a.cash / (price * (1 + FEE))) * 1e6) / 1e6;
      if (maxQ > 0 && qty <= maxQ * 1.005 + 1e-6) {
        qty = maxQ;
        fee = price * qty * FEE;
        margin = price * qty;
      }
    }
    if (a.cash < margin + fee) throw err('insufficient_balance');
    a.cash = round6(a.cash - margin - fee);
    var posId = localAddPosition(a, o.side, qty, price, margin, fee);
    pushHistory({ type: 'open', side: o.side, qty: qty, price: price, fee: fee, pnl: 0, posId: posId });
    saveAccount();
  }

  function localClose(id, price, pct) {
    var a = Account.data;
    var idx = -1;
    a.positions.forEach(function (p, i) { if (p.id === id) idx = i; });
    if (idx < 0) throw err('not_found');
    var p = a.positions[idx];
    pct = (pct == null || !(+pct > 0)) ? 1 : Math.min(1, +pct);
    var qty = round6(p.qty * pct);
    if (qty <= 0) throw err('bad_qty');
    var diff = p.side === 'short' ? (p.entry - price) : (price - p.entry);
    var pnl = diff * qty * PNL_MULT;
    var marginPart = p.margin * pct;
    var fee = price * qty * FEE;
    var proceeds = marginPart + pnl - fee;
    if (proceeds < 0) proceeds = 0;
    a.cash = round6(a.cash + proceeds);
    if (pct >= 1 - 1e-9) {
      a.positions.splice(idx, 1);
    } else {
      p.qty = round6(p.qty - qty);
      p.margin = round6(p.margin - marginPart);
    }
    pushHistory({
      type: 'close', side: p.side, qty: qty, price: price,
      fee: fee, pnl: pnl, posId: p.id
    });
    a.totalTrades = (+a.totalTrades || 0) + 1;
    saveAccount();
  }

  function localMatch(price) {
    var a = Account.data;
    var changed = false;
    var i;

    for (i = a.orders.length - 1; i >= 0; i--) {
      var o = a.orders[i];
      var hit = o.side === 'long' ? price <= o.price : price >= o.price;
      if (!hit) continue;
      var fee = price * o.qty * FEE;
      var margin = price * o.qty;
      if (a.cash < margin + fee) { a.orders.splice(i, 1); changed = true; continue; }
      a.orders.splice(i, 1);
      a.cash = round6(a.cash - margin - fee);
      var orderPosId = localAddPosition(a, o.side, o.qty, price, margin, fee);
      pushHistory({ type: 'open', side: o.side, qty: o.qty, price: price, fee: fee, pnl: 0, posId: orderPosId });
      changed = true;
    }

    for (i = a.positions.length - 1; i >= 0; i--) {
      var p = a.positions[i];
      if (p.margin + unrealized(p, price) > 0) continue;
      a.positions.splice(i, 1);
      pushHistory({ type: 'liquidated', side: p.side, qty: p.qty, price: price, fee: 0, pnl: -p.margin, posId: p.id });
      a.totalTrades = (+a.totalTrades || 0) + 1;
      toast('有一笔持仓已逐仓强平');
      changed = true;
    }

    if (changed) saveAccount();
    return changed;
  }

  function pushHistory(item) {
    var a = Account.data;
    item.id = uid();
    item.at = Date.now();
    a.history.unshift(item);
    if (a.history.length > MAX_HISTORY) a.history.length = MAX_HISTORY;
  }

  // ---- 对外的四件事（本机 / 云端同一接口） ----

  function place(o) {
    if (Account.mode === 'guest') {
      localPlace(o);
      renderAll();
      return Promise.resolve();
    }
    return api('tradePlace', {
      kind: o.kind, side: o.side, qty: o.qty,
      price: o.price, limitPrice: o.limitPrice || 0
    }).then(function (j) {
      Account.data = j.account;
      renderAll();
    });
  }

  function closePos(id, price, pct) {
    pct = (pct == null || !(+pct > 0)) ? 1 : Math.min(1, +pct);
    if (Account.mode === 'guest') {
      localClose(id, price, pct);
      renderAll();
      return Promise.resolve();
    }
    return api('tradeClose', { positionId: id, price: price, pct: pct }).then(function (j) {
      Account.data = j.account;
      renderAll();
    });
  }

  function cancel(id) {
    if (Account.mode === 'guest') {
      var a = Account.data;
      a.orders = a.orders.filter(function (o) { return o.id !== id; });
      saveAccount();
      renderAll();
      return Promise.resolve();
    }
    return api('tradeCancel', { orderId: id }).then(function (j) {
      Account.data = j.account;
      renderAll();
    });
  }

  var lastSync = 0;
  function maybeSync(price) {
    if (!price || !Account.data) return;
    var hasOrders = (Account.data.orders || []).length > 0;
    var hasPos = (Account.data.positions || []).length > 0;
    if (!hasOrders && !hasPos) return;

    if (Account.mode === 'guest') {
      if (hasOrders || hasPos) localMatch(price);
      return;
    }
    if (Date.now() - lastSync < SYNC_MS) return;
    lastSync = Date.now();
    api('tradeSync', { price: price }).then(function (j) {
      Account.data = j.account;
      renderAll();
    }).catch(function (e) {
      if (e && e.code === 'unauthorized') dropAuth();
    });
  }

  function showErr(e) {
    var code = e && e.code ? e.code : (e && e.message ? e.message : '');
    if (code === 'unauthorized') {
      dropAuth();
      toast('需要重新登录：请用姓名和手机号后6位登录；如果登录不上，请联系管理员微信 liyankun007');
      return;
    }
    if (code === 'insufficient_balance') {
      // 云端才是权威余额；本机显示可能过期，提示同步而不是反复自动拉
      toast('可用余额可能不是最新，可在「交易复盘」页点「同步交易记录」后再试');
      return;
    }
    toast(msgOf(code));
  }

  // ---------------------------------------------------------------- 认证
  function restoreAuth() {
    var token = readLS(LS.token);
    if (!token) return false;
    Account.token = token;
    Account.username = readLS(LS.user) || '';
    Account.mode = 'cloud';
    loadCloudCache();
    return true;
  }

  /** 重置资金：金额可选（默认 10 万），清掉持仓/挂单，历史成交、总单数和胜率保留。 */
  var RESET_MIN = 100;
  var RESET_MAX = 100000000;
  var RESET_DEFAULT = 100000;

  /* ---------------- 我的名字：注释 / 提问 / 回复的署名 ---------------- */

  var DISPLAY_NAME_KEY = 'chan:anno:name';

  function currentDisplayName() {
    try {
      var saved = String(localStorage.getItem(DISPLAY_NAME_KEY) || '').trim();
      if (saved) return saved.replace(/^@+/, '');
      return String(readLS(LS.user) || '').trim().replace(/^@+/, '');
    } catch (e) {
      return '';
    }
  }

  function openNameModal() {
    var m = $('nameModal');
    if (!m) return;
    var input = $('displayNameInput');
    if (input) input.value = currentDisplayName();
    if ($('nameErr')) $('nameErr').textContent = '';
    m.hidden = false;
    setTimeout(function () {
      if (!input) return;
      input.focus();
      if (input.select) input.select();
    }, 30);
  }

  function closeNameModal() {
    var m = $('nameModal');
    if (m) m.hidden = true;
  }

  function saveDisplayName() {
    var input = $('displayNameInput');
    var name = String((input && input.value) || '')
      .replace(/^@+/, '')
      .trim()
      .slice(0, 20);
    if (!name) {
      if ($('nameErr')) $('nameErr').textContent = '请输入名字';
      if (input) input.focus();
      return;
    }
    try {
      localStorage.setItem(DISPLAY_NAME_KEY, name);
    } catch (e) {}
    closeNameModal();
    toast('名字已保存');
    var cid = readLS('chan:anno:id');
    var csecret = readLS('chan:anno:secret');
    if (!cid || !csecret) return;
    api('updateChanDisplayName', {
      clientId: cid,
      clientSecret: csecret,
      name: name
    }).then(function (j) {
      // 清掉注释缓存并让读书会 iframe 重新拉一次，旧注释也换成新名字
      try {
        var keys = [];
        for (var i = 0; i < localStorage.length; i += 1) {
          var k = localStorage.key(i);
          if (k && k.indexOf('chan:anno:cache:') === 0) keys.push(k);
        }
        for (var n = 0; n < keys.length; n += 1) localStorage.removeItem(keys[n]);
      } catch (e) {}
      var frame = $('chanFrame');
      if (frame && frame.getAttribute('src')) {
        try {
          var h = frame.contentWindow.location.hash || '';
          var base = frame.src.split('#')[0].split('?')[0];
          frame.src = base + '?embed=1&nc=' + Date.now() + h;
        } catch (e2) {}
      }
      if (j && j.skipped) toast('名字已保存；旧内容下次刷新会更新');
    }).catch(function () {
      toast('名字已保存（旧内容改名失败，新内容会用新名字）');
    });
  }

  function openReset() {
    var m = $('resetModal');
    if (!m) return;
    if ($('resetAmount')) $('resetAmount').value = String(RESET_DEFAULT);
    if ($('resetErr')) $('resetErr').textContent = '';
    m.hidden = false;
    setTimeout(function () {
      var input = $('resetAmount');
      if (input && input.focus) input.focus();
    }, 30);
  }

  function closeReset() {
    var m = $('resetModal');
    if (m) m.hidden = true;
  }

  function readResetAmount() {
    var raw = ($('resetAmount') && $('resetAmount').value) || '';
    var amount = parseFloat(String(raw).replace(/[,\s]/g, ''));
    if (!Number.isFinite(amount) || amount < RESET_MIN || amount > RESET_MAX) return null;
    return Math.round(amount * 100) / 100;
  }

  function pushResetEvent(amount) {
    try {
      var raw = window.localStorage.getItem('huideng.trade.resets');
      var list = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list)) list = [];
      list.push({ at: Date.now(), amount: amount });
      if (list.length > 50) list = list.slice(-50);
      window.localStorage.setItem('huideng.trade.resets', JSON.stringify(list));
    } catch (e) {}
  }

  function doReset() {
    var amount = readResetAmount();
    var errBox = $('resetErr');
    if (amount == null) {
      if (errBox) errBox.textContent = '请输入 ' + group(RESET_MIN, 0) + ' ~ ' + group(RESET_MAX, 0) + ' 之间的金额';
      return;
    }
    var btn = $('resetSubmit');
    if (btn) btn.disabled = true;
    if (Account.mode === 'guest') {
      var a = Account.data;
      a.cash = amount;
      a.baseCash = amount;
      a.positions = [];
      a.orders = [];
      a.lastPrice = 0;
      saveAccount();
      pushResetEvent(amount);
      renderAll();
      closeReset();
      if (btn) btn.disabled = false;
      toast('资金已重置为 ' + group(amount, 2) + '，历史与总单数保留');
      tellReview('review:refresh');
      return;
    }
    api('tradeReset', { amount: amount }).then(function (j) {
      Account.data = j.account;
      pushResetEvent(amount);
      renderAll();
      closeReset();
      toast('资金已重置为 ' + group(amount, 2) + '，历史与总单数保留');
      tellReview('review:refresh');
    }).catch(showErr).then(function () {
      if (btn) btn.disabled = false;
    });
  }

  function dropAuth() {
    dropLS(LS.token);
    dropLS(LS.user);
    try { localStorage.removeItem('huideng.trade.avatar'); } catch (e) {}
    Account.token = '';
    Account.username = '';
    Account.mode = 'guest';
    Account.data = loadGuest();
    renderAll();
    applyTradeAvatar('');
  }

  function doAuth(username, password) {
    var mustChange = false;
    return api('tradeLogin', { username: username, password: password }).then(function (j) {
      mustChange = j.mustChangePassword === true;
      Account.token = j.token;
      Account.username = j.username || username;
      Account.mode = 'cloud';
      writeLS(LS.token, j.token);
      writeLS(LS.user, Account.username);
      try {
        if (Account.username) localStorage.setItem('chan:anno:name', Account.username);
      } catch (e) {}
      return loadCloudState(false);
    }).then(function () {
      if (pendingNotes) {
        pendingNotes = false;
        window.location.href = (cfg.rel || '') + 'notes/index.html';
        return;
      }
      if (pendingNotesSlide) {
        pendingNotesSlide = false;
        closeModal();
        openNotesSlide();
        return;
      }
      closeModal();
      toast(mustChange
        ? '已登录；当前是默认密码，请到右上角个人账户修改'
        : '已登录，模拟账户跨设备同步');
    });
  }

  // ---------------------------------------------------------------- 渲染
  function renderAll() {
    renderAcct();
    renderTables();
    renderSummary();
    renderEst();
    renderPosCalc();
    updateOrderUI();
    renderAccountMenu();
    cacheCloud();
  }

  /**
   * 开仓/平仓配成「一单」：历史是新的在前，这里按时间正序用栈配对。
   * 同一持仓 id 的多次开仓会先合成一个成本池，平仓价差按加权成本均价算；
   * 老数据没有 posId 时仍退回按方向 + 数量配对。
   */
  function roundTrips() {
    var list = (Account.data && Account.data.history) || [];
    var chrono = list.slice().reverse();
    var opens = [];      // 没有 posId 的旧开仓
    var pools = {};      // posId -> { side, qty, cost, at }
    var out = [];

    function take(pool, qty) {
      var before = pool.qty;
      if (before <= 1e-12) return 0;
      var n = Math.min(qty, before);
      var avg = pool.cost / before;
      pool.qty = round6(before - n);
      pool.cost = Math.max(0, pool.cost - avg * n);
      if (pool.qty <= 1e-9) {
        pool.qty = 0;
        pool.cost = 0;
      }
      return { qty: n, cost: avg * n };
    }

    chrono.forEach(function (h) {
      if (!h) return;
      if (h.type === 'open') {
        if (h.posId) {
          var p = pools[h.posId];
          if (!p) p = pools[h.posId] = { side: h.side, qty: 0, cost: 0, at: h.at };
          p.qty += +h.qty || 0;
          p.cost += (+h.price || 0) * (+h.qty || 0);
          if (h.at && (!p.at || h.at < p.at)) p.at = h.at;
        } else {
          opens.push(h);
        }
        return;
      }
      if (h.type !== 'close' && h.type !== 'liquidated') return;

      var need = +h.qty || 0;
      var gotQty = 0;
      var gotCost = 0;
      var openAt = 0;
      var i;

      if (h.posId && pools[h.posId]) {
        var main = pools[h.posId];
        openAt = main.at;
        var part = take(main, need);
        gotQty += part.qty;
        gotCost += part.cost;

        // 老数据同方向曾经合并过持仓，但仍保留多条开仓记录：
        // 当前成本池不够时，用同方向其它开仓池补齐，成本同样按加权均价。
        if (need - gotQty > 1e-9) {
          var extras = [];
          Object.keys(pools).forEach(function (id) {
            if (id === h.posId) return;
            var q = pools[id];
            if (q.side === h.side && q.qty > 1e-9) extras.push(q);
          });
          extras.sort(function (a, b) { return (a.at || 0) - (b.at || 0); });
          for (i = 0; i < extras.length && need - gotQty > 1e-9; i += 1) {
            var more = take(extras[i], need - gotQty);
            gotQty += more.qty;
            gotCost += more.cost;
          }
        }
      } else if (!h.posId) {
        // 旧数据没有 posId：退回按方向 + 数量配对
        for (i = opens.length - 1; i >= 0; i -= 1) {
          if (opens[i].side === h.side && Math.abs(opens[i].qty - h.qty) < 1e-9) {
            var o = opens.splice(i, 1)[0];
            gotQty = +o.qty || 0;
            gotCost = (+o.price || 0) * gotQty;
            openAt = o.at;
            break;
          }
        }
      }

      out.push({
        at: h.at,
        openAt: openAt,
        side: h.side,
        qty: h.qty,
        entry: gotQty > 1e-12 ? round(gotCost / gotQty, 8) : null,
        exit: h.price,
        pnl: h.pnl || 0,
        liquidated: h.type === 'liquidated'
      });
    });

    return out.reverse(); // 新的在前，和原来的记录顺序一致
  }

  /**
   * 胜率 = 盈利单数 / 完成的单数；当日单数 = 最近 24 小时平掉的单数。
   * 盈利的判定：这一笔的收益率 > 0.1%（收益率 = 浮动盈亏 ÷ 开仓金额），
   * 太小的小赚/打平不算赢。
   */
  var WIN_RATE_MIN = 0.001; // 0.1%

  function tradeStats() {
    var trips = roundTrips();
    var dayAgo = Date.now() - 24 * 3600 * 1000;
    var wins = 0;
    var today = 0;
    trips.forEach(function (t) {
      var base = t.entry != null ? Math.abs(+t.entry * (+t.qty || 0)) : 0;
      var rate = base > 0 ? t.pnl / base : 0;
      if (t.pnl > 0 && rate > WIN_RATE_MIN) wins += 1;
      if (t.at >= dayAgo) today += 1;
    });
    // 最近 7 笔的回撤：按开仓价到平仓价的不利方向幅度算，盈利单记为 0。
    // 模拟盘按 10 倍杠杆，所以价格波动幅度要放大 10 倍。
    var LEVERAGE = 10;
    var recent = trips.slice(0, 7);
    var ddSum = 0;
    recent.forEach(function (t) {
      if (!+t.entry || !+t.exit) return;
      var adverse = t.side === 'long'
        ? (+t.entry - +t.exit) / +t.entry
        : (+t.exit - +t.entry) / +t.entry;
      ddSum += Math.max(0, adverse) * 100 * LEVERAGE;
    });
    return {
      total: trips.length,
      today: today,
      winRate: trips.length ? (wins / trips.length) * 100 : null,
      drawdown: recent.length ? ddSum / recent.length : null
    };
  }

  function renderAcct() {
    var a = Account.data;
    if (!a) return;
    // 用 BTC 结算价，不能看股票时用股票价算 BTC 持仓
    var mark = tradeMark();
    var eq = equity(mark);
    var base = +a.baseCash > 0 ? +a.baseCash : INITIAL_CASH;
    var pnl = eq - base;
    var pct = base ? (pnl / base) * 100 : 0;
    setNum('acctEquity', eq, 2);
    setNum('acctCash', a.cash, 2);
    // 数量框上方那份「可用余额」：和右上角账户概览同源，开平仓后一起刷新
    setNum('qtyAvail', a.cash, 2);
    var ePnl = $('acctPnl');
    if (ePnl) {
      ePnl.textContent = (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%';
      ePnl.className = pct > 0 ? 'is-up' : pct < 0 ? 'is-down' : '';
      ePnl.style.color = pct > 0 ? UP : pct < 0 ? DOWN : '';
      ePnl.title = (pnl >= 0 ? '+' : '') + group(pnl, 2);
    }
    var st = tradeStats();
    var total = Math.max(Number.isFinite(+a.totalTrades) ? +a.totalTrades : 0, st.total);
    if ($('statOps')) $('statOps').textContent = st.today + '/' + total;
    if ($('statDD')) {
      $('statDD').textContent = st.drawdown == null ? '--' : st.drawdown.toFixed(1) + '%';
      $('statDD').title = '最近 7 笔平均回撤（按 10 倍杠杆）';
    }
    if ($('statWin')) {
      $('statWin').textContent = st.winRate == null ? '--' : st.winRate.toFixed(1) + '%';
      $('statWin').title = '收益率（盈亏 ÷ 开仓金额）大于 0.1% 的平仓单 ÷ 已平仓单数';
    }
  }

  function setNum(id, v, digits) {
    var e = $(id);
    if (e) e.textContent = Number.isFinite(+v) ? group(+v, digits) : '--';
  }

  function renderTables() {
    var a = Account.data;
    if (!a) return;

    // 挂单
    var ordBody = $('tblOrd');
    if (ordBody) {
      ordBody.innerHTML = '';
      (a.orders || []).forEach(function (o) {
        ordBody.appendChild(row([
          cell(o.side === 'long' ? '看多' : '看空', o.side === 'long' ? 'is-up' : 'is-down'),
          cell(fmtPrice(o.price), 'num'),
          cell(fmtQty(o.qty), 'num'),
          cell(fmtPrice(o.price * o.qty), 'num'),
          cell(fmtDateTime(o.createdAt), ''),
          cellBtn('撤单', function () { doCancel(o.id); }, 'btn-mini')
        ]));
      });
    }

    // 历史记录：一开一平合成一条，画到走势图上（复盘页左栏也读同一份记录）
    var trips = roundTrips();
    Draw.trades = trips;

    if (Draw.showTrades) drawSchedule();
  }

  /** 右侧持仓概览：合计市值 / 未实现盈亏 / 保证金，以及合并后的持仓成本。 */
  /**
   * 展示用聚合：同一方向只显示一单。
   * 本地帐号开仓时已经合并；云端老数据可能还是多笔，这里按方向再合一次，
   * 数量/保证金相加，开仓价用总成本除以总数量。平仓仍按原始持仓逐笔平。
   */
  function groupPositions(positions) {
    var groups = {};
    var out = [];
    (positions || []).forEach(function (p) {
      if (!p || (p.side !== 'long' && p.side !== 'short')) return;
      var g = groups[p.side];
      if (!g) {
        g = groups[p.side] = {
          id: p.id, side: p.side, qty: 0, entry: 0,
          margin: 0, openFee: 0, count: 0, cost: 0
        };
        out.push(g);
      }
      var q = +p.qty || 0;
      g.qty += q;
      g.margin += +p.margin || 0;
      g.openFee += +p.openFee || 0;
      g.cost += (+p.entry || 0) * q;
      g.count += 1;
    });
    out.forEach(function (g) {
      g.qty = round6(g.qty);
      g.margin = round6(g.margin);
      g.openFee = round6(g.openFee);
      g.entry = g.qty > 0 ? round(g.cost / g.qty, 8) : 0;
      delete g.cost;
    });
    return out;
  }

  var chartPosPos = null;
  var chartPosDrag = null;
  var closingChartSide = '';

  function applyChartPosCard() {
    var card = $('chartPosCard');
    if (!card || card.hidden) return;
    var pane = card.parentNode;
    if (!pane) return;
    if (!chartPosPos) chartPosPos = { x: 12, y: 48 };
    var maxX = Math.max(4, pane.clientWidth - card.offsetWidth - 6);
    var maxY = Math.max(4, pane.clientHeight - card.offsetHeight - 6);
    chartPosPos.x = Math.min(Math.max(4, chartPosPos.x), maxX);
    chartPosPos.y = Math.min(Math.max(4, chartPosPos.y), maxY);
    card.style.left = chartPosPos.x + 'px';
    card.style.top = chartPosPos.y + 'px';
  }

  function renderChartPosCard() {
    var card = $('chartPosCard');
    var rows = $('chartPosCardRows');
    if (!card || !rows) return;
    // 桌面端持仓由交易浮层收起后的胶囊显示；手机端保留走势图上的白色平仓小卡片
    var mobile = window.matchMedia ? window.matchMedia('(max-width: 900px)').matches : false;
    if ($('tradeFloat') && !mobile) {
      card.hidden = true;
      rows.innerHTML = '';
      return;
    }
    var a = Account.data;
    var list = groupPositions((a && a.positions) || []);
    if (!list.length) {
      card.hidden = true;
      rows.innerHTML = '';
      return;
    }
    card.hidden = false;
    rows.innerHTML = '';
    var mark = tradeMark();
    list.forEach(function (p) {
      var qty = +p.qty || 0;
      var entry = +p.entry || 0;
      var amount = qty * entry;
      var value = mark ? unrealized(p, mark) : 0;
      var pct = amount > 0 ? (value / amount) * 100 : 0;
      var tone = value > 0 ? 'is-up' : value < 0 ? 'is-down' : '';
      var row = document.createElement('div');
      row.className = 'chart-poscard__row';

      var tag = document.createElement('span');
      tag.className = 'chart-poscard__tag ' + (p.side === 'long' ? 'is-up' : 'is-down');
      tag.textContent = p.side === 'long' ? '多' : '空';

      var vals = document.createElement('span');
      vals.className = 'chart-poscard__pct' + (tone ? ' ' + tone : '');
      vals.textContent = mark ? (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%' : '--';
      vals.title = '收益率（未实现收益 ÷ 开仓金额）';

      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'chart-poscard__close';
      close.textContent = '平仓';
      close.title = '平仓';
      close.setAttribute('aria-label', '平掉' + (p.side === 'long' ? '多单' : '空单'));
      close.disabled = !mark || closingChartSide === p.side;
      close.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        closeChartSide(p.side);
      });

      row.appendChild(tag);
      row.appendChild(vals);
      row.appendChild(close);
      rows.appendChild(row);
    });
    applyChartPosCard();
  }

  /** 交易浮层收起时显示的持仓胶囊（样式复用走势图持仓小卡片）。 */
  function renderTradeChip(list) {
    var chip = $('tradeFloatChip');
    var rows = $('tradeFloatChipRows');
    if (!chip || !rows) return;
    rows.innerHTML = '';
    if (!list || !list.length) {
      chip.hidden = true;
      return;
    }
    chip.hidden = false;
    var mark = tradeMark();
    list.forEach(function (p) {
      var qty = +p.qty || 0;
      var entry = +p.entry || 0;
      var amount = qty * entry;
      var value = mark ? unrealized(p, mark) : 0;
      var pct = amount > 0 ? (value / amount) * 100 : 0;
      var tone = value > 0 ? 'is-up' : value < 0 ? 'is-down' : '';
      var row = document.createElement('div');
      row.className = 'chart-poscard__row';

      var tag = document.createElement('span');
      tag.className = 'chart-poscard__tag ' + (p.side === 'long' ? 'is-up' : 'is-down');
      tag.textContent = p.side === 'long' ? '多' : '空';

      var vals = document.createElement('span');
      vals.className = 'chart-poscard__pct' + (tone ? ' ' + tone : '');
      vals.textContent = mark ? (pct >= 0 ? '+' : '') + pct.toFixed(2) + '%' : '--';
      vals.title = '收益率（未实现收益 ÷ 开仓金额）';

      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'chart-poscard__close';
      close.textContent = '平仓';
      close.title = '平仓';
      close.setAttribute('aria-label', '平掉' + (p.side === 'long' ? '多单' : '空单'));
      close.disabled = !mark || closingChartSide === p.side;
      close.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        closeChartSide(p.side);
      });

      row.appendChild(tag);
      row.appendChild(vals);
      row.appendChild(close);
      rows.appendChild(row);
    });
  }

  /** 根据持仓同步浮层的「收起成胶囊 / 展开成下单面板」。 */
  function syncTradeFloat(list) {
    var el = $('tradeFloat');
    if (!el) return;
    var has = !!(list && list.length);
    var wasPos = el.classList.contains('has-pos');
    el.classList.toggle('has-pos', has);
    renderTradeChip(list || []);
    var min = $('tradeFloatMin');
    if (wasPos && !has && el.classList.contains('is-min')) {
      el.classList.remove('is-min');
      if (min) {
        min.textContent = '−';
        min.setAttribute('aria-label', '收起交易面板');
      }
      window.dispatchEvent(new Event('resize'));
    } else if (min) {
      var minned = el.classList.contains('is-min');
      min.textContent = minned ? '+' : '−';
      min.setAttribute('aria-label', minned ? '展开交易面板' : '收起交易面板');
    }
  }

  function collapseTradeFloat() {
    var el = $('tradeFloat');
    if (!el) return;
    el.classList.add('is-min');
    var a = Account.data;
    syncTradeFloat(groupPositions((a && a.positions) || []));
    window.dispatchEvent(new Event('resize'));
  }

  function expandTradeFloat() {
    var el = $('tradeFloat');
    if (!el) return;
    el.classList.remove('is-min');
    var min = $('tradeFloatMin');
    if (min) {
      min.textContent = '−';
      min.setAttribute('aria-label', '收起交易面板');
    }
    window.dispatchEvent(new Event('resize'));
  }

  function closeChartSide(side) {
    var mark = tradeMark();
    if (!Account.data || !mark || closingChartSide) return;
    var price = mark;
    var list = (Account.data.positions || []).filter(function (p) {
      return p && p.side === side;
    });
    if (!list.length) return;
    var totalQty = 0;
    list.forEach(function (p) { totalQty += +p.qty || 0; });
    closingChartSide = side;
    renderChartPosCard();
    var chain = Promise.resolve();
    list.forEach(function (p) {
      chain = chain.then(function () { return closePos(p.id, price, 1); });
    });
    chain.then(function () {
      toast('已平仓 · ' + (side === 'long' ? '多单' : '空单'));
    }).catch(showErr).then(function () {
      closingChartSide = '';
      renderChartPosCard();
    });
  }

  function initChartPosCard() {
    var card = $('chartPosCard');
    if (!card) return;

    card.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button !== 0) return;
      var t = e.target;
      if (t && t.closest && t.closest('button')) return;
      e.preventDefault();
      e.stopPropagation();
      var cr = card.getBoundingClientRect();
      chartPosDrag = { dx: e.clientX - cr.left, dy: e.clientY - cr.top };
      card.classList.add('is-drag');
      try {
        card.setPointerCapture(e.pointerId);
      } catch (err) {}
    });
    card.addEventListener('pointermove', function (e) {
      if (!chartPosDrag) return;
      e.preventDefault();
      e.stopPropagation();
      var pane = card.parentNode;
      if (!pane) return;
      var pr = pane.getBoundingClientRect();
      chartPosPos = {
        x: e.clientX - pr.left - chartPosDrag.dx,
        y: e.clientY - pr.top - chartPosDrag.dy
      };
      applyChartPosCard();
    });
    function endDrag(e) {
      if (!chartPosDrag) return;
      chartPosDrag = null;
      card.classList.remove('is-drag');
      try {
        card.releasePointerCapture(e.pointerId);
      } catch (err) {}
    }
    card.addEventListener('pointerup', endDrag);
    card.addEventListener('pointercancel', endDrag);
    window.addEventListener('resize', applyChartPosCard);
  }

  /** 交易浮层：按住标题栏拖动，位置记忆；最小化只留标题栏。 */
  function initTradeFloat() {
    var el = $('tradeFloat');
    var head = $('tradeFloatHead');
    var min = $('tradeFloatMin');
    if (!el || !head) return;
    var pane = el.parentNode;
    var KEY = 'huideng.trade.floatpos';

    function clamp(left, top) {
      var pw = pane.clientWidth || 0;
      var ph = pane.clientHeight || 0;
      var w = el.offsetWidth || 0;
      var h = el.offsetHeight || 0;
      return {
        left: Math.min(Math.max(0, left), Math.max(0, pw - w)),
        top: Math.min(Math.max(0, top), Math.max(0, ph - h))
      };
    }
    function place(left, top, save) {
      var p = clamp(left, top);
      el.style.left = p.left + 'px';
      el.style.top = p.top + 'px';
      if (save) writeLS(KEY, JSON.stringify(p));
    }

    try {
      var saved = JSON.parse(readLS(KEY) || 'null');
      if (saved && isFinite(saved.left) && isFinite(saved.top)) place(saved.left, saved.top, false);
    } catch (e) {}

    var drag = null;
    head.addEventListener('pointerdown', function (e) {
      if (e.button != null && e.button !== 0) return;
      if (e.target && e.target.closest && e.target.closest('#tradeFloatMin')) return;
      var r = el.getBoundingClientRect();
      var pr = pane.getBoundingClientRect();
      drag = { x: e.clientX, y: e.clientY, left: r.left - pr.left, top: r.top - pr.top };
      head.classList.add('is-drag');
      try { head.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    head.addEventListener('pointermove', function (e) {
      if (!drag) return;
      e.preventDefault();
      place(drag.left + e.clientX - drag.x, drag.top + e.clientY - drag.y, false);
    });
    function endDrag(e) {
      if (!drag) return;
      drag = null;
      head.classList.remove('is-drag');
      try { head.releasePointerCapture(e.pointerId); } catch (err) {}
      place(parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0, true);
    }
    head.addEventListener('pointerup', endDrag);
    head.addEventListener('pointercancel', endDrag);

    if (min) {
      min.addEventListener('click', function () {
        if (el.classList.contains('is-min')) expandTradeFloat();
        else collapseTradeFloat();
      });
    }

    var chip = $('tradeFloatChip');
    var chipDrag = null;
    if (chip) {
      chip.addEventListener('pointerdown', function (e) {
        if (e.button != null && e.button !== 0) return;
        if (e.target && e.target.closest && e.target.closest('button')) return;
        var r = el.getBoundingClientRect();
        var pr = pane.getBoundingClientRect();
        chipDrag = {
          x: e.clientX, y: e.clientY,
          left: r.left - pr.left, top: r.top - pr.top,
          moved: false, id: e.pointerId
        };
        try { chip.setPointerCapture(e.pointerId); } catch (err) {}
        e.preventDefault();
      });
      chip.addEventListener('pointermove', function (e) {
        if (!chipDrag || e.pointerId !== chipDrag.id) return;
        var dx = e.clientX - chipDrag.x;
        var dy = e.clientY - chipDrag.y;
        if (!chipDrag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
        chipDrag.moved = true;
        chip.classList.add('is-drag');
        e.preventDefault();
        place(chipDrag.left + dx, chipDrag.top + dy, false);
      });
      function endChipDrag(e) {
        if (!chipDrag) return;
        var d = chipDrag;
        chipDrag = null;
        chip.classList.remove('is-drag');
        try { chip.releasePointerCapture(e.pointerId); } catch (err) {}
        if (d.moved) place(parseFloat(el.style.left) || 0, parseFloat(el.style.top) || 0, true);
        else expandTradeFloat();
      }
      chip.addEventListener('pointerup', endChipDrag);
      chip.addEventListener('pointercancel', endChipDrag);
    }

    var expandBtn = $('tradeFloatExpand');
    if (expandBtn) {
      expandBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        expandTradeFloat();
      });
    }

    window.addEventListener('resize', function () {
      var r = el.getBoundingClientRect();
      var pr = pane.getBoundingClientRect();
      place(r.left - pr.left, r.top - pr.top, false);
    });
  }

  function renderSummary() {
    var a = Account.data;
    if (!a) return;
    var mark = tradeMark();
    var list = groupPositions(a.positions);

    var box = $('sidePos');
    if (box) {
      box.innerHTML = '';
      list.forEach(function (p) { box.appendChild(sidePosRow(p, mark)); });
    }

    // 没有持仓时整块（明细 + 平仓按钮）都不显示，右侧那点地方留给仓位计算
    var panel = $('sideSummary');
    if (panel) panel.hidden = list.length === 0;

    // 有持仓就锁死方向，反向那一侧点不动
    syncDirLock();
    syncCloseAllBtn();
    renderChartPosCard();
    syncTradeFloat(list);
  }

  /**
   * 持仓明细一行：
   *   第一行：方向 + 开仓金额（USDT）+ 仓位百分比（开仓金额 ÷ 总资产）
   *   第二行：两个小格子 —— 未实现收益的绝对值、收益率
   */
  function sidePosRow(p, mark) {
    var row = document.createElement('div');
    row.className = 'side-pos';

    var tag = document.createElement('span');
    tag.className = 'side-pos__tag ' + (p.side === 'long' ? 'is-up' : 'is-down');
    tag.textContent = p.side === 'long' ? '多' : '空';

    var qty = +p.qty || 0;
    var entry = +p.entry || 0;
    var amount = qty * entry;                      // 开仓金额（USDT）
    var eq = equity(mark) || 0;                    // 总资产
    var posPct = eq > 0 ? (amount / eq) * 100 : 0; // 仓位占总资产的比例
    var value = unrealized(p, mark);               // 绝对收益（USDT）
    var pnlPct = amount > 0 ? (value / amount) * 100 : 0;
    var tone = value > 0 ? 'is-up' : value < 0 ? 'is-down' : '';

    var head = document.createElement('div');
    head.className = 'side-pos__head';

    var main = document.createElement('div');
    main.className = 'side-pos__main';
    var amountEl = document.createElement('b');
    amountEl.textContent = fmtPrice(amount);
    amountEl.title = '开仓金额';
    var pctEl = document.createElement('em');
    pctEl.textContent = '仓位 ' + posPct.toFixed(2) + '%';
    pctEl.title = '开仓金额 ÷ 总资产';
    main.appendChild(amountEl);
    main.appendChild(pctEl);
    head.appendChild(tag);
    head.appendChild(main);

    var stats = document.createElement('div');
    stats.className = 'side-pos__stats';

    function stat(label, text, cls, title) {
      var box = document.createElement('div');
      box.className = 'side-pos__stat';
      var name = document.createElement('span');
      name.textContent = label;
      var val = document.createElement('b');
      val.className = cls || '';
      val.textContent = text;
      if (title) val.title = title;
      box.appendChild(name);
      box.appendChild(val);
      return box;
    }

    stats.appendChild(stat('未实现', (value >= 0 ? '+' : '') + group(value, 2), tone, '未实现收益'));
    stats.appendChild(stat('收益率', (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(2) + '%', tone, '未实现收益 ÷ 开仓金额'));

    row.appendChild(head);
    row.appendChild(stats);
    return row;
  }

  function cell(text, cls) {
    var td = document.createElement('td');
    if (cls) td.className = cls;
    td.textContent = text;
    return td;
  }

  function cellBtn(text, onclick, cls) {
    var td = document.createElement('td');
    var b = document.createElement('button');
    b.type = 'button';
    b.className = cls || 'btn-mini';
    b.textContent = text;
    b.onclick = function () { onclick(b); };
    td.appendChild(b);
    return td;
  }

  function row(cells) {
    var tr = document.createElement('tr');
    cells.forEach(function (c) { tr.appendChild(c); });
    return tr;
  }

  /**
   * 按可用余额能下的最大金额（USDT）：手续费也在这笔钱里，所以先除 (1 + FEE)，
   * 再向下取到分，100% 一定下得出去。
   */
  function maxAmount() {
    var a = Account.data;
    if (!a) return 0;
    var max = +a.cash > 0 ? +a.cash / (1 + FEE) : 0;
    return Math.max(0, Math.floor(max * 100) / 100);
  }

  var OpenPctSlider = null;

  /** 0–100% 任意比例滑杆：横线、5 个节点，可点节点也可拖动。 */
  function createPctSlider(id, initial, onChange) {
    var root = $(id);
    if (!root) return null;
    var track = root.querySelector('.pct-slider__track');
    var thumb = root.querySelector('.pct-slider__thumb');
    var bubble = root.querySelector('.pct-slider__bubble');
    var dots = root.querySelectorAll('.pct-slider__dot');
    if (!track || !thumb || !bubble) return null;
    var value = Math.max(0, Math.min(100, +initial || 0));
    var dragging = false;

    function paint(notify) {
      var shown = Math.round(value);
      thumb.style.left = value + '%';
      bubble.textContent = shown + '%';
      root.setAttribute('aria-valuenow', String(shown));
      Array.prototype.forEach.call(dots, function (dot) {
        dot.classList.toggle('is-on', Math.abs((+dot.getAttribute('data-pct') || 0) - shown) < 0.5);
      });
      if (notify && onChange) onChange(value / 100);
    }

    function set(v, notify) {
      value = Math.max(0, Math.min(100, +v || 0));
      paint(notify);
    }

    function fromEvent(e) {
      var r = track.getBoundingClientRect();
      if (!r.width) return value;
      return ((e.clientX - r.left) / r.width) * 100;
    }

    root.addEventListener('pointerdown', function (e) {
      e.preventDefault();
      dragging = true;
      if (root.setPointerCapture) {
        try { root.setPointerCapture(e.pointerId); } catch (err) {}
      }
      set(fromEvent(e), true);
    });
    root.addEventListener('pointermove', function (e) {
      if (dragging) set(fromEvent(e), true);
    });
    function endDrag() {
      if (!dragging) return;
      dragging = false;
    }
    root.addEventListener('pointerup', endDrag);
    root.addEventListener('pointercancel', endDrag);
    root.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
        e.preventDefault();
        set(value - 1, true);
      } else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
        e.preventDefault();
        set(value + 1, true);
      }
    });
    Array.prototype.forEach.call(dots, function (dot) {
      dot.addEventListener('click', function (e) {
        e.stopPropagation();
        set(+dot.getAttribute('data-pct') || 0, true);
      });
    });
    paint(false);
    return { set: set, get: function () { return value; } };
  }

  function orderPrice() {
    return tradeMark();
  }

  /** 金额输入框改成 USDT 之后，这里只负责把实时价挂到提示上（其它换算在开仓时做）。 */
  function renderEst() {
    var hint = $('priceHint');
    if (hint) hint.textContent = '当前 ' + fmtPrice(tradeMark());
  }

  // ---------------------------------------------------------------- 仓位计算
  /**
   * 持仓明细下面的仓位计算（对齐 App 侧边栏底部那套的指标）：
   *   仓位 = 初始资金 × 单笔风险R ÷ 止损距离（R 和止损距离都按百分比填）
   *   杠杆 = 仓位 ÷ 初始资金（这里不填杠杆倍数，直接由仓位倒推）
   * 三个数：
   *   初始资金 —— 默认跟顶部「总资产」走，也可以自己改来当计算器用（标签上「自动」会消失）；
   *               手里有持仓时锁死成总资产，不能改；
   *   单笔风险R —— 填一次就记住（localStorage），刷新页面也不变，除非自己再改；
   *   止损距离 —— 每单都不一样，每次自己填（不记忆，默认 2%）。
   */
  var LS_RISK_R = 'huideng.trade.riskr';
  var CALC_STOP_DEFAULT = '2'; // 止损距离的初始值（不记忆）
  var calcManualCapital = '';  // 手填的初始资金（空 = 跟随总资产）
  var posCalcOpen = false;    // 仓位计算默认折叠（和账户概览一样，点标题栏才展开）

  function setPosCalcOpen(open) {
    posCalcOpen = !!open;
    var body = $('posCalcBody');
    var toggle = $('posCalcToggle');
    if (body) body.hidden = !posCalcOpen;
    if (toggle) toggle.setAttribute('aria-expanded', posCalcOpen ? 'true' : 'false');
    // 和账户概览互斥：两个都是向上弹的浮层，同时开会叠在一起
    if (posCalcOpen && acctOpen) setAcctOpen(false);
    // 手机上两个浮层互斥：展开仓位计算时收起自选
    if (posCalcOpen && window.matchMedia && window.matchMedia('(max-width: 900px)').matches) {
      state.watchOpen = false;
      renderWatch();
    }
  }
  var calcWasLocked = false;   // 上一帧是否因为持仓被锁（用来平仓后还回手填值）

  function calcNum(id) {
    var el = $(id);
    if (!el) return 0;
    var n = parseFloat(String(el.value).replace(/[,\s]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  /** 顶部「总资产」：现金 + 各持仓占用保证金 + 浮动盈亏。 */
  function calcCapital() {
    var eq = equity(tradeMark());
    return Number.isFinite(eq) && eq > 0 ? eq : 0;
  }

  function renderPosCalc() {
    var out = $('calcPosition');
    if (!out) return;

    var eq = calcCapital();
    var hasPos = ((Account.data && Account.data.positions) || []).length > 0;
    var capEl = $('calcCapital');
    var focused = capEl && document.activeElement === capEl;

    if (capEl) {
      capEl.readOnly = hasPos;
      capEl.classList.toggle('is-locked', hasPos);
      if (hasPos) {
        capEl.value = eq > 0 ? group(eq, 2) : '0.00';       // 有持仓：锁死跟总资产
      } else if (!calcManualCapital) {
        if (!focused) capEl.value = eq > 0 ? group(eq, 2) : '0.00'; // 没手改过：跟着总资产
      } else if (calcWasLocked) {
        capEl.value = calcManualCapital;                     // 刚平完仓：把手填的值还回去
      }
    }

    var tag = $('calcAutoTag');
    if (tag) tag.hidden = hasPos || !!calcManualCapital;
    calcWasLocked = hasPos;

    var capital;
    if (hasPos || !calcManualCapital) capital = eq;
    else capital = Math.max(0, parseFloat(String(calcManualCapital).replace(/[,\s]/g, '')) || 0);

    var risk = calcNum('calcRisk');
    var stop = calcNum('calcStop');

    var position = capital > 0 && risk > 0 && stop > 0 ? (capital * risk) / stop : 0;
    out.textContent = position > 0 ? group(position, 2) : '0';
    out.classList.toggle('has-result', position > 0);

    var lev = capital > 0 && position > 0 ? position / capital : 0;
    var levEl = $('calcLeverage');
    if (levEl) {
      levEl.textContent = lev > 0 ? lev.toFixed(2) + 'x' : '--';
      levEl.classList.toggle('has-result', lev > 0);
    }
  }

  /* 账户概览：默认折叠成一行「账户」，点开是向上弹出的悬浮层，不挤占布局 */
  var acctOpen = false;
  function setAcctOpen(open) {
    acctOpen = !!open;
    var body = $('acctBody');
    var toggle = $('acctToggle');
    if (body) body.hidden = !acctOpen;
    if (toggle) toggle.setAttribute('aria-expanded', acctOpen ? 'true' : 'false');
    // 和仓位计算互斥：两个都是向上弹的浮层，同时开会叠在一起
    if (acctOpen && posCalcOpen) setPosCalcOpen(false);
  }

  function initAcctDock() {
    var toggle = $('acctToggle');
    if (toggle) {
      toggle.addEventListener('click', function () { setAcctOpen(!acctOpen); });
    }
    setAcctOpen(false);
  }

  function initPosCalc() {
    var cap = $('calcCapital');
    var risk = $('calcRisk');
    var stop = $('calcStop');
    if (!risk || !stop) return;

    // 默认折叠（和账户概览一样），点标题栏展开
    var posCalcToggle = $('posCalcToggle');
    if (posCalcToggle) {
      posCalcToggle.addEventListener('click', function () {
        setPosCalcOpen(!posCalcOpen);
      });
    }
    setPosCalcOpen(false);

    // 单笔风险R：用上次填过的值，没有才用 2
    var savedRisk = parseFloat(readLS(LS_RISK_R));
    risk.value = Number.isFinite(savedRisk) && savedRisk > 0 ? String(round(savedRisk, 2)) : '2';
    if (!stop.value) stop.value = CALC_STOP_DEFAULT;

    // 初始资金：手改就固定下来，清空又回到「跟总资产」
    if (cap) {
      cap.addEventListener('input', function () {
        if (cap.readOnly) return;
        calcManualCapital = String(cap.value).trim();
        renderPosCalc();
      });
      cap.addEventListener('change', function () {
        if (cap.readOnly) return;
        var n = parseFloat(String(cap.value).replace(/[,\s]/g, ''));
        if (!Number.isFinite(n) || n <= 0) {
          calcManualCapital = '';
        } else {
          calcManualCapital = String(round(n, 2));
          cap.value = calcManualCapital;
        }
        renderPosCalc();
      });
    }

    risk.addEventListener('input', function () {
      var n = parseFloat(String(risk.value).replace(/[,\s]/g, ''));
      if (Number.isFinite(n) && n > 0) writeLS(LS_RISK_R, String(n));
      renderPosCalc();
    });
    // 改完（回车 / 失焦）规整一下；清空或填 0 就退回记住的那个值
    risk.addEventListener('change', function () {
      var n = parseFloat(String(risk.value).replace(/[,\s]/g, ''));
      if (!Number.isFinite(n) || n <= 0) {
        var saved = parseFloat(readLS(LS_RISK_R));
        n = Number.isFinite(saved) && saved > 0 ? saved : 2;
      }
      risk.value = String(round(n, 2));
      writeLS(LS_RISK_R, String(round(n, 2)));
      renderPosCalc();
    });

    stop.addEventListener('input', renderPosCalc);
    stop.addEventListener('change', function () {
      var n = parseFloat(String(stop.value).replace(/[,\s]/g, ''));
      if (!Number.isFinite(n) || n < 0) stop.value = '';
      else stop.value = String(round(n, 2));
      renderPosCalc();
    });

    renderPosCalc();
  }

  // ---------------------------------------------------------------- 下单交互
  var orderSide = 'long';   // 方向条当前选的是看多还是看空
  var orderLockSide = '';   // 有持仓时只能加同一方向：'' 不锁 / 'long' / 'short'
  var placing = false;      // 「开仓」请求进行中，避免连点

  /** 各方向还有多少持仓（同方向多笔已经合并过，这里再兜一层）。 */
  function positionSides() {
    var out = { long: 0, short: 0 };
    ((Account.data && Account.data.positions) || []).forEach(function (p) {
      if (p.side === 'long') out.long += +p.qty || 0;
      else if (p.side === 'short') out.short += +p.qty || 0;
    });
    return out;
  }

  /**
   * 有持仓时锁方向：手里有多单就只能继续开多，有空单就只能继续开空，
   * 另一侧按钮置灰点不动（反向开单被禁掉）。
   * 看非 BTC 走势时下单区整块只读，两侧都置灰。
   */
  function syncDirLock() {
    var sides = positionSides();
    var lock = '';
    if (sides.long > 0 && sides.short <= 0) lock = 'long';
    else if (sides.short > 0 && sides.long <= 0) lock = 'short';
    orderLockSide = lock;

    var seg = $('dirSeg');
    if (!seg) return;
    var off = !isTradingSymbol();
    if (!off && lock && orderSide !== lock) setOrderSide(lock);
    Array.prototype.forEach.call(seg.querySelectorAll('button[data-side]'), function (b) {
      var side = b.getAttribute('data-side');
      var blocked = off || (!!lock && side !== lock);
      b.disabled = blocked;
      b.title = off
        ? '当前查看的不是 BTCUSDT，模拟下单只做 BTC'
        : (blocked ? (lock === 'long' ? '手里有多单，只能继续开多' : '手里有空单，只能继续开空') : '');
    });
    seg.classList.toggle('is-locked', !!lock || off);
  }

  /** 切方向：胶囊里的滑块滑到左 / 右，选中一侧是浅红（多）或浅绿（空）。 */
  function setOrderSide(side) {
    if (orderLockSide && side !== orderLockSide) side = orderLockSide;
    orderSide = side === 'short' ? 'short' : 'long';
    var seg = $('dirSeg');
    if (!seg) return;
    seg.setAttribute('data-side', orderSide);
    Array.prototype.forEach.call(seg.querySelectorAll('button[data-side]'), function (b) {
      var on = b.getAttribute('data-side') === orderSide;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  /** 方向胶囊：点一下切换，按住左右滑也能切，键盘左右键同样可以。 */
  function initDirSeg() {
    var seg = $('dirSeg');
    if (!seg) return;
    setOrderSide(orderSide);

    function pickAt(clientX) {
      if (!isTradingSymbol()) return;
      var r = seg.getBoundingClientRect();
      if (!r.width) return;
      setOrderSide(clientX < r.left + r.width / 2 ? 'long' : 'short');
    }

    var dragging = false;
    seg.addEventListener('pointerdown', function (e) {
      if (!isTradingSymbol()) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      dragging = true;
      pickAt(e.clientX);
      if (seg.setPointerCapture) {
        try { seg.setPointerCapture(e.pointerId); } catch (err) {}
      }
    });
    seg.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      pickAt(e.clientX);
    });
    function stopDrag() { dragging = false; }
    seg.addEventListener('pointerup', stopDrag);
    seg.addEventListener('pointercancel', stopDrag);

    seg.addEventListener('click', function (e) {
      if (!isTradingSymbol()) return;
      var b = e.target && e.target.closest ? e.target.closest('button[data-side]') : null;
      if (b) setOrderSide(b.getAttribute('data-side'));
    });
    seg.addEventListener('keydown', function (e) {
      if (!isTradingSymbol()) return;
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      setOrderSide(e.key === 'ArrowRight' ? 'short' : 'long');
    });
  }

  /**
   * 开仓：输入的是**金额（USDT）**，按当前价换算成 BTC 数量再下单。
   * 数量向下取到 6 位，避免四舍五入后比余额多一点点。
   */
  function doOpen(side, btn) {
    if (!isTradingSymbol()) return; // 看其他币时按钮是置灰的，这里再兜一层
    var field = $('fAmount');
    var amount = parseFloat(String(field ? field.value : '').replace(/[,\s]/g, ''));
    var price = tradeMark();

    if (!Number.isFinite(price) || price <= 0) {
      toast('行情还没连上，稍等一下再下单');
      return;
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      toast('请填写仓位');
      if (field) field.focus();
      return;
    }
    var qty = Math.floor((amount / price) * 1e6) / 1e6;
    if (!(qty > 0)) {
      toast('仓位太小，无法开仓');
      return;
    }

    // 反向开单：手里有多单就不许开空，反之亦然（只能在原方向上继续加）
    var sides = positionSides();
    if (side === 'long' && sides.short > 0 && sides.long <= 0) {
      toast('手里有空单，只能继续开空');
      syncDirLock();
      return;
    }
    if (side === 'short' && sides.long > 0 && sides.short <= 0) {
      toast('手里有多单，只能继续开多');
      syncDirLock();
      return;
    }

    placing = true;
    if (btn) btn.disabled = true;
    var hadNoPositions = !((Account.data && Account.data.positions) || []).length;
    place({ kind: 'market', side: side, qty: qty, price: price }).then(function () {
      // 之前空仓、仓位计算又展开时：开仓成功自动收起，给持仓明细腾位置
      if (
        hadNoPositions &&
        posCalcOpen &&
        ((Account.data && Account.data.positions) || []).length > 0
      ) {
        setPosCalcOpen(false);
      }
      toast('已开仓 · 成交金额 ' + fmtPrice(amount));
      if (field) field.value = '';
      renderEst();
      // 开仓后不自动收起，点标题栏的「−」才收成持仓胶囊
    }).catch(showErr).then(function () {
      placing = false;
      updateOrderUI();
    });
  }

  function positionById(id) {
    var list = (Account.data && Account.data.positions) || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].id === id) return list[i];
    }
    return null;
  }

  // 全部平仓进行中（避免连点重复提交）
  var closingAll = false;
  var flattening = false;

  /** 「平仓」按钮的可用状态：有持仓、有行情、看的是 BTC 才让点。 */
  function syncCloseAllBtn() {
    var btn = $('btnCloseAll');
    if (!btn) return;
    var has = ((Account.data && Account.data.positions) || []).length > 0;
    btn.disabled = closingAll || !has || !tradeMark() || !isTradingSymbol();
  }

  /**
   * 持仓明细下面的「平仓」：不再按比例 / 数量平，
   * 直接按当前价把手里所有持仓 100% 平掉。
   */
  function flattenAllPositions() {
    var a = Account.data;
    if (!a) return;
    if (flattening) return;
    if (!isTradingSymbol()) {
      toast('当前品种不支持一键清仓');
      return;
    }
    if (!tradeMark()) {
      toast('行情还没连上，稍等一下再清');
      return;
    }
    var shown = (a.positions || []).length;
    if (Account.mode === 'guest' && !shown) {
      toast('暂无持仓');
      return;
    }
    openFlattenConfirm();
  }

  /** 清仓确认弹窗：跟重置资金同一套米黄纸面弹窗，不再用浏览器原生 confirm。 */
  function openFlattenConfirm() {
    var m = $('flattenModal');
    var a = Account.data;
    var shown = ((a && a.positions) || []).length;
    if (!m) {
      var msg = Account.mode === 'cloud'
        ? '按当前价平掉服务器上的全部持仓（包括右侧未显示的）？\n\n会正常结算盈亏并记入历史，不会重置资金。'
        : '按当前价平掉全部 ' + shown + ' 笔持仓？\n\n会正常结算盈亏并记入历史，不会重置资金。';
      if (typeof window.confirm === 'function' && window.confirm(msg)) doFlatten();
      return;
    }
    var intro = $('flattenIntro');
    if (intro) {
      intro.innerHTML = Account.mode === 'cloud'
        ? '按当前价平掉服务器上的<b>全部持仓</b>（包括右侧未显示的）。'
        : '按当前价平掉全部 <b>' + shown + '</b> 笔持仓。';
    }
    m.hidden = false;
    var ok = $('flattenOk');
    if (ok && ok.focus) window.setTimeout(function () { ok.focus(); }, 30);
  }

  function closeFlattenConfirm() {
    var m = $('flattenModal');
    if (m) m.hidden = true;
  }

  function confirmFlatten() {
    closeFlattenConfirm();
    doFlatten();
  }

  /** 真正执行清仓：确认弹窗点「确认清仓」之后才走到这里。 */
  function doFlatten() {
    var a = Account.data;
    if (!a || flattening) return;
    if (!isTradingSymbol()) {
      toast('当前品种不支持一键清仓');
      return;
    }
    if (!tradeMark()) {
      toast('行情还没连上，稍等一下再清');
      return;
    }
    flattening = true;
    var price = tradeMark();
    if (Account.mode === 'guest') {
      var list = (a.positions || []).slice();
      var done = 0;
      list.forEach(function (p) {
        try {
          localClose(p.id, price, 1);
          done += 1;
        } catch (e) {}
      });
      flattening = false;
      renderAll();
      toast('已一键清仓 ' + done + ' 笔持仓');
      tellReview('review:refresh');
      return;
    }
    api('tradeFlatten', { price: price }).then(function (j) {
      Account.data = j.account;
      flattening = false;
      renderAll();
      toast('已清空全部持仓' + (j.closed ? '（' + j.closed + ' 笔）' : ''));
      tellReview('review:refresh');
    }).catch(function (e) {
      flattening = false;
      showErr(e);
    });
  }

  function closeAllPositions(btn) {
    if (!isTradingSymbol()) { toast('当前品种不支持平仓'); return; }
    var a = Account.data;
    var list = (a && a.positions) || [];
    if (!list.length) { toast('暂无持仓'); return; }
    if (!tradeMark()) { toast('行情还没连上，稍等一下再平'); return; }
    if (closingAll) return;

    var price = tradeMark();
    var total = 0;
    list.forEach(function (p) { total += +p.qty || 0; });

    closingAll = true;
    if (btn) btn.disabled = true;

    var chain = Promise.resolve();
    list.slice().forEach(function (p) {
      chain = chain.then(function () { return closePos(p.id, price, 1); });
    });
    chain.then(function () {
      toast('已全部平仓');
    }).catch(showErr).then(function () {
      closingAll = false;
      syncCloseAllBtn();
    });
  }

  function doCancel(id) {
    cancel(id).then(function () { toast('已撤单'); }).catch(showErr);
  }

  // ---------------------------------------------------------------- 弹窗
  function openModal() {
    var m = $('authModal');
    if (!m) return;
    m.hidden = false;
    $('authErr').textContent = '';
    syncAuthMode();
    setTimeout(function () {
      var first = $('aUser');
      if (first) first.focus();
    }, 30);
  }

  function closeModal() {
    var m = $('authModal');
    if (m) m.hidden = true;
    // 关掉登录框（取消/点空白）就不再惦记「登录后去笔记页」，避免下次登录被带走。
    pendingNotes = false;
    pendingNotesSlide = false;
  }

  // ------------------------------------------------- 绑定邮箱 / 找回密码
  //
  // 短信通道（云开发默认腾讯云签名）2026-11-13 已下线，改用云开发邮箱验证码服务
  // （平台内置发件）。两个场景：
  //   bind  —— 已登录，把邮箱绑到当前账号（之后能用它重置密码）
  //   reset —— 未登录，验证邮箱后直接改密码，再用新密码登录
  var Mail = { scene: 'bind', id: '', email: '', bound: '', timer: 0 };

  function maskMail(s) {
    s = String(s || '');
    var at = s.lastIndexOf('@');
    if (at <= 0) return s;
    return s.slice(0, Math.min(2, at)) + '***' + s.slice(at);
  }

  function isEmail(v) {
    return /^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(String(v || ''));
  }

  function openEmail(scene) {
    var m = $('emailModal');
    if (!m) return;
    Mail.scene = scene === 'reset' ? 'reset' : 'bind';
    Mail.id = '';
    Mail.email = '';
    Mail.bound = (Account.data && Account.data.email) || Mail.bound || '';
    if (Mail.timer) { clearInterval(Mail.timer); Mail.timer = 0; }
    var changing = Mail.scene === 'bind' && !!Mail.bound;
    $('emailTitle').textContent = Mail.scene === 'reset'
      ? '找回密码'
      : changing
        ? '更换邮箱'
        : '绑定邮箱';
    $('emailIntro').textContent = Mail.scene === 'reset'
      ? '用绑定过的邮箱收验证码；验证通过后直接设置新密码，再用新密码登录。'
      : changing
        ? '当前绑定 ' + maskMail(Mail.bound) + '。验证新邮箱后会替换旧邮箱，旧邮箱自动解绑。'
        : '绑定后可以用邮箱验证码重置密码，忘了密码不至于找不回来。';
    $('ePwdField').hidden = Mail.scene !== 'reset';
    $('eErr').textContent = '';
    $('eEmail').value = '';
    $('eEmail').placeholder = changing ? '新邮箱' : 'you@example.com';
    $('eCode').value = '';
    $('eNewPwd').value = '';
    $('eHint').textContent = '先填邮箱';
    $('eSend').disabled = false;
    $('eSend').textContent = '获取验证码';
    $('eSubmit').textContent = Mail.scene === 'reset' ? '重置密码' : Mail.bound ? '更换' : '绑定';
    m.hidden = false;
    setTimeout(function () { $('eEmail').focus(); }, 30);
  }

  function closeEmail() {
    var m = $('emailModal');
    if (m) m.hidden = true;
    if (Mail.timer) { clearInterval(Mail.timer); Mail.timer = 0; }
  }

  function addModalCloseX(id, closeFn) {
    var m = $(id);
    if (!m) return;
    var box = m.querySelector('.modal__box');
    if (!box || box.querySelector('.modal__close')) return;
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'modal__close';
    b.setAttribute('aria-label', '关闭');
    b.textContent = '×';
    b.addEventListener('click', closeFn);
    box.appendChild(b);
  }

  function bindModalCloseX() {
    addModalCloseX('authModal', closeModal);
    addModalCloseX('emailModal', closeEmail);
    addModalCloseX('resetModal', closeReset);
    addModalCloseX('nameModal', closeNameModal);
    addModalCloseX('flattenModal', closeFlattenConfirm);
    addModalCloseX('lineDlg', closeLineDlg);
    addModalCloseX('autoLineDlg', closeAutoLineDlg);
  }

  function mailValue() {
    return ($('eEmail').value || '').trim().toLowerCase();
  }

  function sendMailCode() {
    var email = mailValue();
    var err = $('eErr');
    err.textContent = '';
    if (!isEmail(email)) { err.textContent = '请填正确的邮箱'; return; }
    var btn = $('eSend');
    btn.disabled = true;
    btn.textContent = '发送中…';
    api('tradeEmailCode', { email: email, scene: Mail.scene }).then(function (j) {
      Mail.id = j.id || email;
      Mail.email = email;
      toast('验证码已发到 ' + (j.display || email));
      var left = 60;
      btn.textContent = left + 's';
      Mail.timer = setInterval(function () {
        left -= 1;
        if (left <= 0) {
          clearInterval(Mail.timer);
          Mail.timer = 0;
          btn.disabled = false;
          btn.textContent = '重新获取';
        } else {
          btn.textContent = left + 's';
        }
      }, 1000);
    }).catch(function (e) {
      btn.disabled = false;
      btn.textContent = '获取验证码';
      err.textContent = msgOf(e && e.code);
    });
  }

  function submitEmail() {
    var err = $('eErr');
    var code = ($('eCode').value || '').trim();
    err.textContent = '';
    if (!Mail.id) { err.textContent = '请先点「获取验证码」'; return; }
    if (!/^\d{4,8}$/.test(code)) { err.textContent = '请填收到的验证码'; return; }
    var body = { id: Mail.id, code: code, scene: Mail.scene };
    if (Mail.scene === 'reset') {
      var pwd = $('eNewPwd').value;
      if (pwd.length < 6) { err.textContent = '新密码至少 6 位'; return; }
      body.newPassword = pwd;
    }
    var btn = $('eSubmit');
    btn.disabled = true;
    api('tradeEmailConfirm', body).then(function (j) {
      var scene = Mail.scene;
      var wasBound = !!Mail.bound;
      var boundEmail = j.email || '';
      closeEmail();
      if (scene === 'reset') {
        toast('密码已重置，请用新密码登录');
        openModal();
        if (j.username) $('aUser').value = j.username;
        $('aPass').value = '';
        $('aPass').focus();
      } else {
        Mail.bound = boundEmail;
        if (Account.data) Account.data.email = boundEmail;
        renderAccountMenu();
        toast(wasBound ? '邮箱已更换' : (boundEmail ? '已绑定 ' + maskMail(boundEmail) : '邮箱已绑定'));
      }
    }).catch(function (e) {
      err.textContent = msgOf(e && e.code);
    }).then(function () { btn.disabled = false; });
  }

  // 网站只有登录、没有注册：这里只把账号框的提示文案换成「姓名」。
  function syncAuthMode() {
    var u = $('aUser');
    if (u) u.placeholder = '管理员登记的姓名';
  }

  function submitAuth() {
    var u = $('aUser').value.trim();
    var p = $('aPass').value;
    var box = $('authErr');
    var btn = $('authSubmit');
    box.textContent = '';
    if (!u) { box.textContent = '请填写姓名（用户名）'; $('aUser').focus(); return; }
    if (p.length < 6) { box.textContent = '密码至少 6 位'; return; }
    btn.disabled = true;
    btn.textContent = '提交中…';
    doAuth(u, p).catch(function (e) {
      box.textContent = msgOf(e && e.code);
    }).then(function () {
      btn.disabled = false;
      btn.textContent = '登录';
    });
  }

  // ---------------------------------------------------------------- 事件绑定
  /** 走势图和右侧面板之间的分隔条：拖动改宽度，双击恢复默认。 */
  function initSplit() {
    var panel = $('deskPanel');
    var side = $('deskSide');
    var split = $('deskSplit');
    if (!panel || !side || !split || !split.addEventListener) return;
    if (typeof side.getBoundingClientRect !== 'function' || typeof panel.getBoundingClientRect !== 'function') return;
    var MIN = 270;
    var MAX = 720;
    var cur = side.getBoundingClientRect().width || 288;
    var saved = parseFloat(readLS('huideng.trade.sidew'));
    if (saved >= MIN && saved <= MAX) cur = saved;

    function clampW(w) {
      var pw = panel.getBoundingClientRect().width || 1024;
      var max = Math.min(MAX, pw - 460);
      if (max < MIN) max = MIN;
      return Math.max(MIN, Math.min(max, w));
    }

    function apply(w, persist) {
      w = clampW(w);
      cur = w;
      panel.style.setProperty('--side-w', w + 'px');
      split.setAttribute('aria-valuenow', String(Math.round(w)));
      if (persist) writeLS('huideng.trade.sidew', String(Math.round(w)));
      paintChartBg();
      if (symState.open) positionSymPanel();
    }

    apply(cur, false);

    var drag = null;
    split.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      drag = { x: e.clientX, w: side.getBoundingClientRect().width };
      split.classList.add('is-drag');
      document.body.style.userSelect = 'none';
      if (split.setPointerCapture) {
        try { split.setPointerCapture(e.pointerId); } catch (err) {}
      }
    });

    window.addEventListener('pointermove', function (e) {
      if (!drag) return;
      apply(drag.w + drag.x - e.clientX, false);
    });

    function endDrag() {
      if (!drag) return;
      drag = null;
      split.classList.remove('is-drag');
      document.body.style.userSelect = '';
      apply(cur, true);
      drawResize();
    }
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    split.addEventListener('dblclick', function () {
      apply(288, true);
    });

    window.addEventListener('resize', function () {
      if (side.classList.contains('is-hidden')) return;
      apply(side.getBoundingClientRect().width, false);
    });
  }

  /**
   * 走势图 / 持仓区之间的横向分隔条：上下拖动改变持仓区高度（也就是走势图高度），
   * 拖完写入 localStorage，下次打开直接恢复。
   * 底部持仓区已经去掉（持仓看右侧、历史记录看右下角悬浮按钮），这里没有元素就直接返回。
   */
  function initHSplit() {
    var main = $('main');
    var pos = $('posPanel');
    var split = $('deskHSplit');
    if (!main || !pos || !split || !split.addEventListener) return;
    if (split.offsetParent === null) return; // 窄屏隐藏了分隔条
    if (typeof main.getBoundingClientRect !== 'function' || typeof pos.getBoundingClientRect !== 'function') return;

    // 允许一直缩到只剩「持仓 / 历史记录」两个标签
    var MIN = 48;
    var MAX = 620;
    var KEY = 'huideng.trade.posh';
    var cur = 0;

    function mainH() {
      return main.getBoundingClientRect().height || 0;
    }

    function clampH(h) {
      var mh = mainH();
      var max = Math.min(MAX, Math.max(MIN, mh - 260));
      return Math.max(MIN, Math.min(max, h));
    }

    function apply(h, persist) {
      h = clampH(h);
      cur = h;
      pos.style.flex = '0 0 ' + h + 'px';
      split.setAttribute('aria-valuenow', String(Math.round(h)));
      split.setAttribute('aria-valuemax', String(Math.round(Math.min(MAX, Math.max(MIN, mainH() - 260)))));
      if (persist) writeLS(KEY, String(Math.round(h)));
      drawResize();
      paintChartBg();
    }

    var saved = parseFloat(readLS(KEY));
    if (saved >= MIN) cur = saved;
    if (!cur) cur = pos.getBoundingClientRect().height || 200;
    apply(cur, false);

    var drag = null;
    split.addEventListener('pointerdown', function (e) {
      if (e.button !== 0) return;
      e.preventDefault();
      drag = { y: e.clientY, h: pos.getBoundingClientRect().height };
      split.classList.add('is-drag');
      document.body.style.userSelect = 'none';
      if (split.setPointerCapture) {
        try { split.setPointerCapture(e.pointerId); } catch (err) {}
      }
    });

    window.addEventListener('pointermove', function (e) {
      if (!drag) return;
      apply(drag.h + drag.y - e.clientY, false);
    });

    function endDrag() {
      if (!drag) return;
      drag = null;
      split.classList.remove('is-drag');
      document.body.style.userSelect = '';
      apply(cur, true);
    }
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    split.addEventListener('dblclick', function () {
      apply(Math.max(MIN, Math.min(240, mainH() * 0.2)), true);
    });

    window.addEventListener('resize', function () {
      apply(pos.getBoundingClientRect().height, false);
    });
  }

  /** 自选栏的高度对齐走势图顶部那行周期（周期已经并进图内，和读数同一块）；手机端在页面底部，保持自然高度。 */
  function syncWatchHeadHeight() {
    var head = $('watchHead');
    var tfRow = document.querySelector('.chart-tf-row');
    if (!head || !tfRow) return;
    var mobile = window.matchMedia ? window.matchMedia('(max-width: 980px)').matches : false;
    if (mobile) {
      head.style.height = '';
      return;
    }
    head.style.height = tfRow.offsetHeight + 'px';
  }

  /** 手机把下单 / 持仓面板放回侧栏底部（自选再往下），桌面放回走势图浮层。 */
  function syncTradeLayout() {
    var mobile = window.matchMedia ? window.matchMedia('(max-width: 900px)').matches : false;
    var order = $('orderPanel');
    var summary = $('sideSummary');
    var slot = $('mobileOrderSlot');
    var body = $('tradeFloatBody');
    var side = $('deskSide');
    var watch = document.querySelector('.watch-dock');
    if (!order || !summary || !slot || !body) return;
    if (mobile) {
      if (order.parentNode !== slot) slot.appendChild(order);
      if (summary.parentNode !== slot) slot.appendChild(summary);
      // 自选面板挂到 body，fixed 才不会被 page-track 的 transform 限制在轨道里
      if (watch && watch.parentNode !== document.body) document.body.appendChild(watch);
    } else {
      if (order.parentNode !== body) body.appendChild(order);
      if (summary.parentNode !== body) body.appendChild(summary);
      if (watch && side) side.insertBefore(watch, slot);
    }
    var tab = $('tradeTab');
    var split = $('deskSplit');
    if (mobile && side) {
      side.classList.remove('is-hidden');
      if (tab) {
        tab.setAttribute('aria-expanded', 'true');
        tab.title = '收起右侧面板';
      }
      if (split) split.hidden = true;
    }
    syncWatchHeadHeight();
    renderChartPosCard();
  }

  function bind() {
    // 常用周期（窄屏优先显示的几档）先从本地读出来
    loadTfFav();

    // 图表工具条：均线增删改、成交量 / MACD 开关、右键菜单
    bindChartTools();

    // 手机手势：双击加均线、右边缘长按压扁、右下角全屏
    bindChartGestures();

    // 主图 / 副图之间的分隔条（上下拖动改 MACD 高度）
    bindPaneSplit();

    // 成交量带上沿的拖拽条（上下拖动改成交量高度）
    bindVolSplit();

    // 走势图币种搜索
    bindSymbolSearch();

    // 自选栏高度对齐顶部周期栏
    syncWatchHeadHeight();
    window.addEventListener('resize', syncWatchHeadHeight);
    window.addEventListener('resize', syncTradeLayout);
    // 窗口或图内读数高度变化时重算顶部留白（均线换行、手机旋转都算）
    window.addEventListener('resize', applyChartMargins);
    // 窗口宽度变化时重新决定哪些周期能留在第一行
    window.addEventListener('resize', layoutTf);
    // 回到页面 / 切回前台时再拉一次自选，手机电脑同时开着也能补上
    window.addEventListener('focus', cloudWatchPull);
    // 选股工具页（首页内嵌 iframe 或另一个标签页）加/删自选时，实时并进来
    window.addEventListener('storage', function (e) {
      if (!e) return;
      if (e.key === LS_STOCK_WATCH) importStockWatch();
      else if (e.key === LS_BOARD_WATCH) importBoardWatch();
    });
    if (document.addEventListener) {
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) cloudWatchPull();
      });
    }
    var chartTfRow = document.querySelector('.chart-tf-row');
    if (chartTfRow && window.ResizeObserver) {
      new ResizeObserver(syncWatchHeadHeight).observe(chartTfRow);
    }
    var chartIndsEl = $('chartInds');
    if (chartIndsEl && window.ResizeObserver) {
      new ResizeObserver(function () { applyChartMargins(); layoutTf(); }).observe(chartIndsEl);
    }

    // 持仓概览下面的仓位计算
    initPosCalc();
    initAcctDock();

    // 走势图上的浮动持仓小卡片
    initChartPosCard();

    // 交易浮层（拖动 / 收起）
    initTradeFloat();

    // 读书会消息已搬到个人账户页（/account/），首页不再轮询 / 弹消息面板。
    // 这里只保留 jumpToChanMsg：从账户页点「查看原文」回来时定位到对应课 / 楼层。

    // 周期
    var tf = $('tf');
    if (tf) {
      tf.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-iv]');
        if (!b) return;
        selectPeriod(b.getAttribute('data-iv'));
      });
    }

    // 放不下的周期收在「⋯」里，也在这里设置常用周期
    var tfMoreBtn = $('tfMoreBtn');
    if (tfMoreBtn) {
      tfMoreBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openTfMore();
      });
    }
    layoutTf();
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(function () { layoutTf(); }).catch(function () {});
    }

    // 方向胶囊（看多 / 看空，可点可滑）+ 唯一的「开仓」按钮
    initDirSeg();
    var openBtn = $('btnOpen');
    if (openBtn) {
      openBtn.addEventListener('click', function () { doOpen(orderSide, openBtn); });
    }

    // 持仓明细下面的「平仓」：全部 100% 平掉
    var closeAllBtn = $('btnCloseAll');
    if (closeAllBtn) {
      closeAllBtn.addEventListener('click', function () { closeAllPositions(closeAllBtn); });
    }
    updateOrderUI();

    // 金额 (USDT) + 任意比例滑杆（比例按可用余额算）
    // 输入框只放数字（右边「USDT」是单独的灰色小字，不参与编辑）
    var fAmount = $('fAmount');
    function amountText(n) {
      return Number.isFinite(n) && n > 0 ? n.toFixed(2) : '';
    }
    if (fAmount) {
      fAmount.addEventListener('blur', function () {
        var n = parseFloat(String(fAmount.value).replace(/[,\sU]/gi, ''));
        fAmount.value = amountText(n);
      });
      fAmount.addEventListener('input', function () {
        renderEst();
        if (OpenPctSlider) {
          var max = maxAmount();
          var amt = parseFloat(String(fAmount.value).replace(/[,\sU]/gi, '')) || 0;
          OpenPctSlider.set(max > 0 ? (amt / max) * 100 : 0, false);
        }
      });
    }

    OpenPctSlider = createPctSlider('openPctSlider', 0, function (ratio) {
      var a = Account.data;
      if (!a || !fAmount) return;
      // 比例是「可用余额的比例」，手续费也含在这笔钱里
      var amt = Math.floor((a.cash * ratio) / (1 + FEE) * 100) / 100;
      fAmount.value = amt > 0 ? amt.toFixed(2) : '0';
      renderEst();
    });

    // 右下角「交易复盘」按钮：点一下整屏展开，再点一下收起
    var reviewFab = $('btnReview');
    if (reviewFab) {
      reviewFab.addEventListener('click', function () {
        if (Review.open) closeReview();
        else openReview(true);
      });
    }

    // 右侧面板折叠 / 展开（周期栏最右边的 TRADE）
    var tradeTab = $('tradeTab');
    if (tradeTab) {
      tradeTab.addEventListener('click', function () {
        var side = $('deskSide');
        if (!side) return;
        var hidden = side.classList.toggle('is-hidden');
        if (hidden) {
          closeSymbolSearch();
        } else {
          // 展开侧栏时把自选一起摊开：只露一条「自选」标题等于没展开
          state.watchOpen = true;
          renderWatch();
          syncWatchHeadHeight();
        }
        tradeTab.setAttribute('aria-expanded', hidden ? 'false' : 'true');
        tradeTab.title = hidden ? '展开右侧面板' : '收起右侧面板';
        var split = $('deskSplit');
        if (split) split.hidden = hidden;
        paintChartBg();
      });
    }

    syncTradeLayout();
    initSplit();
    initHSplit();

    // 右上角头像直接链到 /account/（个人账户页）：登录、换头像、改密码、
    // 绑定邮箱、消息、退出登录、安装到桌面都在那一页，这里不再有头像下拉菜单。

    // 交易笔记子页面：右下角按钮打开/关闭
    var notesBtn = $('btnNotes');
    if (notesBtn) notesBtn.addEventListener('click', toggleNotesSlide);

    var notesClose = $('notesSlideClose');
    if (notesClose) notesClose.addEventListener('click', closeNotesSlide);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeNotesSlide();
    });

    // 滚动/缩放后浮层还停在原地就错位了，直接收起
    window.addEventListener('resize', function () {
      if (!isMaInputActive()) closeMenus();
      updatePriceTag();
    });
    window.addEventListener('scroll', function () {
      if (!isMaInputActive()) closeMenus();
    }, true);
    // 关浏览器 / 切后台离开时，把画线一次性推到云端（不会反复同步）
    window.addEventListener('pagehide', cloudDrawFlush);
    window.addEventListener('beforeunload', cloudDrawFlush);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') cloudDrawFlush();
    });

    // 点空白处关掉浮层；手机长按弹层后，触摸外部也要立即收起
    document.addEventListener('pointerdown', function (e) {
      var t = e.target;
      if (t && t.closest && (t.closest('#ctxMenu') || t.closest('#lineMenu'))) return;
      var ctx = $('ctxMenu');
      var line = $('lineMenu');
      if ((ctx && !ctx.hidden) || (line && !line.hidden)) closeMenus();
    }, true);

    // 点空白处关掉浮层；点工具条按钮本身不关（否则刚开就被关）
    document.addEventListener('click', function (e) {
      var t = e.target;
      if (t && t.closest) {
        if (
          t.closest('#maPop') || t.closest('#ctxMenu') || t.closest('#lineMenu') ||
          t.closest('#bgPop') || t.closest('#btnBg') ||
          t.closest('#acctMenu') || t.closest('#btnMenu') || t.closest('#maTools') ||
          t.closest('#tfMore') || t.closest('#tfMoreBtn') ||
          t.closest('#dirSeg') || t.closest('#btnOpen') || t.closest('#btnCloseAll')
        ) return;
      }
      closeMenus();
    });

    // 弹窗：只有登录（注册入口已关闭）
    var cancelBtn = $('authCancel');
    if (cancelBtn) cancelBtn.onclick = closeModal;
    var submitBtn = $('authSubmit');
    if (submitBtn) submitBtn.onclick = submitAuth;
    var modal = $('authModal');

    // 忘记密码 / 绑定邮箱都迁到个人账户页了，这里的「忘记密码」直接跳过去。
    var forgot = $('btnForgot');
    if (forgot) forgot.onclick = function () {
      closeModal();
      window.location.href = (cfg.rel || '') + 'account/index.html?reset=1';
    };
    var eSend = $('eSend');
    if (eSend) eSend.onclick = sendMailCode;
    var eCancel = $('eCancel');
    if (eCancel) eCancel.onclick = closeEmail;
    var eSubmit = $('eSubmit');
    if (eSubmit) eSubmit.onclick = submitEmail;
    var emailModal = $('emailModal');
    var eEmail = $('eEmail');
    if (eEmail) eEmail.addEventListener('input', function () {
      var hint = $('eHint');
      if (hint) hint.textContent = isEmail(mailValue()) ? '可发送' : '先填邮箱';
    });

    syncAuthMode();

    // 重置资金：默认 10 万，可改金额或点快捷额度
    var resetCancel = $('resetCancel');
    if (resetCancel) resetCancel.onclick = closeReset;
    var flattenCancel = $('flattenCancel');
    if (flattenCancel) flattenCancel.onclick = closeFlattenConfirm;
    var flattenOk = $('flattenOk');
    if (flattenOk) flattenOk.onclick = confirmFlatten;
    var resetSubmit = $('resetSubmit');
    if (resetSubmit) resetSubmit.onclick = doReset;
    var resetModal = $('resetModal');

    // 我的名字：保存到本地，并同步改掉以前的注释 / 提问署名
    var nameCancel = $('nameCancel');
    if (nameCancel) nameCancel.onclick = closeNameModal;
    var nameSave = $('nameSave');
    if (nameSave) nameSave.onclick = saveDisplayName;
    var nameModal = $('nameModal');
    bindModalCloseX();
    var displayNameInput = $('displayNameInput');
    if (displayNameInput) {
      displayNameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') {
          e.preventDefault();
          saveDisplayName();
        }
      });
    }
    var resetQuick = $('resetQuick');
    if (resetQuick) resetQuick.addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-amount]') : null;
      if (!b) return;
      if ($('resetAmount')) $('resetAmount').value = b.getAttribute('data-amount');
      if ($('resetErr')) $('resetErr').textContent = '';
    });
    var resetAmount = $('resetAmount');
    if (resetAmount) resetAmount.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); doReset(); }
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        // 有弹窗时先关弹窗，别把弹窗背后的复盘浮层关掉
        var openModal = document.querySelector('.modal:not([hidden])');
        if (openModal) {
          var closeX = openModal.querySelector('.modal__close');
          if (closeX) { closeX.click(); return; }
        }
        closeMenus();
        closeReview();
      }
      if (e.key === 'Enter' && document.activeElement && /aUser|aPass|aEmail|aCode/.test(document.activeElement.id)) submitAuth();
      if (e.key === 'Enter' && document.activeElement && /eEmail|eCode|eNewPwd/.test(document.activeElement.id)) submitEmail();
    });

    // 页面可见性 / 网络切换：不依赖浏览器一定给我们 onclose。
    // 切到后台直接断掉（后台的定时器会被冻结，留着只会变成假死连接），
    // 回前台立刻重连并补 K 线，手机上不用等看门狗那 12 秒。
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        wsAbort();
        stopPoll();
        stopSynthPoll();
        return;
      }
      WS.fails = 0;
      startPoll();   // 先把行情续上，WS 连上会自动停
      wsConnect();
      healBars();
    });

    window.addEventListener('online', function () {
      WS.fails = 0;
      startPoll();
      wsConnect();
      healBars();
    });

    window.addEventListener('offline', function () {
      setSource('down', '网络已断开，等待恢复…');
    });

    // iOS/安卓从 bfcache 回退时 JS 状态还在，但 socket 早断了
    window.addEventListener('pageshow', function (e) {
      if (!e.persisted) return;
      WS.fails = 0;
      wsConnect();
      healBars();
    });

    bindAppPane();
  }

  // ---------------------------------------------------------------- 燃灯页
  //
  // 顶部导航固定不动，行情 / 燃灯是并排的两整页，切换时整条轨道左右推拉。
  // iframe 里的页面会自己识别「被嵌入」并隐藏重复导航；站内首页链接则关掉
  // 燃灯页，避免在 iframe 里再套一层行情页。
  // 顶部菜单 = 一条横向轨道：交易练习 / 缠论读书会 / 大正藏经
  //（交易复盘不再是轨道页，改成交易练习右下角按钮展开的整屏浮层，见 Review）
  var PANES = [
    { key: 'trade', pane: 'tradePane', hash: '' },
    { key: 'chan', pane: 'chanPane', frame: 'chanFrame', url: 'chan/index.html?embed=1', hash: '#chan' },
    { key: 'stocks', pane: 'stocksPane', frame: 'stocksFrame', url: 'stocks/compare/index.html?embed=1#mid', hash: '#stocks' },
    { key: 'app', pane: 'appPane', frame: 'appFrame', url: 'app/index.html', hash: '#app' }
  ];
  var PaneView = { index: 0, loaded: {} };

  /** 取首页 site.css 的构建版本，给乘法自选 iframe 加 v=，避免菜单切换时命中旧页面缓存。 */
  function assetVer() {
    var link = document.querySelector('link[href*="site.css"]');
    var m = link && (link.getAttribute('href') || '').match(/[?&]v=([^&]+)/);
    return m ? m[1] : '';
  }

  // ------------------------------------------------- 交易复盘（右下角按钮展开）
  //
  // 它不是轨道页了：点右下角按钮 → 浮层从屏幕最右侧边缘往左揭开，一直铺到左边缘，
  // 顶栏和走势一起盖住；再点同一个按钮收起。iframe 第一次展开时才加载。
  var Review = { open: false, loaded: false };

  function reviewFrame() {
    return $('reviewFrame');
  }

  /** 第一次展开才拉复盘页，之后复用；iframe 里的导航由 hideEmbedChrome 抹掉。 */
  function loadReviewFrame() {
    var frame = reviewFrame();
    if (!frame || Review.loaded) return;
    Review.loaded = true;
    frame.addEventListener('load', function () { hideEmbedChrome(frame); });
    // 复盘页 HTML 也带上资源指纹：不带的话页面本身会被缓存，顶部新按钮要等缓存过期才出现
    var reviewVer = assetVer();
    frame.setAttribute(
      'src',
      (cfg.rel || '') + 'review/index.html?embed=1' + (reviewVer ? '&v=' + encodeURIComponent(reviewVer) : '')
    );
  }

  /** 给复盘页发个消息：刚平完仓再打开，左栏记录是新的，不用手动点刷新。 */
  function tellReview(type) {
    var frame = reviewFrame();
    if (!frame || !Review.loaded) return;
    try {
      var win = frame.contentWindow;
      if (win) win.postMessage({ type: type }, location.origin);
    } catch (e) {
      /* 跨域或没加载好就算了，复盘页自己也有刷新按钮 */
    }
  }

  function openReview(pushHash) {
    var overlay = $('reviewOverlay');
    if (!overlay) return;
    loadReviewFrame();
    overlay.classList.add('is-open');
    overlay.removeAttribute('inert');
    overlay.setAttribute('aria-hidden', 'false');
    // 浮层盖住的顶栏 / 行情整页先禁掉焦点，Tab 不会跑到看不见的地方
    var nav = document.querySelector('.topnav');
    if (nav) nav.setAttribute('inert', '');
    var viewport = $('pageViewport');
    if (viewport) viewport.setAttribute('inert', '');
    var btn = $('btnReview');
    if (btn) {
      btn.classList.add('is-on');
      btn.setAttribute('aria-expanded', 'true');
      btn.setAttribute('aria-label', '收起交易复盘');
      btn.title = '收起交易复盘';
    }
    Review.open = true;
    closeMenus();
    tellReview('review:refresh');
    if (pushHash) {
      try { history.replaceState({ pane: 'review' }, '', '#review'); } catch (e) {}
    }
  }

  function closeReview() {
    var overlay = $('reviewOverlay');
    if (!overlay || !Review.open) return;
    Review.open = false;
    tellReview('review:save');
    overlay.classList.remove('is-open');
    overlay.setAttribute('inert', '');
    overlay.setAttribute('aria-hidden', 'true');
    var nav = document.querySelector('.topnav');
    if (nav) nav.removeAttribute('inert');
    var viewport = $('pageViewport');
    if (viewport) viewport.removeAttribute('inert');
    var btn = $('btnReview');
    if (btn) {
      btn.classList.remove('is-on');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-label', '展开交易复盘');
      btn.title = '展开交易复盘';
    }
    if ((location.hash || '') === '#review') {
      try { history.replaceState({ pane: 'trade' }, '', location.pathname + location.search); } catch (e) {}
    }
  }

  function paneIndex(key) {
    for (var i = 0; i < PANES.length; i++) {
      if (PANES[i].key === key) return i;
    }
    return 0;
  }

  function paneFromHash() {
    var h = '';
    try { h = location.hash || ''; } catch (e) { h = ''; }
    if (h === '#chan') return 1;
    if (h === '#stocks') return 2;
    if (h === '#app') return 3;
    return 0;
  }

  function setNavCurrent(key) {
    var links = document.querySelectorAll('.topnav__menu a[data-view], .bottomnav a[data-view]');
    Array.prototype.forEach.call(links, function (a) {
      var active = a.getAttribute('data-view') === key;
      if (active) {
        a.setAttribute('aria-current', 'page');
        a.classList.add('is-on');
      } else {
        a.removeAttribute('aria-current');
        a.classList.remove('is-on');
      }
    });
  }

  function loadPaneFrame(item) {
    if (!item.frame || PaneView.loaded[item.key]) return;
    var frame = $(item.frame);
    if (!frame) return;
    PaneView.loaded[item.key] = true;
    if (item.key === 'app') {
      var loading = $('appLoading');
      if (loading) loading.hidden = false;
      frame.addEventListener('load', cleanAppFrame);
    }
    // 三个内嵌页面都去掉自己的顶栏 / 底部导航，避免和首页的重复
    frame.addEventListener('load', function () { hideEmbedChrome(frame); });
    var url = item.url;
    // 三个 iframe 页面都拼上资源指纹：页面本身没有文件名版本号，不换 URL
    // 就会被浏览器和 CDN 缓存住（html 的 max-age 是 5 分钟、边缘 10 分钟），
    // 改完页面用户还看到旧版。app 页再额外吃 build 生成的 APP_VER：
    // 只改文案时 css/js 指纹不变，靠它换 URL 才能立刻生效。
    // 注意哈希（如 #mid）要留在最后，版本参数只能插在 ? / & 部分。
    var hash = '';
    var hashAt = url.indexOf('#');
    if (hashAt >= 0) {
      hash = url.slice(hashAt);
      url = url.slice(0, hashAt);
    }
    if (item.key === 'stocks' || item.key === 'chan' || item.key === 'app') {
      var ver = item.key === 'app' ? (cfg.appVer || assetVer()) : assetVer();
      if (ver) url += (url.indexOf('?') >= 0 ? '&' : '?') + 'v=' + encodeURIComponent(ver);
    }
    frame.src = (cfg.rel || '') + url + hash;
  }

  function setPane(index, push) {
    index = Math.min(Math.max(index | 0, 0), PANES.length - 1);
    var item = PANES[index];
    loadPaneFrame(item);

    var track = $('pageTrack');
    if (track) track.setAttribute('data-pane', item.key);
    // 右下角的复盘按钮只在交易练习这一轨露出来
    if (document.body) document.body.setAttribute('data-pane', item.key);
    // 复盘浮层只属于交易练习；切到别的轨道（带 #chan / #app 的地址进来）时先收起
    if (item.key !== 'trade') closeReview();

    PANES.forEach(function (p, i) {
      var el = $(p.pane);
      if (!el) return;
      if (i === index) {
        el.removeAttribute('inert');
        el.setAttribute('aria-hidden', 'false');
      } else {
        el.setAttribute('inert', '');
        el.setAttribute('aria-hidden', 'true');
      }
    });

    PaneView.index = index;
    setNavCurrent(item.key);

    if (push && typeof history !== 'undefined') {
      var target = item.hash || location.pathname + location.search;
      if ((location.hash || '') !== (item.hash || '')) {
        history.pushState({ pane: item.key }, '', target);
      }
    }
  }

  // iframe 里的页面自己会标 is-embedded；这里再兜一层，防止旧缓存页面还带着顶栏
  function hideEmbedChrome(frame) {
    if (!frame) return;
    try {
      var doc = frame.contentDocument;
      if (!doc || doc.getElementById('embed-hide-nav')) return;
      var st = doc.createElement('style');
      st.id = 'embed-hide-nav';
      st.textContent = '.topnav,.bottomnav,.skip-link{display:none!important}' +
        'body{padding-bottom:0!important}' +
        '.stk-page{height:100dvh!important}' +
        'body.page-trade{height:100dvh!important}';
      (doc.head || doc.documentElement).appendChild(st);
      if (doc.documentElement) doc.documentElement.classList.add('is-embedded');
      // 笔记页里「去登录」这种链到 index.html 的入口，交给顶层跳转，
      // 别在 iframe 里再套一层行情页
      doc.addEventListener('click', function (ev) {
        var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
        if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
        var url;
        try { url = new URL(a.href, doc.baseURI); } catch (e) { return; }
        if (url.origin !== location.origin) return;
        var path = url.pathname.replace(/\/+$/, '') || '/';
        // 账户页（登录 / 个人账户）也在顶层打开，别塞进笔记 iframe 里。
        var isAccount = /\/account(?:\/index\.html)?$/.test(path);
        if (path === '/' || path === '/index.html' || path === location.pathname || isAccount) {
          ev.preventDefault();
          location.href = url.href;
        }
      });
    } catch (e) {
      /* 跨域就不管 */
    }
  }

  function cleanAppFrame() {
    var frame = $('appFrame');
    if (!frame) return;
    var loading = $('appLoading');
    if (loading) loading.hidden = true;
    try {
      var doc = frame.contentDocument;
      if (!doc) return;
      if (doc.documentElement) doc.documentElement.style.overscrollBehavior = 'contain';
      if (doc.getElementById('embed-hide-chrome')) return;
      var st = doc.createElement('style');
      st.id = 'embed-hide-chrome';
      st.textContent = '.nav,.topnav,.skip-link{display:none!important}';
      (doc.head || doc.documentElement).appendChild(st);
      // 站内首页＝行情页：点它只切回行情轨，不在 iframe 里再套一层行情页
      doc.addEventListener('click', function (ev) {
        var a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
        if (!a || a.target === '_blank' || a.hasAttribute('download')) return;
        var url;
        try { url = new URL(a.href, doc.baseURI); } catch (e) { return; }
        if (url.origin !== location.origin) return;
        var path = url.pathname.replace(/\/+$/, '') || '/';
        if (path === '/' || path === '/index.html' || path === location.pathname) {
          ev.preventDefault();
          setPane(0, true);
        }
      });
    } catch (e) {
      // 跨域页面（理论上不会有）就交给浏览器默认行为
    }
  }

  function bindAppPane() {
    function onViewClick(e) {
      // 触屏上第一次点「选股工具」只是展开子菜单（导航脚本已 preventDefault）
      if (e.defaultPrevented) return;
      var a = e.target && e.target.closest ? e.target.closest('a[data-view]') : null;
      if (!a) return;
      e.preventDefault();
      var key = a.getAttribute('data-view');
      var idx = 0;
      for (var i = 0; i < PANES.length; i++) {
        if (PANES[i].key === key) { idx = i; break; }
      }
      setPane(idx, true);
    }
    var menu = document.querySelector('.topnav__menu');
    if (menu) menu.addEventListener('click', onViewClick);
    // 手机端底部导航也用同一套 view 切换
    var bottom = document.querySelector('.bottomnav');
    if (bottom) bottom.addEventListener('click', onViewClick);
    window.addEventListener('popstate', function () {
      setPane(paneFromHash(), false);
      if ((location.hash || '') === '#review') openReview(false);
    });
    // 复盘页里按 Esc（焦点在 iframe 里，按键出不来）由它发消息过来收起浮层；
    // 顶部的同步 / 一键清仓 / 重置资金三个按钮也由它转发过来，由本页执行。
    window.addEventListener('message', function (e) {
      if (!e || e.origin !== location.origin || !e.data) return;
      if (e.data.type === 'review:close') {
        closeReview();
        return;
      }
      if (e.data.type === 'review:action') {
        var act = e.data.action;
        if (act === 'sync') syncAccount();
        else if (act === 'flatten') flattenAllPositions();
        else if (act === 'reset') openReset();
      }
    });
    setPane(paneFromHash(), false);
    // 旧链接 / 书签里的 #review 也照旧能直接把复盘铺开
    if ((location.hash || '') === '#review') openReview(false);
  }

  /** 下单区：看多 / 看空 直接开仓，这里只负责底部提示和「平仓」按钮的可用状态。 */
  /** 下单区：胶囊选方向 + 一个「开仓」，这里管底部提示和两个按钮的可用状态。 */
  function updateOrderUI() {
    var trading = isTradingSymbol();
    var open = $('btnOpen');
    if (open) open.disabled = placing || !trading;
    // 看非 BTC 走势时整块下单区置灰：方向、仓位、滑杆、开仓都不可用
    var form = $('orderForm');
    if (form) form.classList.toggle('is-off', !trading);
    var field = $('fAmount');
    if (field) {
      field.disabled = !trading;
      if (!trading && document.activeElement === field) field.blur();
    }
    var slider = $('openPctSlider');
    if (slider) {
      slider.setAttribute('aria-disabled', trading ? 'false' : 'true');
      slider.setAttribute('tabindex', trading ? '0' : '-1');
      if (!trading && document.activeElement === slider) slider.blur();
    }
    syncDirLock();
    syncCloseAllBtn();
  }

  // ---------------------------------------------------------------- 加载 K 线
  function switchInterval(iv) {
    // 兜底：周期不在该市场的表里就退回日线
    if (isStockSym(state.symbol) && !stockPeriodOf(iv)) iv = '1d';
    // 先记住当前视口（时间区间），新周期的数据到了原地还原；
    // 板块也和 BTC / 股票一样，切周期保持当前位置、只是把走势放大缩小。
    if (state.bars.length > 2) {
      var keep = captureView();
      if (keep) state.view = keep;
    }
    state.iv = iv;
    applyChartTimeFormat(iv);
    state.seq += 1;
    var seq = state.seq;
    state.firstLoad = true;
    state.bars = []; // 旧周期的数据一律作废，否则时间轴会混
    syncTfButtons();
    showMsg('正在加载 ' + TF_LABEL[iv] + ' K 线…');
    loadBars(iv, seq).catch(function () {
      if (seq !== state.seq) return;
      showMsg('K 线加载失败，正在重试…');
      setTimeout(function () { if (seq === state.seq) switchInterval(iv); }, 3000);
    });
    if (!isStockSym(state.symbol)) wsConnect(); // 换周期要换 kline 流；股票只拉 REST
  }

  // ---------------------------------------------------------------- 启动
  function start(options) {
    cfg = options || cfg;
    if (!$('chart')) return;
    // 大正藏经已从主菜单移进个人账户；旧的 index.html#app 链接跳到它现在独立的一页
    // （这一页同时被个人账户的「大正藏经」子页面以 iframe 嵌入）。
    if (window.location.hash === '#app') {
      window.location.replace((cfg.rel || '') + 'app/index.html');
      return;
    }

    // 可选自建反代：site.config.json 里配了 market.restBase / wsBase 就顶到最前面，
    // 没配（默认）就直连交易所。反代见 docs/BTC行情页稳定性优化.md。
    if (cfg.restBase) REST_HOSTS.unshift(String(cfg.restBase).replace(/\/+$/, ''));
    if (cfg.wsBase) WS_HOSTS.unshift(String(cfg.wsBase).replace(/\/+$/, ''));

    // 上次连通的 WS 源优先：这个判断已经收进 wsHost()，这里不用再摆弄索引。

    Account.data = loadGuest();
    restoreAuth();
    state.watch = loadWatch();
    // 选股工具页加的自选，首次打开交易页时并进来（静默，等 renderAll 统一画）
    importStockWatch({ render: false, toast: false });
    importBoardWatch({ render: false, toast: false });
    state.watchOpen = false; // 自选默认折叠，点标题栏展开

    // 指标偏好要在建图之前读，均线列表 / 成交量 / MACD 的初始状态才对
    loadIndPrefs();
    // 走势图背景（素白 / 墨黑 / 米黄）也要在建图之前定下来，第一帧就是对的底色
    loadChartBg();
    syncForceBtn();
    Draw.lines = loadDrawings();
    Draw.autoKs = loadAutoKs();
    Draw.autoSymbol = state.symbol;
    fillLegends();
    renderMaTools();
    chartInit();
    // 副图高度等首屏布局稳定后再恢复：chartWrap 还没长开时量出来的 max 会把它夹小
    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(function () {
        loadPaneSplit();
        loadVolSplit();
      });
    } else {
      loadPaneSplit();
      loadVolSplit();
    }
    bind();
    renderAll();
    applyEntryQuery();
    openPendingChanMsg();
    setSymbolUI();
    syncTfButtons();
    showMsg('正在连接行情源…');

    // 从交易笔记页跳过来登录时带 ?next=notes：登录成功后直接回笔记页。
    var nextParam = '';
    try {
      nextParam = new URLSearchParams(window.location.search).get('next') || '';
    } catch (e) {}
    if (nextParam === 'notes') pendingNotes = true;
    if (Account.mode !== 'cloud' && (pendingNotes || window.location.hash === '#login')) {
      openModal();
    }

    if (Account.mode === 'cloud') {
      loadCloudState(false);
    }

    // 先 REST 把首屏拿到，不等 WS 握手
    loadBars(state.iv, state.seq).catch(function () {
      showMsg('K 线加载失败，正在自动重试…');
      setTimeout(function () { switchInterval(state.iv); }, 3000);
    });
    restGet(tickerPath()).then(applyTicker).catch(function () {
      setSource('down', '行情源不可用，正在重试…');
    });

    wsConnect();
    startWatchdog();
    startClock();

    // WS 迟迟连不上就开轮询兜底，不让页面干等（连上后 startPoll 会被 stopPoll 关掉）
    setTimeout(function () {
      if (!WS.opened && !pollTimer) startPoll();
    }, 6000);
  }

  global.TradePage = {
    start: start,
    _state: state,
    _account: Account,
    _indicator: computeIndicators,
    // 给 tools/trade_page_test.js 用的口子，页面上不直接调用
    _ma: Ind,
    _addMa: addMa,
    _changeMa: changeMaPeriod,
    _removeMa: removeMa,
    _setVol: setVolVisible,
    _setMaColor: setMaColor,
    _switch: switchInterval,
    _switchSymbol: switchSymbol,
    _aggregate: aggregateKlines,
    _synth: TF_SYNTH,
    _tf: TF,
    _trips: roundTrips,
    _stats: tradeStats,
    _unrealized: unrealized,
    _normalizePositions: normalizePositions,
    _groupPositions: groupPositions,
    _localAddPosition: localAddPosition,
    _draw: Draw,
    _drawDev: DRAW_DEV,
    _scale: Scale,
    _fs: FS,
    _toggleFs: toggleChartFullscreen,
    _parseDrawings: parseDrawings,
    _serializeDrawings: serializeDrawings,
    _lineShown: lineShown,
    _chart: Chart,
    _chartBg: ChartBg,
    _setChartBg: setChartBg,
    _chartTheme: chartTheme,
    _captureChart: captureChartCanvas,
    _updateHoverTag: updateHoverTag,
    _updatePriceTag: updatePriceTag
  };
})(window);
