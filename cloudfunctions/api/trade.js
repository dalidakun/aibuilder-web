/**
 * 模拟交易（纯记账，不碰真实资金）。
 *
 * 独立成文件是因为 index.js 已经 5000+ 行，交易这块自成一体：
 * 身份（网页注册/登录 → 会话 token）、账户、持仓、挂单、成交历史。
 *
 * 身份为什么不用 access token：
 *   resolveUid() 故意不认匿名身份（认了全站会串号），网页匿名调用拿不到 uid；
 *   而 CloudBase 自定义登录（ticket → access token）需要浏览器引入 JS SDK，
 *   还要处理 CORS。这里改用「自己的会话表」：登录成功发一个随机 token，
 *   后续请求带着它，服务端查表换回 uid。纯 fetch，零 SDK。
 *
 * 撮合为什么由客户端推动：
 *   云函数没有常驻定时器，限价单的触发只能靠客户端在价格更新时调 tradeSync。
 *   客户端上报的价格不可信，所以下面所有金额都在服务端重算，并对价格做限幅校验。
 *
 * 会计模型（1 倍逐仓，无杠杆）：
 *   开仓：冻结 margin = qty × entry → cash -= margin（模拟盘不收手续费，fee 恒为 0）
 *   平仓：cash += margin + pnl
 *     多头 pnl = (mark − entry) × qty
 *     空头 pnl = (entry − mark) × qty
 *   权益 equity = cash + Σ(margin + 浮动盈亏)，开平仓不改变权益，账自洽。
 *   空头亏损无上界，margin + pnl ≤ 0 即强平（返还 0），账户不会穿仓。
 */
const crypto = require("crypto");
const https = require("https");
const {
  topicTokens: questionTopicTokens,
  stockTokens: questionStockTokens,
} = require("./questions");
const {
  COURSE_SESSION_THRESHOLD,
  COURSE_STARTING_PAID,
  coursePriceForCount,
  courseSessionByKey,
  courseIsPendingStatus,
  courseSessionStats,
} = require("./course-config");

/* 模拟交易，不收手续费：前端 trade.js 的 FEE 也是 0，两边必须一致。 */
const FEE_RATE = 0;
const PNL_MULT = 10; // 单子盈亏放大 10 倍（与 site/assets/js/trade.js 保持一致）
const INITIAL_CASH = 100000; // 初始虚拟资金 10 万 USDT
const MIN_NOTIONAL = 10; // 最小名义价值 10 USDT（对齐币安）
const MAX_QTY = 1000; // 单笔数量上限
const SESSION_TTL = 30 * 24 * 3600 * 1000; // 会话 30 天
const MAX_FILLS = 60; // 成交历史保留条数
const MAX_PRICE_DRIFT = 0.05; // 上报价与上次已知价的最大偏离
const RATE_WINDOW = 10 * 1000;
const RATE_MAX = 30;
let lastNoteUploadSweepAt = 0;
const REVIEW_MAX_HTML = 1000000;

const COLLECTIONS = [
  "tradeAccounts",
  "tradePositions",
  "tradeOrders",
  "tradeFills",
  "tradeSessions",
  "tradeEmails",
  "tradeEmailCodes",
  "tradeDraw",
  "tradeWatch",
  "tradeNotes",
  "tradeNoteUploads",
  "tradeReviews",
  "tradeResetEvents",
  "qaQuestions",
  "tradeProfiles",
  "courseCards",
  "serviceRenewals",
  "userAccounts",
  "admins",
];

