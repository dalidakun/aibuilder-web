/* 比价关系 · 临界点 / 个股比价 / 板块比价
 *
 * 纯静态页面：所有数据由浏览器直接向数据源请求。
 *   - 同花顺金融数据服务 https://fuyao.aicubes.cn（访问者自己的 API Key）
 *   - 同花顺板块分钟线 / 周线 https://d.10jqka.com.cn（免 Key）
 *   - 腾讯行情 qt.gtimg.cn / ifzq.gtimg.cn（实时快照、60 分钟线、沪深300 K 线）
 *   - 东方财富数据中心 datacenter-web.eastmoney.com（财务、分红）
 *   - 本地 A 股名称 / 拼音首字母索引 assets/data/stock-initials.json（左侧个股搜索）
 *
 * 左侧常驻同花顺「细分行业」板块：884xxx 三级行业 + 本身已经是最细一级的 881xxx 二级行业。
 * 能下钻到三级的 881xxx 二级板块（如「饮料制造」→ 啤酒 / 软饮料 / 其他酒类）不再单列，
 * 否则同一只股票会在二级、三级两个板块里各出现一次（如燕京啤酒同时属于「饮料制造」和「啤酒」）。
 * 偏离度按板块按需计算，算过就缓存在本机。
 * 板块比价：板块指数 ÷ 沪深300，区间起点归一为 1.000，多条曲线同图对比。
 * MA 固定 250。
 */