function round(n, digits) {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function roundQty(qty) {
  return round(qty, 6);
}

function roundPrice(p) {
  return round(p, 2);
}

function num(v) {
  const n = typeof v === "number" ? v : parseFloat(v);
  return Number.isFinite(n) ? n : NaN;
}

// 简易限流：进程内按 key 记录最近调用时间。冷启动会重置，但配合云函数自身的
// 调用配额已经够用，不额外引入依赖。
const rateBuckets = new Map();

function rateLimited(key, windowMs, maxCalls) {
  const now = Date.now();
  const windowSize = windowMs > 0 ? windowMs : RATE_WINDOW;
  const maxCount = maxCalls > 0 ? maxCalls : RATE_MAX;
  let list = rateBuckets.get(key);
  if (!list) {
    list = [];
    rateBuckets.set(key, list);
  }
  // list[0] 是最新一次，最老的在末尾
  while (list.length && now - list[list.length - 1] > windowSize) list.pop();
  if (rateBuckets.size > 5000) rateBuckets.clear();
  if (list.length >= maxCount) return true;
  list.unshift(now);
  return false;
}

// 集合只在冷启动时探测一次：云函数实例会复用，没必要每次调用都 createCollection。
let collectionsEnsured = false;
let courseAdminCollectionsEnsured = false;

module.exports = function createTrade(deps) {
  const db = deps.db;
  const ok = deps.ok;
  const fail = deps.fail;
  // 云存储（上传笔记图片 / 换临时访问链接 / 删图）。index.js 里传的是同一个 app。
  const app = deps.app;
  const _ = db.command;

  const accounts = () => db.collection("tradeAccounts");
  const positions = () => db.collection("tradePositions");
  const orders = () => db.collection("tradeOrders");
  const fills = () => db.collection("tradeFills");
  const sessions = () => db.collection("tradeSessions");
  const draws = () => db.collection("tradeDraw");

  async function ensureCollections() {
    if (collectionsEnsured) return;
    for (const name of COLLECTIONS) {
      try {
        await db.createCollection(name);
      } catch (e) {
        // 已存在或无权限都继续，真出错会在下面的读写里暴露。
      }
    }
    collectionsEnsured = true;
  }

  // ---------------- 会话 ----------------

  async function createSession(uid) {
    const token = crypto.randomBytes(24).toString("hex");
    await sessions().add({
      _id: token,
      uid,
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL,
    });
    return token;
  }

  async function resolveSession(token) {
    if (!token || typeof token !== "string" || token.length < 20) return null;
    const { data } = await sessions().doc(token).get();
    const s = data && data[0];
    if (!s) return null;
    if (s.expiresAt < Date.now()) {
      try {
        await sessions().doc(token).remove();
      } catch (e) {}
      return null;
    }
    return s;
  }

  // ---------------- 交易笔记（网页端私有） ----------------
  //
  // 一张笔记一个文档，和 App 的 userNotes 分开存：App 同步 userNotes 时用 set()
  // 整篇覆盖，网页笔记如果混进去，图片字段会被 App 回传冲掉。
  // 图片只存云存储 fileID，列表/详情用时再换临时链接（bucket 不开公共读）。

  const NOTE_MAX_TITLE = 100;
  // 正文存富文本 HTML：比纯文字长，但仍限一个上限，防止单篇塞爆文档。
  const NOTE_MAX_CONTENT = 100000;
  const NOTE_QUOTA_BYTES = 300 * 1024 * 1024;
  const NOTE_IMAGE_MAX_BYTES = 1.5 * 1024 * 1024;
  const NOTE_PAGE_SIZE = 50;
  const NOTE_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000; // 未保存上传保留 24 小时后清理
  const NOTE_UPLOAD_SWEEP_INTERVAL_MS = 60 * 1000;
  const NOTE_UPLOAD_LIMIT_MIN = 60; // 每账号每 60 秒最多上传张数（原 30 张 / 10 秒）
  const NOTE_UPLOAD_LIMIT_HOUR = 300; // 每账号每小时最多上传张数
  const NOTE_SAVE_LIMIT_MIN = 30; // 每账号每 60 秒最多保存次数（原 30 次 / 10 秒）
  const NOTE_SAVE_LIMIT_HOUR = 300; // 每账号每小时最多保存次数

  const tradeNoteColl = () => db.collection("tradeNotes");
  const tradeNoteUploadColl = () => db.collection("tradeNoteUploads");
  const tradeQaColl = () => db.collection("qaQuestions");
  const courseCardColl = () => db.collection("courseCards");

  function noteImagePrefix(uid) {
    return "/tradeNotes/" + uid + "/";
  }

  /** 从字节头识别图片类型：只收 jpeg / png / webp，其余一律拒绝。 */
  function noteImageExt(buf) {
    if (!buf || buf.length < 12) return "";
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
    if (
      buf.toString("ascii", 0, 4) === "RIFF" &&
      buf.toString("ascii", 8, 12) === "WEBP"
    ) {
      return "webp";
    }
    return "";
  }

  /** 只接受当前用户目录下的 fileID；同一文件只留一次，数量不设上限。 */
  function noteNormalizeImages(uid, arr) {
    if (!Array.isArray(arr)) return [];
    const prefix = noteImagePrefix(uid);
    const seen = new Set();
    const out = [];
    for (let i = 0; i < arr.length; i += 1) {
      const raw = arr[i] || {};
      const fileId = String(raw.fileId || "").trim();
      if (!fileId || fileId.length > 512 || fileId.indexOf(prefix) < 0) continue;
      // fileID 必须是我们自己上传的 cloud:// 路径，且不能带 .. 跳出用户目录。
      if (fileId.indexOf("cloud://") !== 0 || fileId.indexOf("..") >= 0) continue;
      if (seen.has(fileId)) continue;
      seen.add(fileId);
      const size = Math.max(
        0,
        Math.min(NOTE_IMAGE_MAX_BYTES, Math.round(Number(raw.size) || 0))
      );
      out.push({ fileId, size });
    }
    return out;
  }

  function noteImageIdOk(uid, fileId) {
    return (
      typeof fileId === "string" &&
      fileId.indexOf("cloud://") === 0 &&
      fileId.indexOf(noteImagePrefix(uid)) > 0 &&
      fileId.indexOf("..") < 0 &&
      fileId.length <= 512
    );
  }

  /** 从正文 HTML 里按出现顺序取所有 <img data-file-id="...">。 */
  function noteExtractImageIds(html) {
    const ids = [];
    const seen = new Set();
    String(html || "").replace(
      /<img\b[^>]*\bdata-file-id\s*=\s*"([^"]+)"[^>]*>/gi,
      (m, id) => {
        const v = String(id || "").trim();
        if (v && !seen.has(v)) {
          seen.add(v);
          ids.push(v);
        }
        return m;
      }
    );
    return ids;
  }

  function noteEscapeAttr(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  /** 只放行编辑器和工具栏用得到的几个样式，别的（position/expression 等）全丢。 */
  function noteSafeStyle(style) {
    const out = [];
    String(style || "")
      .split(";")
      .forEach((part) => {
        const i = part.indexOf(":");
        if (i < 0) return;
        const prop = part.slice(0, i).trim().toLowerCase();
        const val = part.slice(i + 1).trim();
        if (!val) return;
        if (prop === "color" || prop === "background-color") {
          if (
            /^#[0-9a-f]{3,8}$/i.test(val) ||
            /^rgba?\([\d\s.,%]+\)$/i.test(val) ||
            /^[a-z]{3,20}$/i.test(val)
          ) {
            out.push(prop + ":" + val);
          }
        } else if (prop === "font-size") {
          if (/^\d{1,2}px$/.test(val)) out.push("font-size:" + val);
        } else if (prop === "text-align") {
          if (/^(left|center|right|justify)$/i.test(val)) {
            out.push("text-align:" + val.toLowerCase());
          }
        } else if (prop === "line-height") {
          if (/^\d(\.\d+)?$/.test(val)) out.push("line-height:" + val);
        }
      });
    return out.join(";");
  }

  /** 富文本转纯文字，给列表预览/空笔记判断用。 */
  function noteHtmlToText(html) {
    return String(html == null ? "" : html)
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/(p|div|li|h1|h2|h3|blockquote)>/gi, " ")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * 笔记正文的 HTML 白名单清洗。
   *
   * contenteditable + execCommand 产出的标签有限，但粘贴/改 DOM 仍可能塞进
   * script/iframe/onerror。这里只留下段落、换行、列表、引用和几种内联样式；
   * a 只放行 http(s)，事件属性和 javascript: 一律不输出。
   */
  function sanitizeNoteHtml(input, uid) {
    let html = String(input == null ? "" : input).slice(0, NOTE_MAX_CONTENT * 2);
    html = html.replace(/<!--[\s\S]*?-->/g, "");
    html = html.replace(
      /<\s*(script|style|iframe|object|embed|link|meta|svg|math|form|input|button|textarea|select)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      ""
    );
    html = html.replace(
      /<\s*(script|style|iframe|object|embed|link|meta|svg|math|form|input|button|textarea|select)[^>]*\/?>/gi,
      ""
    );

    const allowed = {
      p: 1, br: 1, div: 1, span: 1, b: 1, strong: 1, i: 1, em: 1, u: 1,
      s: 1, strike: 1, ul: 1, ol: 1, li: 1, blockquote: 1, h1: 1, h2: 1,
      h3: 1, a: 1, img: 1,
    };

    html = html.replace(
      /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g,
      (m, close, tag, attrs) => {
        const t = String(tag || "").toLowerCase();
        if (!allowed[t]) return "";
        if (t === "img") {
          if (close) return "";
          const dm = /data-file-id\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
          const id = dm ? String(dm[1] || dm[2] || "").trim() : "";
          if (!noteImageIdOk(uid, id)) return "";
          return '<img data-file-id="' + noteEscapeAttr(id) + '" alt="">';
        }
        if (close) return "</" + t + ">";
        let extra = "";
        if (t === "a") {
          const hm = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
          const href = hm ? String(hm[1] || hm[2] || hm[3] || "").trim() : "";
          if (/^https?:\/\//i.test(href)) {
            extra +=
              ' href="' +
              noteEscapeAttr(href) +
              '" target="_blank" rel="noopener noreferrer"';
          }
        }
        if (
          t === "span" ||
          t === "p" ||
          t === "div" ||
          t === "li" ||
          t === "h1" ||
          t === "h2" ||
          t === "h3" ||
          t === "blockquote"
        ) {
          const sm = /style\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
          const style = sm ? noteSafeStyle(sm[1] || sm[2] || "") : "";
          if (style) extra += ' style="' + noteEscapeAttr(style) + '"';
        }
        return "<" + t + extra + ">";
      }
    );
    return html.slice(0, NOTE_MAX_CONTENT);
  }

  /**
   * 交易复盘正文的 HTML 白名单清洗。
   * 复盘正文由 contenteditable 产生，只留文字格式和内嵌截图（data:image / jpeg png webp）。
   * 去掉脚本、事件属性、外链图片和未知标签；避免把浏览器里的任意 HTML 原样存库再渲染。
   */
  function sanitizeReviewHtml(input) {
    let html = String(input == null ? "" : input).slice(0, REVIEW_MAX_HTML * 2 + 1);
    html = html.replace(/<!--[\s\S]*?-->/g, "");
    html = html.replace(
      /<\s*(script|style|iframe|object|embed|link|meta|svg|math|form|input|button|textarea|select)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
      ""
    );
    html = html.replace(
      /<\s*(script|style|iframe|object|embed|link|meta|svg|math|form|input|button|textarea|select)[^>]*\/?>/gi,
      ""
    );
    const allowed = {
      p: 1, br: 1, div: 1, span: 1, b: 1, strong: 1, i: 1, em: 1, u: 1,
      s: 1, strike: 1, ul: 1, ol: 1, li: 1, blockquote: 1, h1: 1, h2: 1,
      h3: 1, a: 1, img: 1,
    };
    html = html.replace(
      /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g,
      (m, close, tag, attrs) => {
        const t = String(tag || "").toLowerCase();
        if (!allowed[t]) return "";
        if (t === "img") {
          if (close) return "";
          const sm = /src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
          const src = sm ? String(sm[1] || sm[2] || sm[3] || "").trim() : "";
          if (
            src.length > 300000 ||
            !/^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(src)
          ) {
            return "";
          }
          return '<img src="' + noteEscapeAttr(src) + '" alt="">';
        }
        if (close) return "</" + t + ">";
        let extra = "";
        if (t === "a") {
          const hm = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
          const href = hm ? String(hm[1] || hm[2] || hm[3] || "").trim() : "";
          if (/^https?:\/\//i.test(href)) {
            extra +=
              ' href="' +
              noteEscapeAttr(href) +
              '" target="_blank" rel="noopener noreferrer"';
          }
        }
        if (
          t === "span" ||
          t === "p" ||
          t === "div" ||
          t === "li" ||
          t === "h1" ||
          t === "h2" ||
          t === "h3" ||
          t === "blockquote"
        ) {
          const sm = /style\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
          const style = sm ? noteSafeStyle(sm[1] || sm[2] || "") : "";
          if (style) extra += ' style="' + noteEscapeAttr(style) + '"';
        }
        return "<" + t + extra + ">";
      }
    );
    return html.slice(0, REVIEW_MAX_HTML);
  }

  /**
   * 当前用量：笔记条数（不设上限）+ 图片总字节。
   *
   * 条数用 count() 拿真实总数，不受分页影响；字节用聚合对每篇的 imageBytes
   * 求和，笔记再多也是一次查询。聚合不可用时退回逐页扫描（最多 5 万条），
   * 老数据没有 imageBytes 的就按 images[].size 现算。
   */
  async function noteSavedUsage(uid) {
    let count = 0;
    try {
      const res = await tradeNoteColl()
        .where({ ownerUserId: uid, deletedAt: 0 })
        .count();
      count = Number(res && res.total) || 0;
    } catch (e) {
      console.error("[trade] noteUsage count error:", e && e.message ? e.message : e);
    }

    try {
      const $ = db.command.aggregate;
      const res = await tradeNoteColl()
        .aggregate()
        .match({ ownerUserId: uid })
        .group({
          _id: null,
          bytes: $.sum("$imageBytes"),
          images: $.sum("$imageCount"),
        })
        .end();
      const list = res && (res.list || res.data);
      if (Array.isArray(list)) {
        const row = list[0] || {};
        return {
          count,
          bytes: Math.max(0, Number(row.bytes) || 0),
          images: Math.max(0, Number(row.images) || 0),
        };
      }
    } catch (e) {
      console.error(
        "[trade] noteUsage aggregate error:",
        e && e.message ? e.message : e
      );
    }

    let bytes = 0;
    let images = 0;
    let skip = 0;
    for (let page = 0; page < 100; page += 1) {
      let rows = [];
      try {
        const { data } = await tradeNoteColl()
          .where({ ownerUserId: uid })
          .field({ images: true, imageBytes: true, imageCount: true })
          .skip(skip)
          .limit(500)
          .get();
        rows = data || [];
      } catch (e) {
        break;
      }
      for (const row of rows) {
        const stored = Number(row.imageBytes);
        if (Number.isFinite(stored)) {
          bytes += Math.max(0, stored);
        } else {
          for (const im of row.images || []) {
            bytes += Math.max(0, Number(im && im.size) || 0);
          }
        }
        images +=
          Number(row.imageCount) ||
          (Array.isArray(row.images) ? row.images.length : 0);
      }
      if (rows.length < 500) break;
      skip += 500;
    }
    return { count, bytes, images };
  }

  /**
   * 已上传但还没被任何保存笔记引用的图片用量。
   * 上传成功就记一条 tradeNoteUploads，所以未保存图片马上计入配额；
   * 保存笔记时引用到的上传记录会被删除，之后由笔记自身的 imageBytes 计入。
   */
  async function notePendingUsage(uid) {
    let bytes = 0;
    let images = 0;
    try {
      const res = await tradeNoteUploadColl()
        .where({ ownerUserId: uid })
        .count();
      images = Number(res && res.total) || 0;
    } catch (e) {
      console.error("[trade] notePendingUsage count error:", e && e.message ? e.message : e);
    }
    try {
      const $ = db.command.aggregate;
      const res = await tradeNoteUploadColl()
        .aggregate()
        .match({ ownerUserId: uid })
        .group({ _id: null, bytes: $.sum("$size") })
        .end();
      const list = res && (res.list || res.data);
      if (Array.isArray(list)) {
        const row = list[0] || {};
        return { bytes: Math.max(0, Number(row.bytes) || 0), images };
      }
    } catch (e) {
      console.error(
        "[trade] notePendingUsage aggregate error:",
        e && e.message ? e.message : e
      );
    }
    let skip = 0;
    for (let page = 0; page < 20; page += 1) {
      let rows = [];
      try {
        const { data } = await tradeNoteUploadColl()
          .where({ ownerUserId: uid })
          .field({ size: true })
          .skip(skip)
          .limit(500)
          .get();
        rows = data || [];
      } catch (e) {
        break;
      }
      for (const row of rows) bytes += Math.max(0, Number(row && row.size) || 0);
      if (rows.length < 500) break;
      skip += 500;
    }
    return { bytes, images };
  }

  /** 配额用量 = 已保存笔记图片（含回收站） + 已上传未保存的图片。 */
  async function noteUsage(uid) {
    const saved = await noteSavedUsage(uid);
    const pending = await notePendingUsage(uid);
    return {
      count: saved.count,
      bytes: saved.bytes + pending.bytes,
      images: saved.images + pending.images,
    };
  }

  /**
   * 笔记分享到缠学社区时保存的展示快照。社区列表只展示标题 + 摘要，
   * 点击「打开笔记」仍进入公开分享页读取最新正文；标签索引覆盖整篇笔记，
   * 所以笔记里出现但摘要没截到的 $股票 / #话题 也能筛到它。
   */
  function noteCommunitySnapshot(n, shareId, now) {
    const title = String(n.title || "").trim();
    const plain = noteHtmlToText(n.content || "");
    const rawPreview =
      String(n.preview || "").replace(/\s+/g, " ").trim() || plain;
    const excerpt = rawPreview.slice(0, 160);
    const tagText = (title ? title + "\n" : "") + plain;
    const topics = [];
    const stocks = [];
    const seenTopic = {};
    const seenStock = {};
    for (const t of questionTopicTokens(tagText)) {
      if (!t || seenTopic[t]) continue;
      seenTopic[t] = 1;
      topics.push(t);
    }
    for (const s of questionStockTokens(tagText)) {
      if (!s || seenStock[s]) continue;
      seenStock[s] = 1;
      stocks.push(s);
    }
    const content = [title || "无标题笔记", excerpt]
      .filter(Boolean)
      .join("\n")
      .slice(0, 1200);
    const images = Array.isArray(n.images) ? n.images : [];
    return {
      sourceType: "tradeNote",
      noteId: String(n._id || ""),
      noteShareId: String(shareId || ""),
      noteTitle: title || "无标题笔记",
      noteExcerpt: excerpt,
      noteImageCount:
        Number(n.imageCount) || (Array.isArray(images) ? images.length : 0),
      noteUpdatedAt: Number(n.updatedAt) || now,
      content,
      blocks: content ? [{ type: "text", text: content }] : [],
      images: [],
      noteTopics: topics,
      noteStocks: stocks,
    };
  }

  /** 笔记分享之后再编辑：同步社区卡片摘要和标签索引，不重置回复 / 浏览 / 点赞。 */
  async function syncCommunityNote(note, shareId) {
    const qid = String(note && note.communityPostId || "");
    if (!qid) return;
    try {
      const { data } = await tradeQaColl().doc(qid).get();
      if (!data || !data[0]) return;
      const now = Date.now();
      await tradeQaColl()
        .doc(qid)
        .update(
          Object.assign(noteCommunitySnapshot(note, shareId, now), {
            updatedAt: now,
          })
        );
    } catch (e) {
      console.error(
        "[trade] syncCommunityNote error:",
        e && e.message ? e.message : e
      );
    }
  }

  /** fileID 批量换临时链接（约 2 小时有效），顺序和入参一一对应。 */
  async function noteTempUrls(fileIds) {
    if (!fileIds.length) return [];
    if (!app) return fileIds.map(() => "");
    const map = {};
    for (let i = 0; i < fileIds.length; i += 50) {
      try {
        const res = await app.getTempFileURL({
          fileList: fileIds.slice(i, i + 50),
        });
        for (const f of (res && res.fileList) || []) {
          if (f && f.fileID && f.tempFileURL) map[f.fileID] = f.tempFileURL;
        }
      } catch (e) {
        console.error(
          "[trade] getTempFileURL error:",
          e && e.message ? e.message : e
        );
      }
    }
    return fileIds.map((id) => map[id] || "");
  }

  /** 把正文里 <img data-file-id> 换成带 2 小时临时链接的 img；顺序不变。 */
  async function noteResolveImages(html, uid) {
    const src = String(html == null ? "" : html);
    const ids = noteExtractImageIds(src).filter((id) => noteImageIdOk(uid, id));
    if (!ids.length) return src;
    const urls = await noteTempUrls(ids);
    const map = {};
    ids.forEach((id, i) => {
      map[id] = urls[i] || "";
    });
    return src.replace(/<img\b[^>]*>/gi, (tag) => {
      const dm = /data-file-id\s*=\s*"([^"]+)"/i.exec(tag);
      if (!dm) return "";
      const id = dm[1];
      if (!noteImageIdOk(uid, id)) return "";
      const url = map[id] || "";
      return (
        '<img data-file-id="' +
        noteEscapeAttr(id) +
        '"' +
        (url ? ' src="' + noteEscapeAttr(url) + '"' : "") +
        ' alt="">'
      );
    });
  }

  /** 尽力删云存储文件，失败只打日志，不影响笔记本身的增删。 */
  async function noteDeleteFiles(fileIds) {
    const list = (fileIds || []).filter(Boolean);
    if (!list.length) return true;
    if (!app) return false;
    let allOk = true;
    for (let i = 0; i < list.length; i += 50) {
      try {
        await app.deleteFile({ fileList: list.slice(i, i + 50) });
      } catch (e) {
        allOk = false;
        console.error("[trade] deleteFile error:", e && e.message ? e.message : e);
      }
    }
    return allOk;
  }

  /** 保存笔记时，把这次真正引用到的上传记录从 pending 账本里移除。 */
  async function settleNoteUploads(uid, fileIds) {
    const ids = Array.from(
      new Set((fileIds || []).map((x) => String(x || "")).filter(Boolean))
    );
    for (const fileId of ids) {
      try {
        const { data } = await tradeNoteUploadColl()
          .where({ ownerUserId: uid, fileId })
          .limit(20)
          .get();
        for (const row of data || []) {
          try {
            await tradeNoteUploadColl().doc(row._id).remove();
          } catch (e) {}
        }
      } catch (e) {
        console.error("[trade] settleNoteUploads error:", e && e.message ? e.message : e);
      }
    }
  }

  /** 当前用户已经保存的笔记所引用的 fileID 集合；扫描失败时返回 null（不能安全清理）。 */
  async function noteReferencedFileSet(uid) {
    const found = new Set();
    let skip = 0;
    for (let page = 0; page < 100; page += 1) {
      let rows = [];
      try {
        const { data } = await tradeNoteColl()
          .where({ ownerUserId: uid })
          .field({ images: true })
          .skip(skip)
          .limit(500)
          .get();
        rows = data || [];
      } catch (e) {
        return null;
      }
      for (const note of rows) {
        for (const im of Array.isArray(note.images) ? note.images : []) {
          const fileId = String((im && im.fileId) || "");
          if (fileId) found.add(fileId);
        }
      }
      if (rows.length < 500) return found;
      skip += 500;
    }
    return null;
  }

  /**
   * 清理某个账号超过 24 小时还未保存的上传。
   * 删除前先确认图片没有被任何已保存/回收站笔记引用；万一上传记录还在但笔记已经引用，
   * 只移除多余的 pending 记录，不删文件。
   */
  async function cleanupUserNoteUploads(uid) {
    const cutoff = Date.now() - NOTE_UPLOAD_TTL_MS;
    const rows = [];
    let skip = 0;
    for (let page = 0; page < 20; page += 1) {
      let data = [];
      try {
        const res = await tradeNoteUploadColl()
          .where({ ownerUserId: uid })
          .skip(skip)
          .limit(500)
          .get();
        data = res.data || [];
      } catch (e) {
        return 0;
      }
      rows.push(...data);
      if (data.length < 500) break;
      skip += 500;
    }
    const stale = rows.filter(
      (row) => Number(row && row.createdAt) > 0 && Number(row.createdAt) <= cutoff
    );
    if (!stale.length) return 0;
    const referenced = await noteReferencedFileSet(uid);
    if (!referenced) return 0;
    const attached = stale.filter((row) => referenced.has(String(row.fileId || "")));
    const orphans = stale.filter((row) => !referenced.has(String(row.fileId || "")));
    for (const row of attached) {
      try {
        await tradeNoteUploadColl().doc(row._id).remove();
      } catch (e) {}
    }
    if (!orphans.length) return attached.length;
    const deleted = await noteDeleteFiles(orphans.map((row) => row.fileId));
    if (!deleted) return attached.length;
    for (const row of orphans) {
      try {
        await tradeNoteUploadColl().doc(row._id).remove();
      } catch (e) {}
    }
    return attached.length + orphans.length;
  }

  /** 所有笔记请求共享的惰性清扫：每分钟最多一次，清理其他账号遗留的过期上传。 */
  async function sweepStaleNoteUploads() {
    const now = Date.now();
    if (now - lastNoteUploadSweepAt < NOTE_UPLOAD_SWEEP_INTERVAL_MS) return;
    lastNoteUploadSweepAt = now;
    let rows = [];
    try {
      const { data } = await tradeNoteUploadColl()
        .where({ createdAt: _.lt(now - NOTE_UPLOAD_TTL_MS) })
        .limit(100)
        .get();
      rows = data || [];
    } catch (e) {
      return;
    }
    const owners = Array.from(
      new Set(rows.map((row) => row && row.ownerUserId).filter(Boolean))
    );
    for (const uid of owners) await cleanupUserNoteUploads(uid);
  }

  // ---------------- 账户 ----------------

  async function getOrCreateAccount(uid) {
    const { data } = await accounts().doc(uid).get();
    if (data && data[0]) {
      const acc = data[0];
      const patch = {};
      // 老账户迁移：本金默认 10 万；累计单数用已有成交补上，之后只增不减
      if (!Number.isFinite(acc.baseCash) || acc.baseCash <= 0) patch.baseCash = INITIAL_CASH;
      if (!Number.isFinite(acc.totalTrades)) {
        let n = 0;
        try {
          const old = await fills().where({ uid }).get();
          n = (old.data || []).filter((f) => f.type === "close" || f.type === "liquidated").length;
        } catch (e) {}
        patch.totalTrades = n;
      }
      if (Object.keys(patch).length) {
        Object.assign(acc, patch);
        try {
          await accounts().doc(uid).update({ ...patch, updatedAt: Date.now() });
        } catch (e) {}
      }
      return acc;
    }
    // 约定：账户文档的 _id 就是 uid，读写都走 doc(uid)，避免 where 查询。
    const fresh = {
      uid,
      cash: INITIAL_CASH,
      baseCash: INITIAL_CASH,
      totalTrades: 0,
      lastPrice: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await accounts().doc(uid).set(fresh);
    return fresh;
  }

  async function snapshot(uid) {
    const [acc, pos, ord, fil] = await Promise.all([
      getOrCreateAccount(uid),
      positions().where({ uid }).limit(50).get(),
      orders().where({ uid }).limit(50).get(),
      fills().where({ uid }).orderBy("at", "desc").limit(MAX_FILLS).get(),
    ]);
    return {
      cash: round(acc.cash, 2),
      baseCash: round(acc.baseCash || INITIAL_CASH, 2),
      totalTrades: Number.isFinite(acc.totalTrades) ? acc.totalTrades : 0,
      lastPrice: acc.lastPrice || 0,
      positions: (pos.data || []).map((p) => ({
        id: p._id,
        side: p.side,
        qty: p.qty,
        entry: p.entry,
        margin: p.margin,
        openFee: p.openFee,
        openedAt: p.createdAt,
      })),
      orders: (ord.data || []).map((o) => ({
        id: o._id,
        side: o.side,
        price: o.price,
        qty: o.qty,
        createdAt: o.createdAt,
      })),
      history: (fil.data || []).map((f) => ({
        id: f._id,
        type: f.type,
        side: f.side,
        qty: f.qty,
        price: f.price,
        fee: f.fee,
        pnl: f.pnl || 0,
        posId: f.posId || "",
        at: f.at,
      })),
    };
  }

  /**
   * 校验客户端上报的价格：必须是正数、在合理区间内，且与该账户上一次
   * 看到的价格偏离不超过 5%（第一次调用没有上次价格，只做区间校验）。
   * 距上次上报超过 30 秒就放宽——长时间没调用（切后台、断网）之后，
   * 市场本来就可能跳空，这时再卡 5% 会把正常操作挡在外面。
   * 返回 null 表示可用，否则返回错误码。
   */
  async function checkPrice(uid, price) {
    if (!Number.isFinite(price) || price <= 0) return "bad_price";
    if (price < 1000 || price > 10000000) return "bad_price";
    const { data } = await accounts().doc(uid).get();
    const acc = data && data[0];
    const last = acc && acc.lastPrice;
    const at = (acc && acc.lastPriceAt) || 0;
    const stale = Date.now() - at > 30000;
    if (last > 0 && !stale && Math.abs(price - last) / last > MAX_PRICE_DRIFT) {
      return "price_deviation";
    }
    try {
      await accounts().doc(uid).update({ lastPrice: price, lastPriceAt: Date.now(), updatedAt: Date.now() });
    } catch (e) {}
    return null;
  }

  async function touchAccount(uid, patch) {
    try {
      await accounts().doc(uid).update({ ...patch, updatedAt: Date.now() });
    } catch (e) {}
  }

  async function addFill(uid, entry) {
    const doc = { uid, at: Date.now(), fee: round(entry.fee, 6), pnl: round(entry.pnl || 0, 6) };
    const { id } = await fills().add({
      ...doc,
      type: entry.type,
      side: entry.side,
      qty: entry.qty,
      price: entry.price,
      posId: entry.posId || "",
    });
    // 只保留最近 MAX_FILLS 条，超出的老记录直接删
    const { data } = await fills().where({ uid }).orderBy("at", "desc").limit(MAX_FILLS + 20).get();
    const all = data || [];
    for (let i = MAX_FILLS; i < all.length; i++) {
      try {
        await fills().doc(all[i]._id).remove();
      } catch (e) {}
    }
    return id;
  }

  /**
   * 开仓：kind='market' 直接用 price 成交；kind='limit' 挂单等 tradeSync 触发。
   */
  /**
   * 同方向还没平仓的持仓合并成一单：数量、保证金、手续费相加，
   * 开仓价按「总成本 / 总数量」算加权均价。返回持仓 id。
   */
  async function addOrMergePosition(uid, side, qty, price, margin, fee) {
    const { data } = await positions().where({ uid, side }).limit(1).get();
    const existing = data && data[0];
    if (existing) {
      const total = roundQty(existing.qty + qty);
      const entry = total > 0
        ? round((existing.entry * existing.qty + price * qty) / total, 8)
        : price;
      await positions().doc(existing._id).update({
        qty: total,
        entry,
        margin: round((existing.margin || 0) + margin, 6),
        openFee: round((existing.openFee || 0) + fee, 6),
      });
      return existing._id;
    }
    const { id } = await positions().add({
      uid,
      side,
      qty,
      entry: price,
      margin,
      openFee: fee,
      createdAt: Date.now(),
    });
    return id;
  }

  /**
   * 老数据迁移：同一方向曾经存成多笔的，合并成一笔。
   * 每个云函数实例对每个用户只跑一次，开销可忽略。
   */
  const consolidatedUsers = new Set();
  async function consolidatePositions(uid) {
    if (consolidatedUsers.has(uid)) return;
    consolidatedUsers.add(uid);
    const { data } = await positions().where({ uid }).limit(50).get();
    const groups = {};
    for (const p of data || []) {
      if (p.side !== "long" && p.side !== "short") continue;
      if (!groups[p.side]) groups[p.side] = [];
      groups[p.side].push(p);
    }
    for (const side of Object.keys(groups)) {
      const list = groups[side].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      if (list.length < 2) continue;
      const keep = list[0];
      let qty = 0;
      let cost = 0;
      let margin = 0;
      let fee = 0;
      for (const p of list) {
        const q = +p.qty || 0;
        qty += q;
        cost += (+p.entry || 0) * q;
        margin += +p.margin || 0;
        fee += +p.openFee || 0;
      }
      qty = roundQty(qty);
      await positions().doc(keep._id).update({
        qty,
        entry: qty > 0 ? round(cost / qty, 8) : keep.entry,
        margin: round(margin, 6),
        openFee: round(fee, 6),
      });
      for (let i = 1; i < list.length; i++) {
        try {
          await positions().doc(list[i]._id).remove();
        } catch (e) {}
      }
    }
  }

  async function openPosition(uid, params, marketPrice) {
    const side = params.side === "short" ? "short" : "long";
    let qty = roundQty(num(params.qty));
    if (!Number.isFinite(qty) || qty <= 0 || qty > MAX_QTY) return fail("bad_qty");

    if (params.kind === "limit") {
      const price = roundPrice(num(params.price));
      if (!Number.isFinite(price) || price <= 0) return fail("bad_price");
      if (price * qty < MIN_NOTIONAL) return fail("min_notional");
      if (rateLimited("order:" + uid)) return fail("rate_limited");
      const { id } = await orders().add({ uid, side, price, qty, createdAt: Date.now() });
      return ok({ account: await snapshot(uid), pendingOrder: { id, side, price, qty } });
    }

    const price = roundPrice(num(params.price));
    if (!Number.isFinite(price) || price <= 0) return fail("bad_price");
    if (price * qty < MIN_NOTIONAL) return fail("min_notional");
    if (rateLimited("order:" + uid)) return fail("rate_limited");

    const acc = await getOrCreateAccount(uid);
    let fee = price * qty * FEE_RATE;
    let margin = price * qty;
    // 100% 时价格可能跳了一点：差额在 0.5% 内按可用余额截一下，直接成交
    if (acc.cash < margin + fee) {
      const affordable = Math.floor((acc.cash / (price * (1 + FEE_RATE))) * 1e6) / 1e6;
      if (affordable > 0 && qty <= affordable * 1.005 + 1e-6) {
        qty = affordable;
        fee = price * qty * FEE_RATE;
        margin = price * qty;
      }
    }
    if (price * qty < MIN_NOTIONAL) return fail("min_notional");
    if (acc.cash < margin + fee) return fail("insufficient_balance");

    await accounts().doc(uid).update({
      cash: round(acc.cash - margin - fee, 6),
      updatedAt: Date.now(),
    });
    const posId = await addOrMergePosition(uid, side, qty, price, margin, fee);
    await addFill(uid, { type: "open", side, qty, price, fee, pnl: 0, posId });
    return ok({ account: await snapshot(uid) });
  }

  /**
   * 平仓 / 强平。price 为 mark，liquidated=true 时不再扣手续费、返还 0。
   */
  async function closePosition(uid, pos, price, liquidated, pct) {
    const frac = pct == null || !(pct > 0) ? 1 : Math.min(1, pct);
    const qtyPart = roundQty(pos.qty * frac);
    if (!(qtyPart > 0)) return 0;
    const diff = pos.side === "short" ? pos.entry - price : price - pos.entry;
    const pnl = diff * qtyPart * PNL_MULT;
    const fee = liquidated ? 0 : price * qtyPart * FEE_RATE;
    const marginPart = pos.margin * frac;
    let proceeds = marginPart + pnl - fee;
    if (proceeds < 0) proceeds = 0; // 不穿仓
    const acc = await getOrCreateAccount(uid);

    if (frac >= 1 - 1e-9) {
      await positions().doc(pos._id).remove();
    } else {
      await positions().doc(pos._id).update({
        qty: roundQty(pos.qty - qtyPart),
        margin: round(pos.margin - marginPart, 6),
        openFee: round((pos.openFee || 0) * (1 - frac), 6),
      });
    }
    await accounts().doc(uid).update({
      cash: round(acc.cash + proceeds, 6),
      totalTrades: (Number.isFinite(acc.totalTrades) ? acc.totalTrades : 0) + 1,
      updatedAt: Date.now(),
    });
    await addFill(uid, {
      type: liquidated ? "liquidated" : "close",
      side: pos.side,
      qty: qtyPart,
      price,
      fee,
      pnl,
      posId: pos._id,
    });
    return proceeds;
  }

  /** 用当前价撮合该用户的挂单 + 检查是否触发强平。返回是否有变化。 */
  async function matchOrders(uid, price) {
    const [ordRes, posRes] = await Promise.all([
      orders().where({ uid }).limit(50).get(),
      positions().where({ uid }).limit(50).get(),
    ]);
    let changed = false;

    for (const o of ordRes.data || []) {
      const hit = o.side === "long" ? price <= o.price : price >= o.price;
      if (!hit) continue;
      // 成交价用市价（对挂单方更优），不要用挂单价假装成交。
      const fillPrice = roundPrice(price);
      const qty = o.qty;
      const fee = fillPrice * qty * FEE_RATE;
      const margin = fillPrice * qty;
      const acc = await getOrCreateAccount(uid);
      if (acc.cash < margin + fee) {
        // 资金不足：撤单而不是硬成交
        await orders().doc(o._id).remove();
        changed = true;
        continue;
      }
      await orders().doc(o._id).remove();
      await accounts().doc(uid).update({ cash: round(acc.cash - margin - fee, 6), updatedAt: Date.now() });
      const posId = await addOrMergePosition(uid, o.side, qty, fillPrice, margin, fee);
      await addFill(uid, { type: "open", side: o.side, qty, price: fillPrice, fee, pnl: 0, posId });
      changed = true;
    }

    const posNow = await positions().where({ uid }).limit(50).get();
    for (const p of posNow.data || []) {
      const pdiff = p.side === "short" ? p.entry - price : price - p.entry;
      const pnl = pdiff * p.qty * PNL_MULT;
      if (p.margin + pnl > 0) continue;
      await closePosition(uid, p, price, true);
      changed = true;
    }
    return changed;
  }

  // ---------------- 认证（账号 + 密码） ----------------

  async function findAccount(usernameKey) {
    const { data } = await db
      .collection("userAccounts")
      .where({ usernameKey })
      .limit(1)
      .get();
    return data && data[0] ? data[0] : null;
  }

  async function findAccountByUid(uid) {
    if (!uid) return null;
    try {
      const { data } = await db
        .collection("userAccounts")
        .where({ uid })
        .limit(1)
        .get();
      return data && data[0] ? data[0] : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 邮箱 → 账号（与 App 云函数共用同一份归属）：
   *  1. tradeEmails 映射（网页邮箱注册/绑定写的）
   *  2. userAccounts.emailKey（App 注册写的）
   *  3. userAccounts.email（更早的网页账号只写了 email）
   */
  async function findAccountByEmail(address) {
    const email = normalizeEmail(address);
    if (!email) return null;
    try {
      const { data } = await emails().doc(email.address).get();
      const owner = data && data[0];
      if (owner && owner.uid) {
        const acc = await findAccountByUid(owner.uid);
        if (acc) return acc;
      }
    } catch (e) {}
    try {
      const { data } = await db
        .collection("userAccounts")
        .where({ emailKey: email.address })
        .limit(1)
        .get();
      if (data && data[0]) return data[0];
    } catch (e) {}
    try {
      const { data } = await db
        .collection("userAccounts")
        .where({ email: email.address })
        .limit(1)
        .get();
      if (data && data[0]) return data[0];
    } catch (e) {}
    return null;
  }

  /**
   * 把邮箱写到账号上：userAccounts(email / emailKey) + tradeEmails 映射同步更新。
   * App 的注册/绑定也会调同一套字段，这样两边都能用这个邮箱找回密码。
   */
  async function bindEmailToAccount(acc, address, uid) {
    const email = normalizeEmail(address);
    const targetUid = uid || (acc && acc.uid);
    if (!email || !targetUid) return;
    // 已属于另一个真实账号：不覆盖（App 注册的账号也会写 emailKey/email）。
    const existing = await findAccountByEmail(email.address);
    if (existing && existing.uid && existing.uid !== targetUid) return;
    const ts = Date.now();
    const oldEmail = acc && acc.email ? normalizeEmail(acc.email) : null;
    if (acc && oldEmail && oldEmail.address !== email.address) {
      try {
        const { data } = await emails().doc(oldEmail.address).get();
        const owner = data && data[0];
        if (owner && owner.uid === targetUid) {
          await emails().doc(oldEmail.address).remove();
        }
      } catch (e) {}
    }
    await emails().doc(email.address).set({
      uid: targetUid,
      email: email.address,
      createdAt: ts,
    });
    if (acc) {
      try {
        await db.collection("userAccounts").doc(acc._id).update({
          email: email.address,
          emailKey: email.address,
          emailBoundAt: ts,
          updatedAt: ts,
        });
      } catch (e) {}
    }
  }

  function checkPassword(acc, password) {
    if (!acc.passwordHash) return false;
    try {
      return deps.hashPassword(password, acc.salt) === acc.passwordHash;
    } catch (e) {
      return false;
    }
  }

  // ---------------- 邮箱：注册 / 绑定 / 找回密码 ----------------
  //
  // 2026-11-13 起云开发默认「腾讯云签名」短信通道下线，短信验证码发不出去，
  // 改用云开发自带的邮箱验证码服务（同一套认证接口，平台内置发件，零配置）：
  //   POST /auth/v1/verification        发码 -> verification_id
  //   POST /auth/v1/verification/verify 校验 -> verification_token
  // 邮箱↔账号的对应关系自己存（tradeEmails，_id 就是小写邮箱），
  // 不建 CloudBase 用户，也不影响 App 那边的登录方式。

  const AUTH_ENV = process.env.TCB_ENV || "randeng-d8gs968w22a3d98e8";
  // 发布密钥是发给浏览器的公开值（每个页面里都带着），写在这里不算泄密。
  const AUTH_KEY = process.env.CLOUDBASE_PUBLISHABLE_KEY ||
    "eyJhbGciOiJSUzI1NiIsImtpZCI6IjlkMWRjMzFlLWI0ZDAtNDQ4Yi1hNzZmLWIwY2M2M2Q4MTQ5OCJ9" +
    ".eyJpc3MiOiJodHRwczovL3JhbmRlbmctZDhnczk2OHcyMmEzZDk4ZTguYXAtc2hhbmdoYWkudGNiLWFwaS50" +
    "ZW5jZW50Y2xvdWRhcGkuY29tIiwic3ViIjoiYW5vbiIsImF1ZCI6InJhbmRlbmctZDhnczk2OHcyMmEzZDk4" +
    "ZTgiLCJleHAiOjQwODkyNDU0MTEsImlhdCI6MTc4NTU2MjIxMSwibm9uY2UiOiJYTmpVYVlTclJONi1ZVkk3" +
    "bUlOUXF3IiwiYXRfaGFzaCI6IlhOalVhWVNyUk42LVlWSTdtSU5RcXciLCJuYW1lIjoiQW5vbnltb3VzIiwi" +
    "c2NvcGUiOiJhbm9ueW1vdXMiLCJwcm9qZWN0X2lkIjoicmFuZGVuZy1kOGdzOTY4dzIyYTNkOThlOCIsIm1l" +
    "dGEiOnsicGxhdGZvcm0iOiJQdWJsaXNoYWJsZUtleSJ9LCJ1c2VyX3R5cGUiOiIiLCJjbGllbnRfdHlwZSI6" +
    "ImNsaWVudF91c2VyIiwiaXNfc3lzdGVtX2FkbWluIjpmYWxzZX0.hCs04BM4hFTqIcdf0SS7vgnIP9-Um4vvw" +
    "WLNzHlSTaEQ8QzAcaFoW2foDJE7ReiiOPYgnOXw75TcsdHIr6HsRMNgalCNGNmjxRv2WSK3dpgIe6wr65tNOn" +
    "5eTxWM-M-96hgNLpVksUDw46Ejq58rINjGl674DPw-FxeGc8EbngInBkJSN-6-XWwTCglGDTRdygeR70CQGw" +
    "buYjw8MYvFxAo190ENtSJcWZf9ZphlgIj52mMoQXqE1FsefSQEfSDjFyuh1RHSRkNVEbecmO98J8ybQjbkkt0" +
    "p905DoQucKpz_W6MvMwkDTeH3jnIwYguBs8G_j_jcXQtAguPGZ6ed8w";

  const CODE_TTL = 5 * 60 * 1000; // 验证码 5 分钟有效
  const CODE_TRIES = 5; // 同一条验证码最多试 5 次
  const SEND_GAP = 60 * 1000; // 同一邮箱 60 秒一条
  const SEND_DAILY = 8; // 同一邮箱 24 小时最多 8 条

  const emails = () => db.collection("tradeEmails");
  const emailCodes = () => db.collection("tradeEmailCodes");

  function authPost(path, body) {
    return new Promise((resolve) => {
      const payload = JSON.stringify(body || {});
      const req = https.request(
        {
          hostname: AUTH_ENV + ".api.tcloudbasegateway.com",
          path: path + "?client_id=" + encodeURIComponent(AUTH_ENV),
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
            Authorization: "Bearer " + AUTH_KEY,
            "x-device-id": "web",
          },
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { raw += c; });
          res.on("end", () => {
            let json = null;
            try { json = JSON.parse(raw); } catch (e) {}
            resolve({ status: res.statusCode, json, raw });
          });
        }
      );
      req.on("error", (e) => resolve({ status: 0, json: null, raw: String(e && e.message) }));
      req.setTimeout(10000, () => {
        try { req.destroy(new Error("timeout")); } catch (e) {}
      });
      req.write(payload);
      req.end();
    });
  }

  /** 邮箱脱敏，只用于日志和回显：ab***@qq.com */
  function maskEmail(address) {
    const at = address.lastIndexOf("@");
    if (at <= 0) return address;
    const name = address.slice(0, at);
    const domain = address.slice(at + 1);
    const head = name.slice(0, Math.min(2, name.length));
    return head + "***@" + domain;
  }

  /** 邮箱归一化：去空格、转小写、校验格式，返回 {address, display}。 */
  function normalizeEmail(raw) {
    const address = String(raw || "").trim().toLowerCase();
    if (address.length < 6 || address.length > 120) return null;
    if (!/^[a-z0-9._%+\-]+@[a-z0-9.\-]+\.[a-z]{2,}$/.test(address)) return null;
    return { address, display: maskEmail(address) };
  }

  function todayKey() {
    // 按北京时间切天，和国内用户直觉一致
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  function isDateKey(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
    if (!m) return false;
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    return (
      d.getUTCFullYear() === Number(m[1]) &&
      d.getUTCMonth() === Number(m[2]) - 1 &&
      d.getUTCDate() === Number(m[3])
    );
  }

  function oneYearAfterDateKey(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
    if (!m) return "";
    const d = new Date(Date.UTC(Number(m[1]) + 1, Number(m[2]) - 1, Number(m[3])));
    return d.toISOString().slice(0, 10);
  }

  function dateKeyFromMs(ms) {
    const n = Number(ms) || Date.now();
    return new Date(n + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /** n 位随机小写字母：注册时自动生成账号名用，和 App 默认账号同一套规则。 */
  function randomLower(n) {
    const abc = "abcdefghijklmnopqrstuvwxyz";
    const buf = crypto.randomBytes(n);
    let s = "";
    for (let i = 0; i < n; i++) s += abc[buf[i] % 26];
    return s;
  }

  function authField(json, key) {
    if (!json) return "";
    return String(json[key] || (json.data && json.data[key]) || "");
  }

  function verifyFailCode(res) {
    const text = authField(res.json, "error_description") + " " +
      authField(res.json, "message") + " " + String(res.raw || "");
    if (/过期|expired/i.test(text)) return "code_expired";
    if (/错误|不正确|invalid.*code|mismatch|incorrect/i.test(text)) return "code_wrong";
    if (/rate.?limit|频繁|too many/i.test(text)) return "too_frequent";
    return "code_wrong";
  }

  /** 发一条验证码，返回 {ok:true, verificationId} 或失败对象。 */
  async function sendCode(email) {
    // target: ANY —— 邮箱还没注册也能收码（我们自己维护账号体系，不是 CloudBase 用户）
    const res = await authPost("/auth/v1/verification", {
      email: email.address,
      target: "ANY",
    });
    const vid = authField(res.json, "verification_id");
    if (res.status !== 200 || !vid) {
      return { error: "send_failed", detail: String(res.raw || "").slice(0, 200) };
    }
    return { verificationId: vid };
  }

  /** 校验验证码，成功返回 verified=true。 */
  async function checkCode(verificationId, code) {
    const res = await authPost("/auth/v1/verification/verify", {
      verification_id: verificationId,
      verification_code: code,
    });
    const token = authField(res.json, "verification_token");
    if (res.status === 200 && token) return { verified: true };
    return { verified: false, error: verifyFailCode(res) };
  }

  async function emailCode(event, sessionUid) {
    const scene = event.scene === "reset" ? "reset"
      : event.scene === "register" ? "register" : "bind";
    const email = normalizeEmail(event.email);
    if (!email) return fail("invalid_email");

    if (scene === "bind") {
      if (!sessionUid) return fail("unauthorized");
      const owner = await findAccountByEmail(email.address);
      if (owner && owner.uid && owner.uid !== sessionUid) return fail("email_taken");
    }
    // 拿已经绑过账号的邮箱来注册：先拦下，别白发一封
    if (scene === "register") {
      if (await findAccountByEmail(email.address)) return fail("email_taken");
    }
    // 找回密码：没绑过账号的邮箱直接拦（App 注册的账号也能识别）
    if (scene === "reset") {
      if (!(await findAccountByEmail(email.address))) return fail("email_not_bound");
    }

    const now = Date.now();
    const day = todayKey();
    const { data: prevData } = await emailCodes().doc(email.address).get();
    const prev = prevData && prevData[0];
    if (prev) {
      if (now - (prev.sentAt || 0) < SEND_GAP) return fail("too_frequent");
      if (prev.dayKey === day && (prev.dayCount || 0) >= SEND_DAILY) return fail("too_many");
    }

    const sent = await sendCode(email);
    if (sent.error) {
      console.log("[trade] 发码失败", email.display, sent.detail || "");
      return fail(sent.error);
    }

    await emailCodes().doc(email.address).set({
      email: email.address,
      scene,
      uid: scene === "bind" ? sessionUid : "",
      verificationId: sent.verificationId,
      sentAt: now,
      expiresAt: now + CODE_TTL,
      tries: 0,
      dayKey: day,
      dayCount: prev && prev.dayKey === day ? (prev.dayCount || 0) + 1 : 1,
      createdAt: (prev && prev.createdAt) || now,
    });

    return ok({ id: email.address, display: email.display, expiresIn: Math.round(CODE_TTL / 1000) });
  }

  async function emailConfirm(event, sessionUid) {
    const scene = event.scene === "reset" ? "reset"
      : event.scene === "register" ? "register" : "bind";
    const id = String(event.id || event.email || "").trim().toLowerCase();
    const code = String(event.code || "").trim();
    const email = normalizeEmail(id);
    if (!email) return fail("invalid_email");
    if (!/^\d{4,8}$/.test(code)) return fail("code_wrong");

    const { data } = await emailCodes().doc(id).get();
    const rec = data && data[0];
    if (!rec || rec.scene !== scene) return fail("code_expired");
    if ((rec.expiresAt || 0) < Date.now()) return fail("code_expired");
    if ((rec.tries || 0) >= CODE_TRIES) return fail("too_many");

    const checked = await checkCode(rec.verificationId, code);
    if (!checked.verified) {
      try {
        await emailCodes().doc(id).update({ tries: (rec.tries || 0) + 1 });
      } catch (e) {}
      return fail(checked.error || "code_wrong");
    }

    if (scene === "bind") {
      if (!sessionUid) return fail("unauthorized");
      const owner = await findAccountByEmail(id);
      if (owner && owner.uid && owner.uid !== sessionUid) return fail("email_taken");

      const acc = await findAccountByUid(sessionUid);
      // 同步 userAccounts.emailKey，App 侧邮箱找回也认这个邮箱。
      await bindEmailToAccount(acc, id, sessionUid);
      try {
        await emailCodes().doc(id).remove();
      } catch (e) {}
      return ok({ email: id, display: email.display });
    }

    // scene === register：邮箱 + 验证码直接建号（账号名可留空自动生成），
    // 建完就把邮箱绑上，之后忘了密码还能用同一个邮箱找回。
    if (scene === "register") {
      const password = String(event.password || "");
      if (password.length < 6 || password.length > 64) return fail("invalid_password");

      const bound = await findAccountByEmail(id);
      if (bound) return fail("email_taken");

      const wantName = String(event.username || "").trim();
      let username = "";
      if (wantName) {
        username = deps.normalizeUsername(wantName);
        if (!username) return fail("invalid_username");
        const exists = await findAccount(username.toLowerCase());
        if (exists) return fail("username_taken");
      } else {
        // 自动账号名：u + 6 位小写字母，撞了就重试
        for (let i = 0; i < 6 && !username; i++) {
          const cand = "u" + randomLower(6);
          const exists = await findAccount(cand.toLowerCase());
          if (!exists) username = cand;
        }
        if (!username) return fail("username_taken");
      }

      const newUid = "web_" + crypto.randomBytes(14).toString("hex");
      const salt = crypto.randomBytes(16).toString("hex");
      const added = await db.collection("userAccounts").add({
        username,
        usernameKey: username.toLowerCase(),
        salt,
        passwordHash: deps.hashPassword(password, salt),
        hasPassword: true,
        uid: newUid,
        email: id,
        emailKey: id,
        emailBoundAt: Date.now(),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      // 同步 userAccounts.emailKey + tradeEmails，App 端也能用这个邮箱找回密码。
      await bindEmailToAccount({ _id: added.id, uid: newUid, email: id }, id, newUid);
      await getOrCreateAccount(newUid);
      const token = await createSession(newUid);
      try {
        await emailCodes().doc(id).remove();
      } catch (e) {}
      return ok({
        token,
        uid: newUid,
        username,
        email: id,
        display: email.display,
        registered: true,
      });
    }

    // scene === reset
    const newPassword = String(event.newPassword || "");
    if (newPassword.length < 6 || newPassword.length > 64) return fail("invalid_password");

    const acc = await findAccountByEmail(id);
    if (!acc || !acc.uid) return fail("email_not_bound");
    // 补齐 emailKey / tradeEmails：App 注册的账号、早期网页账号都统一成一份归属。
    await bindEmailToAccount(acc, id, acc.uid);

    const salt = crypto.randomBytes(16).toString("hex");
    await db.collection("userAccounts").doc(acc._id).update({
      salt,
      passwordHash: deps.hashPassword(newPassword, salt),
      hasPassword: true,
      updatedAt: Date.now(),
    });
    // 旧会话全部作废：密码换了，老 token 不能继续用
    await removeWhere(sessions(), acc.uid);
    try {
      await emailCodes().doc(id).remove();
    } catch (e) {}
    return ok({ username: acc.username || "", email: id, display: email.display });
  }

/**
   * 网页注册：往 userAccounts 写一条带密码的记录，uid 由服务端生成。
   *
   * 这张表就是 App「账号密码登录」读的那张，所以网页注册的账号，
   * 在燃灯 App 里可以直接用 loginWithAccount 登录（那边会拿 acc.uid 签 ticket）。
   */
  async function register(event, uid) {
    const username = deps.normalizeUsername(event.username);
    if (!username) return fail("invalid_username");
    const password = String(event.password || "");
    if (password.length < 6 || password.length > 64) return fail("invalid_password");
    if (rateLimited("register")) return fail("rate_limited");

    const usernameKey = username.toLowerCase();
    const existing = await findAccount(usernameKey);
    if (existing) return fail("username_taken");

    // uid 必须过得了 CloudBase 自定义登录 createTicket 的校验：
    //   ^[a-zA-Z0-9_\-#@~=*(){}[\]:.,<>+]{4,32}$
    // 所以固定 32 位（web_ + 28 位十六进制）。写长了网页侧照样注册成功，
    // 只有在 App 里用这个账号登录时才报 Invalid uid —— 联调时踩过一次。
    const newUid = uid || "web_" + crypto.randomBytes(14).toString("hex");
    const salt = crypto.randomBytes(16).toString("hex");
    await db.collection("userAccounts").add({
      username,
      usernameKey,
      salt,
      passwordHash: deps.hashPassword(password, salt),
      hasPassword: true,
      uid: newUid,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const token = await createSession(newUid);
    await getOrCreateAccount(newUid);
    return ok({ token, uid: newUid, username, registered: true });
  }

  async function login(event) {
    const username = String(event.username || "").trim().toLowerCase();
    const password = String(event.password || "");
    if (!username) return fail("bad_request");
    if (rateLimited("login")) return fail("rate_limited");
    // 姓名（用户名）/ 手机号 / 邮箱都能登录：
    // App 注册的账号只有 emailKey，网页老账号可能只有 email。
    let acc = null;
    if (username.includes("@")) {
      acc = await findAccountByEmail(username);
    }
    if (!acc) acc = await findAccount(username);
    if (!acc && /^1[3-9]\d{9}$/.test(username)) {
      acc = await findAccountByPhone(username);
    }
    if (!acc) return fail("account_not_found");
    if (acc.disabled === true) return fail("account_disabled");
    // 旧注册账号（不在成员管理）不能再登录：引导用成员管理里的姓名和手机号后6位重新登录。
    if (acc.member !== true && !(await isMemberAdmin(acc.uid))) {
      return fail("relogin_required");
    }
    if (acc.email && !acc.emailKey) {
      try {
        await bindEmailToAccount(acc, acc.email, acc.uid);
      } catch (e) {}
    }
    if (!acc.passwordHash) return fail("no_password"); // 手机号登录建的默认账号，还没设密码
    if (!checkPassword(acc, password)) return fail("wrong_password");
    const token = await createSession(acc.uid);
    await getOrCreateAccount(acc.uid);
    try {
      await db
        .collection("userAccounts")
        .doc(acc._id)
        .update({ lastLoginAt: Date.now() });
    } catch (e) {}
    return ok({
      token,
      uid: acc.uid,
      username: acc.username || username,
      mustChangePassword: acc.mustChangePassword === true,
    });
  }

  // ==================== 个人账户（管理员开通） ====================
  //
  // 网站不开放注册：账号由管理员在「成员管理」里添加，
  // 姓名即用户名，初始密码为绑定手机号的后六位。
  // 登录后可以用原密码改密码；忘记密码时用「姓名 + 绑定手机号」重设。
  // 手机号是账号的归属凭证，一个号码只能对应一个账号；密码只存 scrypt 哈希。

  /** 手机号归一化：去空格 / 横线 / +86，必须是大陆 11 位手机号。 */
  function normalizePhone(raw) {
    let s = String(raw == null ? "" : raw).replace(/[\s\-()（）]/g, "");
    if (s.indexOf("+86") === 0) s = s.slice(3);
    else if (s.indexOf("86") === 0 && s.length === 13) s = s.slice(2);
    if (!/^1[3-9]\d{9}$/.test(s)) return "";
    return s;
  }

  function maskPhone(phone) {
    const s = String(phone || "");
    if (s.length < 7) return s;
    return s.slice(0, 3) + "****" + s.slice(-4);
  }

  async function findAccountByPhone(phone) {
    const key = normalizePhone(phone);
    if (!key) return null;
    try {
      const { data } = await db
        .collection("userAccounts")
        .where({ phoneKey: key })
        .limit(1)
        .get();
      return data && data[0] ? data[0] : null;
    } catch (e) {
      return null;
    }
  }

  /**
   * 成员管理员：admins 集合里登记的 uid，或账号名为 randeng 的第一管理员。
   * 和 App 的管理员体系共用同一张 admins 表。
   */
  async function isMemberAdmin(uid) {
    if (!uid) return false;
    try {
      const { data } = await db
        .collection("admins")
        .where({ uid })
        .limit(1)
        .get();
      if (data && data.length) return true;
    } catch (e) {}
    try {
      const acc = await findAccountByUid(uid);
      return !!(
        acc && String(acc.username || "").toLowerCase() === "randeng"
      );
    } catch (e) {
      return false;
    }
  }

  async function adminUidMap() {
    const map = {};
    try {
      const { data } = await db.collection("admins").limit(1000).get();
      for (const a of data || []) {
        if (a && a.uid) map[a.uid] = true;
      }
    } catch (e) {}
    return map;
  }

  /** 改密 / 重设 / 停用后让旧会话失效；keepToken 留给「改密后当前设备继续用」。 */
  async function revokeSessions(uid, keepToken) {
    try {
      const { data } = await sessions().where({ uid }).limit(1000).get();
      for (const s of data || []) {
        if (keepToken && s._id === keepToken) continue;
        try {
          await sessions().doc(s._id).remove();
        } catch (e) {}
      }
    } catch (e) {}
  }

  function memberView(acc, adminMap) {
    return {
      uid: acc.uid || "",
      username: acc.username || "",
      phone: String(acc.phone || ""),
      mustChangePassword: acc.mustChangePassword === true,
      disabled: acc.disabled === true,
      isAdmin:
        !!(adminMap && adminMap[acc.uid]) ||
        String(acc.username || "").toLowerCase() === "randeng",
      createdAt: Number(acc.createdAt) || 0,
      lastLoginAt: Number(acc.lastLoginAt) || 0,
      serviceStartedOn: String(acc.serviceStartedOn || ""),
      serviceExpiresOn: String(acc.serviceExpiresOn || ""),
      serviceReminderReadOn: String(acc.serviceReminderReadOn || ""),
    };
  }

  /** 当前登录者看到的「我的账户」概要（不含密码哈希等敏感字段）。 */
  async function accountView(uid) {
    const acc = await findAccountByUid(uid);
    if (!acc) return null;
    return {
      uid: acc.uid,
      username: acc.username || "",
      phoneMasked: acc.phone ? maskPhone(acc.phone) : "",
      hasPhone: !!acc.phone,
      email: acc.email || "",
      mustChangePassword: acc.mustChangePassword === true,
      member: acc.member === true,
      isAdmin: await isMemberAdmin(uid),
      createdAt: Number(acc.createdAt) || 0,
      lastLoginAt: Number(acc.lastLoginAt) || 0,
      serviceStartedOn: String(acc.serviceStartedOn || ""),
      serviceExpiresOn: String(acc.serviceExpiresOn || ""),
      serviceReminderReadOn: String(acc.serviceReminderReadOn || ""),
    };
  }

  /** 当前网课报名价（按累计已付费人数算，和 courseInfo.price 同一个公式）。 */
  async function currentCoursePrice() {
    let paid = 0;
    for (const status of ["paid", "confirmed"]) {
      try {
        const r = await db.collection("courseSignups").where({ status }).count();
        paid += Number(r.total) || 0;
      } catch (e) {}
    }
    return coursePriceForCount(COURSE_STARTING_PAID + paid);
  }

  /** 登录状态下修改密码：必须知道原密码，改完保留当前会话、踢掉其它设备。 */
  async function changePassword(me, token, event) {
    const oldPassword = String(event.oldPassword || "");
    const newPassword = String(event.newPassword || "");
    if (!oldPassword) return fail("bad_request");
    if (newPassword.length < 6 || newPassword.length > 64) {
      return fail("invalid_password");
    }
    if (rateLimited("pwdchange")) return fail("rate_limited");
    const acc = await findAccountByUid(me);
    if (!acc) return fail("account_not_found");
    if (!checkPassword(acc, oldPassword)) return fail("wrong_password");
    if (oldPassword === newPassword) return fail("password_unchanged");
    if (acc.phone && newPassword === String(acc.phone).slice(-6)) {
      return fail("password_is_default");
    }
    const salt = crypto.randomBytes(16).toString("hex");
    const ts = Date.now();
    await db
      .collection("userAccounts")
      .doc(acc._id)
      .update({
        salt,
        passwordHash: deps.hashPassword(newPassword, salt),
        hasPassword: true,
        mustChangePassword: false,
        passwordChangedAt: ts,
        updatedAt: ts,
      });
    await revokeSessions(me, token);
    return ok({ changed: true });
  }

  /**
   * 未登录时用「姓名 + 绑定手机号」重设密码。
   *
   * 云开发的默认短信验证码通道已于 2026-11-13 下线（见 README），目前没有可用的
   * 短信服务商，所以这里用「登记在账号上的完整手机号」核对身份，不发送验证码。
   * 连续输错会短暂锁定，避免被逐个号码试探。
   */
  async function resetPasswordByPhone(event) {
    const username = String(event.username || "").trim().toLowerCase();
    const phone = normalizePhone(event.phone);
    const newPassword = String(event.newPassword || "");
    if (!username || !phone) return fail("bad_request");
    if (newPassword.length < 6 || newPassword.length > 64) {
      return fail("invalid_password");
    }
    if (rateLimited("pwreset")) return fail("rate_limited");

    const acc = await findAccount(username);
    if (!acc || !acc.phone) return fail("reset_mismatch");
    if (acc.disabled === true) return fail("account_disabled");

    const ts = Date.now();
    const recentFail = ts - (Number(acc.resetFailAt) || 0) < 10 * 60 * 1000;
    const fails = recentFail ? Number(acc.resetFails) || 0 : 0;
    if (fails >= 5) return fail("too_many");
    if (String(acc.phone) !== phone) {
      try {
        await db
          .collection("userAccounts")
          .doc(acc._id)
          .update({ resetFails: fails + 1, resetFailAt: ts });
      } catch (e) {}
      return fail("reset_mismatch");
    }
    if (newPassword === phone.slice(-6)) return fail("password_is_default");
    if (checkPassword(acc, newPassword)) return fail("password_unchanged");

    const salt = crypto.randomBytes(16).toString("hex");
    await db
      .collection("userAccounts")
      .doc(acc._id)
      .update({
        salt,
        passwordHash: deps.hashPassword(newPassword, salt),
        hasPassword: true,
        mustChangePassword: false,
        passwordChangedAt: ts,
        resetFails: 0,
        resetFailAt: 0,
        updatedAt: ts,
      });
    // 密码换了，旧设备上的登录全部作废。
    await revokeSessions(acc.uid);
    return ok({ username: acc.username || "", reset: true });
  }

  // ---------------- 管理员：成员管理 ----------------

  async function adminListMembers(event) {
    let rows = [];
    try {
      const { data } = await db
        .collection("userAccounts")
        .where({ member: true })
        .limit(1000)
        .get();
      rows = data || [];
    } catch (e) {
      return fail("load_failed");
    }
    let signupByPhone = {};
    let referralsByUid = {};
    const membersByPhone = {};
    const membersByName = {};
    for (const a of rows) {
      if (a.phone) membersByPhone[String(a.phone)] = a;
      if (a.username) membersByName[String(a.username).trim().toLowerCase()] = a;
    }
    try {
      const { data: signups } = await db.collection("courseSignups").limit(1000).get();
      for (const s of signups || []) {
        if (!s) continue;
        if (s.phone) signupByPhone[String(s.phone)] = s;
        const phoneOwner = s.referrerPhone ? membersByPhone[String(s.referrerPhone)] : null;
        const nameOwner = s.referrerName
          ? membersByName[String(s.referrerName).trim().toLowerCase()]
          : null;
        // 手机号优先；报名时推荐人手机号填错但姓名能对上成员时，姓名兜底归属。
        const owner = phoneOwner || nameOwner;
        const isPaid = s.status === "paid" || s.status === "confirmed";
        if (owner && owner.uid && isPaid) {
          const key = String(owner.uid);
          if (!referralsByUid[key]) referralsByUid[key] = [];
          referralsByUid[key].push(s);
        }
      }
    } catch (e) {}
    const q = String(event.q || "").trim().toLowerCase();
    const qDigits = q.replace(/\s+/g, "");
    if (q) {
      if (/^\d+$/.test(qDigits)) {
        // 纯数字按本人手机号的后缀精确找：输手机号后四位时只返回这个学员，
        // 不再顺带命中推荐人 / 被推荐学员的手机号。
        rows = rows.filter((a) =>
          String(a.phone || "").replace(/\D+/g, "").endsWith(qDigits)
        );
      } else {
        rows = rows.filter(
          (a) => {
            const signup = signupByPhone[String(a.phone || "")];
            const referrals = referralsByUid[String(a.uid || "")] || [];
            return (
              String(a.username || "").toLowerCase().includes(q) ||
              String(a.phone || "").includes(q) ||
              String((signup && signup.referrerName) || "").toLowerCase().includes(q) ||
              String((signup && signup.referrerPhone) || "").includes(q) ||
              referrals.some((s) =>
                String(s.name || "").toLowerCase().includes(q) ||
                String(s.phone || "").includes(q)
              )
            );
          }
        );
      }
    }
    const uidMap = await adminUidMap();
    const ranked = rows.map((a) => {
      const member = memberView(a, uidMap);
      const signup = signupByPhone[String(a.phone || "")];
      const referrals = (referralsByUid[String(a.uid || "")] || [])
        .slice()
        .sort((x, y) => (Number(y.createdAt) || 0) - (Number(x.createdAt) || 0))
        .map((s) => ({
          id: s._id || "",
          name: s.name || "",
          phone: s.phone || "",
          status: s.status || "pending",
          createdAt: Number(s.createdAt) || 0,
        }));
      member.referrerName = signup ? String(signup.referrerName || "") : "";
      member.referrerPhone = signup ? String(signup.referrerPhone || "") : "";
      member.referrals = referrals;
      member.referralCount = referrals.length;
      return member;
    });
    // 成员列表按推荐人次从多到少排行；相同人次时新建的排前面。
    ranked.sort(
      (a, b) =>
        (Number(b.referralCount) || 0) - (Number(a.referralCount) || 0) ||
        (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)
    );
    return ok({
      members: ranked.slice(0, 500),
      total: rows.length,
    });
  }

  async function adminAddMember(event, me) {
    const username = deps.normalizeUsername(event.username);
    if (!username) return fail("invalid_username");
    const phone = normalizePhone(event.phone);
    if (!phone) return fail("invalid_phone");
    if (rateLimited("adminadd")) return fail("rate_limited");
    if (await findAccount(username.toLowerCase())) {
      return fail("username_taken");
    }
    if (await findAccountByPhone(phone)) return fail("phone_taken");

    const newUid = "web_" + crypto.randomBytes(14).toString("hex");
    const salt = crypto.randomBytes(16).toString("hex");
    const ts = Date.now();
    let initialServiceExpiresOn = "";
    let initialServiceStartedOn = "";
    try {
      // 先报名并已付费、之后才由管理员补开成员账号：按付费日期补上一年服务期。
      const signupRes = await db
        .collection("courseSignups")
        .where({ phone, status: "paid" })
        .limit(1)
        .get();
      const signup = signupRes.data && signupRes.data[0];
      if (signup) {
        initialServiceStartedOn = dateKeyFromMs(
          Number(signup.paidAt) || Number(signup.updatedAt) || ts
        );
        initialServiceExpiresOn = oneYearAfterDateKey(initialServiceStartedOn);
      }
    } catch (e) {}
    const doc = {
      username,
      usernameKey: username.toLowerCase(),
      uid: newUid,
      phone,
      phoneKey: phone,
      phoneBoundAt: ts,
      salt,
      passwordHash: deps.hashPassword(phone.slice(-6), salt),
      hasPassword: true,
      member: true,
      mustChangePassword: true,
      createdByAdmin: true,
      createdBy: me,
      createdAt: ts,
      updatedAt: ts,
    };
    if (initialServiceExpiresOn) {
      doc.serviceStartedOn = initialServiceStartedOn;
      doc.serviceExpiresOn = initialServiceExpiresOn;
    }
    await db.collection("userAccounts").add(doc);
    if (event.admin === true) {
      try {
        await db
          .collection("admins")
          .add({ uid: newUid, createdBy: me, createdAt: ts });
      } catch (e) {}
    }
    try {
      await getOrCreateAccount(newUid);
    } catch (e) {}
    return ok({
      member: memberView({ ...doc, uid: newUid }, await adminUidMap()),
      passwordHint: "手机号后六位",
    });
  }

  /**
   * 报名列表「加入成员」：按报名里的姓名 / 手机号开一个成员账号（同手机号已有账号就沿用），
   * 服务期限设为「加入当天起 1 年」。新账号仍用手机号后六位作为初始密码。
   */
  async function adminJoinCourseMember(event, me) {
    const id = String(event.id || "").trim();
    if (!id) return fail("bad_request");
    let signup = null;
    try {
      const d = await db.collection("courseSignups").doc(id).get();
      signup = d.data && d.data[0];
    } catch (e) {}
    if (!signup) return fail("not_found");

    const phone = normalizePhone(signup.phone);
    if (!phone) return fail("invalid_phone");
    const baseUsername = deps.normalizeUsername(signup.name || "");
    if (!baseUsername) return fail("invalid_username");

    const ts = Date.now();
    const serviceStartedOn = todayKey();
    const serviceExpiresOn = oneYearAfterDateKey(serviceStartedOn);
    const wasPaid = signup.status === "paid" || signup.status === "confirmed";

    // 「加入成员」也把这条报名当作已处理：状态从待处理 / 已取消改成已付费（同步更新左侧统计）。
    async function finishJoin(result) {
      if (!wasPaid) {
        await db.collection("courseSignups").doc(id).update({
          status: "paid",
          paidAt: ts,
          updatedAt: ts,
        });
        await applyCoursePaidMemberService(signup, ts);
      }
      result.status = "paid";
      return ok(result);
    }

    const existingByPhone = await findAccountByPhone(phone);
    if (existingByPhone) {
      if (existingByPhone.member === true) {
        // 已经是成员：不重复开户，也不覆盖它原来的服务期限。
        return await finishJoin({
          member: memberView(existingByPhone, await adminUidMap()),
          alreadyMember: true,
          serviceStartedOn: String(existingByPhone.serviceStartedOn || ""),
          serviceExpiresOn: String(existingByPhone.serviceExpiresOn || ""),
        });
      }
      // 同手机号已有非成员账号：直接设为成员并写 1 年服务期限。
      await db.collection("userAccounts").doc(existingByPhone._id).update({
        member: true,
        serviceStartedOn,
        serviceExpiresOn,
        updatedAt: ts,
      });
      return await finishJoin({
        member: memberView(
          { ...existingByPhone, member: true, serviceStartedOn, serviceExpiresOn },
          await adminUidMap()
        ),
        alreadyMember: false,
        serviceStartedOn,
        serviceExpiresOn,
      });
    }

    // 同名账号已存在时自动在姓名后加数字（张伟2、张伟3…），避免「加入成员」失败。
    let username = baseUsername;
    let suffix = 2;
    while (await findAccount(username.toLowerCase())) {
      if (suffix > 100) return fail("username_taken");
      username = baseUsername + suffix;
      suffix += 1;
    }

    const newUid = "web_" + crypto.randomBytes(14).toString("hex");
    const salt = crypto.randomBytes(16).toString("hex");
    const doc = {
      username,
      usernameKey: username.toLowerCase(),
      uid: newUid,
      phone,
      phoneKey: phone,
      phoneBoundAt: ts,
      salt,
      passwordHash: deps.hashPassword(phone.slice(-6), salt),
      hasPassword: true,
      member: true,
      mustChangePassword: true,
      createdByAdmin: true,
      createdBy: me,
      serviceStartedOn,
      serviceExpiresOn,
      createdAt: ts,
      updatedAt: ts,
    };
    await db.collection("userAccounts").add(doc);
    try {
      await getOrCreateAccount(newUid);
    } catch (e) {}
    return await finishJoin({
      member: memberView({ ...doc, uid: newUid }, await adminUidMap()),
      alreadyMember: false,
      usernameAdjusted: username !== baseUsername,
      serviceStartedOn,
      serviceExpiresOn,
    });
  }

  /** 报名被标记为已付费后的统一动作：手机号对应的成员还没有未到期服务时，补一年服务期。 */
  async function applyCoursePaidMemberService(row, ts) {
    try {
      const acc = await findAccountByPhone(row && row.phone);
      const today = todayKey();
      const hasActiveService = acc && acc.member === true &&
        isDateKey(acc.serviceExpiresOn) && acc.serviceExpiresOn >= today;
      if (acc && acc.member === true && !hasActiveService) {
        await db.collection("userAccounts").doc(acc._id).update({
          serviceExpiresOn: oneYearAfterDateKey(today),
          serviceStartedOn: today,
          updatedAt: ts,
        });
      }
    } catch (e) {}
  }

  async function adminUpdateMember(event, me) {
    const uid = String(event.uid || "").trim();
    if (!uid) return fail("bad_request");
    const acc = await findAccountByUid(uid);
    if (!acc || acc.member !== true) return fail("member_not_found");
    const patch = {};
    const ts = Date.now();

    if (event.username !== undefined) {
      const username = deps.normalizeUsername(event.username);
      if (!username) return fail("invalid_username");
      if (username.toLowerCase() !== acc.usernameKey) {
        const taken = await findAccount(username.toLowerCase());
        if (taken && taken.uid !== uid) return fail("username_taken");
        patch.username = username;
        patch.usernameKey = username.toLowerCase();
      }
    }

    if (event.phone !== undefined) {
      const phone = normalizePhone(event.phone);
      if (!phone) return fail("invalid_phone");
      if (phone !== acc.phone) {
        const taken = await findAccountByPhone(phone);
        if (taken && taken.uid !== uid) return fail("phone_taken");
        patch.phone = phone;
        patch.phoneKey = phone;
        patch.phoneBoundAt = ts;
        // 还在用默认密码的账号：换手机号后默认密码跟着变成新号码后六位。
        // 已经自己改过密码的账号保留原密码，不因为管理员改登记手机号就被重置。
        if (acc.mustChangePassword === true) {
          const salt = crypto.randomBytes(16).toString("hex");
          patch.salt = salt;
          patch.passwordHash = deps.hashPassword(phone.slice(-6), salt);
        }
      }
    }

    let nextServiceStartedOn = String(acc.serviceStartedOn || "");
    let nextServiceExpiresOn = String(acc.serviceExpiresOn || "");
    if (event.serviceStartedOn !== undefined) {
      const serviceStartedOn = String(event.serviceStartedOn || "").trim();
      if (serviceStartedOn && !isDateKey(serviceStartedOn)) {
        return fail("invalid_service_expiry");
      }
      nextServiceStartedOn = serviceStartedOn;
      patch.serviceStartedOn = serviceStartedOn;
    }
    if (event.serviceExpiresOn !== undefined) {
      const serviceExpiresOn = String(event.serviceExpiresOn || "").trim();
      if (serviceExpiresOn && !isDateKey(serviceExpiresOn)) {
        return fail("invalid_service_expiry");
      }
      nextServiceExpiresOn = serviceExpiresOn;
      patch.serviceExpiresOn = serviceExpiresOn;
    }
    if (
      nextServiceStartedOn &&
      nextServiceExpiresOn &&
      nextServiceExpiresOn < nextServiceStartedOn
    ) {
      return fail("invalid_service_range");
    }

    if (event.admin === true || event.admin === false) {
      const wantAdmin = event.admin === true;
      if (!wantAdmin && uid === me) return fail("cannot_remove_self_admin");
      try {
        const { data } = await db
          .collection("admins")
          .where({ uid })
          .limit(1)
          .get();
        if (wantAdmin && !(data && data.length)) {
          await db
            .collection("admins")
            .add({ uid, createdBy: me, createdAt: ts });
        } else if (!wantAdmin && data && data.length) {
          await db.collection("admins").where({ uid }).remove();
        }
      } catch (e) {
        return fail("admin_update_failed");
      }
    }

    if (Object.keys(patch).length) {
      patch.updatedAt = ts;
      await db.collection("userAccounts").doc(acc._id).update(patch);
      // 默认密码跟着新手机号变了：让旧设备上的登录失效，用新默认密码重新登录。
      if (patch.passwordHash) await revokeSessions(uid);
    }
    const merged = { ...acc, ...patch };
    return ok({ member: memberView(merged, await adminUidMap()) });
  }

  async function adminResetMemberPassword(event) {
    const uid = String(event.uid || "").trim();
    if (!uid) return fail("bad_request");
    const acc = await findAccountByUid(uid);
    if (!acc || acc.member !== true) return fail("member_not_found");
    if (!acc.phone) return fail("phone_not_bound");
    const salt = crypto.randomBytes(16).toString("hex");
    await db
      .collection("userAccounts")
      .doc(acc._id)
      .update({
        salt,
        passwordHash: deps.hashPassword(String(acc.phone).slice(-6), salt),
        hasPassword: true,
        mustChangePassword: true,
        passwordChangedAt: 0,
        resetFails: 0,
        resetFailAt: 0,
        updatedAt: Date.now(),
      });
    await revokeSessions(uid);
    return ok({ reset: true, passwordHint: "手机号后六位" });
  }

  async function adminBatchMembers(event, me) {
    const uids = Array.from(new Set(
      (Array.isArray(event.uids) ? event.uids : []).map((v) => String(v || "").trim()).filter(Boolean)
    ));
    if (!uids.length || uids.length > 500) return fail("bad_request");
    const hasStarted = event.serviceStartedOn !== undefined;
    const hasExpiry = event.serviceExpiresOn !== undefined;
    const hasDisabled = event.disabled === true || event.disabled === false;
    if (!hasStarted && !hasExpiry && !hasDisabled) return fail("bad_request");

    const patch = {};
    let nextStart = "";
    let nextEnd = "";
    if (hasStarted) {
      const serviceStartedOn = String(event.serviceStartedOn || "").trim();
      if (serviceStartedOn && !isDateKey(serviceStartedOn)) {
        return fail("invalid_service_expiry");
      }
      patch.serviceStartedOn = serviceStartedOn;
      nextStart = serviceStartedOn;
    }
    if (hasExpiry) {
      const serviceExpiresOn = String(event.serviceExpiresOn || "").trim();
      if (serviceExpiresOn && !isDateKey(serviceExpiresOn)) {
        return fail("invalid_service_expiry");
      }
      patch.serviceExpiresOn = serviceExpiresOn;
      nextEnd = serviceExpiresOn;
    }
    if (nextStart && nextEnd && nextEnd < nextStart) {
      return fail("invalid_service_range");
    }
    if (hasDisabled) {
      const disabled = event.disabled === true;
      if (disabled && uids.indexOf(me) >= 0) return fail("cannot_disable_self");
      patch.disabled = disabled;
    }

    const ts = Date.now();
    let updated = 0;
    let missing = 0;
    for (const uid of uids) {
      const acc = await findAccountByUid(uid);
      if (!acc || acc.member !== true) {
        missing += 1;
        continue;
      }
      await db.collection("userAccounts").doc(acc._id).update({ ...patch, updatedAt: ts });
      if (patch.disabled === true) await revokeSessions(uid);
      updated += 1;
    }
    return ok({ updated, missing });
  }

  async function adminSetMemberDisabled(event, me) {
    const uid = String(event.uid || "").trim();
    if (!uid) return fail("bad_request");
    const disabled = event.disabled === true;
    if (disabled && uid === me) return fail("cannot_disable_self");
    const acc = await findAccountByUid(uid);
    if (!acc || acc.member !== true) return fail("member_not_found");
    await db
      .collection("userAccounts")
      .doc(acc._id)
      .update({ disabled, updatedAt: Date.now() });
    if (disabled) await revokeSessions(uid);
    return ok({ disabled });
  }

  // ---------------- 入口 ----------------

  async function removeWhere(coll, uid) {
    const { data } = await coll.where({ uid }).limit(100).get();
    for (const doc of data || []) {
      try {
        await coll.doc(doc._id).remove();
      } catch (e) {}
    }
  }

  /** 报名管理页复用网页登录态：先确认会话 uid 在 admins 集合里。 */
  async function ensureCourseAdminCollections() {
    if (courseAdminCollectionsEnsured) return;
    for (const name of ["admins", "courseSignups", "courseRegistration"]) {
      try {
        await db.createCollection(name);
      } catch (e) {
        // 已存在或其它错误均忽略。
      }
    }
    courseAdminCollectionsEnsured = true;
  }

  async function isCourseAdmin(uid) {
    if (!uid) return false;
    await ensureCourseAdminCollections();
    try {
      const { data: users } = await db.collection("userAccounts").where({ uid }).limit(1).get();
      const name = users && users[0] ? String(users[0].username || "").trim().toLowerCase() : "";
      if (name !== "randeng") return false;
      const { data: adminRows } = await db.collection("admins").where({ uid }).limit(1).get();
      return !!(adminRows && adminRows.length);
    } catch (e) {
      return false;
    }
  }

  /** 报名名单里「待处理」的条数：导航头像 / 个人账户「报名管理」的绿色角标用。 */
  async function coursePendingSignupCount() {
    try {
      const res = await db.collection("courseSignups").limit(1000).get();
      return (res.data || []).filter((s) => courseIsPendingStatus(s && s.status)).length;
    } catch (e) {
      return 0;
    }
  }

  /** 报名总开关；没有设置过 global 记录时默认开启。 */
  async function courseRegistrationOpen() {
    try {
      const res = await db.collection("courseRegistration").doc("global").get();
      const row = res.data && res.data[0];
      if (row && typeof row.open === "boolean") return row.open;
      return true;
    } catch (e) {
      return false;
    }
  }

  // ==================== 我的课程卡片（管理员维护，登录成员可见） ====================

  const COURSE_CARD_TITLE_MAX = 100;
  const COURSE_CARD_URL_MAX = 1000;
  const COURSE_CARD_IMAGE_MAX = 260000;
  const COURSE_CARD_TAG_MAX = 12;
  const COURSE_CARD_TAG_LEN = 24;
  const COURSE_CARD_SECTION_ORDER = ["online", "beginner", "intermediate", "advanced"];

  function normalizeCourseCardUrl(raw) {
    let s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return null;
      if (/^[\w-]+(\.[\w-]+)+([/?#]|$)/.test(s)) s = "https://" + s;
      else return null;
    }
    if (s.length > COURSE_CARD_URL_MAX) return null;
    try {
      const u = new URL(s);
      if (u.protocol !== "https:" && u.protocol !== "http:") return null;
      if (!u.hostname) return null;
    } catch (e) {
      return null;
    }
    return s;
  }

  function normalizeCourseCardImage(raw) {
    const s = String(raw == null ? "" : raw).trim();
    if (!s) return "";
    if (s.length > COURSE_CARD_IMAGE_MAX) return null;
    if (/^data:image\/(?:jpeg|jpg|png|webp);base64,[a-z0-9+/=\s]+$/i.test(s)) return s;
    if (/^https?:\/\//i.test(s)) {
      try {
        const u = new URL(s);
        if (u.hostname && s.length <= COURSE_CARD_URL_MAX) return s;
      } catch (e) {}
      return null;
    }
    if (/^(?:\/|\.{1,2}\/)[^\s]*$/.test(s) && s.length <= COURSE_CARD_URL_MAX) return s;
    return null;
  }

  function normalizeCourseCardTags(raw) {
    let source = [];
    if (Array.isArray(raw)) source = raw;
    else if (typeof raw === "string") source = raw.split(/[,，;；\n]+/);
    const out = [];
    const seen = {};
    for (const item of source) {
      let tag = String(item == null ? "" : item).trim().replace(/^#+/, "").trim();
      if (!tag) continue;
      tag = tag.slice(0, COURSE_CARD_TAG_LEN);
      const key = tag.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      out.push(tag);
      if (out.length >= COURSE_CARD_TAG_MAX) break;
    }
    return out;
  }

  function normalizeCourseCardSection(raw) {
    const section = String(raw == null ? "" : raw).trim();
    return COURSE_CARD_SECTION_ORDER.indexOf(section) >= 0 ? section : "";
  }

  function normalizeCourseCardTimestamp(raw) {
    if (raw === null || raw === undefined || raw === "") return 0;
    const text = typeof raw === "string" ? raw.trim() : raw;
    let value = raw;
    if (typeof text === "string") {
      if (!text) return 0;
      value = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
    }
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(n);
  }

  function courseCardView(row) {
    return {
      id: String((row && (row._id || row.id)) || ""),
      title: String((row && row.title) || ""),
      url: String((row && row.url) || ""),
      image: String((row && row.image) || ""),
      tags: normalizeCourseCardTags(row && row.tags),
      // 老数据没有 section，归入第一块「线上陪跑课程」。
      section: normalizeCourseCardSection(row && row.section) || "online",
      timestamp: Number(row && row.timestamp) || 0,
      createdAt: Number(row && row.createdAt) || 0,
      updatedAt: Number(row && row.updatedAt) || 0,
    };
  }

  async function listCourseCards() {
    let rows = [];
    try {
      const res = await courseCardColl().limit(1000).get();
      rows = res.data || [];
    } catch (e) {}
    return rows
      .filter((row) => row && row._id)
      .map(courseCardView)
      .filter((card) => card.title && card.url)
      .sort((a, b) => {
        const sectionA = COURSE_CARD_SECTION_ORDER.indexOf(a.section);
        const sectionB = COURSE_CARD_SECTION_ORDER.indexOf(b.section);
        if (sectionA !== sectionB) return sectionA - sectionB;
        const da = a.timestamp || a.createdAt;
        const dbTime = b.timestamp || b.createdAt;
        if (dbTime !== da) return dbTime - da;
        if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
        return b.id.localeCompare(a.id);
      });
  }

  async function saveCourseCard(event, uid) {
    if (!(await isMemberAdmin(uid))) return fail("forbidden");
    const id = String(event.id || "").trim();
    const title = String(event.title == null ? "" : event.title).trim();
    if (!title) return fail("empty_title");
    if (title.length > COURSE_CARD_TITLE_MAX) return fail("title_too_long");
    const url = normalizeCourseCardUrl(event.url);
    if (!url) return fail("invalid_url");
    const image = normalizeCourseCardImage(event.image);
    if (image === null) return fail("invalid_image");
    const tags = normalizeCourseCardTags(event.tags);
    const timestamp = normalizeCourseCardTimestamp(event.timestamp);
    if (timestamp === null) return fail("invalid_timestamp");
    const section = normalizeCourseCardSection(event.section);
    if (!section) return fail("invalid_section");
    const nowMs = Date.now();
    if (id) {
      if (id.length > 128) return fail("bad_request");
      let old = null;
      try {
        const res = await courseCardColl().doc(id).get();
        old = res.data && res.data[0];
      } catch (e) {}
      if (!old) return fail("not_found");
      const patch = { title, url, image, tags, timestamp, section, updatedAt: nowMs };
      await courseCardColl().doc(id).update(patch);
      return ok({ id, course: courseCardView(Object.assign({}, old, patch)) });
    }
    const doc = {
      title,
      url,
      image,
      tags,
      timestamp,
      section,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const added = await courseCardColl().add(doc);
    return ok({ id: added.id, course: courseCardView(Object.assign({ _id: added.id }, doc)) });
  }

  async function deleteCourseCard(event, uid) {
    if (!(await isMemberAdmin(uid))) return fail("forbidden");
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("bad_request");
    let row = null;
    try {
      const res = await courseCardColl().doc(id).get();
      row = res.data && res.data[0];
    } catch (e) {}
    if (!row) return fail("not_found");
    await courseCardColl().doc(id).remove();
    return ok({ id, deleted: true });
  }

  /** 公开分享页：只凭 shareId 读一条未删除的笔记，不需要登录。 */
  async function publicNoteGet(event) {
    const shareId = String(event.shareId || "").trim();
    if (!shareId || shareId.length > 64) return fail("not_found");
    try {
      const { data } = await tradeNoteColl()
        .where({ shareId, deletedAt: 0 })
        .limit(1)
        .get();
      const n = data && data[0];
      if (!n) return fail("not_found");
      const content = await noteResolveImages(n.content, n.ownerUserId);
      return ok({
        note: {
          title: n.title || "",
          content,
          contentFormat: "html",
          lineHeight: Number(n.lineHeight) || 1.75,
          createdAt: n.createdAt || n.updatedAt || 0,
        },
      });
    } catch (e) {
      console.error("[trade] publicNoteGet error:", e && e.message ? e.message : e);
      return fail("not_found");
    }
  }

  /**
   * 返回 undefined 表示不是交易类 action，交给 index.js 原有的 switch。
   * 其余一律返回要直接 return 给调用方的对象。
   */
  return async function handle(action, event, uid) {
    if (typeof action !== "string" || !action.startsWith("trade")) return undefined;

    try {
      await ensureCollections();

      // 分享出去的笔记页是公开的：只认 shareId，先于会话校验。
      if (action === "tradeNotePublicGet") return await publicNoteGet(event);

      // 网站不开放注册：账号只能由管理员在「成员管理」里添加。
      // （App 的 registerWithAccount 是 App 自己的注册入口，不经过这里。）
      if (action === "tradeRegister") return fail("registration_disabled");
      if (action === "tradeLogin") return await login(event);
      if (action === "tradeResetPasswordByPhone") {
        return await resetPasswordByPhone(event);
      }

      // 找回密码时用户还没登录，所以邮箱相关动作先于会话校验；
      // 只有「绑定邮箱」这一路需要登录态。
      if (action === "tradeEmailCode" || action === "tradeEmailConfirm") {
        if (event.scene === "register") return fail("registration_disabled");
        const needLogin = event.scene !== "reset" && event.scene !== "register";
        const session = needLogin ? await resolveSession(event.token) : null;
        if (action === "tradeEmailCode") return await emailCode(event, session && session.uid);
        return await emailConfirm(event, session && session.uid);
      }

      const session = await resolveSession(event.token);
      if (!session) return fail("unauthorized");
      const me = session.uid;
      const token = String(event.token || "");

      if (action === "tradeLogout") {
        try {
          await sessions().doc(token).remove();
        } catch (e) {}
        return ok({ loggedOut: true });
      }

      // 旧注册账号的已有会话也立即失效，必须重新用成员管理的账号登录。
      const sessionAccount = await findAccountByUid(me);
      const sessionAdmin = await isMemberAdmin(me);
      if (!(sessionAccount && sessionAccount.member === true) && !sessionAdmin) {
        try {
          await sessions().doc(token).remove();
        } catch (e) {}
        return fail("unauthorized");
      }

      await getOrCreateAccount(me);

      // ==================== 网课报名管理（仅管理员） ====================
      // 报名提醒角标：待处理（新人报名）数量；只有课程管理员 randeng 能拿到。
      if (action === "tradeCourseAdminPendingCount") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        return ok({ pendingCount: await coursePendingSignupCount() });
      }

      if (action === "tradeCourseAdminList") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        const signupsRes = await db.collection("courseSignups").limit(1000).get();
        const rawSignups = signupsRes.data || [];
        const signups = rawSignups.map((s) => ({
          id: s._id,
          name: s.name || "",
          phone: s.phone || "",
          referrerName: s.referrerName || "",
          referrerPhone: s.referrerPhone || "",
          session: s.session || "",
          price: Number(s.price) || 0,
          status: s.status || "pending",
          createdAt: s.createdAt || 0,
        })).sort((a, b) => b.createdAt - a.createdAt);
        return ok({
          signups,
          pendingCount: rawSignups.filter((s) => courseIsPendingStatus(s && s.status)).length,
          registrationOpen: await courseRegistrationOpen(),
          sessionThreshold: COURSE_SESSION_THRESHOLD,
          sessionStats: courseSessionStats(rawSignups, Date.now()),
        });
      }

      // 管理员给报名记录指定 / 修改上课场次；session 传空串表示「未选场次」。
      // 不会改 updatedAt：旧数据没有 paidAt 时用它当付费时间兜底，不能因为改场次而变。
      if (action === "tradeCourseAdminSession") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        const id = String(event.id || "");
        const session = String(event.session || "").trim();
        if (!id) return fail("bad_request");
        if (session && !courseSessionByKey(session)) return fail("bad_request");
        const { data } = await db.collection("courseSignups").doc(id).get();
        const row = data && data[0];
        if (!row) return fail("not_found");
        await db.collection("courseSignups").doc(id).update({ session });
        return ok({ id, session });
      }

      if (action === "tradeCourseAdminRegistration") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        const open = event.open === true;
        await db.collection("courseRegistration").doc("global").set({
          open,
          updatedAt: Date.now(),
        });
        return ok({ registrationOpen: open });
      }

      if (action === "tradeCourseAdminStatus") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        const id = String(event.id || "");
        let status = String(event.status || "");
        if (status === "confirmed") status = "paid";
        if (status === "contacted") status = "pending";
        if (!id) return fail("bad_request");
        if (["pending", "paid", "cancelled"].indexOf(status) < 0) {
          return fail("bad_request");
        }
        const { data } = await db.collection("courseSignups").doc(id).get();
        const row = data && data[0];
        if (!row) return fail("not_found");
        const ts = Date.now();
        const wasPaid = row.status === "paid" || row.status === "confirmed";
        const patch = { status, updatedAt: ts };
        if (status === "paid" && !wasPaid) patch.paidAt = ts;
        await db.collection("courseSignups").doc(id).update(patch);
        if (status === "paid" && !wasPaid) {
          // 学员被标记为已付费后，按手机号把一年服务期写到对应的成员账号；
          // 已经有未到期的手工期限时不覆盖。
          await applyCoursePaidMemberService(row, ts);
        }
        return ok({ id, status });
      }

      // 报名列表「加入成员」：自动成为成员，服务期限从加入当天起 1 年（同时把报名标为已付费）。
      if (action === "tradeCourseAdminJoinMember") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        return await adminJoinCourseMember(event, me);
      }

      if (action === "tradeCourseAdminDelete") {
        if (!(await isCourseAdmin(me))) return fail("forbidden");
        const id = String(event.id || "");
        if (!id) return fail("bad_request");
        const { data } = await db.collection("courseSignups").doc(id).get();
        const row = data && data[0];
        if (!row) return fail("not_found");
        await db.collection("courseSignups").doc(id).remove();
        return ok({ id });
      }

      if (action === "tradeAccountGet") {
        const account = await accountView(me);
        if (!account) return fail("account_not_found");
        return ok({ account });
      }

      // 年费续费：学员自己点「已付费」后，服务期限顺延一年
      // （还在有效期内就接在原到期日后面；已过期 / 未开通就从今天起算一年）。
      // 价格按当前网课报名的同一套公式（累计已付费人数对应的最新价）记录。
      if (action === "tradeServiceRenew") {
        const acc = await findAccountByUid(me);
        if (!acc) return fail("account_not_found");
        if (acc.member !== true) return fail("not_member");
        const curExpires = String(acc.serviceExpiresOn || "");
        if (event.expectedExpiresOn !== undefined &&
            String(event.expectedExpiresOn || "") !== curExpires) {
          return fail("service_changed");
        }
        const ts = Date.now();
        const today = todayKey();
        const oldStart = isDateKey(acc.serviceStartedOn) ? acc.serviceStartedOn : "";
        const oldExpires = isDateKey(curExpires) ? curExpires : "";
        const active = !!oldExpires && oldExpires >= today;
        const nextStart = active ? (oldStart || today) : today;
        const nextExpires = oneYearAfterDateKey(active ? oldExpires : today);
        const price = await currentCoursePrice();
        await db.collection("userAccounts").doc(acc._id).update({
          serviceStartedOn: nextStart,
          serviceExpiresOn: nextExpires,
          serviceReminderReadOn: "",
          serviceRenewedAt: ts,
          serviceRenewPrice: price,
          updatedAt: ts,
        });
        try {
          await db.collection("serviceRenewals").add({
            uid: me,
            username: acc.username || "",
            phone: acc.phone || "",
            price,
            oldExpiresOn: oldExpires,
            serviceStartedOn: nextStart,
            serviceExpiresOn: nextExpires,
            createdAt: ts,
          });
        } catch (e) {}
        return ok({
          renewed: true,
          price,
          oldExpiresOn: oldExpires,
          serviceStartedOn: nextStart,
          serviceExpiresOn: nextExpires,
        });
      }

      // 学员在「消息」里把年费续费提醒标为已读：记下这次提醒对应的到期日，
      // 同一个到期日不再重复提醒；续费或管理员改期后到期日变了会重新提醒。
      if (action === "tradeServiceReminderRead") {
        const acc = await findAccountByUid(me);
        if (!acc) return fail("account_not_found");
        const expiresOn = String(event.expiresOn || "").trim();
        if (!expiresOn || expiresOn !== String(acc.serviceExpiresOn || "")) {
          return fail("service_changed");
        }
        await db.collection("userAccounts").doc(acc._id).update({
          serviceReminderReadOn: expiresOn,
          updatedAt: Date.now(),
        });
        return ok({ expiresOn });
      }

      // ==================== 我的课程卡片 ====================
      // 列表：所有登录成员可见；新增 / 编辑 / 删除：仅管理员。
      if (action === "tradeCourseCardList") {
        return ok({ courses: await listCourseCards() });
      }
      if (action === "tradeCourseCardAdminList") {
        if (!(await isMemberAdmin(me))) return fail("forbidden");
        return ok({ courses: await listCourseCards() });
      }
      if (action === "tradeCourseCardSave") {
        return await saveCourseCard(event, me);
      }
      if (action === "tradeCourseCardDelete") {
        return await deleteCourseCard(event, me);
      }

      if (action === "tradePasswordChange") {
        return await changePassword(me, token, event);
      }

      if (action.indexOf("tradeAdmin") === 0) {
        if (!(await isMemberAdmin(me))) return fail("forbidden");
        if (action === "tradeAdminMembers") return await adminListMembers(event);
        if (action === "tradeAdminMemberAdd") return await adminAddMember(event, me);
        if (action === "tradeAdminMemberUpdate") return await adminUpdateMember(event, me);
        if (action === "tradeAdminMembersBatch") return await adminBatchMembers(event, me);
        if (action === "tradeAdminMemberResetPassword") {
          return await adminResetMemberPassword(event);
        }
        if (action === "tradeAdminMemberSetDisabled") {
          return await adminSetMemberDisabled(event, me);
        }
        return fail("unknown_action");
      }

      if (action === "tradeState") {
        // 历史数据兼容：同方向的多笔持仓先并成一单，再返回给前端
        await consolidatePositions(me);
        const account = await snapshot(me);
        // 带上绑定邮箱（未脱敏，就是用户自己的），前端菜单里显示成 ab***@qq.com
        let boundEmail = "";
        try {
          const { data } = await db
            .collection("userAccounts")
            .where({ uid: me })
            .limit(1)
            .get();
          const rec = data && data[0];
          if (rec) boundEmail = String(rec.email || "");
          // 网页绑定过的邮箱也有一份 uid→邮箱 的映射
          if (!boundEmail) {
            const { data: ed } = await emails().where({ uid: me }).limit(1).get();
            const e = ed && ed[0];
            if (e && e.email) boundEmail = String(e.email);
          }
        } catch (e) {}

        if (boundEmail) account.email = boundEmail;
        return ok({ account });
      }

      // ==================== 交易复盘（按登录账号 uid 存云端） ====================
      // 交易记录（tradeFills）本来就在云端；这里补上复盘正文和重置资金事件，
      // 全部按 uid 归属，不再读 / 写浏览器 localStorage。
      if (action === "tradeReviewGet") {
        const reviewMap = {};
        try {
          const res = await db
            .collection("tradeReviews")
            .where({ uid: me })
            .limit(1000)
            .get();
          for (const row of res.data || []) {
            if (!row || !row.tradeId) continue;
            reviewMap[String(row.tradeId)] = {
              html: String(row.html || ""),
              at: Number(row.updatedAt) || 0,
            };
          }
        } catch (e) {}
        let resetEvents = [];
        try {
          const res = await db
            .collection("tradeResetEvents")
            .where({ uid: me })
            .limit(1000)
            .get();
          resetEvents = (res.data || [])
            .filter((r) => r && Number.isFinite(+r.at))
            .map((r) => ({ at: +r.at, amount: Number(r.amount) || 0 }))
            .sort((a, b) => a.at - b.at);
        } catch (e) {}
        return ok({
          account: await snapshot(me),
          reviews: reviewMap,
          resets: resetEvents,
        });
      }

      if (action === "tradeReviewSave") {
        const tradeId = String(event.tradeId || "").trim();
        if (!tradeId || tradeId.length > 128) return fail("bad_request");
        const rawHtml = String(event.html == null ? "" : event.html);
        if (rawHtml.length > REVIEW_MAX_HTML * 2) return fail("review_too_large");
        const html = sanitizeReviewHtml(rawHtml);
        if (html.length > REVIEW_MAX_HTML) return fail("review_too_large");
        const nowMs = Date.now();
        let existing = null;
        try {
          const res = await db
            .collection("tradeReviews")
            .where({ uid: me, tradeId })
            .limit(1)
            .get();
          existing = res.data && res.data[0] ? res.data[0] : null;
        } catch (e) {
          return fail("server_error");
        }
        if (existing && existing._id) {
          await db.collection("tradeReviews").doc(existing._id).update({
            html,
            size: html.length,
            updatedAt: nowMs,
          });
        } else {
          await db.collection("tradeReviews").add({
            uid: me,
            tradeId,
            html,
            size: html.length,
            createdAt: nowMs,
            updatedAt: nowMs,
          });
        }
        return ok({ saved: true, tradeId, at: nowMs, size: html.length });
      }

      // 画线（直线/自由画线）跨设备保存：按 uid 存一份 JSON
      if (action === "tradeDrawGet") {
        try {
          const { data } = await draws().doc(me).get();
          const rec = data && data[0];
          return ok({ drawings: rec && Array.isArray(rec.drawings) ? rec.drawings : [] });
        } catch (e) {
          return ok({ drawings: [] });
        }
      }

      if (action === "tradeDrawSet") {
        const list = Array.isArray(event.drawings) ? event.drawings : [];
        let size = 0;
        try { size = JSON.stringify(list).length; } catch (e) { return fail("bad_request"); }
        if (size > 200000) return fail("too_large");
        await ensureCollections();
        await draws().doc(me).set({
          uid: me,
          drawings: list,
          size,
          updatedAt: Date.now(),
        });
        return ok({ saved: true, size });
      }

      // 自选列表跨设备同步：按 uid 存一份代码数组
      if (action === "tradeWatchGet") {
        try {
          const { data } = await db.collection("tradeWatch").doc(me).get();
          const rec = data && data[0];
          return ok({ watch: rec && Array.isArray(rec.watch) ? rec.watch : [] });
        } catch (e) {
          return ok({ watch: [] });
        }
      }

      if (action === "tradeWatchSet") {
        const raw = Array.isArray(event.watch) ? event.watch : [];
        const list = [];
        const seen = {};
        for (const item of raw) {
          const sym = String(item || "").trim().toUpperCase();
          if (!sym || sym.length > 32 || seen[sym]) continue;
          seen[sym] = 1;
          list.push(sym);
          if (list.length >= 200) break;
        }
        await ensureCollections();
        await db.collection("tradeWatch").doc(me).set({
          uid: me,
          watch: list,
          size: list.length,
          updatedAt: Date.now(),
        });
        return ok({ saved: true, count: list.length });
      }

      // ==================== 交易笔记（网页端私有） ====================

      if (action === "tradeNoteList") {
        await sweepStaleNoteUploads();
        await cleanupUserNoteUploads(me);
        const pageSize = Math.min(
          Math.max(Number(event.pageSize) || NOTE_PAGE_SIZE, 1),
          100
        );
        const offset = Math.max(0, Math.floor(Number(event.offset) || 0));
        const { data } = await tradeNoteColl()
          .where({ ownerUserId: me, deletedAt: 0 })
          .orderBy("createdAt", "desc")
          .orderBy("_id", "desc")
          .skip(offset)
          .limit(pageSize)
          .get();
        const rows = data || [];
        const list = rows.map((n) => ({
          noteId: n._id,
          title: n.title || "",
          preview:
            n.preview != null && n.preview !== ""
              ? n.preview
              : noteHtmlToText(n.content).slice(0, 120),
          imageCount:
            Number(n.imageCount) ||
            (Array.isArray(n.images) ? n.images.length : 0),
          createdAt: n.createdAt || n.updatedAt || 0,
          updatedAt: n.updatedAt || 0,
        }));
        const usage = await noteUsage(me);
        return ok({
          notes: list,
          // 条数不设上限，前端按 offset 一页页取；取满一页就还有下一页。
          nextOffset: rows.length === pageSize ? offset + rows.length : null,
          usage: {
            count: usage.count,
            bytes: usage.bytes,
            images: usage.images,
            limitBytes: NOTE_QUOTA_BYTES,
          },
        });
      }

      if (action === "tradeNoteGet") {
        const id = String(event.noteId || "");
        if (!id) return fail("bad_request");
        const { data } = await tradeNoteColl().doc(id).get();
        const n = data && data[0];
        if (!n || n.ownerUserId !== me || n.deletedAt) return fail("not_found");
        const images = noteNormalizeImages(me, n.images);
        const html =
          n.contentFormat === "html"
            ? await noteResolveImages(n.content, me)
            : n.content || "";
        return ok({
          note: {
            noteId: n._id,
            title: n.title || "",
            content: html,
            // 老笔记没有 contentFormat，按纯文字渲染；新笔记统一存清洗后的 HTML。
            contentFormat: n.contentFormat === "html" ? "html" : "text",
            lineHeight: Number(n.lineHeight) || 1.75,
            images: images.map((im) => ({
              fileId: im.fileId,
              size: im.size,
            })),
            createdAt: n.createdAt || 0,
            updatedAt: n.updatedAt || 0,
          },
        });
      }

      if (action === "tradeNoteSave") {
        if (
          rateLimited("note-save-min:" + me, 60 * 1000, NOTE_SAVE_LIMIT_MIN) ||
          rateLimited("note-save-hour:" + me, 60 * 60 * 1000, NOTE_SAVE_LIMIT_HOUR)
        ) {
          return fail("rate_limited");
        }
        await sweepStaleNoteUploads();
        const title = String(event.title == null ? "" : event.title)
          .trim()
          .slice(0, NOTE_MAX_TITLE);
        // 正文是 contenteditable 的 HTML；先清洗再存，图片按正文里的
        // <img data-file-id> 顺序提取，不再用单独的图片数组决定数量/顺序。
        const content = sanitizeNoteHtml(
          String(event.content == null ? "" : event.content),
          me
        );
        const contentText = noteHtmlToText(content);
        const lineHeight = Math.min(
          3,
          Math.max(1, Math.round((Number(event.lineHeight) || 1.75) * 100) / 100)
        );
        const meta = noteNormalizeImages(me, event.images);
        const sizeMap = {};
        meta.forEach((im) => {
          sizeMap[im.fileId] = im.size;
        });
        const images = noteExtractImageIds(content)
          .filter((id) => noteImageIdOk(me, id))
          .map((id) => ({ fileId: id, size: sizeMap[id] || 0 }));
        if (!title && !contentText && images.length === 0) {
          return fail("empty_note");
        }
        const nowMs = Date.now();
        const imageBytes = images.reduce(
          (sum, im) => sum + Math.max(0, Number(im && im.size) || 0),
          0
        );
        const imageCount = images.length;
        const preview = contentText.slice(0, 120);
        const id = String(event.noteId || "");
        if (id) {
          const { data } = await tradeNoteColl().doc(id).get();
          const old = data && data[0];
          if (!old || old.ownerUserId !== me || old.deletedAt) {
            return fail("not_found");
          }
          const keep = new Set(images.map((im) => im.fileId));
          const removed = (Array.isArray(old.images) ? old.images : [])
            .map((im) => String((im && im.fileId) || ""))
            .filter((f) => f && !keep.has(f));
          await tradeNoteColl().doc(id).update({
            title,
            content,
            contentFormat: "html",
            lineHeight,
            preview,
            images,
            imageBytes,
            imageCount,
            updatedAt: nowMs,
          });
          if (removed.length) await noteDeleteFiles(removed);
          await syncCommunityNote(
            Object.assign({}, old, {
              _id: id,
              title,
              content,
              preview,
              images,
              imageCount,
              updatedAt: nowMs,
            }),
            String(old.shareId || "")
          );
          await settleNoteUploads(me, images.map((im) => im.fileId));
          return ok({
            noteId: id,
            title,
            preview,
            imageCount,
            createdAt: old.createdAt || 0,
            updatedAt: nowMs,
            usage: await noteUsage(me),
          });
        }
        const res = await tradeNoteColl().add({
          ownerUserId: me,
          title,
          content,
          contentFormat: "html",
          lineHeight,
          preview,
          images,
          imageBytes,
          imageCount,
          createdAt: nowMs,
          updatedAt: nowMs,
          deletedAt: 0,
        });
        await settleNoteUploads(me, images.map((im) => im.fileId));
        return ok({
          noteId: (res && (res.id || res._id)) || "",
          title,
          preview,
          imageCount,
          createdAt: nowMs,
          updatedAt: nowMs,
          usage: await noteUsage(me),
        });
      }

      if (action === "tradeNoteDelete") {
        const id = String(event.noteId || "");
        if (!id) return fail("bad_request");
        const { data } = await tradeNoteColl().doc(id).get();
        const n = data && data[0];
        if (!n || n.ownerUserId !== me) return fail("not_found");
        // 软删除：进回收站，图片先留着，彻底删除时才删云存储。
        await tradeNoteColl().doc(id).update({ deletedAt: Date.now() });
        if (n.communityPostId) {
          try {
            await tradeQaColl()
              .doc(String(n.communityPostId))
              .update({ deleted: true, updatedAt: Date.now() });
          } catch (e) {}
        }
        return ok({ deleted: true, trashed: true, usage: await noteUsage(me) });
      }

      if (action === "tradeNoteRestore") {
        const id = String(event.noteId || "");
        if (!id) return fail("bad_request");
        const { data } = await tradeNoteColl().doc(id).get();
        const n = data && data[0];
        if (!n || n.ownerUserId !== me || !n.deletedAt) return fail("not_found");
        await tradeNoteColl().doc(id).update({
          deletedAt: 0,
          updatedAt: Date.now(),
        });
        if (n.communityPostId) {
          try {
            await tradeQaColl()
              .doc(String(n.communityPostId))
              .update({ deleted: false, updatedAt: Date.now() });
          } catch (e) {}
        }
        return ok({ restored: true, usage: await noteUsage(me) });
      }

      if (action === "tradeNotePurge") {
        const id = String(event.noteId || "");
        if (!id) return fail("bad_request");
        const { data } = await tradeNoteColl().doc(id).get();
        const n = data && data[0];
        if (!n || n.ownerUserId !== me) return fail("not_found");
        await tradeNoteColl().doc(id).remove();
        if (n.communityPostId) {
          try {
            await tradeQaColl()
              .doc(String(n.communityPostId))
              .update({ deleted: true, updatedAt: Date.now() });
          } catch (e) {}
        }
        const ids = (n.images || []).map((im) => im && im.fileId);
        await noteDeleteFiles(ids.concat(noteExtractImageIds(n.content)));
        return ok({ purged: true, usage: await noteUsage(me) });
      }

      if (action === "tradeNoteTrashList") {
        const pageSize = Math.min(
          Math.max(Number(event.pageSize) || NOTE_PAGE_SIZE, 1),
          100
        );
        const offset = Math.max(0, Math.floor(Number(event.offset) || 0));
        const { data } = await tradeNoteColl()
          .where({ ownerUserId: me, deletedAt: _.gt(0) })
          .orderBy("deletedAt", "desc")
          .orderBy("_id", "desc")
          .skip(offset)
          .limit(pageSize)
          .get();
        const rows = data || [];
        return ok({
          notes: rows.map((n) => ({
            noteId: n._id,
            title: n.title || "",
            createdAt: n.createdAt || n.updatedAt || 0,
            deletedAt: n.deletedAt || 0,
            imageCount:
              Number(n.imageCount) ||
              (Array.isArray(n.images) ? n.images.length : 0),
          })),
          nextOffset: rows.length === pageSize ? offset + rows.length : null,
          usage: await noteUsage(me),
        });
      }

      if (action === "tradeNoteShare") {
        const id = String(event.noteId || "");
        if (!id) return fail("bad_request");
        const { data } = await tradeNoteColl().doc(id).get();
        const n = data && data[0];
        if (!n || n.ownerUserId !== me || n.deletedAt) {
          return fail("not_found");
        }
        let shareId = String(n.shareId || "");
        if (!shareId) {
          shareId = crypto.randomBytes(12).toString("hex");
          await tradeNoteColl().doc(id).update({
            shareId,
            sharedAt: Date.now(),
          });
        }
        return ok({
          shareId,
          url: "https://aibuilder.top/note.html?s=" + shareId,
        });
      }

      if (action === "tradeNoteShareCommunity") {
        const id = String(event.noteId || "");
        if (!id) return fail("bad_request");
        const { data } = await tradeNoteColl().doc(id).get();
        const n = data && data[0];
        if (!n || n.ownerUserId !== me || n.deletedAt) {
          return fail("not_found");
        }
        const now = Date.now();
        let shareId = String(n.shareId || "");
        if (!shareId) {
          shareId = crypto.randomBytes(12).toString("hex");
          await tradeNoteColl().doc(id).update({
            shareId,
            sharedAt: now,
          });
          n.shareId = shareId;
        }

        let existing = null;
        const oldPostId = String(n.communityPostId || "");
        if (oldPostId) {
          try {
            const oldPost = await tradeQaColl().doc(oldPostId).get();
            existing = oldPost.data && oldPost.data[0] ? oldPost.data[0] : null;
          } catch (e) {}
        }
        if (!existing) {
          try {
            const res = await tradeQaColl()
              .where({ sourceType: "tradeNote", noteId: id })
              .limit(10)
              .get();
            const rows = res.data || [];
            existing = rows.find((q) => q && q.deleted !== true) || rows[0] || null;
          } catch (e) {}
        }

        let acc = null;
        try {
          acc = await findAccountByUid(me);
        } catch (e) {}
        const authorName = acc && acc.username ? String(acc.username) : "";
        const snapshot = noteCommunitySnapshot(n, shareId, now);
        let qid = "";
        if (existing && existing._id) {
          qid = String(existing._id);
          await tradeQaColl()
            .doc(qid)
            .update(
              Object.assign({}, snapshot, {
                authorUid: me,
                authorName: authorName || existing.authorName || "",
                deleted: false,
                updatedAt: now,
              })
            );
        } else {
          const added = await tradeQaColl().add(
            Object.assign({}, snapshot, {
              kind: "post",
              authorUid: me,
              authorName,
              createdAt: now,
              updatedAt: now,
              lastReplyAt: 0,
              replyCount: 0,
              coachReplied: false,
              likeCount: 0,
              viewCount: 0,
              deleted: false,
            })
          );
          qid = String((added && (added.id || added._id)) || "");
        }
        if (!qid) return fail("server_error");
        await tradeNoteColl().doc(id).update({
          communityPostId: qid,
          communitySharedAt: now,
        });
        return ok({
          shareId,
          url: "https://aibuilder.top/note.html?s=" + shareId,
          communityId: qid,
          communityUrl:
            "https://aibuilder.top/questions/detail.html?id=" +
            encodeURIComponent(qid),
          sharedAt: now,
        });
      }

      if (action === "tradeAvatarGet") {
        try {
          const { data } = await db.collection("tradeProfiles").doc(me).get();
          const rec = data && data[0];
          return ok({ avatar: rec && rec.avatar ? String(rec.avatar) : "" });
        } catch (e) {
          return ok({ avatar: "" });
        }
      }

      if (action === "tradeAvatarSet") {
        const raw = String(event.avatar || "");
        if (!/^data:image\/(jpeg|png|webp);base64,/i.test(raw)) {
          return fail("bad_image");
        }
        if (raw.length > 60000) return fail("too_large");
        await db.collection("tradeProfiles").doc(me).set({
          avatar: raw,
          updatedAt: Date.now(),
        });
        return ok({ saved: true });
      }

      if (action === "tradeNoteUpload") {
        if (!app) return fail("storage_unavailable");
        if (
          rateLimited("note-up-min:" + me, 60 * 1000, NOTE_UPLOAD_LIMIT_MIN) ||
          rateLimited("note-up-hour:" + me, 60 * 60 * 1000, NOTE_UPLOAD_LIMIT_HOUR)
        ) {
          return fail("rate_limited");
        }
        await sweepStaleNoteUploads();
        await cleanupUserNoteUploads(me);
        const raw = String(event.data || "");
        if (!raw) return fail("empty_image");
        // base64 会膨胀 4/3；先按字符串长度挡掉超大包，别等 Buffer 分配完才发现。
        if (raw.length > Math.ceil((NOTE_IMAGE_MAX_BYTES * 4) / 3) + 16) {
          return fail("image_too_large");
        }
        let buf;
        try {
          buf = Buffer.from(raw, "base64");
        } catch (e) {
          return fail("bad_image");
        }
        if (!buf || !buf.length) return fail("empty_image");
        if (buf.length > NOTE_IMAGE_MAX_BYTES) return fail("image_too_large");
        const ext = noteImageExt(buf);
        if (!ext) return fail("bad_image");
        const usage = await noteUsage(me);
        if (usage.bytes + buf.length > NOTE_QUOTA_BYTES) {
          return fail("storage_quota");
        }
        const stamp = Date.now();
        const cloudPath =
          "tradeNotes/" +
          me +
          "/" +
          stamp +
          "_" +
          crypto.randomBytes(6).toString("hex") +
          "." +
          ext;
        const up = await app.uploadFile({ cloudPath, fileContent: buf });
        const fileId = (up && up.fileID) || "";
        if (!fileId) return fail("upload_failed");
        const uploadId = crypto.randomBytes(12).toString("hex");
        try {
          await tradeNoteUploadColl().add({
            _id: uploadId,
            ownerUserId: me,
            fileId,
            size: buf.length,
            createdAt: Date.now(),
          });
        } catch (e) {
          await noteDeleteFiles([fileId]);
          return fail("upload_failed");
        }
        // 并发上传时前面的检查可能同时通过；记完 pending 再复核一次，超了就回滚。
        try {
          const after = await noteUsage(me);
          if (after.bytes > NOTE_QUOTA_BYTES) {
            try {
              await tradeNoteUploadColl().doc(uploadId).remove();
            } catch (e) {}
            await noteDeleteFiles([fileId]);
            return fail("storage_quota");
          }
        } catch (e) {
          console.error("[trade] note upload quota recheck error:", e && e.message ? e.message : e);
        }
        return ok({ fileId, size: buf.length });
      }

      if (action === "tradeReset") {
        if (rateLimited("reset:" + me)) return fail("rate_limited");
        // 金额可自定义，默认仍是 10 万；成交记录、累计单数和胜率保留
        let amount = round(num(event.amount), 2);
        if (!Number.isFinite(amount) || amount < 100 || amount > 100000000) {
          amount = INITIAL_CASH;
        }
        await removeWhere(positions(), me);
        await removeWhere(orders(), me);
        await touchAccount(me, { cash: amount, baseCash: amount, lastPrice: 0 });
        // 复盘按「重置资金」分阶段：重置事件也跟着账号存云端，换设备一样能分阶段。
        const resetAt = Date.now();
        try {
          await db.collection("tradeResetEvents").add({
            uid: me,
            at: resetAt,
            amount,
          });
        } catch (e) {}
        return ok({ account: await snapshot(me) });
      }

      if (action === "tradeCancel") {
        const id = String(event.orderId || "");
        if (!id) return fail("bad_request");
        const { data } = await orders().doc(id).get();
        const o = data && data[0];
        if (!o || o.uid !== me) return fail("not_found");
        await orders().doc(id).remove();
        return ok({ account: await snapshot(me) });
      }

      if (action === "tradeFlatten") {
        const price = roundPrice(num(event.price));
        const bad = await checkPrice(me, price);
        if (bad) return fail(bad);
        if (rateLimited("flatten:" + me)) return fail("rate_limited");
        const { data } = await positions().where({ uid: me }).limit(1000).get();
        let closed = 0;
        for (const p of data || []) {
          if (!p || p.uid !== me) continue;
          try {
            if (!(+p.qty > 0)) {
              await positions().doc(p._id).remove();
              continue;
            }
            await closePosition(me, p, price, false, 1);
            closed += 1;
          } catch (e) {
            console.error("[trade] flatten item error:", e && e.message ? e.message : e);
          }
        }
        return ok({ account: await snapshot(me), closed });
      }

      if (action === "tradeClose") {
        const price = roundPrice(num(event.price));
        const bad = await checkPrice(me, price);
        if (bad) return fail(bad);
        const id = String(event.positionId || "");
        if (!id) return fail("bad_request");
        const { data } = await positions().doc(id).get();
        const p = data && data[0];
        if (!p || p.uid !== me) return fail("not_found");
        if (rateLimited("close:" + me)) return fail("rate_limited");
        const pct = Math.min(1, Math.max(0.01, num(event.pct) || 1));
        await closePosition(me, p, price, false, pct);
        return ok({ account: await snapshot(me) });
      }

      if (action === "tradeSync") {
        const price = num(event.price);
        const bad = await checkPrice(me, price);
        if (bad) return fail(bad);
        const changed = await matchOrders(me, price);
        return ok({ account: await snapshot(me), matched: changed });
      }

      if (action === "tradePlace") {
        const price = num(event.price);
        if (event.kind === "market") {
          const bad = await checkPrice(me, price);
          if (bad) return fail(bad);
        }
        return await openPosition(me, event, price);
      }

      return fail(`unknown action: ${action}`);
    } catch (e) {
      console.error("[trade] error:", e && e.stack ? e.stack : e);
      return fail(e && e.message ? e.message : "trade_error");
    }
  };
};