(function () {
  'use strict';

  var THS_BASE = 'https://fuyao.aicubes.cn';
  var THS_LINE = 'https://d.10jqka.com.cn/v6/line/';
  var EM_BASE = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
  var TX_QUOTE = 'https://qt.gtimg.cn/q=';
  var TX_MIN = 'https://ifzq.gtimg.cn/appstock/app/kline/mkline';
  var TX_KLINE = 'https://ifzq.gtimg.cn/appstock/app/fqkline/get';

  /* 东方财富数据中心单页最多 50 条：pageSize 超过 50 会被直接拒掉，
   * 返回 "服务器繁忙"（code 9701），整批财务 / 分红数据就全空了。 */
  var EM_PAGE = 50;
  var EM_MAX_PAGES = 6;
  var FIN_COLUMNS = 'SECUCODE,REPORT_DATE,REPORT_TYPE,ORG_TYPE,ROEJQ,TOTAL_ASSETS_PK,PARENTNETPROFIT,NETCASH_OPERATE_PK,OPERATE_INCOME_PK,TOTAL_EQUITY_PK,LIABILITY';

  var LS = {
    key: 'stk_ths_key_v1',
    prefs: 'stk_prefs_v1',
    catalog: 'stk_catalog_v1',
    pool: 'stk_pool_cache_v1',
    stock: 'stk_stock_cache_v1',
    board: 'stk_board_cache_v2',
    pinned: 'stk_pinned_compare_v1',
    bottom: 'stk_bottom_compare_v1',
    sideCollapsed: 'stk_side_collapsed_v1',
    sectorSel: 'stk_sector_sel_v2',
    watch: 'stk_watchlist_v1',
    boardWatch: 'stk_board_watch_v1',
    stockIndex: 'stk_stock_index_v1',
  };

  var MA = 250;
  var PERIODS = ['60', 'd', 'w'];
  /* 板块周期只保留日线 / 周线；个股周期仍然是 1 小时 / 日线 / 周线 */
  var BOARD_PERIODS = ['d', 'w'];
  var PERIOD_LABEL = { 60: '1 小时', d: '日线', w: '周线' };
  var STOCK_TTL = 30 * 60 * 1000;
  var BOARD_TTL = 30 * 60 * 1000;
  var CATALOG_TTL = 7 * 86400 * 1000;

  /* 板块比价：基准固定沪深300；曲线颜色按选中顺序取；窗口固定最近 1 年 */
  var RS_MAX = 10;
  var RS_BENCH = { code: 'sh000300', name: '沪深300' };
  var RS_WINDOW_DAYS = 365;
  var RS_COLORS = [
    '#2f6b4f', '#b04a3a', '#3a5f9e', '#b8860b', '#6a4f96',
    '#1f8a8a', '#8c4a1f', '#708238', '#b03a6b', '#4a6b7c',
  ];
  var RS_DEV_EDGE = 5; // 默认挑选：当前板块周期的偏离度在 ±5% 以内

  var $ = function (id) { return document.getElementById(id); };
  var $$ = function (sel, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(sel));
  };

  var state = {
    key: '',
    keyValid: null,
    tab: 'pool',
    catalog: [],
    /* 完整目录（含可下钻的 881xxx 二级板块）；列表和全量计算只用 catalog。 */
    catalogAll: [],
    /* 静态目录里带的父子关系：881xxx -> [884xxx...]，API 刷新目录后按代码补回。 */
    subMap: {},
    catalogLoading: false,
    initialMap: {},
    boardPeriod: 'd',
    stockPeriod: '60',
    devs: {},
    devTs: 0,
    filter: '',
    userTyped: false,
    sort: { col: 'dev', desc: true },
    busy: false,
    abort: null,
    calcCode: '',
    selected: null,
    pinned: [],
    bottom: [],
    ctxCode: '',
    ctxName: '',
    sideCollapsed: false,
    stockSel: { pool: '', compare: '' },
    watch: [],
    boardWatch: [],
    ctxBoard: { code: '', name: '' },
    stockSearch: {
      q: '',
      items: [],
      loading: false,
      err: '',
      active: -1,
      open: false,
      autoPick: false,
      token: 0,
    },
    pendingStock: null,
    detail: { kind: 'stock', code: '', name: '', period: '60', bars: [], token: 0, finToken: 0, loadToken: 0, hover: -1, geom: null, panEnd: 0, nav: 'list' },
    pool: { code: '', period: '', rows: [], ts: 0, token: 0, loading: false, sort: { col: 'dev', desc: true } },
    compare: { code: '', rows: [], ts: 0, token: 0, loading: false },
    sector: {
      sel: [],
      series: [],
      bars: {},
      bench: {},
      loading: false,
      token: 0,
      hoverT: null,
      hoverCode: null,
      geom: null,
    },
  };

  /* ------------------------------------------------------------------ */
  /* 基础工具                                                           */
  /* ------------------------------------------------------------------ */

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function num(v) {
    if (v === null || v === undefined || v === '') return null;
    var n = typeof v === 'number' ? v : Number(v);
    return isFinite(n) ? n : null;
  }

  function esc(v) {
    return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function sleep(ms) {
    return new Promise(function (r) { setTimeout(r, ms); });
  }

  function chunk(list, size) {
    var out = [];
    for (var i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
  }

  function mean(list) {
    if (!list || !list.length) return 0;
    var s = 0;
    for (var i = 0; i < list.length; i++) s += list[i];
    return s / list.length;
  }

  function fmtMoney(v) {
    if (!isNum(v)) return '—';
    var a = Math.abs(v);
    if (a >= 1e12) return (v / 1e12).toFixed(2) + ' 万亿';
    if (a >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
    if (a >= 1e4) return (v / 1e4).toFixed(2) + ' 万';
    return v.toFixed(0);
  }

  function fmtPct(v) {
    return isNum(v) ? v.toFixed(2) + '%' : '—';
  }

  function fmtSignedPct(v) {
    if (!isNum(v)) return '—';
    return (v >= 0 ? '+' : '') + v.toFixed(2) + '%';
  }

  function fmtNum(v, digits) {
    return isNum(v) ? v.toLocaleString('zh-CN', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }) : '—';
  }

  function fmtPrice(v) {
    return isNum(v) ? v.toFixed(2) : '—';
  }

  function fmtPE(v) {
    if (!isNum(v)) return '—';
    if (v <= 0) return '亏损';
    return v.toFixed(2);
  }

  function trendClass(v) {
    if (!isNum(v) || v === 0) return '';
    return v > 0 ? 'stk-up' : 'stk-down';
  }

  function timeLabel(ms) {
    if (!isNum(ms) || ms <= 0) return '—';
    var d = new Date(ms);
    var now = new Date();
    var hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    if (d.toDateString() === now.toDateString()) return hm;
    return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + hm;
  }

  function secuCode(code) {
    if (/^(4|8|92)/.test(code)) return code + '.BJ';
    if (/^(6|9)/.test(code)) return code + '.SH';
    return code + '.SZ';
  }

  function txSymbol(code) {
    if (/^(6|9)/.test(code)) return 'sh' + code;
    if (/^(4|8|92)/.test(code)) return 'bj' + code;
    return 'sz' + code;
  }

  function readLS(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      if (!raw) return fallback;
      var v = JSON.parse(raw);
      return v === null || v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function writeLS(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      try {
        localStorage.removeItem(LS.pool);
        localStorage.removeItem(LS.stock);
        localStorage.removeItem(LS.board);
        localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch (e2) {
        return false;
      }
    }
  }

  var toastTimer = null;
  function toast(message, kind) {
    var el = $('stkToast');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
    el.style.background = kind === 'err' ? 'var(--stk-up)' : '';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, 3200);
  }

  function setEmpty(id, on, html) {
    var el = $(id);
    if (!el) return;
    el.hidden = !on;
    if (html !== undefined) el.innerHTML = html;
  }

  function setWrapLoading(id, on) {
    var el = $(id);
    if (!el) return;
    el.classList.toggle('is-loading', !!on);
  }

  function markSort(selector, col, desc) {
    $$(selector).forEach(function (th) {
      var labelEl = th.querySelector('.stk-headlabel');
      if (labelEl) {
        var text = th.dataset.label || labelEl.textContent.replace(/[↑↓]\s*$/, '').trim();
        th.dataset.label = text;
        labelEl.textContent = text;
        if (th.dataset.sort === col) {
          var labelArrow = document.createElement('span');
          labelArrow.className = 'stk-arrow';
          labelArrow.textContent = desc ? '↓' : '↑';
          labelEl.appendChild(labelArrow);
        }
        return;
      }
      var base = th.dataset.label || th.textContent.replace(/[↑↓]\s*$/, '').trim();
      th.dataset.label = base;
      th.textContent = base;
      if (th.dataset.sort === col) {
        var span = document.createElement('span');
        span.className = 'stk-arrow';
        span.textContent = desc ? '↓' : '↑';
        th.appendChild(span);
      }
    });
  }

  function periodLabel(period) {
    return PERIOD_LABEL[period] || '日线';
  }

  function dayStart(ms) {
    var d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function windowDays(period, n) {
    if (period === 'w') return Math.min(3500, Math.ceil(n * 7 * 1.45) + 60);
    return Math.ceil(n * 1.55) + 45;
  }

  function calcRow(info, closes, n) {
    if (!closes || closes.length < n) return null;
    var last = closes[closes.length - 1];
    var avg = mean(closes.slice(-n));
    if (!(avg > 0)) return null;
    var prev = closes.length >= 2 ? closes[closes.length - 2] : null;
    return {
      code: info.code,
      name: info.name || info.code,
      close: last,
      ma: avg,
      dev: (last / avg - 1) * 100,
      chg: prev ? (last / prev - 1) * 100 : null,
      bars: closes.length,
    };
  }

  /* ------------------------------------------------------------------ */
  /* 网络                                                               */
  /* ------------------------------------------------------------------ */

  function makeAbortError() {
    try { return new DOMException('已停止', 'AbortError'); } catch (e) { return new Error('已停止'); }
  }

  function isAbort(e) {
    return !!e && (e.name === 'AbortError' || e.message === '已停止');
  }

  async function fetchText(url, opts) {
    opts = opts || {};
    var signal = opts.signal;
    var timeout = opts.timeout || 25000;
    var retries = opts.retries || 0;
    var lastErr = null;

    if (signal && signal.aborted) throw makeAbortError();

    for (var attempt = 0; attempt <= retries; attempt++) {
      if (signal && signal.aborted) throw makeAbortError();
      var ctrl = new AbortController();
      var timedOut = false;
      var timer = setTimeout(function () { timedOut = true; ctrl.abort(); }, timeout);
      var onAbort = function () { ctrl.abort(); };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        var res = await fetch(url, {
          method: 'GET',
          headers: opts.headers || {},
          signal: ctrl.signal,
          cache: opts.cache || 'no-store',
          credentials: 'omit',
          referrerPolicy: opts.referrerPolicy || 'no-referrer',
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        var buf = await res.arrayBuffer();
        var text;
        try {
          text = new TextDecoder(opts.encoding || 'utf-8').decode(buf);
        } catch (e) {
          text = new TextDecoder('utf-8').decode(buf);
        }
        return text;
      } catch (e) {
        lastErr = timedOut ? new Error('请求超时') : e;
        if (signal && signal.aborted) throw makeAbortError();
        if (attempt < retries) await sleep(500 * (attempt + 1));
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      }
    }
    throw lastErr || new Error('网络请求失败');
  }

  async function fetchJson(url, opts) {
    var text = await fetchText(url, opts);
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('数据源返回的不是 JSON（可能被限流，请稍后重试）');
    }
  }

  function thsMessage(code, message) {
    var hint = {
      1001: '缺少参数',
      1002: '参数格式不对',
      1003: '查询范围超出限制',
      2001: '没有带 API Key',
      2003: 'API Key 无效或没有权限',
      3001: '标的或板块不存在',
      3002: '数据尚未就绪',
      3004: '该标的类型不支持此接口',
      4001: '同花顺接口限流，请稍后重试',
    }[Number(code)] || '';
    var base = '同花顺接口错误(' + code + ')' + (message ? '：' + message : '');
    return hint ? base + '（' + hint + '）' : base;
  }

  async function thsGetWithKey(key, path, params, opts) {
    if (!key) throw new Error('请先设置同花顺 API Key');
    var url = new URL(THS_BASE + path);
    Object.keys(params || {}).forEach(function (k) {
      var v = params[k];
      if (v !== null && v !== undefined) url.searchParams.set(k, String(v));
    });

    opts = opts || {};
    var attempts = 0;
    while (true) {
      var json;
      try {
        json = await fetchJson(url.toString(), {
          headers: { 'X-api-key': key },
          signal: opts.signal,
          timeout: opts.timeout || 25000,
        });
      } catch (e) {
        if (isAbort(e)) throw e;
        if (attempts < 2 && !(opts.signal && opts.signal.aborted)) {
          attempts += 1;
          await sleep(600 * attempts);
          continue;
        }
        throw e;
      }
      if (json && json.code === 0) return json.data;
      var code = Number(json && json.code);
      if ((code === 4001 || code >= 5000) && attempts < 2 && !(opts.signal && opts.signal.aborted)) {
        attempts += 1;
        await sleep(700 * attempts);
        continue;
      }
      throw new Error(thsMessage(code, json && json.message));
    }
  }

  function thsGet(path, params, opts) {
    return thsGetWithKey(state.key, path, params, opts);
  }

  async function testKeyValue(key) {
    await thsGetWithKey(key, '/api/meta/tickers/search', { q: '600519', limit: 1 }, { timeout: 15000 });
    return true;
  }

  function requireKey() {
    if (state.key) return true;
    openKeyModal();
    toast('请先设置同花顺 API Key', 'err');
    return false;
  }

  function handleApiError(e) {
    var msg = String((e && e.message) || '');
    if (/2003|2001|API Key 无效|没有权限/.test(msg)) {
      state.keyValid = false;
      renderApiBtn();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 板块目录                                                           */
  /* ------------------------------------------------------------------ */

  async function fetchStaticCatalog() {
    var link = document.querySelector('link[href*="site.css"]');
    var ver = link && (link.getAttribute('href') || '').match(/[?&]v=([^&]+)/);
    var url = new URL('../assets/data/stock-boards.json' +
      (ver ? '?v=' + encodeURIComponent(ver[1]) : ''), location.href).toString();
    var j = await fetchJson(url, { timeout: 15000 });
    return (Array.isArray(j.boards) ? j.boards : []).filter(function (b) {
      return b && b.tag === '行业';
    });
  }

  async function fetchApiCatalog() {
    var data = await thsGet('/api/a-share-index/catalog/ths-index-list', { tag: 'industry' }, { timeout: 20000 });
    var out = [];
    (data && data.item ? data.item : []).forEach(function (x) {
      var code = String(x.thscode || '').split('.')[0];
      var name = String(x.name || '').trim();
      if (/^\d{6}$/.test(code) && name) out.push({ code: code, name: name, tag: '行业' });
    });
    return out;
  }

  function boardSubs(b) {
    return b && Array.isArray(b.sub) ? b.sub : [];
  }

  /* 细分板块 = 没有三级子行业的板块（884xxx 全部，以及本身就是最细一级的 881xxx）。 */
  function isLeafBoard(b) {
    return boardSubs(b).length === 0;
  }

  function boardVisible(code) {
    for (var i = 0; i < state.catalog.length; i++) {
      if (state.catalog[i].code === code) return true;
    }
    return false;
  }

  function applyCatalog(boards) {
    if (!Array.isArray(boards) || !boards.length) return;
    boards.forEach(function (b) {
      b.initials = String(b.initials || state.initialMap[b.code] || '').toLowerCase();
      if (!boardSubs(b).length && state.subMap[b.code]) b.sub = state.subMap[b.code];
    });
    state.catalogAll = boards;
    state.catalog = boards.filter(isLeafBoard);
    // 目录里一个 sub 都没有（旧缓存 / 接口异常）时不要把所有板块都藏起来
    if (!state.catalog.length) state.catalog = boards.slice();
    if (state.selected && !boards.some(function (b) { return b.code === state.selected.code; })) {
      state.selected = null;
    }
    renderSide();
  }

  async function loadCatalog() {
    if (state.catalogLoading) return;
    state.catalogLoading = true;
    var cached = readLS(LS.catalog, null);
    var staticBoards = [];
    try {
      staticBoards = await fetchStaticCatalog();
    } catch (e) {
      if (!cached && !state.catalog.length) toast('板块目录加载失败：' + e.message, 'err');
    }
    state.initialMap = {};
    state.subMap = {};
    staticBoards.forEach(function (b) {
      if (!b || !b.code) return;
      state.initialMap[b.code] = String(b.initials || '').toLowerCase();
      if (boardSubs(b).length) state.subMap[b.code] = b.sub.slice();
    });
    try {
      var boards = [];
      if (cached && Array.isArray(cached.boards) && cached.boards.length) {
        boards = cached.boards.filter(function (b) { return b.tag === '行业'; });
      }
      if (!boards.length) boards = staticBoards;
      if (boards.length) applyCatalog(boards);
    } catch (e) {
      if (!state.catalog.length) toast('板块目录加载失败：' + e.message, 'err');
    }
    var fresh = cached && cached.ts && Date.now() - cached.ts < CATALOG_TTL;
    if (state.key && !fresh) refreshCatalog().catch(function () {});
    state.catalogLoading = false;
  }

  async function refreshCatalog() {
    try {
      var boards = await fetchApiCatalog();
      if (boards.length >= 250) {
        applyCatalog(boards);
        writeLS(LS.catalog, { ts: Date.now(), boards: boards });
      }
    } catch (e) {
      // 目录刷新失败不影响静态目录
    }
  }

  function findBoard(q) {
    var text = String(q || '').trim();
    if (!text) return null;
    var lower = text.toLowerCase();
    var compact = lower.replace(/\s+/g, '');
    function byInitials(match) {
      return state.catalog.find(function (b) {
        return match(String(b.initials || ''));
      });
    }
    return state.catalog.find(function (b) { return String(b.code).toLowerCase() === lower; }) ||
      state.catalog.find(function (b) { return String(b.name).toLowerCase() === lower; }) ||
      (compact && byInitials(function (s) { return s === compact; })) ||
      state.catalog.find(function (b) { return String(b.name).toLowerCase().indexOf(lower) >= 0; }) ||
      (compact && byInitials(function (s) { return s.indexOf(compact) === 0; })) ||
      state.catalog.find(function (b) { return String(b.code).indexOf(lower) >= 0; }) ||
      (compact && byInitials(function (s) { return s.indexOf(compact) >= 0; })) ||
      null;
  }

  /* ------------------------------------------------------------------ */
  /* 全局个股搜索                                                       */
  /* 搜索框既能筛板块，也能按个股名称 / 6 位代码 / 拼音首字母全局搜 A 股； */
  /* 选中后定位到该股所属行业板块，并在右侧表格里选中、闪一下。          */
  /* ------------------------------------------------------------------ */

  var STOCK_SEARCH_LIMIT = 12;
  var STOCK_SEARCH_DEBOUNCE = 220;
  /* 本地索引拉成功后缓存 7 天；之后后台静默换新，失败也不影响搜索 */
  var STOCK_INDEX_TTL = 7 * 86400 * 1000;
  var stockSearchTimer = null;
  // 本地 A 股索引：[[代码, 名称, 拼音首字母], ...]，首次搜索时加载
  var stockIndex = null;
  var stockIndexPromise = null;

  function stockSearchText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function stockSearchReady(q) {
    if (!q) return false;
    if (/^88\d{4}$/.test(q)) return false; // 行业板块代码（881xxx / 884xxx），不用查个股
    if (/[\u3400-\u9fff]/.test(q)) return true; // 中文名一个字也可以搜
    if (/^\d+$/.test(q)) return q.length >= 6;  // 数字按代码，6 位才搜
    return q.length >= 2;
  }

  /* 输入正好是某个板块的代码 / 名称 / 拼音缩写时，只算板块，不再弹个股下拉 */
  function boardExactMatch(q) {
    var text = String(q || '').trim().toLowerCase();
    if (!text) return null;
    var compact = text.replace(/\s+/g, '');
    return state.catalog.find(function (b) { return String(b.code).toLowerCase() === text; }) ||
      state.catalog.find(function (b) { return String(b.name).toLowerCase() === text; }) ||
      (compact && state.catalog.find(function (b) {
        return String(b.initials || '').toLowerCase() === compact;
      })) ||
      null;
  }

  function exchangeLabel(exchange) {
    return { SH: '沪', SZ: '深', BJ: '北' }[String(exchange || '').toUpperCase()] || '';
  }

  function stockIndexUrl() {
    var link = document.querySelector('link[href*="site.css"]');
    var ver = link && (link.getAttribute('href') || '').match(/[?&]v=([^&]+)/);
    return new URL('../assets/data/stock-initials.json' +
      (ver ? '?v=' + encodeURIComponent(ver[1]) : ''), location.href).toString();
  }

  /* 首次搜索才拉；拉到后压进 localStorage，断网 / 接口抖一下也能继续搜。 */
  function indexRowsToItems(rows) {
    return (Array.isArray(rows) ? rows : []).map(function (r) {
      if (!Array.isArray(r) || !/^\d{6}$/.test(String(r[0] || ''))) return null;
      var name = String(r[1] || '').trim();
      if (!name) return null;
      return {
        code: String(r[0]),
        name: name,
        initials: String(r[2] || '').toLowerCase(),
      };
    }).filter(Boolean);
  }

  function readStockIndexCache() {
    var ent = readLS(LS.stockIndex, null);
    if (!ent || !Array.isArray(ent.rows) || !ent.rows.length) return null;
    return ent;
  }

  /* 索引约 180KB，单独写：存不下就算了，不能连带把板块 / 个股缓存挤掉。 */
  function writeStockIndexCache(rows) {
    try {
      localStorage.setItem(LS.stockIndex, JSON.stringify({ ts: Date.now(), rows: rows }));
    } catch (e) {
      /* 存不下不影响本次搜索 */
    }
  }

  function refreshStockIndex() {
    if (stockIndexPromise) return stockIndexPromise;
    stockIndexPromise = fetchJson(stockIndexUrl(), { timeout: 20000, retries: 1 })
      .then(function (j) {
        var rows = j && Array.isArray(j.stocks) ? j.stocks : [];
        var items = indexRowsToItems(rows);
        if (!items.length) throw new Error('索引内容为空');
        stockIndex = items;
        // 原始三元组比解析后的对象更省地方
        writeStockIndexCache(rows);
        stockIndexPromise = null;
        return stockIndex;
      })
      .catch(function (e) {
        stockIndexPromise = null;
        throw e;
      });
    return stockIndexPromise;
  }

  function loadStockIndex() {
    if (stockIndex) return Promise.resolve(stockIndex);
    var cached = readStockIndexCache();
    if (cached) {
      stockIndex = indexRowsToItems(cached.rows);
      if (stockIndex.length) {
        // 缓存老了就后台悄悄换一份；换失败也不影响这次搜索
        if (Date.now() - (cached.ts || 0) > STOCK_INDEX_TTL) {
          refreshStockIndex().catch(function () {});
        }
        return Promise.resolve(stockIndex);
      }
    }
    return refreshStockIndex();
  }

  function stockIndexErrText(e) {
    var msg = String((e && e.message) || '未知错误');
    if (/failed to fetch|load failed|networkerror|网络|请求超时/i.test(msg)) {
      return '个股索引没加载出来：网络没连上（' + msg + '）';
    }
    return '个股索引没加载出来：' + msg;
  }

  /* 本地索引搜个股：代码 / 中文名 / 拼音首字母；首字母还容忍字母顺序打乱
     （比如 zgmt 也能落到 GZMT 贵州茅台），仅在没有精确匹配时兜底。 */
  function searchStockIndex(q) {
    var text = stockSearchText(q).toLowerCase();
    var compact = text.replace(/\s+/g, '');
    if (!compact || !stockIndex) return [];
    var chinese = /[\u3400-\u9fff]/.test(compact);
    var digits = /^\d+$/.test(compact);
    var fuzzyKey = (!chinese && !digits && compact.length >= 4)
      ? compact.split('').sort().join('')
      : '';
    var exact = [];
    var prefix = [];
    var contains = [];
    var fuzzy = [];
    for (var i = 0; i < stockIndex.length; i++) {
      var s = stockIndex[i];
      var nameLower = s.name.toLowerCase();
      var rank = -1;
      if (digits) {
        if (s.code === compact) rank = 0;
        else if (s.code.indexOf(compact) === 0) rank = 1;
        else if (s.code.indexOf(compact) >= 0) rank = 2;
      } else if (chinese) {
        if (nameLower === compact) rank = 0;
        else if (nameLower.indexOf(compact) === 0) rank = 1;
        else if (nameLower.indexOf(compact) >= 0) rank = 2;
      } else {
        if (s.initials === compact) rank = 0;
        else if (s.initials.indexOf(compact) === 0) rank = 1;
        else if (s.initials.indexOf(compact) >= 0) rank = 2;
        else if (
          fuzzyKey &&
          s.initials &&
          s.initials.length === compact.length &&
          s.initials.split('').sort().join('') === fuzzyKey
        ) {
          rank = 3;
        }
      }
      if (rank < 0) continue;
      var item = {
        code: s.code,
        name: s.name,
        exchange: secuCode(s.code).split('.')[1],
        rank: rank,
      };
      if (rank === 0) exact.push(item);
      else if (rank === 1) prefix.push(item);
      else if (rank === 2) contains.push(item);
      else fuzzy.push(item);
    }
    function byName(a, b) {
      return (a.name.length - b.name.length) || a.code.localeCompare(b.code);
    }
    var out = exact.sort(byName).concat(prefix.sort(byName), contains.sort(byName));
    // 只有完全找不到时才用「首字母顺序打乱」兜底，避免正常搜索混进无关股票
    if (!out.length) out = fuzzy.sort(byName);
    return out.slice(0, STOCK_SEARCH_LIMIT);
  }

  function closeStockHits() {
    var box = $('stkStockHits');
    if (box) box.hidden = true;
    var side = document.querySelector('.stk-side');
    if (side) side.classList.remove('has-hits');
    state.stockSearch.open = false;
    state.stockSearch.active = -1;
    var input = $('stkBoardFilter');
    if (input) input.setAttribute('aria-expanded', 'false');
  }

  function renderStockHits() {
    var box = $('stkStockHits');
    if (!box) return;
    var s = state.stockSearch;
    if (!s.q) {
      closeStockHits();
      return;
    }
    var html;
    if (s.loading) {
      html = '<div class="stk-hits__note">正在搜索个股…</div>';
    } else if (s.err) {
      html = '<div class="stk-hits__note stk-hits__note--err">' + esc(s.err) +
        '<button type="button" class="stk-hits__link" data-act="retry">重试</button></div>';
    } else if (s.items.length) {
      html = '<div class="stk-hits__head"><span>个股</span><span>' + s.items.length + ' 个结果</span></div>' +
        s.items.map(function (it, i) {
          var on = i === s.active;
          return '<button type="button" role="option" aria-selected="' + (on ? 'true' : 'false') +
            '" class="stk-hits__row' + (on ? ' is-active' : '') + '" data-idx="' + i + '" tabindex="-1">' +
            '<span class="stk-hits__name">' + esc(it.name) + '</span>' +
            '<span class="stk-hits__meta">' + esc(it.code) +
            (it.exchange ? ' · ' + esc(exchangeLabel(it.exchange)) : '') + '</span>' +
            '</button>';
        }).join('') +
        '<div class="stk-hits__foot">' +
        (state.key ? '点击定位到所属行业板块' : '点击后设置 API Key 并定位到行业板块') +
        '</div>';
    } else {
      html = '<div class="stk-hits__note">没有匹配的个股</div>';
    }
    box.innerHTML = html;
    box.hidden = false;
    s.open = true;
    // 结果区显示时板块列表不再撑满整栏，个股结果紧跟其下；手机端顺便放高左侧栏
    var side = document.querySelector('.stk-side');
    if (side) side.classList.add('has-hits');
    var input = $('stkBoardFilter');
    if (input) input.setAttribute('aria-expanded', 'true');
  }

  function cancelStockSearch() {
    clearTimeout(stockSearchTimer);
    var s = state.stockSearch;
    s.token += 1; // 让在途的索引加载 / 搜索结果作废
    s.q = '';
    s.items = [];
    s.loading = false;
    s.err = '';
    s.active = -1;
    s.autoPick = false;
    closeStockHits();
  }

  function clearStockHitsState() {
    cancelStockSearch();
  }

  function scheduleStockSearch(text) {
    var s = state.stockSearch;
    var q = stockSearchText(text);
    clearTimeout(stockSearchTimer);
    s.autoPick = false;
    if (!q) {
      clearStockHitsState();
      return;
    }
    if (s.q !== q) {
      s.items = [];
      s.err = '';
      s.active = -1;
    }
    s.q = q;
    if (boardExactMatch(q) || hiddenBoardHint(q)) {
      s.loading = false;
      s.items = [];
      s.err = '';
      closeStockHits();
      return;
    }
    if (!stockSearchReady(q)) {
      s.loading = false;
      s.items = [];
      s.err = '';
      closeStockHits();
      return;
    }
    s.loading = true;
    s.items = [];
    s.err = '';
    renderStockHits();
    stockSearchTimer = setTimeout(function () { runStockSearch(q); }, STOCK_SEARCH_DEBOUNCE);
  }

  async function runStockSearch(q) {
    var s = state.stockSearch;
    if (s.q !== q) return;
    var token = ++s.token;
    try {
      await loadStockIndex();
      if (token !== s.token || s.q !== q) return;
      s.items = searchStockIndex(q);
      s.loading = false;
      s.err = '';
      renderStockHits();
      if (s.autoPick) {
        s.autoPick = false;
        if (s.items.length) chooseStockHit(0);
        else toast('没有找到「' + q + '」相关的个股', 'err');
      }
    } catch (e) {
      if (token !== s.token || s.q !== q) return;
      var autoPick = s.autoPick;
      s.autoPick = false;
      s.loading = false;
      s.items = [];
      s.err = stockIndexErrText(e);
      renderStockHits();
      if (autoPick) toast(s.err, 'err');
    }
  }

  function chooseStockHit(idx) {
    var s = state.stockSearch;
    var item = s.items[idx];
    if (!item) return;
    closeStockHits();
    locateStock(item);
  }

  function shouldPickStockOnEnter(q) {
    var s = state.stockSearch;
    if (!s.open || !s.items.length) return false;
    if (s.q !== stockSearchText(q)) return false;
    if (s.active >= 0) return true;
    // 有同名 / 同前缀板块时，Enter 仍然优先算板块；只有板块完全找不到才落到个股
    return !findBoard(q);
  }

  function boardRank(code) {
    if (/^884/.test(code)) return 0; // 三级行业更贴近个股
    if (/^881/.test(code)) return 1;
    return 2;
  }

  function pickBoardForStock(list) {
    var byCode = {};
    state.catalogAll.forEach(function (b) { byCode[b.code] = b; });
    var hits = (list || []).filter(function (b) { return byCode[b.code]; });
    if (!hits.length) return null;
    // 优先落到细分板块；接口只回了能下钻的二级板块时再退回二级，至少还能定位
    var leafHits = hits.filter(function (b) { return isLeafBoard(byCode[b.code]); });
    var pool = leafHits.length ? leafHits : hits;
    pool.sort(function (a, b) {
      return (boardRank(a.code) - boardRank(b.code)) || a.code.localeCompare(b.code);
    });
    var best = pool[0];
    return { code: best.code, name: (byCode[best.code] && byCode[best.code].name) || best.name };
  }

  async function fetchStockBoards(code) {
    var data = await thsGet('/api/a-share-index/constituents/ths-index-list-by-stock',
      { thscode: secuCode(code), type: 'industry' }, { timeout: 20000 });
    var out = [];
    (data && data.item ? data.item : []).forEach(function (group) {
      (group && group.index_list ? group.index_list : []).forEach(function (x) {
        var c = String((x && x.thscode) || '').split('.')[0];
        var n = String((x && x.name) || '').trim();
        if (/^\d{6}$/.test(c) && n) out.push({ code: c, name: n });
      });
    });
    return out;
  }

  function clearBoardFilterInput() {
    var input = $('stkBoardFilter');
    if (input) input.innerHTML = '';
    state.filter = '';
    clearStockHitsState();
    renderSide();
  }

  function scrollSideBoard(code) {
    var tr = document.querySelector('#stkBoardBody tr[data-code="' + code + '"]');
    if (!tr) return;
    try { tr.scrollIntoView({ block: 'nearest' }); } catch (e) { tr.scrollIntoView(); }
  }

  async function locateStock(item) {
    if (!item || !item.code) return;
    if (state.busy) {
      toast('正在计算，请稍候或点计算按钮暂停');
      return;
    }
    if (!requireKey()) return;
    var code = String(item.code);
    var name = item.name || code;
    var period = state.tab === 'stock' ? 'w' : '60';
    clearBoardFilterInput();
    toast('正在定位 ' + name + '…');

    var boards = null;
    try {
      boards = await fetchStockBoards(code);
    } catch (e) {
      if (isAbort(e)) return;
      handleApiError(e);
      toast('查询「' + name + '」所属板块失败：' + e.message, 'err');
      openStockDetail(code, name, true, period);
      return;
    }
    var board = pickBoardForStock(boards);
    if (!board) {
      openStockDetail(code, name, true, period);
      toast('没有找到「' + name + '」所属的行业板块，已打开走势');
      return;
    }
    if (state.tab === 'sector') switchTab('pool');
    var tab = state.tab === 'stock' ? 'stock' : 'pool';
    state.pendingStock = {
      code: code,
      name: name,
      board: board.code,
      boardName: board.name,
      tab: tab,
      ts: Date.now(),
    };
    await selectBoard(board.code, board.name);
    // 板块数据走缓存时上面已经同步渲染完；这里再兜底应用一次
    applyPendingStock();
  }

  function applyPendingStock() {
    var p = state.pendingStock;
    if (!p) return false;
    if (Date.now() - (p.ts || 0) > 120000) {
      state.pendingStock = null;
      return false;
    }
    if (state.tab !== p.tab) return false;
    if (p.tab === 'pool' && state.pool.code !== p.board) return false;
    if (p.tab === 'stock' && state.compare.code !== p.board) return false;
    // 表格还在加载时先别下结论，等 load* 完成后 render 再落地
    if (p.tab === 'pool' && state.pool.loading) return false;
    if (p.tab === 'stock' && state.compare.loading) return false;

    var rows = p.tab === 'pool' ? state.pool.rows : state.compare.rows;
    var found = false;
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i].code) === p.code) { found = true; break; }
    }
    state.pendingStock = null;
    if (!found) {
      toast('「' + p.name + '」不在该板块的表格里，已打开走势');
      openStockDetail(p.code, p.name, true, p.tab === 'stock' ? 'w' : '60');
      return false;
    }
    selectStockRow(p.tab, p.code);
    var body = p.tab === 'pool' ? $('stkStockBody') : $('stkCompareBody');
    var tr = body ? body.querySelector('tr[data-code="' + p.code + '"]') : null;
    if (tr) {
      try { tr.scrollIntoView({ block: 'nearest' }); } catch (e) { tr.scrollIntoView(); }
      tr.classList.add('is-flash');
      setTimeout(function () { tr.classList.remove('is-flash'); }, 1900);
    }
    scrollSideBoard(p.board);
    toast('已定位 ' + p.name + ' · ' + p.boardName);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* 板块偏离度（按板块按需计算）                                        */
  /* ------------------------------------------------------------------ */

  function startOfLocalDay(ts) {
    var d = new Date(Number(ts) || 0);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function isTodayTs(ts) {
    return !!ts && startOfLocalDay(ts) === startOfLocalDay(Date.now());
  }

  function readDevCache(period) {
    var all = readLS(LS.pool, {});
    var ent = all[period];
    if (!ent || !Array.isArray(ent.rows)) return null;
    // 偏离度只认当天的计算；过夜后旧数据直接作废
    if (!isTodayTs(ent.ts)) {
      delete all[period];
      writeLS(LS.pool, all);
      return null;
    }
    return ent;
  }

  function loadDevs(period) {
    var ent = readDevCache(period);
    state.devs = {};
    state.devTs = 0;
    if (ent) {
      ent.rows.forEach(function (r) {
        if (r && r.code && isNum(r.dev)) state.devs[r.code] = r;
      });
      state.devTs = ent.ts || 0;
    }
    renderSide();
  }

  // 页面跨过零点仍开着时，也要把昨天的偏离度清掉，统一显示「暂无」
  function clearStaleDevs() {
    if (state.devTs && !isTodayTs(state.devTs)) {
      state.devs = {};
      state.devTs = 0;
      renderSide();
    }
  }

  function saveDev(period, row) {
    var all = readLS(LS.pool, {});
    var ent = all[period];
    if (!ent || !isTodayTs(ent.ts)) ent = { ts: 0, rows: [] };
    var rows = (ent.rows || []).filter(function (r) { return r.code !== row.code; });
    rows.push(row);
    all[period] = { ts: Date.now(), rows: rows };
    writeLS(LS.pool, all);
  }

  function sideRowOf(b) {
    var d = state.devs[b.code];
    return { code: b.code, name: b.name, initials: b.initials || '', dev: d ? d.dev : null, row: d || null };
  }

  function sideRows() {
    var filter = state.filter.trim().toLowerCase();
    var compact = filter.replace(/\s+/g, '');
    // 输入正好是某个可下钻的二级板块（银行 / 半导体 / 饮料制造…）时，
    // 直接把它下面的全部细分板块列出来，而不是只挑名字里带这两个字的几个。
    var group = hiddenBoardHint(state.filter);
    var rows;
    if (group) {
      var kids = boardSubs(group).map(catalogBoard).filter(function (b) {
        return b && boardVisible(b.code);
      });
      rows = (kids.length ? kids : state.catalog).map(sideRowOf);
    } else {
      rows = state.catalog.map(sideRowOf).filter(function (r) {
        if (!filter) return true;
        return String(r.name || '').toLowerCase().indexOf(filter) >= 0 ||
          String(r.code || '').toLowerCase().indexOf(filter) >= 0 ||
          (!!compact && String(r.initials || '').indexOf(compact) >= 0);
      });
    }

    var sort = state.sort;
    rows.sort(function (a, b) {
      if (sort.col === 'name') {
        var sa = String(a.name || '');
        var sb = String(b.name || '');
        return sort.desc ? sb.localeCompare(sa, 'zh-CN') : sa.localeCompare(sb, 'zh-CN');
      }
      var ad = isNum(a.dev);
      var bd = isNum(b.dev);
      if (ad !== bd) return ad ? -1 : 1; // 算过的排前面
      if (ad && bd) return sort.desc ? b.dev - a.dev : a.dev - b.dev;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
    return rows;
  }

  /* 侧栏没有匹配时：如果输入的是被细分掉的二级板块，直接告诉用户拆成了哪几个细分板块。 */
  function sideEmptyText() {
    var hidden = hiddenBoardHint(state.filter);
    return hidden ? hiddenBoardLabel(hidden) : '没有匹配的板块';
  }

  function renderSide() {
    var tbody = $('stkBoardBody');
    if (!tbody) return;
    var rows = sideRows();
    var nameTh = document.querySelector('#stkBoardWrap th[data-sort="name"]');
    if (nameTh && state.catalog.length) {
      nameTh.title = '同花顺细分行业共 ' + state.catalog.length +
        ' 个（三级行业 + 本身已是最细一级的二级行业）；双击板块看指数走势';
    }
    var selected = state.selected;
    var sectorMode = state.tab === 'sector';
    var sideTable = document.querySelector('#stkBoardWrap table');
    if (sideTable) sideTable.classList.toggle('stk-table--rs', sectorMode);
    tbody.innerHTML = rows.map(function (r) {
      var isOn = selected && selected.code === r.code;
      var devHtml = r.dev === null
        ? '<span class="stk-none">暂无</span>'
        : '<span class="' + trendClass(r.dev) + '">' + fmtSignedPct(r.dev) + '</span>';
      var rsIdx = sectorMode ? state.sector.sel.indexOf(r.code) : -1;
      var rsColor = rsIdx >= 0 ? RS_COLORS[rsIdx % RS_COLORS.length] : '';
      var cls = '';
      var style = '';
      var dot = '';
      if (sectorMode) {
        if (rsIdx >= 0) {
          cls = ' is-rs-on';
          style = ' style="--rs:' + rsColor + '"';
          dot = '<i class="stk-rsdot" style="background:' + rsColor + '"></i>';
        }
      } else if (isOn) {
        cls = ' is-selected';
      }
      var clsAttr = cls ? ' class="' + cls.trim() + '"' : '';
      return '<tr' + clsAttr + style + ' data-code="' + esc(r.code) + '" data-name="' + esc(r.name) + '">' +
        '<td class="stk-name" title="' + esc(r.name || r.code) + '">' + dot + esc(r.name || r.code) + '</td>' +
        '<td class="stk-mid">' + (state.calcCode === r.code ? '<span class="stk-progress stk-progress--indeterminate" title="计算中"><span class="stk-progress__fill"></span></span>' : '') + '</td>' +
        '<td class="is-num">' + devHtml + '</td>' +
        '</tr>';
    }).join('');
    setEmpty('stkBoardEmpty', rows.length === 0, sideEmptyText());
    markSort('#stkBoardWrap th.is-sortable', state.sort.col, state.sort.desc);
  }

  function setCalcBusy(on) {
    var btn = $('stkCalcBoard');
    if (btn) {
      btn.classList.toggle('is-busy', !!on);
      btn.setAttribute('aria-label', on ? '停止计算' : '计算该板块的偏离度');
    }
    var refresh = $('stkRefreshStocks');
    if (refresh) refresh.hidden = !!on;
    var bar = $('stkCalcProgress');
    if (bar) {
      bar.hidden = !on;
      if (!on) {
        bar.classList.remove('stk-progress--indeterminate');
        var fill = bar.querySelector('.stk-progress__fill');
        if (fill) fill.style.width = '0%';
        bar.removeAttribute('aria-valuenow');
        bar.title = '';
      }
    }
  }

  function setCalcProgress(done, total) {
    var bar = $('stkCalcProgress');
    if (!bar) return;
    bar.hidden = false;
    bar.classList.remove('stk-progress--indeterminate');
    var pct = total > 0 ? Math.max(0, Math.min(100, done / total * 100)) : 0;
    var fill = bar.querySelector('.stk-progress__fill');
    if (fill) fill.style.width = pct + '%';
    bar.setAttribute('aria-valuenow', String(Math.round(pct)));
    bar.title = '计算中 ' + done + '/' + total;
  }

  function setCalcIndeterminate() {
    var bar = $('stkCalcProgress');
    if (!bar) return;
    bar.hidden = false;
    bar.classList.add('stk-progress--indeterminate');
    var fill = bar.querySelector('.stk-progress__fill');
    if (fill) fill.style.width = '';
    bar.removeAttribute('aria-valuenow');
    bar.title = '计算中';
  }

  /** 10jqka 的 data 字段是 "时间,开,高,低,收,量,额,..." 拼接串，时间形如 202610131130 或 20070803。 */
  function parseD10Time(raw) {
    var s = String(raw || '');
    if (s.length < 8) return null;
    var y = +s.slice(0, 4);
    var mo = +s.slice(4, 6) - 1;
    var d = +s.slice(6, 8);
    if (!(y > 1990 && mo >= 0 && mo <= 11 && d >= 1 && d <= 31)) return null;
    var hh = s.length >= 12 ? +s.slice(8, 10) : 0;
    var mi = s.length >= 12 ? +s.slice(10, 12) : 0;
    return new Date(y, mo, d, hh, mi).getTime();
  }

  /** 解析成带时间戳的 K 线，板块比价要靠时间戳和沪深300 对齐。 */
  function parseD10Bars(text) {
    var m = text.match(/\(([\s\S]*)\)\s*;?\s*$/);
    if (!m) return [];
    var j;
    try { j = JSON.parse(m[1]); } catch (e) { return []; }
    var out = [];
    String(j && j.data ? j.data : '').split(';').forEach(function (x) {
      if (!x) return;
      var p = x.split(',');
      if (p.length < 5) return;
      var t = parseD10Time(p[0]);
      var c = num(p[4]);
      if (isNum(t) && isNum(c)) out.push({ t: t, c: c });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }

  function parseD10Closes(text) {
    return parseD10Bars(text).map(function (b) { return b.c; });
  }

  async function fetchBoard60(code, signal) {
    var year = new Date().getFullYear();
    var paths = [
      'bk_' + code + '/50/' + year + '.js',
      'bk_' + code + '/50/last.js',
    ];
    var best = [];
    for (var i = 0; i < paths.length; i++) {
      try {
        var text = await fetchText(THS_LINE + paths[i], {
          signal: signal,
          timeout: 20000,
          retries: 2,
          cache: 'default',
          referrerPolicy: 'strict-origin-when-cross-origin',
        });
        var closes = parseD10Closes(text);
        if (closes.length > best.length) best = closes;
        if (best.length >= MA) return best;
      } catch (e) {
        if (isAbort(e)) throw e;
      }
    }
    return best;
  }

  async function fetchBoardWeekly(code, signal) {
    try {
      var text = await fetchText(THS_LINE + 'bk_' + code + '/11/last.js', {
        signal: signal,
        timeout: 20000,
        retries: 2,
        cache: 'default',
        referrerPolicy: 'strict-origin-when-cross-origin',
      });
      return parseD10Closes(text);
    } catch (e) {
      if (isAbort(e)) throw e;
      return [];
    }
  }

  /** 同花顺 data 串的完整 K 线（带开高低收 / 量 / 额），板块走势弹窗用。 */
  function parseD10FullBars(text) {
    var m = String(text || '').match(/\(([\s\S]*)\)\s*;?\s*$/);
    if (!m) return [];
    var j;
    try { j = JSON.parse(m[1]); } catch (e) { return []; }
    var out = [];
    String(j && j.data ? j.data : '').split(';').forEach(function (x) {
      if (!x) return;
      var p = x.split(',');
      if (p.length < 7) return;
      var t = parseD10Time(p[0]);
      var o = num(p[1]);
      var h = num(p[2]);
      var l = num(p[3]);
      var c = num(p[4]);
      if (!isNum(t) || !isNum(o) || !isNum(h) || !isNum(l) || !isNum(c)) return;
      out.push({ t: t, o: o, h: h, l: l, c: c, v: num(p[5]) || 0, amt: num(p[6]) || 0 });
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }

  /** 板块指数 K 线：日线走同花顺 API（要 Key），周线走 10jqka 静态文件（免 Key）。 */
  async function fetchBoardBars(code, period) {
    if (period === 'w') {
      var text = await fetchText(THS_LINE + 'bk_' + code + '/11/last.js', {
        timeout: 20000,
        retries: 2,
        cache: 'default',
        referrerPolicy: 'strict-origin-when-cross-origin',
      });
      var minT = dayStart(Date.now() - 6 * 365 * 86400000);
      return parseD10FullBars(text).filter(function (b) { return b.t >= minT; });
    }
    var data = await thsGet('/api/a-share-index/prices/historical-batch', {
      thscodes: code + '.TI',
      interval: '1d',
      start: dayStart(Date.now() - 2 * 365 * 86400000),
      end: dayStart(Date.now()) + 86399999,
    }, { timeout: 30000 });
    var group = (data && data.item ? data.item : [])[0];
    return ((group && group.item) || []).map(function (x) {
      return {
        t: num(x.date_ms),
        o: num(x.open_price),
        c: num(x.close_price),
        h: num(x.high_price),
        l: num(x.low_price),
        v: num(x.volume) || 0,
        amt: num(x.turnover) || 0,
      };
    }).filter(function (b) {
      return isNum(b.t) && isNum(b.o) && isNum(b.c) && isNum(b.h) && isNum(b.l);
    });
  }

  async function fetchDailyBars(code, signal, days) {
    var data = await thsGet('/api/a-share-index/prices/historical-batch', {
      thscodes: code + '.TI',
      interval: '1d',
      start: dayStart(Date.now() - (days || windowDays('d', MA)) * 86400000),
      end: dayStart(Date.now()) + 86399999,
    }, { signal: signal, timeout: 30000 });
    var group = (data && data.item ? data.item : [])[0];
    if (!group) return [];
    return (group.item || []).map(function (x) {
      return { t: num(x.date_ms), c: num(x.close_price) };
    }).filter(function (b) { return isNum(b.t) && isNum(b.c); });
  }

  async function fetchDailyBoard(code, signal, days) {
    return (await fetchDailyBars(code, signal, days)).map(function (b) { return b.c; });
  }

  function weeklyCloses(bars) {
    var map = new Map();
    (bars || []).forEach(function (b) {
      var day = (new Date(b.t).getUTCDay() + 6) % 7;
      var monday = b.t - day * 86400000;
      map.set(monday, b.c);
    });
    return Array.from(map.keys()).sort(function (a, b) { return a - b; })
      .map(function (k) { return map.get(k); });
  }

  async function calcSingleDev(code, name, period, signal) {
    var closes;
    if (period === '60') {
      closes = await fetchBoard60(code, signal);
    } else if (period === 'w') {
      closes = await fetchBoardWeekly(code, signal);
      // 10jqka 偶发 502 / 短数据时，用同花顺 5 年日线聚合成周线兜底
      if (!closes || closes.length < MA) {
        closes = weeklyCloses(await fetchDailyBars(code, signal, windowDays('w', MA)));
      }
    } else {
      closes = await fetchDailyBoard(code, signal);
    }
    return calcRow({ code: code, name: name }, closes, MA);
  }

  async function ensureDev(code, name) {
    if (state.devs[code]) return state.devs[code];
    if (state.busy) {
      toast('正在计算，请稍候或点计算按钮暂停');
      return null;
    }
    if (!requireKey()) return null;

    state.busy = true;
    state.abort = new AbortController();
    var period = state.boardPeriod;
    var signal = state.abort.signal;
    state.calcCode = code;
    setCalcIndeterminate();
    setCalcBusy(true);
    renderSide();

    try {
      var row = await calcSingleDev(code, name, period, signal);
      if (!row) throw new Error('没有足够的 K 线数据（' + periodLabel(period) + '）');
      state.devs[code] = row;
      saveDev(period, row);
      renderSide();
      return row;
    } catch (e) {
      if (isAbort(e)) return null;
      handleApiError(e);
      toast(e.message, 'err');
      return null;
    } finally {
      state.busy = false;
      state.abort = null;
      state.calcCode = '';
      setCalcBusy(false);
      renderSide();
    }
  }

  async function selectBoard(code, name) {
    if (state.busy) {
      toast('正在计算，请稍候或点计算按钮暂停');
      return;
    }
    if (state.pendingStock && state.pendingStock.board !== code) state.pendingStock = null;
    if (state.tab === 'sector') {
      toggleSector(code);
      return;
    }
    state.selected = { code: code, name: name };
    renderSide();

    if (!state.devs[code]) {
      await ensureDev(code, name);
    }
    // 即使偏离度算失败（比如 10jqka 临时 502），右侧个股 / 财务数据也照常加载
    if (state.key) loadRight(code, name);
  }

  async function calcAllBoards(periodArg) {
    if (!requireKey()) return;
    var period = periodArg || state.boardPeriod;
    var boards = state.catalog.slice();
    if (!boards.length) {
      toast('板块目录还没载入', 'err');
      return;
    }

    state.busy = true;
    state.abort = new AbortController();
    var signal = state.abort.signal;
    setCalcBusy(true);
    var rows = [];
    var failed = 0;
    var lastError = null;
    var done = 0;
    var total = boards.length;
    setCalcProgress(0, total);

    try {
      if (period === 'd') {
        await mapLimit(chunk(boards, 10), 4, async function (batch) {
          if (signal.aborted) return;
          var byCode = {};
          batch.forEach(function (b) { byCode[b.code] = b; });
          try {
            var data = await thsGet('/api/a-share-index/prices/historical-batch', {
              thscodes: batch.map(function (b) { return b.code + '.TI'; }).join(','),
              interval: '1d',
              start: dayStart(Date.now() - windowDays('d', MA) * 86400000),
              end: dayStart(Date.now()) + 86399999,
            }, { signal: signal, timeout: 30000 });
            (data && data.item ? data.item : []).forEach(function (group) {
              var code = String(group.thscode || '').split('.')[0];
              var closes = (group.item || []).map(function (x) { return num(x.close_price); })
                .filter(function (v) { return isNum(v); });
              var row = calcRow(byCode[code] || { code: code, name: code }, closes, MA);
              if (row) rows.push(row);
            });
          } catch (e) {
            if (isAbort(e)) return;
            lastError = e;
            failed += batch.length;
          } finally {
            done += batch.length;
            setCalcProgress(done, total);
          }
        });
      } else {
        await mapLimit(boards, 4, async function (b) {
          if (signal.aborted) return;
          try {
            var closes = period === '60'
              ? await fetchBoard60(b.code, signal)
              : await fetchBoardWeekly(b.code, signal);
            var row = calcRow(b, closes, MA);
            if (row) rows.push(row);
            else failed += 1;
          } catch (e) {
            if (isAbort(e)) return;
            lastError = e;
            failed += 1;
          } finally {
            done += 1;
            setCalcProgress(done, total);
            if (!signal.aborted) await sleep(60);
          }
        });
      }

      if (signal.aborted) {
        toast('已停止计算');
        return;
      }
      if (!rows.length) {
        throw new Error(lastError
          ? '没有算出有效结果：' + lastError.message
          : '没有算出有效结果（数据不足或取数失败），请稍后重试');
      }

      var map = {};
      rows.forEach(function (r) { map[r.code] = r; });
      if (period === state.boardPeriod) {
        state.devs = map;
        state.devTs = Date.now();
      }
      var all = readLS(LS.pool, {});
      all[period] = { ts: Date.now(), rows: rows };
      writeLS(LS.pool, all);
      renderSide();

      if (period === state.boardPeriod && state.selected && state.tab === 'pool') {
        toast('板块已算完，正在计算「' + (state.selected.name || state.selected.code) + '」全部个股…');
        loadPoolStocks(state.selected.code, state.selected.name, true);
      } else if (state.tab === 'sector') {
        toast('板块已计算（' + rows.length + ' 个' +
          (failed ? '，失败 ' + failed + ' 个' : '') + '）');
        if (!state.sector.sel.length && !periodArg) await ensureDefaultSectorSelection();
      } else {
        toast('全部板块已计算（' + rows.length + ' 个' +
          (failed ? '，失败 ' + failed + ' 个' : '') + '）');
      }
    } catch (e) {
      if (isAbort(e)) {
        toast('已停止计算');
      } else {
        handleApiError(e);
        toast(e.message, 'err');
      }
    } finally {
      state.busy = false;
      state.abort = null;
      state.calcCode = '';
      setCalcBusy(false);
    }
  }

  async function onCalcClick() {
    if (state.busy) {
      if (state.abort) state.abort.abort();
      return;
    }
    closeStockHits();
    var input = $('stkBoardFilter');
    if (!state.userTyped && input.textContent.trim()) {
      input.textContent = '';
      state.filter = '';
      renderSide();
    }
    var q = input.textContent.trim();
    // 输入正好是某个可下钻的二级板块（银行 / 半导体 / 饮料制造…）时，左侧已经列出它的
    // 全部细分板块；「计算」不再去猜其中一个，只提示拆成了哪些细分板块。
    var parentHit = hiddenBoardHint(q);
    if (parentHit) {
      toast(hiddenBoardLabel(parentHit));
      return;
    }
    // 板块优先；板块完全找不到时把「计算」当成个股搜索的确定键：
    // 有结果就直接定位第一条，还没搜就立即搜一次，等结果回来自动定位。
    function useStockFallback() {
      var s = state.stockSearch;
      var qq = stockSearchText(q);
      if (!qq) return false;
      if (s.items.length && s.q === qq) {
        chooseStockHit(0);
        return true;
      }
      if (!stockSearchReady(qq)) return false;
      if (s.q !== qq) {
        s.q = qq;
        s.items = [];
      }
      s.autoPick = true;
      s.loading = true;
      s.items = [];
      s.err = '';
      clearTimeout(stockSearchTimer);
      renderStockHits();
      toast('正在搜索「' + qq + '」…');
      runStockSearch(qq);
      return true;
    }
    if (state.tab === 'sector') {
      if (!q) {
        cancelStockSearch();
        await calcAllBoards();
        return;
      }
      var sectorHit = findBoard(q);
      if (!sectorHit) {
        if (useStockFallback()) return;
        toast('没有找到「' + q + '」相关的行业板块或个股', 'err');
        return;
      }
      cancelStockSearch();
      if (state.sector.sel.indexOf(sectorHit.code) >= 0) {
        toast('该板块已在图中');
        return;
      }
      addSector(sectorHit.code);
      return;
    }
    if (!q) {
      cancelStockSearch();
      await calcAllBoards();
      return;
    }
    var hit = findBoard(q);
    if (!hit) {
      if (useStockFallback()) return;
      toast('没有找到「' + q + '」相关的行业板块或个股', 'err');
      return;
    }
    cancelStockSearch();
    if (state.devs[hit.code]) {
      toast('该板块已计算');
      await selectBoard(hit.code, hit.name);
      return;
    }
    await selectBoard(hit.code, hit.name);
  }

  /* ------------------------------------------------------------------ */
  /* 板块内个股                                                         */
  /* ------------------------------------------------------------------ */

  async function fetchTxQuotes(codes, opts) {
    opts = opts || {};
    var out = {};
    if (!codes.length) return out;
    var batches = chunk(codes, 50);
    await mapLimit(batches, 2, async function (batch) {
      var syms = batch.map(txSymbol).join(',');
      var text = await fetchText(TX_QUOTE + syms, {
        signal: opts.signal,
        timeout: 15000,
        retries: 1,
        encoding: 'gbk',
      });
      text.split(';').forEach(function (seg) {
        var at = seg.indexOf('="');
        if (at < 0) return;
        var body = seg.slice(at + 2).replace(/"\s*$/, '');
        var f = body.split('~');
        if (f.length < 53) return;
        var code = String(f[2] || '').trim();
        if (!code) return;
        var cap = num(f[45]);
        var fcap = num(f[44]);
        out[code] = {
          price: num(f[3]),
          chg: num(f[32]),
          pe: num(f[52]) !== null ? num(f[52]) : num(f[39]),
          cap: isNum(cap) ? cap * 1e8 : null,
          float_cap: isNum(fcap) ? fcap * 1e8 : null,
        };
      });
    });
    return out;
  }

  async function fetchTx60(code, opts) {
    opts = opts || {};
    var sym = txSymbol(code);
    var url = TX_MIN + '?param=' + sym + ',m60,,320';
    var j = await fetchJson(url, {
      signal: opts.signal,
      timeout: 15000,
      retries: 1,
    });
    var data = j && j.data ? j.data[sym] : null;
    var bars = data && data.m60 ? data.m60 : [];
    return bars.map(function (b) { return num(b[2]); }).filter(function (v) { return isNum(v); });
  }

  async function mapLimit(items, limit, fn) {
    var next = 0;
    var count = Math.max(1, Math.min(limit, items.length));
    var workers = [];
    for (var w = 0; w < count; w++) {
      workers.push((async function () {
        while (true) {
          var i = next++;
          if (i >= items.length) return;
          await fn(items[i], i);
        }
      })());
    }
    await Promise.all(workers);
  }

  function readStockCache(code, period) {
    var all = readLS(LS.stock, {});
    var ent = all[code + ':' + period];
    if (!ent || !Array.isArray(ent.rows) || !ent.rows.length) return null;
    return ent;
  }

  function writeStockCache(code, period, rows) {
    var all = readLS(LS.stock, {});
    all[code + ':' + period] = { ts: Date.now(), rows: rows };
    var keys = Object.keys(all).sort(function (a, b) { return (all[b].ts || 0) - (all[a].ts || 0); });
    keys.slice(30).forEach(function (k) { delete all[k]; });
    writeLS(LS.stock, all);
  }

  function paintStockSelection(tab) {
    var body = tab === 'pool' ? $('stkStockBody') : $('stkCompareBody');
    if (!body) return;
    var code = state.stockSel[tab] || '';
    $$('tr', body).forEach(function (tr) {
      tr.classList.toggle('is-stock-selected', !!code && tr.dataset.code === code);
    });
  }

  function selectStockRow(tab, code) {
    if (!tab) tab = state.tab;
    state.stockSel[tab] = String(code || '');
    paintStockSelection(tab);
  }

  function renderPoolStocks() {
    var tbody = $('stkStockBody');
    if (!tbody) return;
    var rows = state.pool.rows.slice();
    var sort = state.pool.sort || { col: 'dev', desc: true };
    if (sort.col) {
      rows.sort(function (a, b) {
        if (sort.col === 'code' || sort.col === 'name') {
          var sa = String(a[sort.col] || '');
          var sb = String(b[sort.col] || '');
          return sort.desc ? sb.localeCompare(sa, 'zh-CN') : sa.localeCompare(sb, 'zh-CN');
        }
        var va = isNum(a[sort.col]) ? a[sort.col] : null;
        var vb = isNum(b[sort.col]) ? b[sort.col] : null;
        if (va === null && vb === null) return 0;
        if (va === null) return 1;
        if (vb === null) return -1;
        return sort.desc ? vb - va : va - vb;
      });
    }
    tbody.innerHTML = rows.map(function (r) {
      var cls = trendClass(r.dev);
      var chgCls = trendClass(r.chg);
      var selected = state.stockSel.pool === String(r.code);
      return '<tr' + (selected ? ' class="is-stock-selected"' : '') +
        ' data-code="' + esc(r.code) + '" data-name="' + esc(r.name) + '" title="单击选中，双击查看走势">' +
        '<td class="stk-code">' + esc(r.code) + '</td>' +
        '<td class="stk-name" title="' + esc(r.name || r.code) + '">' + esc(r.name || r.code) + '</td>' +
        '<td class="is-num">' + fmtPrice(r.price) + '</td>' +
        '<td class="is-num ' + chgCls + '">' + fmtSignedPct(r.chg) + '</td>' +
        '<td class="is-num">' + fmtNum(r.ma, 2) + '</td>' +
        '<td class="is-num ' + cls + '">' + fmtSignedPct(r.dev) + '</td>' +
        '<td class="is-num">' + fmtMoney(r.float_cap) + '</td>' +
        '</tr>';
    }).join('');
    setEmpty('stkStockEmpty', rows.length === 0,
      state.selected ? '这个板块暂时没有可用的个股数据' : '点左侧板块查看个股偏离度');
    markSort('#stkStockWrap th.is-sortable', sort.col, sort.desc);
    applyPendingStock();
  }

  async function loadPoolStocks(code, name, force) {
    if (!requireKey()) return;
    var period = state.stockPeriod;
    var token = ++state.pool.token;
    if (state.pool.code !== code) state.stockSel.pool = '';
    state.pool.code = code;
    state.pool.period = period;
    state.pool.rows = [];
    state.pool.ts = 0;
    state.pool.loading = true;
    $('stkStockBody').innerHTML = '';
    setEmpty('stkStockEmpty', true, '加载中…');
    setWrapLoading('stkStockWrap', true);

    var cached = readStockCache(code, period);
    if (cached && !force && Date.now() - cached.ts <= STOCK_TTL) {
      state.pool.rows = cached.rows;
      state.pool.ts = cached.ts;
      state.pool.loading = false;
      setWrapLoading('stkStockWrap', false);
      renderPoolStocks();
      return;
    }

    try {
      var cons = await thsGet('/api/a-share-index/constituents/ths-stock-list',
        { thscode: code + '.TI' }, { timeout: 20000 });
      var members = (cons && cons.item ? cons.item : [])
        .filter(function (x) { return /^\d{6}$/.test(String(x.ticker || '')); })
        .map(function (x) { return { code: String(x.ticker), name: String(x.name || x.ticker) }; });
      if (!members.length) throw new Error('该板块没有成分股');
      if (token !== state.pool.token) return;

      var quotes = {};
      try {
        quotes = await fetchTxQuotes(members.map(function (m) { return m.code; }), {});
      } catch (e) {
        if (isAbort(e)) throw e;
      }

      var closesMap = {};
      if (period === '60') {
        await mapLimit(members, 6, async function (m) {
          try {
            var closes = await fetchTx60(m.code, {});
            if (closes.length >= MA) closesMap[m.code] = closes;
          } catch (e) {
            if (isAbort(e)) throw e;
          }
        });
      } else {
        var interval = period === 'w' ? '1w' : '1d';
        await mapLimit(chunk(members, 10), 4, async function (batch) {
          try {
            var data = await thsGet('/api/a-share/prices/historical-batch', {
              thscodes: batch.map(function (m) { return secuCode(m.code); }).join(','),
              interval: interval,
              start: dayStart(Date.now() - windowDays(period, MA) * 86400000),
              end: dayStart(Date.now()) + 86399999,
              adjust: 'forward',
            }, { timeout: 30000 });
            (data && data.item ? data.item : []).forEach(function (group) {
              var c = String(group.thscode || '').split('.')[0];
              var closes = (group.item || []).map(function (x) { return num(x.close_price); })
                .filter(function (v) { return isNum(v); });
              if (closes.length >= MA) closesMap[c] = closes;
            });
          } catch (e) {
            if (isAbort(e)) throw e;
          }
        });
      }

      if (token !== state.pool.token) return;

      var rows = [];
      members.forEach(function (m) {
        var closes = closesMap[m.code];
        if (!closes || closes.length < MA) return;
        var last = closes[closes.length - 1];
        var avg = mean(closes.slice(-MA));
        if (!(avg > 0)) return;
        var q = quotes[m.code] || {};
        rows.push({
          code: m.code,
          name: m.name,
          price: isNum(q.price) ? q.price : last,
          chg: isNum(q.chg) ? q.chg : null,
          ma: avg,
          dev: (last / avg - 1) * 100,
          float_cap: isNum(q.float_cap) ? q.float_cap : null,
        });
      });
      rows.sort(function (a, b) { return b.dev - a.dev; });
      state.pool.rows = rows;
      state.pool.ts = Date.now();
      state.pool.loading = false;
      writeStockCache(code, period, rows);
      setWrapLoading('stkStockWrap', false);
      renderPoolStocks();
    } catch (e) {
      if (token !== state.pool.token) return;
      handleApiError(e);
      state.pool.loading = false;
      setWrapLoading('stkStockWrap', false);
      setEmpty('stkStockEmpty', true, '加载失败，点板块 / 偏离中间的刷新按钮重试');
      toast(e.message, 'err');
      var pending = state.pendingStock;
      if (pending && pending.tab === 'pool' && pending.board === code) {
        state.pendingStock = null;
        openStockDetail(pending.code, pending.name, true, '60');
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 个股比价：财务指标                                                 */
  /* ------------------------------------------------------------------ */

  async function emQuery(reportName, columns, filter, opts) {
    opts = opts || {};
    var base = new URL(EM_BASE);
    base.searchParams.set('reportName', reportName);
    base.searchParams.set('columns', columns);
    base.searchParams.set('filter', filter);
    var size = Number(opts.pageSize) || EM_PAGE;
    if (!(size > 0)) size = EM_PAGE;
    base.searchParams.set('pageSize', String(Math.min(size, EM_PAGE)));
    base.searchParams.set('source', 'HSF10');
    base.searchParams.set('client', 'PC');
    base.searchParams.set('type', '0');
    if (opts.sortColumns) {
      base.searchParams.set('sortColumns', opts.sortColumns);
      base.searchParams.set('sortTypes', opts.sortTypes || '-1');
    }

    var maxPages = Number(opts.maxPages) || EM_MAX_PAGES;
    var out = [];
    var page = 1;
    var pages = 1;
    do {
      base.searchParams.set('pageNumber', String(page));
      var j = await fetchJson(base.toString(), {
        signal: opts.signal,
        timeout: 15000,
        retries: 0,
      });
      var result = j && j.result;
      if (!result) {
        // 9201 = 返回数据为空；其它（如 9701 服务器繁忙）直接报错，别当成空数据
        if (Number(j && j.code) === 9201) break;
        throw new Error((j && j.message) || '东财接口返回异常');
      }
      var data = Array.isArray(result.data) ? result.data : [];
      out = out.concat(data);
      pages = Number(result.pages) ? Number(result.pages) : 1;
      if (opts.stopWhen && opts.stopWhen(out)) break;
      page += 1;
    } while (opts.allPages && page <= pages && page <= maxPages);
    return out;
  }

  async function fetchFinance(codes, opts) {
    opts = opts || {};
    var out = {};
    if (!codes.length) return out;
    await mapLimit(chunk(codes, EM_PAGE), 3, async function (batch) {
      var flt = '(SECUCODE in (' + batch.map(function (c) { return '"' + secuCode(c) + '"'; }).join(',') + '))';
      var need = {};
      batch.forEach(function (c) { need[c] = 1; });
      function covered(rows) {
        var seen = {};
        rows.forEach(function (r) {
          var c = String(r.SECUCODE || '').split('.')[0];
          if (c) seen[c] = 1;
        });
        return Object.keys(need).every(function (c) { return seen[c]; });
      }
      try {
        /* 只取年报，按报告期倒序：一个批次（最多 50 只）通常第一页就够了，
         * 翻页直到每只股票都拿到最近一份年报为止，避免把几十页季报全拉下来。 */
        var annual = await emQuery(
          'RPT_F10_FINANCE_MAINFINADATA',
          FIN_COLUMNS,
          flt + '(REPORT_TYPE="年报")',
          {
            signal: opts.signal,
            allPages: true,
            maxPages: 3,
            sortColumns: 'REPORT_DATE',
            sortTypes: '-1',
            stopWhen: covered,
          }
        );
        var byCode = {};
        annual.forEach(function (r) {
          var code = String(r.SECUCODE || '').split('.')[0];
          if (!code || !need[code]) return;
          if (!byCode[code] || String(r.REPORT_DATE || '') > String(byCode[code].REPORT_DATE || '')) {
            byCode[code] = r;
          }
        });
        Object.keys(byCode).forEach(function (c) { out[c] = byCode[c]; });

        /* 还没有年报的（如新上市）退回最近一期报告，和原来的口径一致。 */
        var missing = batch.filter(function (c) { return !byCode[c]; });
        await mapLimit(missing, 3, async function (code) {
          try {
            var rows = await emQuery(
              'RPT_F10_FINANCE_MAINFINADATA',
              FIN_COLUMNS,
              '(SECUCODE="' + secuCode(code) + '")',
              { signal: opts.signal, pageSize: '1', sortColumns: 'REPORT_DATE', sortTypes: '-1' }
            );
            if (rows[0]) out[code] = rows[0];
          } catch (e) {
            if (isAbort(e)) throw e;
          }
        });
      } catch (e) {
        if (isAbort(e)) throw e;
      }
    });
    return out;
  }

  async function fetchDividends(codes, opts) {
    opts = opts || {};
    var out = {};
    if (!codes.length) return out;
    var cutoff = Date.now() - 365 * 86400000;
    await mapLimit(chunk(codes, 50), 3, async function (batch) {
      var flt = '(SECUCODE in (' + batch.map(function (c) { return '"' + secuCode(c) + '"'; }).join(',') +
        '))(ASSIGN_PROGRESS="实施分配")';
      try {
        var rows = await emQuery(
          'RPT_SHAREBONUS_DET',
          'SECUCODE,EX_DIVIDEND_DATE,PRETAX_BONUS_RMB',
          flt,
          {
            signal: opts.signal,
            pageSize: String(EM_PAGE),
            allPages: true,
            sortColumns: 'EX_DIVIDEND_DATE',
            sortTypes: '-1',
            /* 除权日倒序，翻到早于一年前的记录就不用再翻了。 */
            stopWhen: function (list) {
              var last = list[list.length - 1];
              var t = Date.parse(String((last && last.EX_DIVIDEND_DATE) || '').slice(0, 10) + 'T00:00:00+08:00');
              return isFinite(t) && t < cutoff;
            },
          }
        );
        rows.forEach(function (r) {
          var code = String(r.SECUCODE || '').split('.')[0];
          var ex = String(r.EX_DIVIDEND_DATE || '').slice(0, 10);
          var per10 = num(r.PRETAX_BONUS_RMB);
          if (!code || !ex || per10 === null) return;
          var t = Date.parse(ex + 'T00:00:00+08:00');
          if (!isFinite(t) || t < cutoff) return;
          out[code] = (out[code] || 0) + per10 / 10;
        });
      } catch (e) {
        if (isAbort(e)) throw e;
      }
    });
    return out;
  }

  function computeFinance(x, q, dps) {
    var profit = x ? num(x.PARENTNETPROFIT) : null;
    var revenue = x ? num(x.OPERATE_INCOME_PK) : null;
    var assets = x ? num(x.TOTAL_ASSETS_PK) : null;
    var equity = x ? num(x.TOTAL_EQUITY_PK) : null;
    var liability = x ? num(x.LIABILITY) : null;
    var ocf = x ? num(x.NETCASH_OPERATE_PK) : null;

    function ratio(a, b, pct) {
      if (!isNum(a) || !isNum(b) || b <= 0) return null;
      return (a / b) * (pct ? 100 : 1);
    }

    var roe = ratio(profit, equity, true);
    if (roe === null && x) roe = num(x.ROEJQ);

    var price = q ? q.price : null;
    var cap = q ? q.cap : null;
    var peStatic = null;
    if (isNum(cap) && isNum(profit)) peStatic = profit > 0 ? cap / profit : -1;

    return {
      roe: roe,
      net_margin: ratio(profit, revenue, true),
      asset_turnover: ratio(revenue, assets, false),
      equity_multiplier: ratio(assets, equity, false),
      ocf: ocf,
      liability: liability,
      debt_coverage: ratio(ocf, liability, true),
      dividend_yield: isNum(dps) && isNum(price) && price > 0 ? dps / price * 100 : null,
      pe: q && isNum(q.pe) ? q.pe : null,
      pe_static: peStatic,
    };
  }

  function txTimeMs(s) {
    var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(s || ''));
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
  }

  async function fetchTx60Bars(code, opts) {
    opts = opts || {};
    var sym = txSymbol(code);
    var j = await fetchJson(TX_MIN + '?param=' + sym + ',m60,,320', {
      signal: opts.signal,
      timeout: 15000,
      retries: 2,
    });
    var data = j && j.data ? j.data[sym] : null;
    var rows = data && data.m60 ? data.m60 : [];
    return rows.map(function (p) {
      var t = txTimeMs(p[0]);
      return {
        t: t,
        o: num(p[1]),
        c: num(p[2]),
        h: num(p[3]),
        l: num(p[4]),
        v: num(p[5]) || 0,
        amt: num(p[6]) || 0,
      };
    }).filter(function (b) {
      return isNum(b.t) && isNum(b.o) && isNum(b.c) && isNum(b.h) && isNum(b.l);
    });
  }

  async function fetchStockBars(code, period) {
    if (period === '60') return fetchTx60Bars(code, {});
    var interval = period === 'w' ? '1w' : '1d';
    var days = period === 'w' ? 6 * 365 : 2 * 365;
    var data = await thsGet('/api/a-share/prices/historical-batch', {
      thscodes: secuCode(code),
      interval: interval,
      start: dayStart(Date.now() - days * 86400000),
      end: dayStart(Date.now()) + 86399999,
      adjust: 'none',
    }, { timeout: 30000 });
    var group = (data && data.item ? data.item : [])[0];
    if (!group) return [];
    return (group.item || []).map(function (x) {
      return {
        t: num(x.date_ms),
        o: num(x.open_price),
        c: num(x.close_price),
        h: num(x.high_price),
        l: num(x.low_price),
        v: num(x.volume) || 0,
        amt: num(x.turnover) || 0,
      };
    }).filter(function (b) {
      return isNum(b.t) && isNum(b.o) && isNum(b.c) && isNum(b.h) && isNum(b.l);
    });
  }

  async function fetchDividendYears(code) {
    var out = {};
    try {
      var rows = await emQuery(
        'RPT_SHAREBONUS_DET',
        'REPORT_DATE,EX_DIVIDEND_DATE,DIVIDENT_RATIO',
        '(SECUCODE="' + secuCode(code) + '")(ASSIGN_PROGRESS="实施分配")',
        { pageSize: String(EM_PAGE), allPages: true }
      );
      var best = {};
      rows.forEach(function (x) {
        var rd = String(x.REPORT_DATE || '').slice(0, 10);
        var v = num(x.DIVIDENT_RATIO);
        if (!rd || v === null) return;
        var ex = String(x.EX_DIVIDEND_DATE || '');
        if (!best[rd] || ex > best[rd][0]) best[rd] = [ex, v];
      });
      Object.keys(best).forEach(function (rd) {
        var y = rd.slice(0, 4);
        out[y] = (out[y] || 0) + best[rd][1] * 100;
      });
    } catch (e) {
      /* 分红取不到不影响财务表 */
    }
    return out;
  }

  /** 各年年末最后一个交易日的市盈率：
   *  动 = 东方财富的滚动市盈率 PE_TTM；静 = 该年末总市值 ÷ 当年年报归母净利润。 */
  async function fetchYearEndPE(code, years, annualProfits) {
    var out = {};
    if (!years || !years.length) return out;
    var secu = secuCode(code);
    await mapLimit(years, 3, async function (y) {
      var flt = '(SECUCODE="' + secu + '")(TRADE_DATE>=\'' + y + '-12-01\')(TRADE_DATE<=\'' + y +
        '-12-31\')';
      try {
        var rows = await emQuery(
          'RPT_VALUEANALYSIS_DET',
          'SECUCODE,TRADE_DATE,PE_TTM,TOTAL_MARKET_CAP',
          flt,
          { pageSize: String(EM_PAGE), sortColumns: 'TRADE_DATE', sortTypes: '-1' }
        );
        var row = rows[0];
        if (!row) return;
        var cap = num(row.TOTAL_MARKET_CAP);
        var profit = annualProfits ? annualProfits[y] : null;
        out[y] = {
          pe: num(row.PE_TTM),
          pe_static: isNum(cap) && isNum(profit) ? (profit > 0 ? cap / profit : -1) : null,
        };
      } catch (e) {
        if (isAbort(e)) throw e;
      }
    });
    return out;
  }

  function computeAnnualMetrics(x, divYield) {
    var profit = x ? num(x.PARENTNETPROFIT) : null;
    var revenue = x ? num(x.OPERATE_INCOME_PK) : null;
    var assets = x ? num(x.TOTAL_ASSETS_PK) : null;
    var equity = x ? num(x.TOTAL_EQUITY_PK) : null;
    var liability = x ? num(x.LIABILITY) : null;
    var ocf = x ? num(x.NETCASH_OPERATE_PK) : null;

    function ratio(a, b, pct) {
      if (!isNum(a) || !isNum(b) || b <= 0) return null;
      return (a / b) * (pct ? 100 : 1);
    }

    var roe = ratio(profit, equity, true);
    if (roe === null && x) roe = num(x.ROEJQ);
    return {
      roe: roe,
      net_margin: ratio(profit, revenue, true),
      asset_turnover: ratio(revenue, assets, false),
      equity_multiplier: ratio(assets, equity, false),
      ocf: ocf,
      liability: liability,
      debt_coverage: ratio(ocf, liability, true),
      dividend_yield: isNum(divYield) ? divYield : null,
    };
  }

  async function fetchFinanceHistory(code, years) {
    var rows = await emQuery(
      'RPT_F10_FINANCE_MAINFINADATA',
      'SECUCODE,REPORT_DATE,REPORT_TYPE,ORG_TYPE,ROEJQ,TOTAL_ASSETS_PK,PARENTNETPROFIT,NETCASH_OPERATE_PK,OPERATE_INCOME_PK,TOTAL_EQUITY_PK,LIABILITY',
      '(SECUCODE="' + secuCode(code) + '")',
      { pageSize: String(EM_PAGE), allPages: true }
    );
    var annual = rows.filter(function (x) { return x.REPORT_TYPE === '年报'; });
    annual.sort(function (a, b) {
      return String(b.REPORT_DATE || '').localeCompare(String(a.REPORT_DATE || ''));
    });
    var byYear = {};
    annual.forEach(function (x) {
      var y = String(x.REPORT_DATE || '').slice(0, 4);
      if (/^\d{4}$/.test(y) && !byYear[y]) byYear[y] = x;
    });
    var list = Object.keys(byYear).sort().reverse().slice(0, years || 5);
    var profits = {};
    list.forEach(function (y) { profits[y] = num(byYear[y] && byYear[y].PARENTNETPROFIT); });
    var divsP = fetchDividendYears(code);
    var pesP = fetchYearEndPE(code, list, profits);
    var divs = await divsP;
    var pes = await pesP;
    return list.map(function (y) {
      var m = computeAnnualMetrics(byYear[y], divs[y]);
      var pe = pes[y] || {};
      m.pe = pe.pe;
      m.pe_static = pe.pe_static;
      m.year = y;
      return m;
    });
  }

  function renderDetailFin(rows) {
    var host = $('stkDetailFin');
    if (!host) return;
    if (!rows || !rows.length) {
      host.innerHTML = '<div class="stk-detail__note">没有获取到最近 5 年年报数据（接口繁忙或新上市）</div>';
      return;
    }
    var defs = [
      ['ROE', 'roe', 'pct'],
      ['净利率', 'net_margin', 'pct'],
      ['总资产周转率', 'asset_turnover', 'turn'],
      ['权益乘数', 'equity_multiplier', 'mult'],
      ['市盈率(动)', 'pe', 'pe'],
      ['市盈率(静)', 'pe_static', 'pe'],
      ['经营现金流净额', 'ocf', 'money'],
      ['总负债', 'liability', 'money'],
      ['保障率', 'debt_coverage', 'pct'],
      ['股息率', 'dividend_yield', 'pct'],
    ];
    var fmt = {
      pct: function (v) { return isNum(v) ? fmtPct(v) : '—'; },
      money: function (v) { return isNum(v) ? fmtMoney(v) : '—'; },
      turn: function (v) { return isNum(v) ? fmtNum(v, 4) : '—'; },
      mult: function (v) { return isNum(v) ? fmtNum(v, 3) : '—'; },
      pe: function (v) { return fmtPE(v); },
    };
    var html = '<table class="stk-detail-table"><thead><tr><th>指标</th>' +
      rows.map(function (r) { return '<th>' + esc(r.year) + '</th>'; }).join('') +
      '</tr></thead><tbody>';
    defs.forEach(function (d) {
      html += '<tr><td>' + d[0] + '</td>' +
        rows.map(function (r) { return '<td>' + fmt[d[2]](r[d[1]]) + '</td>'; }).join('') +
        '</tr>';
    });
    html += '</tbody></table>';
    host.innerHTML = html;
  }

  function setDetailChartState(text, isErr) {
    var el = $('stkDetailChartState');
    if (!el) return;
    el.textContent = text || '';
    el.classList.toggle('is-err', !!isErr);
    el.hidden = !text;
  }

  /* 走势弹窗的周期按钮：个股有 1 小时 / 日线 / 周线，板块只有日线 / 周线（没有 1 小时线）。 */
  function syncDetailPeriodButtons() {
    var d = state.detail;
    var isBoard = d.kind === 'board';
    $$('#stkDetailPeriods button').forEach(function (b) {
      b.hidden = isBoard && b.dataset.period === '60';
      b.classList.toggle('is-on', b.dataset.period === d.period);
    });
  }

  function openStockDetail(code, name, withFin, period, opts) {
    var d = state.detail;
    code = String(code || '');
    if (!code) return;
    var showFin = withFin !== false;
    d.kind = 'stock';
    d.code = code;
    d.name = name || code;
    d.period = period || '60';
    d.nav = (opts && opts.nav === 'watch') ? 'watch' : 'list';
    d.bars = [];
    d.hover = -1;
    d.geom = null;
    d.panEnd = 0;
    d.showFin = showFin;
    d.finLoaded = false;
    d.finCode = '';
    d.token += 1;
    d.finToken += 1;

    $('stkDetailTitle').textContent = d.name + '  ' + code;
    syncDetailPeriodButtons();
    var legend = $('stkDetailLegend');
    if (legend) legend.innerHTML = '';
    var quote = $('stkDetailQuote');
    if (quote) { quote.hidden = true; quote.innerHTML = ''; }
    updateDetailNav();
    $('stkDetailFinWrap').hidden = !showFin;
    var card = document.querySelector('.stk-detail__card');
    if (card) {
      card.classList.toggle('is-chart-only', !showFin);
      card.scrollTop = 0;
    }
    setDetailFinExpanded(false);
    $('stkDetailFin').innerHTML = '';
    var loading = $('stkDetailLoading');
    if (loading) loading.hidden = false;
    setDetailChartState('加载中…');

    var cv = $('stkDetailChart');
    if (cv) {
      var ctx = cv.getContext('2d');
      ctx.clearRect(0, 0, cv.width, cv.height);
    }
    $('stkDetailModal').hidden = false;
    selectStockRow(state.tab, code);
    closeCompareMenu();
    closePeriodMenus();
    var myLoad = ++d.loadToken;
    var chartReady = loadDetailChart(d.period);
    chartReady.then(function () {
      if (myLoad !== d.loadToken) return;
      var box = $('stkDetailLoading');
      if (box) box.hidden = true;
    });
  }

  /* 板块指数走势弹窗：左侧板块列表双击打开，和个股弹窗共用一套画图 / 缩放 / 平移。 */
  function openBoardDetail(code, name, period) {
    var d = state.detail;
    code = String(code || '');
    if (!code) return;
    d.kind = 'board';
    d.code = code;
    d.name = name || code;
    d.period = period === 'w' ? 'w' : 'd';
    d.nav = 'list';
    d.bars = [];
    d.hover = -1;
    d.geom = null;
    d.panEnd = 0;
    d.showFin = false;
    d.finLoaded = false;
    d.finCode = '';
    d.token += 1;
    d.finToken += 1;

    $('stkDetailTitle').textContent = d.name + '  ' + code + ' · 板块';
    syncDetailPeriodButtons();
    var legend = $('stkDetailLegend');
    if (legend) legend.innerHTML = '';
    var quote = $('stkDetailQuote');
    if (quote) { quote.hidden = true; quote.innerHTML = ''; }
    updateDetailNav();
    $('stkDetailFinWrap').hidden = true;
    var card = document.querySelector('.stk-detail__card');
    if (card) {
      card.classList.add('is-chart-only');
      card.scrollTop = 0;
    }
    $('stkDetailFin').innerHTML = '';
    var loading = $('stkDetailLoading');
    if (loading) loading.hidden = false;
    setDetailChartState('加载中…');

    var cv = $('stkDetailChart');
    if (cv) {
      var ctx = cv.getContext('2d');
      ctx.clearRect(0, 0, cv.width, cv.height);
    }
    $('stkDetailModal').hidden = false;
    closeCompareMenu();
    closePeriodMenus();
    var myLoad = ++d.loadToken;
    loadDetailChart(d.period).then(function () {
      if (myLoad !== d.loadToken) return;
      var box = $('stkDetailLoading');
      if (box) box.hidden = true;
    });
  }

  function detailNavRows() {
    if (state.detail.kind === 'board') {
      var side = $('stkBoardBody');
      if (!side) return [];
      return $$('tr[data-code]', side).map(function (tr) {
        return { code: String(tr.dataset.code || ''), name: tr.dataset.name || '' };
      }).filter(function (r) { return r.code; });
    }
    if (state.detail.nav === 'watch') {
      return state.watch.map(function (w) { return { code: w.code, name: w.name }; });
    }
    var body = state.tab === 'pool' ? $('stkStockBody') : $('stkCompareBody');
    if (!body) return [];
    return $$('tr[data-code]', body).map(function (tr) {
      return { code: String(tr.dataset.code || ''), name: tr.dataset.name || '' };
    }).filter(function (r) { return r.code; });
  }

  function updateDetailNav() {
    var rows = detailNavRows();
    var idx = -1;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].code === state.detail.code) { idx = i; break; }
    }
    var prev = $('stkDetailPrev');
    var next = $('stkDetailNext');
    if (prev) prev.disabled = idx <= 0;
    if (next) next.disabled = idx < 0 || idx >= rows.length - 1;
  }

  function navigateDetail(delta) {
    var d = state.detail;
    var rows = detailNavRows();
    var idx = -1;
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].code === d.code) { idx = i; break; }
    }
    var target = idx >= 0 ? rows[idx + delta] : null;
    if (!target) return;
    if (d.kind === 'board') {
      openBoardDetail(target.code, target.name, d.period);
      return;
    }
    openStockDetail(target.code, target.name, d.showFin, d.period, { nav: d.nav });
  }

  function closeStockDetail() {
    var modal = $('stkDetailModal');
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    state.detail.token += 1;
    state.detail.finToken += 1;
    state.detail.bars = [];
    state.detail.hover = -1;
    state.detail.geom = null;
    state.detail.panEnd = 0;
    state.detail.loadToken += 1;
    var loading = $('stkDetailLoading');
    if (loading) loading.hidden = true;
  }

  async function loadDetailChart(period) {
    var d = state.detail;
    var my = ++d.token;
    d.period = period;
    d.hover = -1;
    d.panEnd = 0;
    var legend = $('stkDetailLegend');
    if (legend) legend.innerHTML = '';
    var quote = $('stkDetailQuote');
    if (quote) { quote.hidden = true; quote.innerHTML = ''; }
    setDetailChartState('加载中…');
    try {
      if (d.kind === 'board' && period === 'd' && !state.key) {
        throw new Error('板块日线需要先设置同花顺 API Key；可点上方「周线」查看（周线不需要 Key）');
      }
      var bars = d.kind === 'board'
        ? await fetchBoardBars(d.code, period)
        : await fetchStockBars(d.code, period);
      if (my !== d.token || $('stkDetailModal').hidden) return;
      if (!bars.length) throw new Error('没有取到 K 线数据');
      d.bars = bars;
      d.geom = null;
      d.panEnd = bars.length;
      setDetailChartState('');
      renderDetailLegend();
      drawDetailChart();
    } catch (e) {
      if (my !== d.token) return;
      d.bars = [];
      if (legend) legend.innerHTML = '';
      var q = $('stkDetailQuote');
      if (q) { q.hidden = true; q.innerHTML = ''; }
      setDetailChartState('走势图加载失败：' + e.message, true);
    }
  }

  async function loadDetailFin(code) {
    var d = state.detail;
    var my = ++d.finToken;
    var host = $('stkDetailFin');
    var btn = $('stkDetailFinRefresh');
    if (host) host.innerHTML = '<div class="stk-detail__note">加载中…</div>';
    if (btn) btn.disabled = true;
    try {
      var rows = await fetchFinanceHistory(code, 5);
      if (my !== d.finToken || $('stkDetailModal').hidden) return;
      d.finLoaded = true;
      d.finCode = code;
      renderDetailFin(rows);
    } catch (e) {
      if (my !== d.finToken) return;
      d.finLoaded = false;
      if (host) host.innerHTML = '<div class="stk-detail__note">五年数据加载失败：' + esc(e.message) + '</div>';
    } finally {
      if (my === d.finToken && btn) btn.disabled = false;
    }
  }

  function setDetailFinExpanded(open) {
    var d = state.detail;
    d.finExpanded = !!open;
    var body = $('stkDetailFinBody');
    var toggle = $('stkDetailFinToggle');
    var refresh = $('stkDetailFinRefresh');
    var wrap = $('stkDetailFinWrap');
    if (body) body.hidden = !open;
    if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (refresh) refresh.hidden = !open;
    if (wrap) wrap.classList.toggle('is-collapsed', !open);
  }

  function toggleDetailFin() {
    var d = state.detail;
    var body = $('stkDetailFinBody');
    if (!body) return;
    var open = body.hidden;
    setDetailFinExpanded(open);
    if (open && (!d.finLoaded || d.finCode !== d.code)) loadDetailFin(d.code);
  }

  function setDetailPeriod(period) {
    var d = state.detail;
    if (d.period === period || !d.code) return;
    if (d.kind === 'board' && period === '60') return;
    d.period = period;
    syncDetailPeriodButtons();
    loadDetailChart(period);
  }

  function detailMaxBars(period) {
    return period === '60' ? 240 : 200;
  }

  function detailMa(closes, n) {
    var vals = maSeries(closes, n);
    return vals.length ? vals[vals.length - 1] : null;
  }

  function renderDetailLegend() {
    var d = state.detail;
    var host = $('stkDetailLegend');
    var quote = $('stkDetailQuote');
    if (!host) return;
    if (!d.bars.length) {
      host.innerHTML = '';
      if (quote) { quote.hidden = true; quote.innerHTML = ''; }
      return;
    }
    var last = d.bars[d.bars.length - 1];
    var prev = d.bars.length > 1 ? d.bars[d.bars.length - 2] : last;
    var chg = prev.c ? (last.c / prev.c - 1) * 100 : 0;
    var closes = d.bars.map(function (b) { return b.c; });
    if (quote) {
      quote.innerHTML = '<span class="' + (chg >= 0 ? 'is-up' : 'is-down') + '">收 <b>' +
        fmtPrice(last.c) + '</b> ' + (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%</span>';
      quote.hidden = false;
    }
    var html = '';
    [5, 10, 250].forEach(function (k) {
      var v = detailMa(closes, k);
      html += '<span class="ma" style="color:' + (k === 5 ? '#e8912d' : (k === 10 ? '#3565d6' : '#8a94a6')) +
        '">MA' + k + ' <b>' + (isNum(v) ? v.toFixed(2) : '—') + '</b></span>';
    });
    host.innerHTML = html;
  }

  function maSeries(closes, n) {
    var out = new Array(closes.length);
    var sum = 0;
    for (var i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= n) sum -= closes[i - n];
      if (i >= n - 1) out[i] = sum / n;
    }
    return out;
  }

  function fmtBarTime(t, period) {
    var d = new Date(t);
    var p2 = function (v) { return String(v).padStart(2, '0'); };
    if (period === '60') {
      return p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    }
    return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate());
  }

  function drawDetailChart() {
    var d = state.detail;
    var cv = $('stkDetailChart');
    if (!cv || !d.bars.length) return;
    var W = Math.max(cv.clientWidth, 320);
    var H = Math.max(cv.clientHeight, 220);
    var dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    var all = d.bars;
    var maxBars = detailMaxBars(d.period);
    var total = all.length;
    var end = Math.min(total, d.panEnd || total);
    var start = Math.max(0, end - maxBars);
    end = Math.min(total, start + maxBars);
    d.panEnd = end;
    var view = all.slice(start, end);
    var n = view.length;
    if (n < 2) return;

    var UP = '#ad3535', DOWN = '#2f7a4f';
    var GRID = 'rgba(36,31,22,0.09)', AXIS = '#8a8270';
    var MA_COLORS = { 5: '#e8912d', 10: '#3565d6', 250: '#8a94a6' };
    var maSpecs = [5, 10, 250];
    var closes = all.map(function (b) { return b.c; });
    var maAll = {};
    maSpecs.forEach(function (k) { maAll[k] = maSeries(closes, k).slice(start); });

    var left = 10, right = W - 56, top = 10, bottom = H - 20;
    var volH = Math.min(54, Math.max(34, H * 0.15));
    var volBottom = bottom;
    var volTop = volBottom - volH;
    var priceBottom = volTop - 12;
    var priceTop = top;

    var lo = Infinity, hi = -Infinity;
    view.forEach(function (b) { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); });
    maSpecs.forEach(function (k) {
      maAll[k].forEach(function (v) {
        if (isNum(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      });
    });
    var pad = (hi - lo) * 0.08 || 1;
    lo -= pad; hi += pad;
    var span = hi - lo || 1;
    var plotW = right - left;
    var barW = plotW / n;

    function X(i) { return left + (i + 0.5) * barW; }
    function Y(p) { return priceTop + (hi - p) / span * (priceBottom - priceTop); }

    ctx.font = '11px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var price = lo + span * g / 4;
      var y = Y(price);
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.fillStyle = AXIS;
      ctx.textAlign = 'left';
      ctx.fillText(price.toFixed(2), right + 6, y + 3.5);
    }

    var vmax = 1;
    view.forEach(function (b) { if (isNum(b.v)) vmax = Math.max(vmax, b.v); });
    ctx.strokeStyle = GRID;
    ctx.beginPath();
    ctx.moveTo(left, volTop - 6);
    ctx.lineTo(right, volTop - 6);
    ctx.stroke();

    var cw = Math.max(1, Math.min(9, barW * 0.62));
    view.forEach(function (b, i) {
      var up = b.c >= b.o;
      var col = up ? UP : DOWN;
      var x = X(i);
      ctx.strokeStyle = col;
      ctx.beginPath();
      ctx.moveTo(x, Y(b.h));
      ctx.lineTo(x, Y(b.l));
      ctx.stroke();
      var y1 = Y(Math.max(b.o, b.c));
      var y2 = Y(Math.min(b.o, b.c));
      if (y2 - y1 < 1) y2 = y1 + 1;
      ctx.fillStyle = col;
      ctx.fillRect(x - cw / 2, y1, cw, y2 - y1);
      if (isNum(b.v)) {
        var vh = (b.v / vmax) * (volBottom - volTop);
        ctx.fillStyle = up ? 'rgba(173,53,53,0.55)' : 'rgba(47,122,79,0.55)';
        ctx.fillRect(x - cw / 2, volBottom - vh, cw, vh);
      }
    });

    maSpecs.forEach(function (k) {
      var vals = maAll[k];
      ctx.strokeStyle = MA_COLORS[k];
      ctx.lineWidth = 1;
      ctx.beginPath();
      var started = false;
      for (var i = 0; i < vals.length; i++) {
        if (!isNum(vals[i])) continue;
        var x = X(i), y = Y(vals[i]);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      if (started) ctx.stroke();
    });

    // 窄屏少画几个日期刻度，避免「10-03 10:30」互相压住
    var steps = Math.min(W < 560 ? 2 : 5, n - 1);
    ctx.fillStyle = AXIS;
    ctx.font = '10.5px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    for (var s = 0; s <= steps; s++) {
      var idx = Math.round((n - 1) * s / Math.max(1, steps));
      var label = fmtBarTime(view[idx].t, d.period);
      var tx = X(idx);
      ctx.textAlign = s === 0 ? 'left' : (s === steps ? 'right' : 'center');
      ctx.fillText(label, tx, H - 5);
    }

    d.geom = { left: left, right: right, top: priceTop, bottom: priceBottom, volTop: volTop, volBottom: volBottom, barW: barW, start: start, end: end, view: view };

    if (d.hover >= 0 && d.hover < n) {
      var i = d.hover;
      var hx = X(i);
      ctx.strokeStyle = 'rgba(36,31,22,0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, priceTop);
      ctx.lineTo(hx, volBottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function readCompareCache(code) {
    var all = readLS(LS.board, {});
    var ent = all[code];
    if (!ent || !Array.isArray(ent.rows) || !ent.rows.length) return null;
    return ent;
  }

  function writeCompareCache(code, rows) {
    var all = readLS(LS.board, {});
    all[code] = { ts: Date.now(), rows: rows };
    var keys = Object.keys(all).sort(function (a, b) { return (all[b].ts || 0) - (all[a].ts || 0); });
    keys.slice(24).forEach(function (k) { delete all[k]; });
    writeLS(LS.board, all);
  }

  function isPinned(code) {
    return state.pinned.indexOf(String(code)) >= 0;
  }

  function isBottom(code) {
    return state.bottom.indexOf(String(code)) >= 0;
  }

  function normalizeCodes(stored) {
    if (!Array.isArray(stored)) return [];
    var seen = {};
    return stored.map(function (c) { return String(c); }).filter(function (c) {
      if (!c || seen[c]) return false;
      seen[c] = 1;
      return true;
    });
  }

  function savePinned() {
    writeLS(LS.pinned, state.pinned.slice());
  }

  function saveBottom() {
    writeLS(LS.bottom, state.bottom.slice());
  }

  function loadPinned() {
    state.pinned = normalizeCodes(readLS(LS.pinned, []));
    state.bottom = normalizeCodes(readLS(LS.bottom, [])).filter(function (c) {
      return state.pinned.indexOf(c) < 0;
    });
  }

  function renderCompareRows() {
    var tbody = $('stkCompareBody');
    if (!tbody) return;
    var rows = state.compare.rows.slice();
    var sort = state.compare.sort || { col: null, desc: false };

    function cmp(a, b) {
      if (sort.col === 'name' || sort.col === 'code') {
        var sa = String(a[sort.col] || '');
        var sb = String(b[sort.col] || '');
        return sort.desc ? sb.localeCompare(sa, 'zh-CN') : sa.localeCompare(sb, 'zh-CN');
      }
      var va = isNum(a[sort.col]) ? a[sort.col] : null;
      var vb = isNum(b[sort.col]) ? b[sort.col] : null;
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      var aBad = (sort.col === 'pe' || sort.col === 'pe_static') && va <= 0;
      var bBad = (sort.col === 'pe' || sort.col === 'pe_static') && vb <= 0;
      if (aBad !== bBad) return aBad ? 1 : -1;
      return sort.desc ? vb - va : va - vb;
    }

    var pinnedRows = [];
    var normalRows = [];
    var bottomRows = [];
    var bottomOrder = {};
    state.bottom.forEach(function (c, i) { bottomOrder[c] = i; });
    rows.forEach(function (r) {
      if (isPinned(r.code)) pinnedRows.push(r);
      else if (isBottom(r.code)) bottomRows.push(r);
      else normalRows.push(r);
    });
    if (sort.col) {
      pinnedRows.sort(cmp);
      normalRows.sort(cmp);
    }
    bottomRows.sort(function (a, b) {
      return (bottomOrder[String(a.code)] || 0) - (bottomOrder[String(b.code)] || 0);
    });
    rows = pinnedRows.concat(normalRows, bottomRows);

    tbody.innerHTML = rows.map(function (r) {
      var pinned = isPinned(r.code);
      var bottom = isBottom(r.code);
      var mark = pinned
        ? '<span class="stk-pinmark" title="已置顶">顶</span>'
        : (bottom ? '<span class="stk-pinmark stk-pinmark--bottom" title="已移到底部">底</span>' : '');
      var selected = state.stockSel.compare === String(r.code);
      var rowClass = [
        pinned ? 'is-pinned' : '',
        bottom ? 'is-bottomed' : '',
        selected ? 'is-stock-selected' : '',
      ].filter(Boolean).join(' ');
      return '<tr class="' + rowClass + '" data-code="' + esc(r.code) + '" data-name="' + esc(r.name || r.code) + '" title="单击选中，右键置顶/移到底部，双击查看走势">' +
        '<td class="stk-name" title="' + esc(r.name || r.code) + '">' + mark + esc(r.name || r.code) + '</td>' +
        '<td class="stk-code">' + esc(r.code) + '</td>' +
        '<td class="is-num">' + fmtMoney(r.float_cap) + '</td>' +
        '<td class="is-num">' + fmtPE(r.pe) + '</td>' +
        '<td class="is-num">' + fmtPE(r.pe_static) + '</td>' +
        '<td class="is-num">' + fmtPct(r.roe) + '</td>' +
        '<td class="is-num">' + fmtPct(r.net_margin) + '</td>' +
        '<td class="is-num">' + fmtNum(r.asset_turnover, 4) + '</td>' +
        '<td class="is-num">' + fmtNum(r.equity_multiplier, 3) + '</td>' +
        '<td class="is-num">' + fmtMoney(r.ocf) + '</td>' +
        '<td class="is-num">' + fmtMoney(r.liability) + '</td>' +
        '<td class="is-num">' + fmtPct(r.debt_coverage) + '</td>' +
        '<td class="is-num">' + fmtPct(r.dividend_yield) + '</td>' +
        '</tr>';
    }).join('');
    setEmpty('stkCompareEmpty', rows.length === 0,
      state.selected ? '该板块暂无数据' : '点左侧板块查看当前数据');
    markSort('#stkCompareWrap th.is-sortable', sort.col, sort.desc);
    applyPendingStock();
  }

  function closeCompareMenu() {
    var menu = $('stkCompareMenu');
    if (menu) menu.hidden = true;
    state.ctxCode = '';
    state.ctxName = '';
  }

  function closeBoardMenu() {
    var menu = $('stkBoardMenu');
    if (menu) menu.hidden = true;
    state.ctxBoard = { code: '', name: '' };
  }

  /** 左侧板块右键菜单：加入自选 / 查看走势。 */
  function openBoardMenu(code, name, x, y) {
    var menu = $('stkBoardMenu');
    if (!menu) return;
    state.ctxBoard = { code: String(code || ''), name: String(name || '') };
    var title = $('stkBoardMenuTitle');
    if (title) title.textContent = name ? name + ' · ' + code : String(code || '');
    var watchBtn = $('stkBoardWatchBtn');
    if (watchBtn) {
      var has = isBoardWatched(code);
      watchBtn.textContent = has ? '已在自选' : '加入自选';
      watchBtn.disabled = has;
      watchBtn.title = has ? '已经在右下角「自选」里' : '加入自选，并在「交易练习」页看它的走势';
    }
    menu.hidden = false;
    menu.style.left = '0px';
    menu.style.top = '0px';
    var rect = menu.getBoundingClientRect();
    var left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    var top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function openCompareMenu(code, x, y, source) {
    var menu = $('stkCompareMenu');
    if (!menu) return;
    var isPool = source === 'pool';
    var rows = isPool ? state.pool.rows : state.compare.rows;
    var row = null;
    for (var i = 0; i < rows.length; i++) {
      if (String(rows[i].code) === String(code)) { row = rows[i]; break; }
    }
    var rowName = row ? (row.name || '') : '';
    if (!rowName) {
      var tr = document.querySelector((isPool ? '#stkStockBody' : '#stkCompareBody') + ' tr[data-code="' + code + '"]');
      if (tr) rowName = tr.dataset.name || '';
    }
    state.ctxCode = String(code || '');
    state.ctxName = rowName;
    var title = $('stkCompareMenuTitle');
    if (title) title.textContent = rowName ? (rowName + ' · ' + code) : code;

    var watchBtn = $('stkWatchPick');
    if (watchBtn) {
      var has = isWatched(code);
      watchBtn.textContent = has ? '已在自选' : '加入自选';
      watchBtn.disabled = has;
      watchBtn.title = has ? '已经在自选里' : '加入右下角「自选」';
    }

    var pinned = isPinned(code);
    var bottom = isBottom(code);
    var pinBtn = $('stkComparePin');
    var unpinBtn = $('stkCompareUnpin');
    var bottomBtn = $('stkCompareBottom');
    var restoreBtn = $('stkCompareRestore');
    [pinBtn, unpinBtn, bottomBtn, restoreBtn].forEach(function (b) {
      if (b) b.hidden = isPool;
    });
    if (pinBtn) {
      pinBtn.textContent = pinned ? '已置顶' : '置顶';
      pinBtn.disabled = pinned;
      pinBtn.title = pinned ? '已经在置顶组' : '放到置顶组最上方';
    }
    if (unpinBtn) {
      unpinBtn.disabled = !pinned;
      unpinBtn.title = pinned ? '取消置顶，回到普通组' : '当前没有置顶';
    }
    if (bottomBtn) {
      bottomBtn.disabled = bottom;
      bottomBtn.title = bottom ? '已经在底部组' : '放到列表最底部';
    }
    if (restoreBtn) {
      restoreBtn.disabled = !bottom;
      restoreBtn.title = bottom ? '从底部组移回普通组' : '当前不在底部组';
    }

    menu.hidden = false;
    menu.style.left = '0px';
    menu.style.top = '0px';
    var rect = menu.getBoundingClientRect();
    var left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8));
    var top = Math.max(8, Math.min(y, window.innerHeight - rect.height - 8));
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function withoutCode(list, code) {
    return list.filter(function (c) { return c !== code; });
  }

  function pinStock(code) {
    code = String(code);
    state.bottom = withoutCode(state.bottom, code);
    if (state.pinned.indexOf(code) < 0) state.pinned.push(code);
    savePinned();
    saveBottom();
    renderCompareRows();
    toast('已置顶');
  }

  function unpinStock(code) {
    code = String(code);
    state.pinned = withoutCode(state.pinned, code);
    savePinned();
    renderCompareRows();
    toast('已取消置顶');
  }

  function bottomStock(code) {
    code = String(code);
    state.pinned = withoutCode(state.pinned, code);
    state.bottom = withoutCode(state.bottom, code);
    state.bottom.push(code);
    savePinned();
    saveBottom();
    renderCompareRows();
    toast('已移到底部');
  }

  function restoreStock(code) {
    code = String(code);
    state.bottom = withoutCode(state.bottom, code);
    saveBottom();
    renderCompareRows();
    toast('已移回上方');
  }

  async function loadCompare(code, name, force) {
    if (!requireKey()) return;
    closeCompareMenu();
    var token = ++state.compare.token;
    var sameCode = state.compare.code === code;
    if (!sameCode) {
      state.stockSel.compare = '';
      state.compare.sort = { col: null, desc: false };
    }
    state.compare.code = code;
    state.compare.rows = [];
    state.compare.ts = 0;
    state.compare.loading = true;
    $('stkCompareBody').innerHTML = '';
    setEmpty('stkCompareEmpty', true, '加载中…');
    setWrapLoading('stkCompareWrap', true);

    var cached = readCompareCache(code);
    if (cached && !force && Date.now() - cached.ts <= BOARD_TTL) {
      state.compare.rows = cached.rows;
      state.compare.ts = cached.ts;
      state.compare.loading = false;
      setWrapLoading('stkCompareWrap', false);
      renderCompareRows();
      return;
    }

    try {
      var cons = await thsGet('/api/a-share-index/constituents/ths-stock-list',
        { thscode: code + '.TI' }, { timeout: 20000 });
      var members = (cons && cons.item ? cons.item : [])
        .filter(function (x) { return /^\d{6}$/.test(String(x.ticker || '')); })
        .map(function (x) { return { code: String(x.ticker), name: String(x.name || x.ticker) }; });
      if (!members.length) throw new Error('该板块没有成分股');
      if (token !== state.compare.token) return;

      var codes = members.map(function (m) { return m.code; });
      var quotes = {};
      try {
        quotes = await fetchTxQuotes(codes, {});
      } catch (e) {
        if (isAbort(e)) throw e;
      }
      var both = await Promise.all([fetchFinance(codes, {}), fetchDividends(codes, {})]);
      if (token !== state.compare.token) return;

      var rows = members.map(function (m) {
        var q = quotes[m.code] || {};
        var f = computeFinance(both[0][m.code], q, both[1][m.code]);
        return {
          code: m.code,
          name: m.name,
          price: q.price,
          chg: q.chg,
          float_cap: q.float_cap,
          roe: f.roe,
          net_margin: f.net_margin,
          asset_turnover: f.asset_turnover,
          equity_multiplier: f.equity_multiplier,
          ocf: f.ocf,
          liability: f.liability,
          debt_coverage: f.debt_coverage,
          dividend_yield: f.dividend_yield,
          pe: f.pe,
          pe_static: f.pe_static,
        };
      });
      rows.sort(function (a, b) {
        var va = isNum(a.chg) ? a.chg : -Infinity;
        var vb = isNum(b.chg) ? b.chg : -Infinity;
        return vb - va;
      });
      state.compare.rows = rows;
      state.compare.ts = Date.now();
      state.compare.loading = false;
      writeCompareCache(code, rows);
      setWrapLoading('stkCompareWrap', false);
      renderCompareRows();
    } catch (e) {
      if (token !== state.compare.token) return;
      handleApiError(e);
      state.compare.loading = false;
      setWrapLoading('stkCompareWrap', false);
      setEmpty('stkCompareEmpty', true, '加载失败，点板块 / 偏离中间的刷新按钮重试');
      toast(e.message, 'err');
      var pending = state.pendingStock;
      if (pending && pending.tab === 'stock' && pending.board === code) {
        state.pendingStock = null;
        openStockDetail(pending.code, pending.name, true, 'w');
      }
    }
  }

  async function refreshSelectedStocks() {
    if (state.busy) {
      toast('计算中，请稍候');
      return;
    }
    if (state.tab === 'sector') {
      loadSectorChart(true);
      return;
    }
    if (!state.selected) {
      toast('请先选择一个板块');
      return;
    }
    var loading = state.tab === 'pool' ? state.pool.loading : state.compare.loading;
    if (loading) {
      toast('正在加载数据，请稍候');
      return;
    }
    if (!requireKey()) return;

    var btn = $('stkRefreshStocks');
    if (btn) {
      btn.disabled = true;
      btn.classList.add('is-spinning');
    }
    var code = state.selected.code;
    var name = state.selected.name;
    try {
      if (!state.devs[code]) await ensureDev(code, name);
      if (state.tab === 'pool') await loadPoolStocks(code, name, true);
      else await loadCompare(code, name, true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.classList.remove('is-spinning');
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 板块比价：板块指数 ÷ 沪深300，起点归一为 1.000                      */
  /* ------------------------------------------------------------------ */

  function catalogBoard(code) {
    for (var i = 0; i < state.catalogAll.length; i++) {
      if (state.catalogAll[i].code === code) return state.catalogAll[i];
    }
    return null;
  }

  /* 用户输入的正好是被细分掉的老二级板块（如「饮料制造」）时，给出细分提示。 */
  function hiddenBoardHint(q) {
    var text = String(q || '').trim().toLowerCase();
    if (!text) return null;
    var compact = text.replace(/\s+/g, '');
    for (var i = 0; i < state.catalogAll.length; i++) {
      var b = state.catalogAll[i];
      if (isLeafBoard(b)) continue;
      if (String(b.code).toLowerCase() === text ||
          String(b.name).toLowerCase() === text ||
          (!!compact && String(b.initials || '').toLowerCase() === compact)) return b;
    }
    return null;
  }

  function hiddenBoardLabel(b) {
    var kids = boardSubs(b).map(function (code) {
      var k = catalogBoard(code);
      return k ? k.name : code;
    });
    return '「' + b.name + '」已按细分板块拆成：' + kids.join(' / ');
  }

  function dayKey(ms) {
    var d = new Date(ms);
    return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  }

  function weekKey(ms) {
    var d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    var day = (d.getDay() + 6) % 7;
    return d.getTime() - day * 86400000;
  }

  function loadSectorPrefs() {
    var raw = readLS(LS.sectorSel, []);
    state.sector.sel = Array.isArray(raw)
      ? raw.map(function (c) { return String(c || ''); }).filter(Boolean).slice(0, RS_MAX)
      : [];
  }

  function saveSectorSel() {
    writeLS(LS.sectorSel, state.sector.sel);
  }

  function sectorRangeStart() {
    return Date.now() - RS_WINDOW_DAYS * 86400000;
  }

  /* ---- 沪深300 基准 ---- */

  async function fetchBenchBars(period) {
    var cached = state.sector.bench[period];
    if (cached && Date.now() - cached.ts < 10 * 60 * 1000) return cached.bars;
    var bars;
    if (period === '60') {
      var j = await fetchJson(TX_MIN + '?param=' + RS_BENCH.code + ',m60,,800', {
        timeout: 20000, retries: 1,
      });
      var data = j && j.data ? j.data[RS_BENCH.code] : null;
      bars = ((data && data.m60) || []).map(function (p) {
        return { t: txTimeMs(p[0]), c: num(p[2]) };
      }).filter(function (b) { return isNum(b.t) && isNum(b.c); });
    } else {
      var kind = period === 'w' ? 'week' : 'day';
      var count = period === 'w' ? 1106 : 1501;
      var j2 = await fetchJson(TX_KLINE + '?param=' + RS_BENCH.code + ',' + kind + ',,,' + count + ',', {
        timeout: 20000, retries: 1,
      });
      var data2 = j2 && j2.data ? j2.data[RS_BENCH.code] : null;
      bars = ((data2 && data2[kind]) || []).map(function (p) {
        var parts = String(p[0] || '').split('-');
        if (parts.length < 3) return { t: null, c: null };
        return { t: new Date(+parts[0], +parts[1] - 1, +parts[2]).getTime(), c: num(p[2]) };
      }).filter(function (b) { return isNum(b.t) && isNum(b.c); });
    }
    bars.sort(function (a, b) { return a.t - b.t; });
    if (bars.length < 2) throw new Error('沪深300 数据不足');
    state.sector.bench[period] = { ts: Date.now(), bars: bars };
    return bars;
  }

  /* ---- 板块 K 线（带时间戳） ---- */

  async function fetchBoardBars60(code, needFrom, signal) {
    var year = new Date().getFullYear();
    var years = [year];
    if (needFrom) {
      var fromYear = new Date(needFrom).getFullYear();
      for (var y = year - 1; y >= fromYear && years.length < 3; y--) years.push(y);
    }
    var out = [];
    for (var i = 0; i < years.length; i++) {
      try {
        var text = await fetchText(THS_LINE + 'bk_' + code + '/50/' + years[i] + '.js', {
          signal: signal,
          timeout: 20000,
          retries: 2,
          cache: 'default',
          referrerPolicy: 'strict-origin-when-cross-origin',
        });
        out = out.concat(parseD10Bars(text));
      } catch (e) {
        if (isAbort(e)) throw e;
      }
      if (needFrom && out.length && out[0].t <= needFrom) break;
    }
    if (!out.length) {
      try {
        var alt = await fetchText(THS_LINE + 'bk_' + code + '/50/last.js', {
          signal: signal,
          timeout: 20000,
          retries: 2,
          cache: 'default',
          referrerPolicy: 'strict-origin-when-cross-origin',
        });
        out = parseD10Bars(alt);
      } catch (e) {
        if (isAbort(e)) throw e;
      }
    }
    var seen = {};
    out = out.filter(function (b) {
      if (seen[b.t]) return false;
      seen[b.t] = 1;
      return true;
    });
    out.sort(function (a, b) { return a.t - b.t; });
    return out;
  }

  async function fetchBoardBarsWeekly(code, signal) {
    try {
      var text = await fetchText(THS_LINE + 'bk_' + code + '/11/last.js', {
        signal: signal,
        timeout: 20000,
        retries: 2,
        cache: 'default',
        referrerPolicy: 'strict-origin-when-cross-origin',
      });
      return parseD10Bars(text);
    } catch (e) {
      if (isAbort(e)) throw e;
      return [];
    }
  }

  /** 日线聚合成周线（10jqka 周线偶发 502 时兜底），时间取该周周一，和沪深300 对齐。 */
  function weeklyBarsFromDaily(bars) {
    var map = new Map();
    (bars || []).forEach(function (b) {
      var key = weekKey(b.t);
      map.set(key, { t: key, c: b.c });
    });
    return Array.from(map.values()).sort(function (a, b) { return a.t - b.t; });
  }

  async function fetchBoardDailyBarsMap(codes, days, signal) {
    var out = {};
    var batches = chunk(codes, 10);
    await mapLimit(batches, 3, async function (batch) {
      var data = await thsGet('/api/a-share-index/prices/historical-batch', {
        thscodes: batch.map(function (c) { return c + '.TI'; }).join(','),
        interval: '1d',
        start: dayStart(Date.now() - days * 86400000),
        end: dayStart(Date.now()) + 86399999,
      }, { signal: signal, timeout: 30000 });
      (data && data.item ? data.item : []).forEach(function (group) {
        var code = String(group.thscode || '').split('.')[0];
        out[code] = (group.item || []).map(function (x) {
          return { t: num(x.date_ms), c: num(x.close_price) };
        }).filter(function (b) { return isNum(b.t) && isNum(b.c); });
      });
    });
    return out;
  }

  /* ---- 对齐 + 归一 ---- */

  function alignPairs(period, boardBars, benchBars) {
    var keyOf = period === '60'
      ? function (ms) { return ms; }
      : (period === 'w' ? weekKey : dayKey);
    var map = {};
    (benchBars || []).forEach(function (b) { map[keyOf(b.t)] = b.c; });
    var out = [];
    var last = null;
    var miss = 0;
    (boardBars || []).forEach(function (s) {
      var k = keyOf(s.t);
      if (Object.prototype.hasOwnProperty.call(map, k)) {
        last = map[k];
        miss = 0;
        out.push({ t: s.t, s: s.c, b: last });
      } else if (last !== null && miss < 2) {
        // 沪深300 当天缺数据时用前值补，最多补两根，避免曲线断裂
        miss += 1;
        out.push({ t: s.t, s: s.c, b: last });
      }
    });
    return out;
  }

  function buildRsSeries(code, name, pairs, startMs) {
    var list = startMs
      ? pairs.filter(function (p) { return p.t >= startMs; })
      : pairs;
    if (list.length < 2) return null;
    var base = list[0].s / list[0].b;
    if (!(base > 0)) return null;
    var pts = list.map(function (p) {
      return { t: p.t, rs: (p.s / p.b) / base };
    });
    return { code: code, name: name || code, pts: pts, last: pts[pts.length - 1].rs };
  }

  function spacingOf(pts) {
    if (!pts || pts.length < 2) return 0;
    return (pts[pts.length - 1].t - pts[0].t) / (pts.length - 1);
  }

  function nearestPointIdx(pts, t, tol) {
    if (!pts || !pts.length) return -1;
    var lo = 0;
    var hi = pts.length - 1;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (pts[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    var i = lo;
    if (i > 0 && Math.abs(pts[i - 1].t - t) <= Math.abs(pts[i].t - t)) i -= 1;
    if (tol && Math.abs(pts[i].t - t) > tol) return -1;
    return i;
  }

  /* ---- 选中 / 默认选择 ---- */

  function toggleSector(code) {
    code = String(code || '');
    if (!code) return false;
    var idx = state.sector.sel.indexOf(code);
    if (idx >= 0) {
      state.sector.sel.splice(idx, 1);
    } else {
      if (state.sector.sel.length >= RS_MAX) {
        toast('最多同时比较 ' + RS_MAX + ' 个板块');
        return false;
      }
      state.sector.sel.push(code);
    }
    saveSectorSel();
    renderSide();
    loadSectorChart(false);
    return true;
  }

  function addSector(code) {
    code = String(code || '');
    if (!code) return false;
    if (state.sector.sel.indexOf(code) >= 0) return false;
    return toggleSector(code);
  }

  /** 默认板块：当前板块周期的偏离度在 ±5% 以内（贴着 MA250），按 |偏离| 从小到大取 10 个。 */
  function pickDefaultCodes(rows) {
    var list = (rows || []).filter(function (r) {
      return r && r.code && boardVisible(r.code) && isNum(r.dev) && Math.abs(r.dev) <= RS_DEV_EDGE;
    });
    if (!list.length) return [];
    list.sort(function (a, b) {
      var d = Math.abs(a.dev) - Math.abs(b.dev);
      if (d) return d;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    });
    return list.slice(0, RS_MAX).map(function (r) { return r.code; });
  }

  async function ensureDefaultSectorSelection() {
    if (state.sector.sel.length) return false;
    var period = state.boardPeriod;
    var periodText = periodLabel(period);
    var ent = readDevCache(period);
    var rows = ent && Array.isArray(ent.rows) ? ent.rows : [];
    if (!rows.length) {
      if (!state.key) {
        setSectorState('设置 API Key 后可自动按' + periodText + '偏离度（±5% 以内）选 10 个板块；也可以直接点左侧板块');
        updateSectorCount();
        return false;
      }
      setSectorState('正在按' + periodText + '偏离度挑选板块…');
      updateSectorCount();
      await calcAllBoards(period);
      if (state.sector.sel.length) return true;
      ent = readDevCache(period);
      rows = ent && Array.isArray(ent.rows) ? ent.rows : [];
    }
    var picked = pickDefaultCodes(rows);
    if (!picked.length) {
      setSectorState('没有' + periodText + '偏离度在 ±5% 以内的板块，点左侧板块手动选择');
      updateSectorCount();
      return false;
    }
    state.sector.sel = picked;
    saveSectorSel();
    renderSide();
    await loadSectorChart(false);
    return true;
  }

  async function resetDefaultSectors() {
    if (state.busy) {
      toast('计算中，请稍候或点计算按钮暂停');
      return;
    }
    state.sector.sel = [];
    state.sector.series = [];
    state.sector.hoverT = null;
    state.sector.hoverCode = null;
    state.sector.token += 1;
    state.sector.loading = false;
    saveSectorSel();
    renderSide();
    renderSectorLegend();
    drawSectorChart();
    updateSectorCount();
    await ensureDefaultSectorSelection();
  }

  /* ---- 取数 + 组图 ---- */

  function sectorPeriodHint() {
    return '板块比价看的是板块指数，用不到个股周期';
  }

  async function loadSectorChart(force) {
    var period = state.boardPeriod;
    var sel = state.sector.sel.slice();
    if (!sel.length) {
      state.sector.series = [];
      renderSectorLegend();
      drawSectorChart();
      setSectorState('点左侧板块选择要比价的板块（可多选，最多 ' + RS_MAX + ' 个）');
      updateSectorCount();
      return;
    }
    if (period === 'd' && !state.key) {
      state.sector.series = [];
      renderSectorLegend();
      drawSectorChart();
      setSectorState('日线比价需要先设置同花顺 API Key（1 小时 / 周线免 Key）', true);
      updateSectorCount();
      return;
    }

    var token = ++state.sector.token;
    state.sector.loading = true;
    setSectorState('加载中…');
    updateSectorCount();
    try {
      var bench = await fetchBenchBars(period);
      var startMs = sectorRangeStart();
      var barsMap = {};
      var ttl = 5 * 60 * 1000;

      if (period === 'd') {
        var need = sel.filter(function (code) {
          var ent = state.sector.bars[code + '|d'];
          return force || !ent || Date.now() - ent.ts > ttl;
        });
        if (need.length) {
          var days = RS_WINDOW_DAYS + 45;
          var fresh = await fetchBoardDailyBarsMap(need, days, null);
          need.forEach(function (code) {
            state.sector.bars[code + '|d'] = { ts: Date.now(), bars: fresh[code] || [] };
          });
        }
        sel.forEach(function (code) {
          var ent = state.sector.bars[code + '|d'];
          barsMap[code] = ent ? ent.bars : [];
        });
      } else {
        await mapLimit(sel, 4, async function (code) {
          var key = code + '|' + period;
          var ent = state.sector.bars[key];
          if (!force && ent && Date.now() - ent.ts < ttl) {
            barsMap[code] = ent.bars;
            return;
          }
          var bars = period === 'w'
            ? await fetchBoardBarsWeekly(code, null)
            : await fetchBoardBars60(code, null, null);
          state.sector.bars[key] = { ts: Date.now(), bars: bars };
          barsMap[code] = bars;
        });
        // 10jqka 周线偶发 502：缺数据的板块用同花顺日线聚合成周线兜底
        if (period === 'w' && state.key) {
          var missWk = sel.filter(function (code) {
            var b = barsMap[code] || [];
            return b.length < 2;
          });
          if (missWk.length) {
            try {
              var dailyMap = await fetchBoardDailyBarsMap(missWk, RS_WINDOW_DAYS + 60, null);
              missWk.forEach(function (code) {
                var wk = weeklyBarsFromDaily(dailyMap[code] || []);
                if (wk.length >= 2) {
                  barsMap[code] = wk;
                  state.sector.bars[code + '|w'] = { ts: Date.now(), bars: wk };
                }
              });
            } catch (e) {
              if (isAbort(e)) throw e;
            }
          }
        }
      }

      if (token !== state.sector.token) return;

      var series = [];
      sel.forEach(function (code, idx) {
        var board = catalogBoard(code);
        var pairs = alignPairs(period, barsMap[code] || [], bench);
        var one = buildRsSeries(code, board ? board.name : code, pairs, startMs);
        if (!one) return;
        one.color = RS_COLORS[idx % RS_COLORS.length];
        series.push(one);
      });

      if (!series.length) {
        state.sector.series = [];
        renderSectorLegend();
        drawSectorChart();
        setSectorState('没有取到可比数据，稍后点「默认 10 个」重试', true);
        updateSectorCount();
        return;
      }

      state.sector.series = series;
      state.sector.hoverT = null;
      state.sector.hoverCode = null;
      setSectorState('');
      renderSectorLegend();
      drawSectorChart();
      updateSectorCount();
      var dropped = sel.length - series.length;
      if (dropped > 0) toast(dropped + ' 个板块没有可比数据，已隐藏');
    } catch (e) {
      if (token !== state.sector.token) return;
      handleApiError(e);
      state.sector.series = [];
      renderSectorLegend();
      drawSectorChart();
      setSectorState('取数失败：' + (e.message || '网络异常') + '，点「默认 10 个」重试', true);
      updateSectorCount();
    } finally {
      if (token === state.sector.token) {
        state.sector.loading = false;
        updateSectorCount();
      }
    }
  }

  /* ---- 右侧渲染 ---- */

  function setSectorState(text, isErr) {
    var el = $('stkSectorState');
    if (!el) return;
    el.textContent = text || '';
    el.hidden = !text;
    el.classList.toggle('is-err', !!isErr);
  }

  function updateSectorCount() {
    var el = $('stkSectorCount');
    if (!el) return;
    var n = state.sector.sel.length;
    el.textContent = (n ? '已选 ' + n + ' / ' + RS_MAX : '未选板块') +
      ' · ' + periodLabel(state.boardPeriod) + ' · 近 1 年';
  }

  function renderSectorLegend() {
    var box = $('stkSectorLegend');
    if (!box) return;
    var series = state.sector.series || [];
    if (!series.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    var html = ['<span class="stk-rslegend is-bench" title="沪深300 是基准，恒为 1.000"><i></i>' +
      '沪深300<span class="stk-rslegend__v">1.000</span></span>'];
    series.forEach(function (s) {
      html.push('<button type="button" class="stk-rslegend" data-code="' + esc(s.code) +
        '" title="点击从图中移除「' + esc(s.name) + '」" style="--rs-c:' + s.color + '">' +
        '<i></i><span class="stk-rslegend__name">' + esc(s.name) + '</span>' +
        '<span class="stk-rslegend__v">' + s.last.toFixed(3) + '</span></button>');
    });
    box.innerHTML = html.join('');
  }

  function fmtSectorTime(t, period) {
    var d = new Date(t);
    var p2 = function (v) { return String(v).padStart(2, '0'); };
    var md = p2(d.getMonth() + 1) + '-' + p2(d.getDate());
    if (period === '60') return md + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    return d.getFullYear() + '-' + md;
  }

  /** 底图缓存：悬停时只贴一次底图再画竖线，避免每次移动都重画上万段折线。 */
  var sectorBaseCv = document.createElement('canvas');

  function blitSectorBase() {
    var cv = $('stkSectorChart');
    if (!cv || !sectorBaseCv.width || !sectorBaseCv.height) return false;
    if (sectorBaseCv.width !== cv.width || sectorBaseCv.height !== cv.height) return false;
    var ctx = cv.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cv.width, cv.height);
    ctx.drawImage(sectorBaseCv, 0, 0);
    var dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  function drawSectorChart() {
    var cv = $('stkSectorChart');
    if (!cv) return;
    var wrap = cv.parentElement;
    if (!wrap) return;
    var W = Math.max(wrap.clientWidth, 320);
    var H = Math.max(wrap.clientHeight, 200);
    var dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    state.sector.geom = null;

    var series = state.sector.series || [];
    if (!series.length) return;

    var AXIS = '#8a8270';
    var GRID = 'rgba(36,31,22,0.10)';
    var BENCH_LINE = '#5b5344';
    var left = 12;
    var right = W - 58;
    var top = 14;
    var bottom = H - 22;

    var t0 = Infinity;
    var t1 = -Infinity;
    var lo = 1;
    var hi = 1;
    series.forEach(function (s) {
      s.pts.forEach(function (p) {
        if (p.t < t0) t0 = p.t;
        if (p.t > t1) t1 = p.t;
        if (p.rs < lo) lo = p.rs;
        if (p.rs > hi) hi = p.rs;
      });
    });
    if (!isFinite(t0) || t1 <= t0) return;
    var pad = (hi - lo) * 0.1 || 0.03;
    lo -= pad;
    hi += pad;
    var span = hi - lo || 1;
    var plotW = right - left;
    var plotH = bottom - top;

    function X(t) { return left + (t - t0) / (t1 - t0) * plotW; }
    function Y(v) { return top + (hi - v) / span * plotH; }

    ctx.font = '11px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    ctx.textAlign = 'left';
    ctx.lineWidth = 1;
    var steps = [0.02, 0.025, 0.05, 0.1, 0.2, 0.25, 0.5, 1, 2, 5];
    var step = 5;
    for (var si = 0; si < steps.length; si++) {
      if (span / steps[si] <= 5) { step = steps[si]; break; }
    }
    var firstTick = Math.ceil(lo / step) * step;
    for (var k = 0; firstTick + k * step <= hi + 1e-9; k++) {
      var val = firstTick + k * step;
      var gy = Y(val);
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(left, gy);
      ctx.lineTo(right, gy);
      ctx.stroke();
      ctx.fillStyle = AXIS;
      ctx.fillText(val.toFixed(3), right + 6, gy + 3.5);
    }

    // 沪深300：比值恒为 1.000
    var yb = Y(1);
    ctx.strokeStyle = BENCH_LINE;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(left, yb);
    ctx.lineTo(right, yb);
    ctx.stroke();

    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    series.forEach(function (s) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.7;
      ctx.beginPath();
      for (var i = 0; i < s.pts.length; i++) {
        var p = s.pts[i];
        var px = X(p.t);
        var py = Y(p.rs);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      var lastPt = s.pts[s.pts.length - 1];
      ctx.fillStyle = s.color;
      ctx.beginPath();
      ctx.arc(X(lastPt.t), Y(lastPt.rs), 2.6, 0, Math.PI * 2);
      ctx.fill();
    });

    // 基准标签最后画，用底色描边做光晕，避免被曲线压住
    ctx.font = '10.5px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    var benchLabel = '沪深300';
    var benchW = ctx.measureText(benchLabel).width;
    var benchX = right - benchW - 3;
    ctx.textAlign = 'left';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 3;
    ctx.strokeStyle = '#ECE2CA';
    ctx.strokeText(benchLabel, benchX, yb - 4);
    ctx.fillStyle = BENCH_LINE;
    ctx.fillText(benchLabel, benchX, yb - 4);

    var steps = Math.min(5, Math.max(2, series[0].pts.length - 1));
    ctx.fillStyle = AXIS;
    ctx.font = '10.5px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    for (var sIdx = 0; sIdx <= steps; sIdx++) {
      var tt = t0 + (t1 - t0) * sIdx / steps;
      var label = fmtSectorTime(tt, state.boardPeriod);
      var tx = X(tt);
      ctx.textAlign = sIdx === 0 ? 'left' : (sIdx === steps ? 'right' : 'center');
      ctx.fillText(label, tx, H - 5);
    }

    state.sector.geom = {
      left: left, right: right, top: top, bottom: bottom,
      t0: t0, t1: t1, lo: lo, hi: hi, X: X, Y: Y,
    };

    sectorBaseCv.width = cv.width;
    sectorBaseCv.height = cv.height;
    var bctx = sectorBaseCv.getContext('2d');
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, cv.width, cv.height);
    bctx.drawImage(cv, 0, 0);
  }

  function hideSectorTip() {
    var tip = $('stkSectorTip');
    if (tip) tip.hidden = true;
  }

  function sectorHoverAt(clientX, clientY) {
    var g = state.sector.geom;
    var cv = $('stkSectorChart');
    if (!g || !cv) return;
    var rect = cv.getBoundingClientRect();
    var x = clientX - rect.left;
    var y = clientY - rect.top;
    if (x < g.left - 2 || x > g.right + 2 || y < g.top - 4 || y > g.bottom + 4) {
      clearSectorHover();
      return;
    }
    var t = g.t0 + (x - g.left) / (g.right - g.left) * (g.t1 - g.t0);
    // 只挑离鼠标最近的那一条，避免 10 条都点亮分不清
    var best = null;
    (state.sector.series || []).forEach(function (s) {
      var i = nearestPointIdx(s.pts, t, spacingOf(s.pts) * 4);
      if (i < 0) return;
      var p = s.pts[i];
      var d = Math.abs(g.Y(p.rs) - y);
      if (!best || d < best.d) best = { s: s, i: i, d: d };
    });
    if (!best) {
      clearSectorHover();
      return;
    }
    state.sector.hoverT = t;
    state.sector.hoverCode = best.s.code;
    blitSectorBase();
    drawSectorHover(x, best);
    showSectorTip(x, best);
    setSectorLegendHover(best.s.code);
  }

  function clearSectorHover() {
    if (state.sector.hoverT === null && !state.sector.hoverCode) return;
    state.sector.hoverT = null;
    state.sector.hoverCode = null;
    hideSectorTip();
    setSectorLegendHover(null);
    blitSectorBase();
  }

  function setSectorLegendHover(code) {
    var box = $('stkSectorLegend');
    if (!box) return;
    var chips = box.querySelectorAll('button.stk-rslegend');
    for (var i = 0; i < chips.length; i++) {
      chips[i].classList.toggle('is-hover', !!code && chips[i].dataset.code === code);
    }
  }

  function drawSectorHover(x, best) {
    var g = state.sector.geom;
    var cv = $('stkSectorChart');
    if (!g || !cv || !best) return;
    var ctx = cv.getContext('2d');
    ctx.save();
    ctx.strokeStyle = 'rgba(36,31,22,0.3)';
    ctx.setLineDash([3, 3]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x, g.top);
    ctx.lineTo(x, g.bottom);
    ctx.stroke();
    ctx.setLineDash([]);

    var s = best.s;
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 3;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (var i = 0; i < s.pts.length; i++) {
      var p = s.pts[i];
      var px = g.X(p.t);
      var py = g.Y(p.rs);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.stroke();

    var hp = s.pts[best.i];
    ctx.fillStyle = '#faf5e9';
    ctx.beginPath();
    ctx.arc(g.X(hp.t), g.Y(hp.rs), 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = 2.2;
    ctx.stroke();
    ctx.restore();
  }

  function showSectorTip(x, best) {
    var tip = $('stkSectorTip');
    var wrap = $('stkSectorChartWrap');
    if (!tip || !wrap || !best) return;
    var p = best.s.pts[best.i];
    var pct = (p.rs - 1) * 100;
    var head = fmtSectorTime(p.t, state.boardPeriod);
    tip.innerHTML = '<b>' + esc(head) + '</b>' +
      '<span class="row"><i style="background:' + best.s.color + '"></i>' +
      '<span class="stk-sector__tipname">' + esc(best.s.name) + '</span>' +
      '<span class="val ' + (pct >= 0 ? 'is-up' : 'is-down') + '">' +
      p.rs.toFixed(3) + ' · ' + (pct >= 0 ? '+' : '') + pct.toFixed(1) + '%</span></span>';
    tip.hidden = false;
    var wrapW = wrap.clientWidth;
    var tipW = tip.offsetWidth;
    var px = x + 14;
    if (px + tipW > wrapW - 4) px = x - tipW - 14;
    if (px < 4) px = 4;
    tip.style.left = px + 'px';
    tip.style.top = '8px';
  }

  /* ------------------------------------------------------------------ */
  /* 自选                                                               */
  /* ------------------------------------------------------------------ */

  var WATCH_MAX = 100;

  function loadWatch() {
    var raw = readLS(LS.watch, []);
    var seen = {};
    state.watch = (Array.isArray(raw) ? raw : []).map(function (w) {
      return { code: String((w && w.code) || ''), name: String((w && w.name) || '') };
    }).filter(function (w) {
      if (!w.code || seen[w.code]) return false;
      seen[w.code] = 1;
      return true;
    }).slice(0, WATCH_MAX);
  }

  function saveWatch() {
    writeLS(LS.watch, state.watch);
  }

  function isWatched(code) {
    code = String(code || '');
    for (var i = 0; i < state.watch.length; i++) {
      if (state.watch[i].code === code) return true;
    }
    return false;
  }

  function addWatch(code, name) {
    code = String(code || '');
    if (!code) return false;
    if (isWatched(code)) {
      toast('已在自选');
      return false;
    }
    if (state.watch.length >= WATCH_MAX) {
      toast('自选最多 ' + WATCH_MAX + ' 只');
      return false;
    }
    state.watch.unshift({ code: code, name: String(name || code) });
    saveWatch();
    renderWatch();
    toast('已加入自选');
    return true;
  }

  function removeWatch(code) {
    code = String(code || '');
    state.watch = state.watch.filter(function (w) { return w.code !== code; });
    saveWatch();
    renderWatch();
    toast('已移出自选');
  }

  /* ---- 板块自选：和个股自选分开存（stk_board_watch_v1），交易练习页会并进它的自选 ---- */

  function loadBoardWatch() {
    var raw = readLS(LS.boardWatch, []);
    var seen = {};
    state.boardWatch = (Array.isArray(raw) ? raw : []).map(function (w) {
      return { code: String((w && w.code) || ''), name: String((w && w.name) || '') };
    }).filter(function (w) {
      if (!/^\d{6}$/.test(w.code) || seen[w.code]) return false;
      seen[w.code] = 1;
      return true;
    }).slice(0, WATCH_MAX);
  }

  function saveBoardWatch() {
    writeLS(LS.boardWatch, state.boardWatch);
  }

  function isBoardWatched(code) {
    code = String(code || '');
    for (var i = 0; i < state.boardWatch.length; i++) {
      if (state.boardWatch[i].code === code) return true;
    }
    return false;
  }

  function addBoardWatch(code, name) {
    code = String(code || '');
    if (!/^\d{6}$/.test(code)) return false;
    if (isBoardWatched(code)) {
      toast('该板块已在自选');
      return false;
    }
    if (state.watch.length + state.boardWatch.length >= WATCH_MAX) {
      toast('自选最多 ' + WATCH_MAX + ' 个');
      return false;
    }
    state.boardWatch.unshift({ code: code, name: String(name || code) });
    saveBoardWatch();
    renderWatch();
    toast('已加入自选，可在「交易练习」页看它的走势');
    return true;
  }

  function removeBoardWatch(code) {
    code = String(code || '');
    state.boardWatch = state.boardWatch.filter(function (w) { return w.code !== code; });
    saveBoardWatch();
    renderWatch();
    toast('已移出自选');
  }

  function openWatchBoard(code, name) {
    if (!code) return;
    if (!name) {
      for (var i = 0; i < state.boardWatch.length; i++) {
        if (state.boardWatch[i].code === String(code)) { name = state.boardWatch[i].name; break; }
      }
    }
    openBoardDetail(code, name, state.boardPeriod);
  }

  function renderWatch() {
    var list = $('stkWatchList');
    var empty = $('stkWatchEmpty');
    var badge = $('stkWatchBadge');
    var count = $('stkWatchCount');
    var btn = $('stkWatchBtn');
    var n = state.watch.length + state.boardWatch.length;
    if (badge) {
      badge.hidden = !n;
      badge.textContent = n > 99 ? '99+' : String(n);
    }
    if (count) count.textContent = n ? String(n) : '';
    if (btn) btn.setAttribute('aria-label', n ? '自选（' + n + ' 个）' : '自选');
    if (!list || !empty) return;
    empty.hidden = n > 0;
    var stockRows = state.watch.map(function (w) {
      return '<div class="stk-watch__row" data-code="' + esc(w.code) + '" data-name="' + esc(w.name) + '"' +
        ' role="button" tabindex="0" title="查看走势与最近 5 年数据">' +
        '<span class="stk-watch__name">' + esc(w.name || w.code) + '</span>' +
        '<span class="stk-watch__code">' + esc(w.code) + '</span>' +
        '<button class="stk-watch__del" type="button" data-del="' + esc(w.code) + '" aria-label="移出自选" title="移出自选">×</button>' +
        '</div>';
    }).join('');
    var boardRows = state.boardWatch.map(function (w) {
      return '<div class="stk-watch__row stk-watch__row--board" data-board="1" data-code="' + esc(w.code) +
        '" data-name="' + esc(w.name) + '" role="button" tabindex="0" title="查看板块走势（60 分钟 / 日 / 周 / 月）">' +
        '<span class="stk-watch__name">' + esc(w.name || w.code) + '</span>' +
        '<span class="stk-watch__code">' + esc(w.code) + '</span>' +
        '<button class="stk-watch__del" type="button" data-del-board="' + esc(w.code) + '" aria-label="移出自选" title="移出自选">×</button>' +
        '</div>';
    }).join('');
    list.innerHTML = stockRows + boardRows;
  }

  function setWatchOpen(on) {
    var pane = $('stkWatchPane');
    var btn = $('stkWatchBtn');
    if (!pane) return;
    if (on) renderWatch();
    pane.hidden = !on;
    if (btn) btn.setAttribute('aria-expanded', on ? 'true' : 'false');
  }

  function toggleWatch() {
    var pane = $('stkWatchPane');
    if (!pane) return;
    setWatchOpen(pane.hidden);
  }

  function openWatchStock(code, name) {
    if (!code) return;
    if (!name) {
      for (var i = 0; i < state.watch.length; i++) {
        if (state.watch[i].code === String(code)) { name = state.watch[i].name; break; }
      }
    }
    openStockDetail(code, name, true, '60', { nav: 'watch' });
  }

  /* ------------------------------------------------------------------ */
  /* 标签 / 右侧面板                                                    */
  /* ------------------------------------------------------------------ */

  function loadRight(code, name) {
    if (state.tab === 'pool') {
      loadPoolStocks(code, name);
    } else if (state.tab === 'stock') {
      loadCompare(code, name);
    }
  }

  function syncDevHeadLabel() {
    var th = document.querySelector('#stkBoardWrap th.stk-devhead-th');
    // 表头跟着「板块 · 周期」变：1 小时偏离 / 日线偏离 / 周线偏离
    var text = periodLabel(state.boardPeriod) + '偏离';
    if (th) {
      th.dataset.label = text;
      var labelEl = th.querySelector('.stk-headlabel');
      if (labelEl) labelEl.textContent = text;
    }
    var refresh = $('stkRefreshStocks');
    if (refresh) refresh.title = state.tab === 'sector' ? '刷新比价曲线' : '刷新当前板块个股数据';
    var calc = $('stkCalcBoard');
    if (calc) {
      calc.setAttribute('aria-label', state.tab === 'sector'
        ? '把板块加入比价图，或定位搜索到的个股'
        : '计算板块偏离度，或定位搜索到的个股');
    }
  }

  function switchTab(tab) {
    if (state.pendingStock && state.pendingStock.tab !== tab) state.pendingStock = null;
    state.tab = tab;
    closePeriodMenus();
    $$('.stk-tab').forEach(function (b) {
      var on = b.dataset.tab === tab;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('stkPoolView').hidden = tab !== 'pool';
    $('stkBoardView').hidden = tab !== 'stock';
    $('stkSectorView').hidden = tab !== 'sector';
    syncStockPeriodAvailability();
    syncDevHeadLabel();
    // 切 tab 时按当前板块周期重读一次偏离缓存，避免左侧列和缓存不一致
    loadDevs(state.boardPeriod);

    if (tab === 'sector') {
      renderSectorLegend();
      updateSectorCount();
      drawSectorChart();
      if (!state.sector.sel.length) ensureDefaultSectorSelection();
      else loadSectorChart();
      return;
    }

    if (!state.selected) return;
    if (tab === 'pool') {
      if (state.pool.code !== state.selected.code || state.pool.period !== state.stockPeriod ||
          (!state.pool.rows.length && !state.pool.loading)) {
        loadPoolStocks(state.selected.code, state.selected.name);
      }
    } else if (state.compare.code !== state.selected.code ||
               (!state.compare.rows.length && !state.compare.loading)) {
      loadCompare(state.selected.code, state.selected.name);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Key 设置                                                           */
  /* ------------------------------------------------------------------ */

  function renderApiBtn() {
    var btn = $('stkApiBtn');
    if (!btn) return;
    var show = !state.key || state.keyValid === false;
    btn.hidden = !show;
    btn.textContent = state.keyValid === false ? '重设 Key' : '设置 API';
    btn.title = state.keyValid === false ? 'Key 无效或没有权限，点击重设' : '设置同花顺 API Key';
  }

  async function checkKey(silent) {
    if (!state.key) {
      state.keyValid = null;
      renderApiBtn();
      return;
    }
    try {
      await testKeyValue(state.key);
      state.keyValid = true;
    } catch (e) {
      state.keyValid = false;
      if (!silent) throw e;
    }
    renderApiBtn();
  }

  function openKeyModal() {
    var modal = $('stkKeyModal');
    if (!modal) return;
    $('stkKeyInput').value = state.key;
    $('stkKeyInput').type = 'password';
    $('stkKeyToggle').textContent = '显示';
    $('stkKeyResult').textContent = '';
    $('stkKeyResult').className = 'stk-testresult';
    modal.hidden = false;
    setTimeout(function () { $('stkKeyInput').focus(); }, 30);
  }

  function closeKeyModal() {
    $('stkKeyModal').hidden = true;
  }

  async function testKeyFromModal() {
    var key = $('stkKeyInput').value.trim();
    var box = $('stkKeyResult');
    box.className = 'stk-testresult';
    if (!key) {
      box.className = 'stk-testresult is-err';
      box.textContent = '请先填写 API Key';
      return;
    }
    box.textContent = '正在测试…';
    $('stkKeyTest').disabled = true;
    try {
      await testKeyValue(key);
      box.className = 'stk-testresult is-ok';
      box.textContent = '✓ API Key 可用';
    } catch (e) {
      box.className = 'stk-testresult is-err';
      box.textContent = '✕ ' + e.message;
    } finally {
      $('stkKeyTest').disabled = false;
    }
  }

  function saveKeyFromModal() {
    var key = $('stkKeyInput').value.trim();
    if (key) writeLS(LS.key, key);
    else localStorage.removeItem(LS.key);
    state.key = key;
    state.keyValid = null;
    renderApiBtn();
    closeKeyModal();
    toast(key ? 'API Key 已保存' : '已清除 API Key');
    if (key) {
      checkKey(true);
      var cached = readLS(LS.catalog, null);
      if (!cached || !cached.ts || Date.now() - cached.ts > CATALOG_TTL) refreshCatalog().catch(function () {});
      if (state.selected) loadRight(state.selected.code, state.selected.name);
      var filter = $('stkBoardFilter');
      if (filter && stockSearchText(filter.textContent)) scheduleStockSearch(filter.textContent);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 偏好                                                               */
  /* ------------------------------------------------------------------ */

  function savePrefs() {
    writeLS(LS.prefs, {
      boardPeriod: state.boardPeriod,
      stockPeriod: state.stockPeriod,
    });
  }

  function loadPrefs() {
    var p = readLS(LS.prefs, null);
    if (!p) return;
    var bp = p.boardPeriod || p.period;
    if (BOARD_PERIODS.indexOf(bp) >= 0) state.boardPeriod = bp;
    else state.boardPeriod = 'd';
    var sp = p.stockPeriod || p.speriod;
    if (PERIODS.indexOf(sp) >= 0) state.stockPeriod = sp;
  }

  function syncPeriodLabels() {
    $('stkBoardPeriodLabel').textContent = '板块 · ' + periodLabel(state.boardPeriod);
    $('stkStockPeriodLabel').textContent = '个股 · ' + periodLabel(state.stockPeriod);
    $$('#stkBoardPeriodMenu button').forEach(function (b) {
      b.classList.toggle('is-on', b.dataset.value === state.boardPeriod);
    });
    $$('#stkStockPeriodMenu button').forEach(function (b) {
      b.classList.toggle('is-on', b.dataset.value === state.stockPeriod);
    });
  }

  function setSideCollapsed(on, persist) {
    var side = document.querySelector('.stk-side');
    var layout = document.querySelector('.stk-layout');
    if (!side || !layout) return;
    if (on && state.busy) {
      toast('计算中，请先点计算按钮暂停再折叠');
      return;
    }
    state.sideCollapsed = !!on;
    side.classList.toggle('is-collapsed', !!on);
    layout.classList.toggle('is-side-collapsed', !!on);
    var collapse = $('stkSideCollapse');
    var expand = $('stkSideExpand');
    if (collapse) collapse.setAttribute('aria-expanded', on ? 'false' : 'true');
    if (expand) expand.setAttribute('aria-expanded', on ? 'true' : 'false');
    if (persist) writeLS(LS.sideCollapsed, !!on);
    if (on) {
      closePeriodMenus();
      closeCompareMenu();
    }
  }

  function syncStockPeriodAvailability() {
    var btn = $('stkStockPeriodBtn');
    if (!btn) return;
    var off = state.tab === 'stock' || state.tab === 'sector';
    btn.disabled = off;
    btn.setAttribute('aria-disabled', off ? 'true' : 'false');
    btn.title = state.tab === 'sector'
      ? sectorPeriodHint()
      : (state.tab === 'stock'
        ? '个股比价显示个股财务指标，使用不到个股周期'
        : '选择右侧个股的 K 线周期');
    if (off) {
      var menu = $('stkStockPeriodMenu');
      if (menu) menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function closePeriodMenus() {
    ['stkBoardPeriodMenu', 'stkStockPeriodMenu'].forEach(function (id) {
      var el = $(id);
      if (el) el.hidden = true;
    });
    ['stkBoardPeriodBtn', 'stkStockPeriodBtn'].forEach(function (id) {
      var el = $(id);
      if (el) el.setAttribute('aria-expanded', 'false');
    });
  }

  /* ------------------------------------------------------------------ */
  /* 事件                                                               */
  /* ------------------------------------------------------------------ */

  function bindEvents() {
    $$('.stk-tab').forEach(function (b) {
      b.addEventListener('click', function () {
        closeCompareMenu();
        switchTab(b.dataset.tab);
      });
    });

    $('stkSideCollapse').addEventListener('click', function () {
      setSideCollapsed(true, true);
    });
    $('stkSideExpand').addEventListener('click', function () {
      setSideCollapsed(false, true);
    });

    /* 周期下拉：板块 / 个股 各自三个周期 */
    $('stkBoardPeriodBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      var menu = $('stkBoardPeriodMenu');
      var open = menu.hidden;
      closePeriodMenus();
      menu.hidden = !open;
      this.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    $('stkStockPeriodBtn').addEventListener('click', function (e) {
      e.stopPropagation();
      if (this.disabled) return;
      var menu = $('stkStockPeriodMenu');
      var open = menu.hidden;
      closePeriodMenus();
      menu.hidden = !open;
      this.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    $$('#stkBoardPeriodMenu button').forEach(function (b) {
      b.addEventListener('click', function () {
        closePeriodMenus();
        if (state.busy) {
          toast('计算中，请先点计算按钮暂停');
          return;
        }
        var next = b.dataset.value;
        if (state.boardPeriod === next) return;
        state.boardPeriod = next;
        syncPeriodLabels();
        syncDevHeadLabel();
        savePrefs();
        loadDevs(next);
        if (state.tab === 'sector') {
          updateSectorCount();
          loadSectorChart(true);
        }
      });
    });
    $$('#stkStockPeriodMenu button').forEach(function (b) {
      b.addEventListener('click', function () {
        closePeriodMenus();
        if (state.busy) {
          toast('计算中，请先点计算按钮暂停');
          return;
        }
        var next = b.dataset.value;
        if (state.stockPeriod === next) return;
        state.stockPeriod = next;
        syncPeriodLabels();
        savePrefs();
        if (state.selected && state.tab === 'pool') {
          loadPoolStocks(state.selected.code, state.selected.name);
        }
      });
    });

    document.addEventListener('click', function (e) {
      if (!e.target.closest || !e.target.closest('.stk-drop')) closePeriodMenus();
    });

    /* 板块比价：图例 / 清空 / 默认挑选 / 曲线悬停 */
    var sectorLegend = $('stkSectorLegend');
    if (sectorLegend) {
      sectorLegend.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-code]');
        if (!b) return;
        toggleSector(b.dataset.code);
      });
    }
    var sectorClear = $('stkSectorClear');
    if (sectorClear) {
      sectorClear.addEventListener('click', function () {
        if (state.busy) {
          toast('计算中，请稍候');
          return;
        }
        state.sector.sel = [];
        state.sector.series = [];
        state.sector.hoverT = null;
      state.sector.hoverCode = null;
        state.sector.token += 1;
        state.sector.loading = false;
        saveSectorSel();
        renderSide();
        renderSectorLegend();
        drawSectorChart();
        updateSectorCount();
        setSectorState('点左侧板块选择要比价的板块（可多选，最多 ' + RS_MAX + ' 个）');
      });
    }
    var sectorPick = $('stkSectorPick');
    if (sectorPick) sectorPick.addEventListener('click', resetDefaultSectors);

    var sectorCv = $('stkSectorChart');
    if (sectorCv) {
      sectorCv.addEventListener('pointermove', function (e) { sectorHoverAt(e.clientX, e.clientY); });
      sectorCv.addEventListener('pointerleave', clearSectorHover);
    }
    if (window.ResizeObserver && $('stkSectorChartWrap')) {
      new ResizeObserver(function () {
        if (state.tab !== 'sector') return;
        state.sector.hoverT = null;
      state.sector.hoverCode = null;
        hideSectorTip();
        drawSectorChart();
      }).observe($('stkSectorChartWrap'));
    }
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closePeriodMenus();
        closeCompareMenu();
      }
    });

    /* 搜索框：contenteditable，不会被浏览器/密码管理器当成用户名输入框自动填充 */
    var filterInput = $('stkBoardFilter');
    if (filterInput.contentEditable !== 'plaintext-only') {
      filterInput.setAttribute('contenteditable', 'true');
    }
    function clearFilterIfUntyped() {
      if (state.userTyped) return;
      if (filterInput.textContent) {
        filterInput.innerHTML = '';
        state.filter = '';
        renderSide();
        scheduleStockSearch('');
      }
    }
    function markUserTyping(e) {
      var it = (e && e.inputType) || '';
      if (it === 'insertText' || it === 'insertCompositionText' ||
          it === 'deleteContentBackward' || it === 'deleteContentForward') {
        state.userTyped = true;
      }
    }
    filterInput.addEventListener('beforeinput', markUserTyping);
    filterInput.addEventListener('focus', clearFilterIfUntyped);
    filterInput.addEventListener('keydown', function (e) {
      if ((e.key && e.key.length === 1) || e.key === 'Backspace' || e.key === 'Delete') {
        state.userTyped = true;
      }
    });
    filterInput.addEventListener('paste', function (e) {
      e.preventDefault();
      state.userTyped = true;
      var text = (e.clipboardData || window.clipboardData).getData('text') || '';
      text = text.replace(/[\r\n\t]+/g, ' ').trim();
      if (text) {
        var ok = false;
        try { ok = document.execCommand('insertText', false, text); } catch (err) {}
        if (!ok) {
          var sel = window.getSelection();
          if (sel && sel.rangeCount) {
            var range = sel.getRangeAt(0);
            range.deleteContents();
            var node = document.createTextNode(text);
            range.insertNode(node);
            range.setStartAfter(node);
            range.collapse(true);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        state.filter = filterInput.textContent || '';
        renderSide();
        scheduleStockSearch(state.filter);
      }
    });
    filterInput.addEventListener('compositionstart', function () { state.userTyped = true; });
    filterInput.addEventListener('compositionend', function () {
      scheduleStockSearch(filterInput.textContent);
    });
    filterInput.addEventListener('blur', clearFilterIfUntyped);
    filterInput.addEventListener('focus', function () {
      var q = stockSearchText(filterInput.textContent);
      if (q) scheduleStockSearch(q);
    });
    filterInput.addEventListener('input', function (e) {
      var it = e.inputType || '';
      var typing = it === 'insertText' || it === 'insertCompositionText' ||
        it === 'deleteContentBackward' || it === 'deleteContentForward';
      var text = e.target.textContent || '';
      if (!state.userTyped && !typing) {
        e.target.innerHTML = '';
        state.filter = '';
        renderSide();
        scheduleStockSearch('');
        return;
      }
      if (typing) state.userTyped = true;
      if (!text) e.target.innerHTML = '';
      state.filter = text;
      renderSide();
      if (!e.isComposing) scheduleStockSearch(text);
    });
    filterInput.addEventListener('keydown', function (e) {
      if (e.isComposing || e.keyCode === 229) return;
      var s = state.stockSearch;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (!s.open || !s.items.length) return;
        e.preventDefault();
        var n = s.items.length;
        if (e.key === 'ArrowDown') s.active = s.active >= n - 1 ? 0 : s.active + 1;
        else s.active = s.active <= 0 ? n - 1 : s.active - 1;
        renderStockHits();
        return;
      }
      if (e.key === 'Escape') {
        if (s.open) {
          e.preventDefault();
          clearBoardFilterInput();
        }
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        var q = stockSearchText(filterInput.textContent);
        if (s.open && s.active >= 0 && s.items[s.active]) {
          chooseStockHit(s.active);
          return;
        }
        if (shouldPickStockOnEnter(q)) {
          chooseStockHit(0);
          return;
        }
        onCalcClick();
      }
    });
    /* 个股搜索结果是搜索框下面的常驻区域，点板块 / 右侧表格都不收起；
       清空输入、按 Esc、选中个股或按计算算板块时才收起。 */
    var stockHits = $('stkStockHits');
    if (stockHits) {
      stockHits.addEventListener('pointerdown', function (e) {
        if (e.target.closest('[data-idx]')) e.preventDefault();
      });
      stockHits.addEventListener('click', function (e) {
        var keyBtn = e.target.closest('[data-act="key"]');
        if (keyBtn) {
          closeStockHits();
          openKeyModal();
          return;
        }
        var retryBtn = e.target.closest('[data-act="retry"]');
        if (retryBtn) {
          var s = state.stockSearch;
          var q = s.q;
          if (!q) return;
          s.err = '';
          s.items = [];
          s.loading = true;
          renderStockHits();
          runStockSearch(q);
          return;
        }
        var row = e.target.closest('[data-idx]');
        if (!row) return;
        chooseStockHit(Number(row.dataset.idx));
      });
    }

    window.addEventListener('pageshow', clearFilterIfUntyped);
    window.addEventListener('focus', clearFilterIfUntyped);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') clearFilterIfUntyped();
    });
    setTimeout(clearFilterIfUntyped, 100);
    setTimeout(clearFilterIfUntyped, 500);
    setTimeout(clearFilterIfUntyped, 1500);
    $('stkCalcBoard').addEventListener('click', onCalcClick);
    $('stkRefreshStocks').addEventListener('click', function (e) {
      e.stopPropagation();
      refreshSelectedStocks();
    });

    /* 左侧板块：单击选中，450ms 内同一板块点第二下 = 双击，弹板块指数走势。
       不用原生 dblclick：单击会 renderSide 重建 tbody 的行，第二下落在新的 <tr> 上，
       dblclick 常常根本不触发（线上表现就是“双击没反应”），所以按「代码 + 时间」自己判定。 */
    var sideClick = { code: '', ts: 0 };
    $('stkBoardBody').addEventListener('click', function (e) {
      var tr = e.target.closest('tr');
      if (!tr || !tr.dataset.code) return;
      var code = String(tr.dataset.code);
      var name = tr.dataset.name || '';
      var now = Date.now();
      var isDouble = sideClick.code === code && (now - sideClick.ts) <= 450;
      sideClick = { code: isDouble ? '' : code, ts: now };
      if (isDouble) {
        openBoardDetail(code, name, state.boardPeriod);
        return;
      }
      selectBoard(code, name);
    });
    /* 左侧板块右键：加入自选（同步到交易练习）/ 查看走势 */
    $('stkBoardBody').addEventListener('contextmenu', function (e) {
      var tr = e.target.closest('tr');
      if (!tr || !tr.dataset.code) return;
      e.preventDefault();
      openBoardMenu(tr.dataset.code, tr.dataset.name, e.clientX, e.clientY);
    });
    $('stkBoardWatchBtn').addEventListener('click', function () {
      var c = state.ctxBoard;
      closeBoardMenu();
      if (c && c.code) addBoardWatch(c.code, c.name);
    });
    $('stkBoardDetailBtn').addEventListener('click', function () {
      var c = state.ctxBoard;
      closeBoardMenu();
      if (c && c.code) openBoardDetail(c.code, c.name, state.boardPeriod);
    });
    document.addEventListener('click', function (e) {
      if (!e.target.closest || !e.target.closest('#stkBoardMenu')) closeBoardMenu();
    });
    window.addEventListener('scroll', closeBoardMenu, true);
    window.addEventListener('resize', closeBoardMenu);
    $$('#stkBoardWrap th.is-sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var key = th.dataset.sort;
        var s = state.sort;
        if (s.col === key) s.desc = !s.desc;
        else { s.col = key; s.desc = key === 'dev'; }
        renderSide();
      });
    });

    $$('#stkStockWrap th.is-sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var key = th.dataset.sort;
        var s = state.pool.sort || (state.pool.sort = { col: 'dev', desc: true });
        if (s.col === key) s.desc = !s.desc;
        else { s.col = key; s.desc = key !== 'code' && key !== 'name'; }
        renderPoolStocks();
      });
    });
    function bindStockRowEvents(tab, bodyId, defaultPeriod) {
      var body = $(bodyId);
      if (!body) return;
      body.addEventListener('click', function (e) {
        var tr = e.target.closest('tr');
        if (!tr) return;
        selectStockRow(tab, tr.dataset.code);
      });
      body.addEventListener('dblclick', function (e) {
        var tr = e.target.closest('tr');
        if (!tr) return;
        selectStockRow(tab, tr.dataset.code);
        // 临界点 / 个股比价都带上最近 5 年指标，进来时折叠；
        // 个股比价默认看周线，临界点仍是 1 小时。
        openStockDetail(tr.dataset.code, tr.dataset.name, true, defaultPeriod);
      });
    }
    bindStockRowEvents('pool', 'stkStockBody', '60');
    bindStockRowEvents('compare', 'stkCompareBody', 'w');

    $$('#stkCompareWrap th.is-sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var key = th.dataset.sort;
        var s = state.compare.sort || (state.compare.sort = { col: key, desc: true });
        if (s.col === key) s.desc = !s.desc;
        else { s.col = key; s.desc = key !== 'name' && key !== 'code'; }
        renderCompareRows();
      });
    });

    /* 个股右键：加入自选；个股比价下再带置顶 / 移到底部 */
    $('stkCompareBody').addEventListener('contextmenu', function (e) {
      var tr = e.target.closest('tr');
      if (!tr) return;
      e.preventDefault();
      selectStockRow('compare', tr.dataset.code);
      openCompareMenu(tr.dataset.code, e.clientX, e.clientY, 'compare');
    });
    $('stkStockBody').addEventListener('contextmenu', function (e) {
      var tr = e.target.closest('tr');
      if (!tr) return;
      e.preventDefault();
      selectStockRow('pool', tr.dataset.code);
      openCompareMenu(tr.dataset.code, e.clientX, e.clientY, 'pool');
    });
    $('stkWatchPick').addEventListener('click', function () {
      var code = state.ctxCode;
      if (!code) return;
      var name = state.ctxName || '';
      if (!name) {
        var rows = state.tab === 'pool' ? state.pool.rows : state.compare.rows;
        for (var i = 0; i < rows.length; i++) {
          if (String(rows[i].code) === String(code)) { name = rows[i].name; break; }
        }
      }
      closeCompareMenu();
      addWatch(code, name);
    });
    $('stkComparePin').addEventListener('click', function () {
      var code = state.ctxCode;
      closeCompareMenu();
      if (code) pinStock(code);
    });
    $('stkCompareUnpin').addEventListener('click', function () {
      var code = state.ctxCode;
      closeCompareMenu();
      if (code) unpinStock(code);
    });
    $('stkCompareBottom').addEventListener('click', function () {
      var code = state.ctxCode;
      closeCompareMenu();
      if (code) bottomStock(code);
    });
    $('stkCompareRestore').addEventListener('click', function () {
      var code = state.ctxCode;
      closeCompareMenu();
      if (code) restoreStock(code);
    });
    document.addEventListener('click', function (e) {
      if (!e.target.closest || !e.target.closest('#stkCompareMenu')) closeCompareMenu();
    });
    window.addEventListener('scroll', closeCompareMenu, true);
    window.addEventListener('resize', closeCompareMenu);

    /* 自选：右下角悬浮按钮 + 向左展开的面板 */
    $('stkWatchBtn').addEventListener('click', toggleWatch);
    $('stkWatchClose').addEventListener('click', function () { setWatchOpen(false); });
    $('stkWatchList').addEventListener('click', function (e) {
      var delBoard = e.target.closest('[data-del-board]');
      if (delBoard) {
        e.stopPropagation();
        removeBoardWatch(delBoard.getAttribute('data-del-board'));
        return;
      }
      var del = e.target.closest('[data-del]');
      if (del) {
        e.stopPropagation();
        removeWatch(del.getAttribute('data-del'));
        return;
      }
      var row = e.target.closest('.stk-watch__row');
      if (!row) return;
      if (row.getAttribute('data-board')) {
        openWatchBoard(row.getAttribute('data-code'), row.getAttribute('data-name'));
        return;
      }
      openWatchStock(row.getAttribute('data-code'), row.getAttribute('data-name'));
    });
    $('stkWatchList').addEventListener('keydown', function (e) {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      var row = e.target.closest('.stk-watch__row');
      if (!row) return;
      e.preventDefault();
      if (row.getAttribute('data-board')) {
        openWatchBoard(row.getAttribute('data-code'), row.getAttribute('data-name'));
        return;
      }
      openWatchStock(row.getAttribute('data-code'), row.getAttribute('data-name'));
    });
    // 交易练习页删自选时会回写 stk_watchlist_v1 / stk_board_watch_v1，这边跟着收起来
    window.addEventListener('storage', function (e) {
      if (!e) return;
      if (e.key !== LS.watch && e.key !== LS.boardWatch) return;
      loadWatch();
      loadBoardWatch();
      renderWatch();
    });

    /* 个股走势 / 5 年数据弹窗 */
    var detailDrag = null;
    $('stkDetailClose').addEventListener('click', closeStockDetail);
    $('stkDetailModal').addEventListener('click', function (e) {
      if (e.target === $('stkDetailModal')) closeStockDetail();
    });
    $$('#stkDetailPeriods button').forEach(function (b) {
      b.addEventListener('click', function () { setDetailPeriod(b.dataset.period); });
    });
    $('stkDetailPrev').addEventListener('click', function () { navigateDetail(-1); });
    $('stkDetailNext').addEventListener('click', function () { navigateDetail(1); });
    $('stkDetailFinToggle').addEventListener('click', toggleDetailFin);
    $('stkDetailFinRefresh').addEventListener('click', function () {
      if (state.detail.finExpanded) loadDetailFin(state.detail.code);
    });
    $('stkDetailChart').addEventListener('pointerdown', function (e) {
      var d = state.detail;
      if (!d.bars.length || (e.button != null && e.button !== 0)) return;
      detailDrag = { x: e.clientX, end: d.panEnd || d.bars.length };
      this.classList.add('is-dragging');
      try { this.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    $('stkDetailChart').addEventListener('pointermove', function (e) {
      if (!detailDrag) return;
      var d = state.detail;
      var g = d.geom;
      if (!g || !g.barW) return;
      var maxBars = detailMaxBars(d.period);
      var total = d.bars.length;
      var end = detailDrag.end - Math.round((e.clientX - detailDrag.x) / g.barW);
      d.panEnd = Math.max(Math.min(total, maxBars), Math.min(total, end));
      d.hover = -1;
      drawDetailChart();
      e.preventDefault();
    });
    function endDetailDrag(e) {
      if (!detailDrag) return;
      detailDrag = null;
      $('stkDetailChart').classList.remove('is-dragging');
      try { $('stkDetailChart').releasePointerCapture(e.pointerId); } catch (err) {}
    }
    $('stkDetailChart').addEventListener('pointerup', endDetailDrag);
    $('stkDetailChart').addEventListener('pointercancel', endDetailDrag);
    $('stkDetailChart').addEventListener('mousemove', function (e) {
      if (detailDrag) return;
      var d = state.detail;
      var g = d.geom;
      if (!g) return;
      var rect = this.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var i = Math.floor((x - g.left) / g.barW);
      if (i < 0 || i >= g.view.length) {
        if (d.hover !== -1) { d.hover = -1; drawDetailChart(); }
        return;
      }
      if (d.hover !== i) { d.hover = i; drawDetailChart(); }
    });
    $('stkDetailChart').addEventListener('mouseleave', function () {
      if (state.detail.hover !== -1) {
        state.detail.hover = -1;
        drawDetailChart();
      }
    });
    window.addEventListener('resize', function () {
      if (!$('stkDetailModal').hidden) drawDetailChart();
      if (state.tab === 'sector') {
        state.sector.hoverT = null;
      state.sector.hoverCode = null;
        hideSectorTip();
        drawSectorChart();
      }
    });
    document.addEventListener('keydown', function (e) {
      if (!$('stkDetailModal').hidden) {
        if (e.key === 'Escape') closeStockDetail();
        else if (e.key === 'ArrowLeft') { e.preventDefault(); navigateDetail(-1); }
        else if (e.key === 'ArrowRight') { e.preventDefault(); navigateDetail(1); }
      }
    });

    $('stkApiBtn').addEventListener('click', openKeyModal);
    $('stkKeyClose').addEventListener('click', closeKeyModal);
    $('stkKeyModal').addEventListener('click', function (e) {
      if (e.target === $('stkKeyModal')) closeKeyModal();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeKeyModal();
        setWatchOpen(false);
      }
    });
    $('stkKeyTest').addEventListener('click', testKeyFromModal);
    $('stkKeySave').addEventListener('click', saveKeyFromModal);
    $('stkKeyClear').addEventListener('click', function () {
      $('stkKeyInput').value = '';
      localStorage.removeItem(LS.key);
      state.key = '';
      state.keyValid = null;
      renderApiBtn();
      $('stkKeyResult').textContent = '已清除';
      $('stkKeyResult').className = 'stk-testresult';
    });
    $('stkKeyToggle').addEventListener('click', function () {
      var input = $('stkKeyInput');
      var hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      $('stkKeyToggle').textContent = hidden ? '隐藏' : '显示';
    });
  }

  /* ------------------------------------------------------------------ */
  /* 初始化                                                             */
  /* ------------------------------------------------------------------ */

  async function init() {
    try {
      state.key = String(readLS(LS.key, '') || '').trim();
    } catch (e) {
      state.key = '';
    }
    loadPrefs();
    loadPinned();
    loadSectorPrefs();
    loadWatch();
    loadBoardWatch();
    state.sideCollapsed = !!readLS(LS.sideCollapsed, false);
    syncPeriodLabels();
    syncStockPeriodAvailability();
    if (window.__stkFilterTyped) state.userTyped = true;
    bindEvents();
    setSideCollapsed(state.sideCollapsed, false);
    renderApiBtn();

    await loadCatalog();
    loadDevs(state.boardPeriod);
    window.setInterval(clearStaleDevs, 60 * 1000);
    renderSide();
    renderPoolStocks();
    renderCompareRows();
    renderWatch();

    var validCodes = {};
    state.catalogAll.forEach(function (b) { validCodes[b.code] = 1; });
    var keptSel = state.sector.sel.filter(function (c) { return validCodes[c]; }).slice(0, RS_MAX);
    if (keptSel.length !== state.sector.sel.length) {
      state.sector.sel = keptSel;
      saveSectorSel();
    }
    syncDevHeadLabel();
    renderSectorLegend();
    updateSectorCount();

    if (state.key) checkKey(true);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
