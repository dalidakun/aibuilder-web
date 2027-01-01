/**
 * 缠学社区（网页社区，原学习提问）。
 *
 * - 必须用网页账号会话（tradeSessions 的 token）登录、且是管理员开通的学员
 *   （userAccounts.member === true）或管理员，才能读取列表 / 详情和发帖、回复、点赞。
 * - 未登录返回 unauthorized；已登录但不在成员列表返回 not_member。社区首页和详情页
 *   会据此显示「你还未登录」的登录提示，不展示任何帖子内容。
 * - 账号 randeng（uid 2083489432081543168）在社区里显示为「李艳坤」+ 角色标签「老师」；
 *   其他登录账号暂时都是「学员」。byAdmin 仍按原逻辑落库（兼容旧数据），不再作为显示名。
 * - 内容按 blocks 顺序保存图文混排：text 块是纯文本（前端 textContent 渲染，不解析
 *   HTML），image 块是浏览器压缩后的 data URL（最多 3 张 / 帖）。content 仍是所有
 *   text 块拼起来的纯文本（标签筛选 / 热榜 / 摘要用），images 仍是图片顺序数组
 *   （兼容旧客户端）。旧数据没有 blocks 时按「正文 + 图片」还原。
 * - qaQuestions 既是提问也是帖子：kind = "question" | "post"（旧数据没有 kind 时
 *   一律当提问）。帖子 / 提问下面挂 qaReplies，parentId 指向被回复的回复 id
 *   （空串 = 直接回复主帖），据此组成回复链（参考 App 菩提空间）。
 * - 列表支持两种排序（qaList 的 sort）：
 *       latest = 按主帖 createdAt 倒序（最新发布在前，可能还没有回复）
 *       hot    = 按 replyCount 倒序（回复越多越热；同回复数按 createdAt 倒序）
 *   热门话题 / 股票榜沿用 App 的累计热度公式：
 *       score = (4 + viewCount + likeCount*3 + replyCount*5) * (1 + 6/(ageHours+2))
 *   每个帖子里的每个标签只计一次；话题不含数字、长度最多 24；$股票也最多 24 字。
 *   $股票标记前不需要空格，汉字 / 字母 / 数字后面直接跟 $股票 也能识别。
 *
 * 动作（都以 qa 开头，交给 index.js 的 qaHandle）：
 *   qaList   {offset?, limit?, topic?, stock?, sort?} 成员 / 管理员；最新 / 最热 + 回复链
 *   qaPreview {}                                     公开；仅返回最多 8 条帖子的脱敏摘要，给未登录登录墙做模糊背景
 *   qaGet    {id}                                     成员 / 管理员
 *   qaUserProfile {uid? | name?, tab?, offset?, limit?} 成员 / 管理员；某用户的帖子和分享到社区的笔记
 *   qaMentionUsers {}                                 成员 / 管理员；@ 自动提示用的成员姓名 / 用户名 / 身份
 *   qaHot    {}                                       成员 / 管理员；热门 $股票 / #话题
 *   qaView   {id}                                     成员 / 管理员；浏览数 +1
 *   qaAsk    {token, content, images?, kind?}         学员 / 管理员
 *   qaReply  {token, questionId, content, images?, parentId?} 学员 / 管理员
 *   qaLike   {token, id}                              学员 / 管理员；点赞 / 取消（页面不再显示）
 *   qaInbox  {token}                                  已登录；收到的帖子回复消息
 *   qaInboxRead {token, id}                           已登录；把一条回复消息标记已读
 */
const COLLECTIONS = ["qaQuestions", "qaReplies", "qaQuestionLikes", "qaNotifications", "qaWatchPool"];

const MAX_CONTENT = 2000;
const MAX_IMAGES = 3;
const MAX_IMAGE_CHARS = 280000; // 和前端压缩上限对齐（前端 26 万字符 / 张）
const MAX_TOTAL_IMAGE_CHARS = 820000;
const MAX_TAG_LEN = 24;
const MAX_BLOCKS = 30;
const TEACHER_UID = "2083489432081543168";

let collectionsEnsured = false;

function normalizeKind(raw) {
  return raw === "post" ? "post" : "question";
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 社区显示身份：randeng（李艳坤）是老师，其他账号目前都是学员。 */
function authorRoleFor(uid, name) {
  if (String(uid || "") === TEACHER_UID) return "teacher";
  if (String(name || "").trim().toLowerCase() === "randeng") return "teacher";
  return "student";
}

// 话题：与前端高亮规则一致；只从正文取，标题（网页没有标题）不参与；# 前不需要空格或其它字符。
const TOPIC_RE = /#([^\s#，。！？,;:!?（）()]+)/g;
// 股票引用：$股票名；#、$、标点、括号都是结束边界；$ 前不需要空格或其它字符。
const STOCK_RE = /\$([^\s#$，。！？,;:!?（）()@\[\]]+)/g;

/** 正文里所有 #话题（原样：可能含数字、可能超过 24 字；热榜会再过滤）。 */
function topicTokens(text) {
  const out = [];
  const s = String(text || "");
  const re = new RegExp(TOPIC_RE.source, "g");
  let m;
  while ((m = re.exec(s)) !== null) out.push(m[1]);
  return out;
}

/** 正文里所有合法的 $股票（与热榜 / 筛选口径一致）。 */
function stockTokens(text) {
  const out = [];
  const s = String(text || "");
  const re = new RegExp(STOCK_RE.source, "g");
  let m;
  while ((m = re.exec(s)) !== null) {
    out.push(m[1]);
  }
  return out;
}

function hotTagOk(name, isStock) {
  if (!name || name.length > MAX_TAG_LEN) return false;
  if (!isStock && /\d/.test(name)) return false; // 数字开头的话题不入榜（同 App）
  return true;
}

/** 标签累计热度（与 App 菩提空间 getHotDiscussions 的公式一致）。 */
function tagHeat(q, now) {
  const ageHours = Math.max(0, (now - (num(q.createdAt) || now)) / 3600000);
  const engagement =
    4 + num(q.viewCount) + num(q.likeCount) * 3 + num(q.replyCount) * 5;
  return engagement * (1 + 6 / (ageHours + 2));
}

module.exports = function createQuestions(deps) {
  const db = deps.db;
  const ok = deps.ok;
  const fail = deps.fail;

  const questions = () => db.collection("qaQuestions");
  const replies = () => db.collection("qaReplies");
  const likes = () => db.collection("qaQuestionLikes");
  const notifications = () => db.collection("qaNotifications");
  const watchPool = () => db.collection("qaWatchPool");
  const sessions = () => db.collection("tradeSessions");

  async function ensureCollections() {
    if (collectionsEnsured) return;
    for (const name of COLLECTIONS) {
      try {
        await db.createCollection(name);
      } catch (e) {
        // 已存在或无权限都继续，后面真实读写会暴露问题。
      }
    }
    collectionsEnsured = true;
  }

  // ---------------- 会话 / 账号 ----------------

  /** tradeSessions 是网页登录的会话表（_id = token），和 trade.js 共用。 */
  async function resolveSession(token) {
    if (!token || typeof token !== "string" || token.length < 20) return null;
    try {
      const { data } = await sessions().doc(token).get();
      const s = data && data[0];
      if (!s) return null;
      if (Number(s.expiresAt) < Date.now()) {
        try {
          await sessions().doc(token).remove();
        } catch (e) {}
        return null;
      }
      return s;
    } catch (e) {
      return null;
    }
  }

  async function optionalUid(event) {
    if (!event || !event.token) return "";
    const s = await resolveSession(event.token);
    return s ? String(s.uid || "") : "";
  }

  async function findAccount(uid) {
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

  /** 管理员：admins 集合登记的 uid，或账号名 randeng（和 trade.js / App 一致）。 */
  async function isAdminUid(uid) {
    if (!uid) return false;
    try {
      const { data } = await db
        .collection("admins")
        .where({ uid })
        .limit(1)
        .get();
      if (data && data.length) return true;
    } catch (e) {}
    const acc = await findAccount(uid);
    return !!(acc && String(acc.username || "").toLowerCase() === "randeng");
  }

  function canParticipate(acc, admin) {
    return admin === true || !!(acc && acc.member === true);
  }

  // ---------------- @提醒 ----------------

  /** 从正文中取 @用户名；用户可以是老师 / 教练 / 学员 / 管理员。 */
  function mentionTokens(text) {
    const out = [];
    const s = String(text || "");
    const re = /[@＠]([A-Za-z0-9_\u4e00-\u9fa5]{2,})/g;
    let m;
    while ((m = re.exec(s))) {
      // 邮箱等 a@b 不算提醒。
      if (m.index > 0 && /[A-Za-z0-9_]/.test(s.charAt(m.index - 1))) continue;
      out.push(m[1]);
    }
    return out;
  }

  /**
   * 解析正文里真实存在、仍可进入社区且未停用的账号。
   * 取最长用户名前缀，支持“@张三你好”这种后面紧跟正文的写法；
   * 李艳坤是老师 randeng 的显示名，也一并支持。
   */
  async function resolveMentionAccounts(text, actorUid) {
    const tokens = mentionTokens(text);
    if (!tokens.length) return [];
    let accounts = [];
    let admins = [];
    try {
      const res = await db.collection("userAccounts").limit(1000).get();
      accounts = res.data || [];
    } catch (e) {
      return [];
    }
    try {
      const res = await db.collection("admins").limit(1000).get();
      admins = res.data || [];
    } catch (e) {}
    const adminUids = new Set(admins.map((a) => String((a && a.uid) || "")));
    const candidates = [];
    for (const acc of accounts) {
      if (!acc || !acc.uid || acc.disabled === true) continue;
      const isAdmin =
        adminUids.has(String(acc.uid)) ||
        String(acc.username || "").toLowerCase() === "randeng";
      if (!canParticipate(acc, isAdmin)) continue;
      const names = [String(acc.username || "")];
      if (String(acc.username || "").toLowerCase() === "randeng") names.push("李艳坤");
      for (const name of names) {
        if (name.length >= 2) candidates.push({ acc, name: name.toLowerCase() });
      }
    }
    const out = [];
    const seen = new Set();
    for (const token of tokens) {
      const lower = token.toLowerCase();
      let best = null;
      for (const c of candidates) {
        if (lower.indexOf(c.name) !== 0) continue;
        if (!best || c.name.length > best.name.length) best = c;
      }
      if (!best) continue;
      const uid = String(best.acc.uid);
      if (uid === String(actorUid || "") || seen.has(uid)) continue;
      seen.add(uid);
      out.push(best.acc);
    }
    return out;
  }

  /** @ 输入提示：仍可进入社区的成员 / 管理员（只返回显示名、用户名和身份，不返回手机号等）。 */
  async function mentionUsers() {
    let accounts = [];
    let admins = [];
    try {
      const res = await db.collection("userAccounts").limit(1000).get();
      accounts = res.data || [];
    } catch (e) {
      return fail("load_failed");
    }
    try {
      const res = await db.collection("admins").limit(1000).get();
      admins = res.data || [];
    } catch (e) {}
    const adminUids = new Set(admins.map((a) => String((a && a.uid) || "")));
    const out = [];
    const seen = new Set();
    for (const acc of accounts) {
      if (!acc || !acc.uid || acc.disabled === true) continue;
      const uid = String(acc.uid);
      if (seen.has(uid)) continue;
      const username = String(acc.username || "").trim();
      if (!username) continue;
      const isAdmin =
        adminUids.has(uid) || username.toLowerCase() === "randeng";
      if (!canParticipate(acc, isAdmin)) continue;
      seen.add(uid);
      const role = authorRoleFor(uid, username);
      out.push({
        uid,
        name: role === "teacher" ? "李艳坤" : username,
        username,
        role,
      });
    }
    out.sort((a, b) => {
      if (a.role !== b.role) return a.role === "teacher" ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
    return ok({ users: out });
  }

  /** 会收到「提问」消息的管理员 uid：admins 集合登记的 uid + 用户名为 randeng 的账号。 */
  async function listAdminRecipientUids() {
    const uids = new Set();
    let accounts = [];
    try {
      const res = await db.collection("admins").limit(1000).get();
      for (const a of res.data || []) {
        const adminUid = String((a && a.uid) || "");
        if (adminUid) uids.add(adminUid);
      }
    } catch (e) {}
    try {
      const res = await db.collection("userAccounts").limit(1000).get();
      accounts = res.data || [];
    } catch (e) {}
    for (const acc of accounts) {
      if (acc && acc.uid && String(acc.username || "").toLowerCase() === "randeng") {
        uids.add(String(acc.uid));
      }
    }
    const disabled = new Set(
      accounts
        .filter((acc) => acc && acc.disabled === true)
        .map((acc) => String(acc.uid || ""))
    );
    return [...uids].filter((adminUid) => adminUid && !disabled.has(adminUid));
  }

  /** 学员点「提问」发帖后，给每个管理员写一条该帖子的 question 消息。 */
  async function notifyAdminsQuestion(opts) {
    const notified = new Set();
    const actorUid = String(opts.actorUid || "");
    for (const recipientUid of await listAdminRecipientUids()) {
      if (!recipientUid || recipientUid === actorUid) continue;
      try {
        await notifications().add({
          recipientUid,
          actorUid: opts.actorUid,
          actorName: opts.actorName || "",
          type: "question",
          questionId: opts.questionId || "",
          replyId: "",
          parentId: "",
          content: opts.content || "",
          imageCount: num(opts.imageCount),
          targetType: "post",
          targetTitle: String(opts.targetTitle || "").slice(0, 120),
          createdAt: opts.createdAt,
          read: false,
        });
        notified.add(recipientUid);
      } catch (e) {
        console.error("[qa] create question notification failed:", e && e.message ? e.message : e);
      }
    }
    return notified;
  }

  async function notifyMentions(opts) {
    const targets = await resolveMentionAccounts(opts.text, opts.actorUid);
    if (!targets.length) return 0;
    const skip = opts.skip || new Set();
    const isNote = opts.q && opts.q.sourceType === "tradeNote";
    const targetType = isNote ? "note" : "post";
    const targetTitle = isNote
      ? String((opts.q && opts.q.noteTitle) || "")
      : excerptOf(opts.q && opts.q.content);
    let count = 0;
    for (const acc of targets) {
      const recipientUid = String(acc.uid || "");
      if (!recipientUid || skip.has(recipientUid)) continue;
      try {
        await notifications().add({
          recipientUid,
          actorUid: opts.actorUid,
          actorName: opts.actorName || "",
          type: "mention",
          questionId: opts.questionId || "",
          replyId: opts.replyId || "",
          parentId: opts.parentId || "",
          content: opts.content || "",
          imageCount: num(opts.imageCount),
          targetType,
          targetTitle: String(targetTitle || "").slice(0, 120),
          createdAt: opts.createdAt,
          read: false,
        });
        count += 1;
      } catch (e) {
        console.error("[qa] create mention notification failed:", e && e.message ? e.message : e);
      }
    }
    return count;
  }

  // ---------------- 校验 / 频率 ----------------

  function cleanContent(raw) {
    const content = String(raw == null ? "" : raw)
      .replace(/\r\n?/g, "\n")
      .trim();
    if (content.length > MAX_CONTENT) return { error: "too_long" };
    return { content };
  }

  function cleanImages(raw) {
    if (raw == null) return { images: [] };
    if (!Array.isArray(raw)) return { error: "bad_image" };
    if (raw.length > MAX_IMAGES) return { error: "too_many_images" };
    const images = [];
    let total = 0;
    for (const it of raw) {
      const s = String(it == null ? "" : it);
      if (!/^data:image\/(jpeg|png|webp);base64,/i.test(s)) {
        return { error: "bad_image" };
      }
      if (s.length > MAX_IMAGE_CHARS) return { error: "image_too_large" };
      total += s.length;
      if (total > MAX_TOTAL_IMAGE_CHARS) return { error: "image_too_large" };
      images.push(s);
    }
    return { images };
  }

  /**
   * 图文混排的 blocks：text / image 按前端编辑器里的顺序。校验规则和旧字段一致
   * （所有 text 合计 ≤2000 字，image ≤3 张、单张 / 合计上限同 cleanImages）。
   */
  function cleanBlocks(raw) {
    if (!Array.isArray(raw)) return { error: "bad_block" };
    if (raw.length > MAX_BLOCKS) return { error: "too_long" };
    const blocks = [];
    let textTotal = 0;
    let imageTotal = 0;
    let imageCount = 0;
    for (const it of raw) {
      if (!it || typeof it !== "object") return { error: "bad_block" };
      if (it.type === "text") {
        const text = String(it.text == null ? "" : it.text)
          .replace(/\r\n?/g, "\n")
          .trim();
        if (!text) continue;
        textTotal += text.length;
        if (textTotal > MAX_CONTENT) return { error: "too_long" };
        blocks.push({ type: "text", text });
      } else if (it.type === "image") {
        const src = String(it.src == null ? "" : it.src);
        if (!/^data:image\/(jpeg|png|webp);base64,/i.test(src)) {
          return { error: "bad_image" };
        }
        imageCount += 1;
        if (imageCount > MAX_IMAGES) return { error: "too_many_images" };
        if (src.length > MAX_IMAGE_CHARS) return { error: "image_too_large" };
        imageTotal += src.length;
        if (imageTotal > MAX_TOTAL_IMAGE_CHARS) return { error: "image_too_large" };
        blocks.push({ type: "image", src });
      } else {
        return { error: "bad_block" };
      }
    }
    if (!blocks.length) return { error: "empty_content" };
    const textBlocks = blocks.filter((b) => b.type === "text").map((b) => b.text);
    const imageBlocks = blocks.filter((b) => b.type === "image").map((b) => b.src);
    return {
      blocks,
      content: textBlocks.join("\n"),
      images: imageBlocks,
    };
  }

  /** 新客户端传 blocks；旧客户端仍传 content + images，统一转成 blocks 保存。 */
  function parseContentPayload(event) {
    if (Array.isArray(event.blocks)) return cleanBlocks(event.blocks);
    const c = cleanContent(event.content);
    if (c.error) return { error: c.error };
    const img = cleanImages(event.images);
    if (img.error) return { error: img.error };
    if (!c.content && !img.images.length) return { error: "empty_content" };
    const blocks = [];
    if (c.content) blocks.push({ type: "text", text: c.content });
    for (const src of img.images) blocks.push({ type: "image", src });
    return { blocks, content: c.content, images: img.images };
  }

  // 进程内频控，和 trade.js 的做法一致（冷启动会清零，配合云函数配额够用）。
  const buckets = new Map();
  function rateLimited(key, max, windowMs) {
    const now = Date.now();
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    while (list.length && now - list[list.length - 1] > windowMs) list.pop();
    if (buckets.size > 5000) buckets.clear();
    if (list.length >= max) return true;
    list.unshift(now);
    return false;
  }

  // ---------------- 读全量（社区内容量小，内存里做热度排序 / 标签聚合） ----------------

  async function loadAll(factory) {
    let all = [];
    let skip = 0;
    while (all.length < 20000) {
      let batch = [];
      try {
        const r = await factory().orderBy("createdAt", "desc").skip(skip).limit(1000).get();
        batch = r.data || [];
      } catch (e) {
        try {
          const r = await factory().skip(skip).limit(1000).get();
          batch = r.data || [];
        } catch (e2) {
          if (skip === 0) throw e2;
          break;
        }
      }
      all = all.concat(batch);
      if (batch.length < 1000) break;
      skip += 1000;
    }
    return all;
  }

  async function loadQuestions() {
    const rows = await loadAll(questions);
    return rows.filter((q) => q && q.deleted !== true);
  }

  /** 当前仍可见的主帖（用于过滤已删除帖子 / 笔记的旧消息和未读数）。 */
  async function liveQuestionMap() {
    try {
      const map = new Map();
      for (const q of await loadQuestions()) map.set(String(q._id || ""), q);
      return map;
    } catch (e) {
      return null;
    }
  }

  async function loadReplies() {
    try {
      const rows = await loadAll(replies);
      return rows.filter((r) => r && r.deleted !== true);
    } catch (e) {
      return [];
    }
  }

  /** 帖子 / 回复里显示用户本人的头像（tradeProfiles 文档 _id = uid，avatar 是 data URL）。 */
  async function loadAvatars(uids) {
    const unique = [];
    const seen = new Set();
    for (const raw of uids || []) {
      const uid = String(raw || "");
      if (!uid || seen.has(uid)) continue;
      seen.add(uid);
      unique.push(uid);
    }
    const map = {};
    await Promise.all(unique.map(async (uid) => {
      try {
        const d = await db.collection("tradeProfiles").doc(uid).get();
        const rec = d.data && d.data[0];
        if (rec && rec.avatar) map[uid] = String(rec.avatar);
      } catch (e) {}
    }));
    return map;
  }

  // ---------------- 返回结构 ----------------

  function excerptOf(content) {
    const s = String(content || "");
    return s.length > 220 ? s.slice(0, 220) + "…" : s;
  }

  /** 存库的 blocks；旧数据没有 blocks 时按旧布局「正文在前、图片在后」还原。 */
  function storedBlocks(row) {
    let list = [];
    if (Array.isArray(row.blocks) && row.blocks.length) {
      list = row.blocks;
    } else {
      if (row.content) list.push({ type: "text", text: String(row.content) });
      for (const src of row.images || []) list.push({ type: "image", src: String(src) });
    }
    const out = [];
    for (const b of list) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "image") {
        if (b.src) out.push({ type: "image", src: String(b.src) });
      } else if (b.type === "text" || b.text != null) {
        const text = String(b.text == null ? "" : b.text);
        if (text) out.push({ type: "text", text });
      }
    }
    return out;
  }

  function questionSummary(q, extra) {
    extra = extra || {};
    const content = String(q.content || "");
    return Object.assign(
      {
        id: q._id,
        kind: normalizeKind(q.kind),
        authorUid: q.authorUid || "",
        authorName: q.authorName || "",
        authorRole: authorRoleFor(q.authorUid, q.authorName),
        authorAvatar: "",
        content,
        excerpt: excerptOf(content),
        blocks: storedBlocks(q),
        imageCount: Array.isArray(q.images) ? q.images.length : 0,
        replyCount: num(q.replyCount),
        coachReplied: q.coachReplied === true,
        likeCount: num(q.likeCount),
        viewCount: num(q.viewCount),
        liked: extra.liked === true,
        createdAt: num(q.createdAt),
        lastReplyAt: num(q.lastReplyAt),
        sourceType: q.sourceType === "tradeNote" ? "tradeNote" : "",
        noteId: q.noteId || "",
        noteShareId: q.noteShareId || "",
        noteTitle: q.noteTitle || "",
        noteExcerpt: q.noteExcerpt || "",
        noteImageCount: num(q.noteImageCount),
        noteUpdatedAt: num(q.noteUpdatedAt),
      },
      extra
    );
  }

  /** 列表里用的回复（不带图片 data URL，只给数量）；详情用 full=true。 */
  function replyView(r, opts) {
    opts = opts || {};
    if (opts.full) {
      return {
        id: r._id,
        authorUid: r.authorUid || "",
        authorName: r.authorName || "",
        authorRole: authorRoleFor(r.authorUid, r.authorName),
        authorAvatar: "",
        byAdmin: r.byAdmin === true,
        content: r.content || "",
        blocks: storedBlocks(r),
        images: Array.isArray(r.images) ? r.images : [],
        imageCount: Array.isArray(r.images) ? r.images.length : 0,
        parentId: String(r.parentId || ""),
        createdAt: num(r.createdAt),
      };
    }
    return {
      id: r._id,
      authorUid: r.authorUid || "",
      authorName: r.authorName || "",
      authorRole: authorRoleFor(r.authorUid, r.authorName),
      byAdmin: r.byAdmin === true,
      content: r.content || "",
      blocks: storedBlocks(r),
      imageCount: Array.isArray(r.images) ? r.images.length : 0,
      parentId: String(r.parentId || ""),
      createdAt: num(r.createdAt),
    };
  }

  function sortRepliesAsc(rows) {
    return rows.slice().sort((a, b) => {
      const d = num(a.createdAt) - num(b.createdAt);
      return d !== 0 ? d : String(a._id || "").localeCompare(String(b._id || ""));
    });
  }

  // ---------------- 动作 ----------------

  function requestedFilter(event) {
    const topic = String(event.topic || "").trim().slice(0, 50);
    const stock = String(event.stock || "").trim().slice(0, 50);
    if (topic) return { type: "topic", name: topic };
    if (stock) return { type: "stock", name: stock };
    return null;
  }

  /** $股票筛选：带 $ 的标签和正文里直接写的纯股票名称都算（如「燕京啤酒」等同于「$燕京啤酒」）。 */
  function textHasStockName(text, name) {
    const needle = String(name || "").trim();
    if (!needle) return false;
    return String(text || "").toLowerCase().indexOf(needle.toLowerCase()) >= 0;
  }

  function hasFilterTag(q, filter, childReplies) {
    if (!filter) return true;
    const ownContent = String(q.content || "");
    if (filter.type === "stock") {
      // $股票筛选只看原帖（含分享笔记自身的 $股票索引），不看回复正文。
      if (Array.isArray(q.noteStocks) && q.noteStocks.indexOf(filter.name) >= 0) return true;
      return textHasStockName(ownContent, filter.name);
    }
    // #话题仍保持原来的口径：原帖和回复里出现都算相关讨论。
    const texts = [ownContent];
    for (const r of childReplies || []) texts.push(String(r.content || ""));
    const content = texts.join("\n");
    if (Array.isArray(q.noteTopics) && q.noteTopics.indexOf(filter.name) >= 0) return true;
    return topicTokens(content).indexOf(filter.name) >= 0;
  }

  async function likedSetFor(uid) {
    if (!uid) return new Set();
    try {
      const res = await likes().where({ uid }).limit(1000).get();
      return new Set((res.data || []).map((x) => String(x.questionId || "")));
    } catch (e) {
      return new Set();
    }
  }

  async function listQuestions(event) {
    const filter = requestedFilter(event);
    const allQuestions = await loadQuestions();
    // 回复正文里的 #话题 仍算相关讨论；$股票筛选在 hasFilterTag 里只看原帖正文 / 笔记索引。
    const allReplies = await loadReplies();
    const byQuestion = new Map();
    for (const r of allReplies) {
      const qid = String(r.questionId || "");
      if (!byQuestion.has(qid)) byQuestion.set(qid, []);
      byQuestion.get(qid).push(r);
    }
    // $股票筛选分两类结果：
    //   1) 原帖自己带该股票 → 正常帖子卡片；
    //   2) 原帖不带、但回复提到该股票 → 单独列出「这条回复」，不把整个原帖当匹配帖子。
    const ownStockMatched = new Set();
    if (filter && filter.type === "stock") {
      for (const q of allQuestions) {
        if (hasFilterTag(q, filter, [])) ownStockMatched.add(String(q._id || ""));
      }
    }
    let rows = allQuestions.filter((q) =>
      hasFilterTag(q, filter, byQuestion.get(String(q._id || "")) || [])
    );

    const sort = event.sort === "hot"
      ? "hot"
      : event.sort === "all"
        ? "all"
        : event.sort === "teacher"
          ? "teacher"
          : "latest";
    if (sort === "teacher") {
      // 「老师」选项：只留下老师发布的帖子和分享的笔记（不区分 kind / sourceType）。
      rows = rows.filter((q) => authorRoleFor(q.authorUid, q.authorName) === "teacher");
    }
    // 自定义「人物」选项：按作者 uid 只看这个人的帖子和分享的笔记。
    const authorUid = String(event.authorUid || "").trim();
    if (authorUid) {
      if (authorUid.length > 128) return fail("bad_request");
      rows = rows.filter((q) => String(q.authorUid || "") === authorUid);
    }
    rows.sort((a, b) => {
      if (sort === "hot") {
        // 最热 = 回复次数多的在前；回复数相同再按发布 / 最后回复的新旧。
        const r = num(b.replyCount) - num(a.replyCount);
        if (r !== 0) return r;
        const lr = num(b.lastReplyAt) - num(a.lastReplyAt);
        if (lr !== 0) return lr;
      }
      if (sort === "all") {
        // 全部：最近有动静（新发布或新回复）的排前面。
        const ta = Math.max(num(a.createdAt), num(a.lastReplyAt));
        const tb = Math.max(num(b.createdAt), num(b.lastReplyAt));
        if (tb !== ta) return tb - ta;
      }
      // 最新 = 只看主帖原始发布时间（不是最后回复时间）；未回复的新帖也在最上面。
      const t = num(b.createdAt) - num(a.createdAt);
      return t !== 0 ? t : String(b._id || "").localeCompare(String(a._id || ""));
    });

    const total = rows.length;
    const offset = Math.max(0, Math.floor(Number(event.offset) || 0));
    const limit = Math.min(50, Math.max(1, Math.floor(Number(event.limit) || 20)));
    const pageRows = rows.slice(offset, offset + limit);

    let replyMatches = [];
    let replyTotal = 0;
    let replyHasMore = false;
    let replyQuestions = {};
    if (filter && filter.type === "stock") {
      const qById = new Map();
      for (const q of allQuestions) qById.set(String(q._id || ""), q);
      let replyRows = allReplies.filter((r) => {
        if (!r) return false;
        if (!textHasStockName(r.content, filter.name)) return false;
        const qid = String(r.questionId || "");
        const q = qById.get(qid);
        if (!q || ownStockMatched.has(qid)) return false;
        if (sort === "teacher" && authorRoleFor(r.authorUid, r.authorName) !== "teacher") return false;
        if (authorUid && String(r.authorUid || "") !== authorUid) return false;
        return true;
      });
      replyRows.sort((a, b) => {
        const t = num(b.createdAt) - num(a.createdAt);
        return t !== 0 ? t : String(b._id || "").localeCompare(String(a._id || ""));
      });
      replyTotal = replyRows.length;
      const replyOffset = Math.max(0, Math.floor(Number(event.replyOffset) || 0));
      const replyLimit = Math.min(30, Math.max(1, Math.floor(Number(event.replyLimit) || 10)));
      const replyPage = replyRows.slice(replyOffset, replyOffset + replyLimit);
      replyHasMore = replyOffset + replyPage.length < replyTotal;
      replyMatches = replyPage.map((r) => {
        const out = replyView(r);
        const q = qById.get(String(r.questionId || "")) || {};
        out.questionId = String(r.questionId || "");
        out.questionKind = normalizeKind(q.kind);
        out.questionSourceType = q.sourceType === "tradeNote" ? "tradeNote" : "";
        out.questionTitle =
          q.sourceType === "tradeNote"
            ? String(q.noteTitle || q.noteExcerpt || "").trim()
            : excerptOf(String(q.content || ""));
        out.questionAuthorName = q.authorName || "";
        out.questionAuthorRole = authorRoleFor(q.authorUid, q.authorName);
        return out;
      });
      // 相关回复要连同它所在的「原帖内容」一起显示；按 questionId 去重，避免同一原帖的
      // 多条命中回复重复传整份正文 / 图片。
      for (const r of replyMatches) {
        const q = qById.get(r.questionId);
        if (q) replyQuestions[r.questionId] = questionSummary(q);
      }
    }

    const uid = await optionalUid(event);
    const liked = await likedSetFor(uid);

    const items = pageRows.map((q) => {
      const out = questionSummary(q, { liked: liked.has(String(q._id || "")) });
      out.replies = sortRepliesAsc(byQuestion.get(String(q._id || "")) || []).map((r) => replyView(r));
      return out;
    });
    const avatarIds = [];
    for (const it of items) {
      avatarIds.push(it.authorUid);
      for (const r of it.replies || []) avatarIds.push(r.authorUid);
    }
    for (const r of replyMatches) {
      avatarIds.push(r.authorUid);
      const q = replyQuestions[r.questionId];
      if (q) avatarIds.push(q.authorUid);
    }
    const avatars = await loadAvatars(avatarIds);
    for (const it of items) {
      it.authorAvatar = avatars[it.authorUid] || "";
      for (const r of it.replies || []) r.authorAvatar = avatars[r.authorUid] || "";
    }
    for (const r of replyMatches) r.authorAvatar = avatars[r.authorUid] || "";
    for (const id of Object.keys(replyQuestions)) {
      const q = replyQuestions[id];
      q.authorAvatar = avatars[q.authorUid] || "";
    }

    return ok({
      items,
      total,
      hasMore: offset + items.length < total,
      sort,
      filter: filter ? { type: filter.type, name: filter.name } : null,
      replyMatches,
      replyTotal,
      replyHasMore,
      replyQuestions,
    });
  }

  async function getQuestion(event) {
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("question_not_found");
    let q = null;
    try {
      const doc = await questions().doc(id).get();
      q = doc.data && doc.data[0];
    } catch (e) {
      return fail("question_not_found");
    }
    if (!q || q.deleted === true) return fail("question_not_found");

    let rrows = [];
    try {
      const res = await replies().where({ questionId: id }).limit(500).get();
      rrows = res.data || [];
    } catch (e) {}
    rrows = sortRepliesAsc(rrows.filter((r) => r && r.deleted !== true));

    const uid = await optionalUid(event);
    let liked = false;
    if (uid) {
      try {
        const lr = await likes()
          .where({ uid, questionId: id })
          .limit(1)
          .get();
        liked = !!(lr.data && lr.data.length);
      } catch (e) {}
    }

    const question = Object.assign(questionSummary(q, { liked }), {
      images: Array.isArray(q.images) ? q.images : [],
    });
    const replyViews = rrows.map((r) => replyView(r, { full: true }));
    const avatarIds = [question.authorUid].concat(replyViews.map((r) => r.authorUid));
    const avatars = await loadAvatars(avatarIds);
    question.authorAvatar = avatars[question.authorUid] || "";
    for (const r of replyViews) r.authorAvatar = avatars[r.authorUid] || "";
    return ok({ question, replies: replyViews });
  }

  /**
   * 个人账户「帖子」面板：当前账号自己发布的普通帖子（不含分享到社区的笔记），
   * 每条带回复 / 浏览 / 点赞统计和最近 3 条互动回复。
   */
  async function myPosts(event, uid) {
    let rows = (await loadQuestions()).filter(
      (q) =>
        q &&
        String(q.authorUid || "") === String(uid) &&
        q.sourceType !== "tradeNote" &&
        !q.noteId &&
        !q.noteShareId
    );
    rows.sort((a, b) => {
      const d = num(b.createdAt) - num(a.createdAt);
      return d !== 0 ? d : String(b._id || "").localeCompare(String(a._id || ""));
    });
    const allReplies = await loadReplies();
    const byQuestion = new Map();
    for (const r of allReplies) {
      const qid = String(r.questionId || "");
      if (!byQuestion.has(qid)) byQuestion.set(qid, []);
      byQuestion.get(qid).push(r);
    }
    let replyTotal = 0;
    let viewTotal = 0;
    let likeTotal = 0;
    for (const q of rows) {
      replyTotal += (byQuestion.get(String(q._id || "")) || []).length;
      viewTotal += num(q.viewCount);
      likeTotal += num(q.likeCount);
    }
    const total = rows.length;
    const offset = Math.max(0, Math.floor(Number(event.offset) || 0));
    const limit = Math.min(30, Math.max(1, Math.floor(Number(event.limit) || 20)));
    const page = rows.slice(offset, offset + limit);
    const items = page.map((q) => {
      const replies = sortRepliesAsc(byQuestion.get(String(q._id || "")) || []);
      const recent = replies.slice(-3).reverse().map((r) => ({
        id: r._id,
        authorUid: r.authorUid || "",
        authorName: r.authorName || "",
        authorRole: authorRoleFor(r.authorUid, r.authorName),
        content: String(r.content || "").slice(0, 180),
        imageCount: Array.isArray(r.images) ? r.images.length : 0,
        createdAt: num(r.createdAt),
      }));
      return {
        id: q._id,
        content: String(q.content || ""),
        excerpt: excerptOf(q.content),
        createdAt: num(q.createdAt),
        updatedAt: num(q.updatedAt),
        editedAt: num(q.editedAt),
        replyCount: replies.length,
        viewCount: num(q.viewCount),
        likeCount: num(q.likeCount),
        imageCount: Array.isArray(q.images) ? q.images.length : 0,
        recentReplies: recent,
      };
    });
    return ok({
      items,
      total,
      offset,
      limit,
      hasMore: offset + items.length < total,
      stats: { posts: total, replies: replyTotal, views: viewTotal, likes: likeTotal },
    });
  }

  /** 社区分享的笔记帖子（普通帖子看源字段；旧数据看 noteId / noteShareId）。 */
  function isSharedNoteQuestion(q) {
    return !!(q && (q.sourceType === "tradeNote" || q.noteId || q.noteShareId));
  }

  /**
   * 用户主页：只返回这个用户的普通帖子和分享到社区的笔记（未分享的私人笔记不返回）。
   * uid 来自头像链接；name 来自帖子正文里的 @姓名，支持 @李艳坤 别名和「@张三你好」这种前缀写法。
   * tab: all（默认）/ posts / notes；按发布时间倒序分页。
   */
  async function userProfile(event, viewerUid) {
    const uidParam = String(event.uid || "").trim();
    const nameParam = String(event.name || "").trim().replace(/^@+/, "");
    let acc = null;
    if (uidParam) {
      if (uidParam.length > 128) return fail("user_not_found");
      acc = await findAccount(uidParam);
    }
    if (!acc && nameParam) {
      const list = await resolveMentionAccounts("@" + nameParam, "");
      if (list.length) acc = list[0];
    }
    if (!acc || !acc.uid) return fail("user_not_found");

    const targetUid = String(acc.uid);
    const rawName = String(acc.username || "").trim();
    const role = authorRoleFor(targetUid, rawName);
    const displayName = role === "teacher" ? "李艳坤" : (rawName || "学员");

    const all = await loadQuestions();
    const authored = all.filter((q) => String(q.authorUid || "") === targetUid);
    const sortNewest = (a, b) => {
      const d = num(b.createdAt) - num(a.createdAt);
      return d !== 0 ? d : String(b._id || "").localeCompare(String(a._id || ""));
    };
    const posts = authored.filter((q) => !isSharedNoteQuestion(q)).sort(sortNewest);
    const notes = authored.filter(isSharedNoteQuestion).sort(sortNewest);
    const tab = event.tab === "posts" ? "posts" : (event.tab === "notes" ? "notes" : "all");
    const rows =
      tab === "posts"
        ? posts
        : (tab === "notes" ? notes : posts.concat(notes).sort(sortNewest));
    const total = rows.length;
    const offset = Math.max(0, Math.floor(Number(event.offset) || 0));
    const limit = Math.min(50, Math.max(1, Math.floor(Number(event.limit) || 20)));
    const page = rows.slice(offset, offset + limit);

    const liked = await likedSetFor(viewerUid);
    const avatars = await loadAvatars([targetUid]);
    const avatar = avatars[targetUid] || "";
    const items = page.map((q) =>
      questionSummary(q, { liked: liked.has(String(q._id || "")) })
    );
    for (const it of items) it.authorAvatar = avatar;

    return ok({
      user: { uid: targetUid, name: rawName, displayName, role, avatar },
      tab,
      counts: { all: posts.length + notes.length, posts: posts.length, notes: notes.length },
      items,
      total,
      offset,
      limit,
      hasMore: offset + items.length < total,
    });
  }

  /**
   * 未登录登录墙的模糊背景：只返回最近动态的 8 条帖子的摘要字段，
   * 不返回回复、图片、正文 blocks 或完整正文，不能当成可读接口使用。
   */
  async function previewQuestions() {
    const listed = await listQuestions({ sort: "all", limit: 8 });
    return ok({
      items: ((listed && listed.items) || []).map((q) => {
        const out = {
          id: q.id || "",
          authorUid: q.authorUid || "",
          authorName: q.authorName || "",
          authorRole: q.authorRole || "student",
          authorAvatar: q.authorAvatar || "",
          createdAt: Number(q.createdAt) || 0,
          content: String(q.content || "").replace(/\s+/g, " ").trim().slice(0, 120),
          replyCount: num(q.replyCount),
          viewCount: num(q.viewCount),
        };
        if (q.sourceType === "tradeNote") {
          out.sourceType = "tradeNote";
          out.noteShareId = q.noteShareId || "";
          out.noteTitle = q.noteTitle || "";
          out.noteExcerpt = q.noteExcerpt || "";
          out.noteImageCount = num(q.noteImageCount);
        }
        return out;
      }),
    });
  }

  async function askQuestion(event, uid, acc, admin) {
    if (!canParticipate(acc, admin)) return fail("not_member");
    if (!acc) return fail("account_not_found");
    if (acc.disabled === true) return fail("account_disabled");
    const c = parseContentPayload(event);
    if (c.error) return fail(c.error);
    if (rateLimited("qa-ask:" + uid, 10, 10 * 60 * 1000)) {
      return fail("rate_limited");
    }
    const ts = Date.now();
    const kind = normalizeKind(event.kind);
    const added = await questions().add({
      authorUid: uid,
      authorName: acc.username || "",
      kind,
      content: c.content,
      images: c.images,
      blocks: c.blocks,
      createdAt: ts,
      updatedAt: ts,
      lastReplyAt: 0,
      replyCount: 0,
      coachReplied: false,
      likeCount: 0,
      viewCount: 0,
      deleted: false,
    });
    // 点「提问」发出来的帖子（kind === "question"）要给管理员发消息；
    // 普通「仅发布」（kind === "post"）不发，除非正文 @ 了某人。
    let questionNotified = new Set();
    if (kind === "question") {
      questionNotified = await notifyAdminsQuestion({
        actorUid: uid,
        actorName: acc.username || "",
        questionId: added.id,
        content: c.content ? c.content.slice(0, 180) : (c.images.length ? "[图片]" : ""),
        imageCount: c.images.length,
        targetTitle: c.content ? excerptOf(c.content) : (c.images.length ? "[图片]" : ""),
        createdAt: ts,
      });
    }
    await notifyMentions({
      text: c.content,
      actorUid: uid,
      actorName: acc.username || "",
      questionId: added.id,
      replyId: "",
      parentId: "",
      q: { content: c.content },
      content: c.content.slice(0, 180),
      imageCount: c.images.length,
      createdAt: ts,
      skip: questionNotified,
    });
    return ok({ id: added.id, createdAt: ts, kind });
  }

  async function replyQuestion(event, uid, acc, admin) {
    if (!canParticipate(acc, admin)) return fail("not_member");
    if (!acc) return fail("account_not_found");
    if (acc.disabled === true) return fail("account_disabled");
    const questionId = String(event.questionId || "").trim();
    if (!questionId || questionId.length > 128) return fail("bad_request");
    let q = null;
    try {
      const doc = await questions().doc(questionId).get();
      q = doc.data && doc.data[0];
    } catch (e) {}
    if (!q || q.deleted === true) return fail("question_not_found");

    // parentId：回复某一条回复（为空 = 直接回复主帖）。
    let parentId = String(event.parentId || "").trim();
    let parentAuthorUid = "";
    let parentAuthorName = "";
    if (parentId) {
      if (parentId.length > 128) return fail("reply_not_found");
      let parent = null;
      try {
        const pd = await replies().doc(parentId).get();
        parent = pd.data && pd.data[0];
      } catch (e) {}
      if (
        !parent ||
        parent.deleted === true ||
        String(parent.questionId || "") !== questionId
      ) {
        return fail("reply_not_found");
      }
      parentAuthorUid = String(parent.authorUid || "");
      parentAuthorName = String(parent.authorName || "");
    }

    const c = parseContentPayload(event);
    if (c.error) return fail(c.error);
    if (rateLimited("qa-reply:" + uid, 60, 10 * 60 * 1000)) {
      return fail("rate_limited");
    }

    const ts = Date.now();
    const added = await replies().add({
      questionId,
      parentId,
      authorUid: uid,
      authorName: acc.username || "",
      content: c.content,
      images: c.images,
      blocks: c.blocks,
      byAdmin: admin === true,
      createdAt: ts,
      deleted: false,
    });
    const patch = {
      replyCount: (num(q.replyCount) || 0) + 1,
      lastReplyAt: ts,
      updatedAt: ts,
    };
    if (admin === true) patch.coachReplied = true;
    try {
      await questions().doc(questionId).update(patch);
    } catch (e) {
      console.error("[qa] update replyCount failed:", e && e.message ? e.message : e);
    }

    // 只给「被回复的那条内容」的作者发回复消息：直接回复主帖 → 主帖作者；回复某条回复 → 那条回复的作者。
    // 自己回复自己不提醒；coachReplied / byAdmin 仅保留数据，不在用户名后显示任何「已回复」提示。
    const recipientUid = parentId
      ? (parentAuthorUid || String(q.authorUid || ""))
      : String(q.authorUid || "");
    const notifiedUids = new Set();
    if (recipientUid && recipientUid !== uid) {
      try {
        await notifications().add({
          recipientUid,
          actorUid: uid,
          actorName: acc.username || "",
          type: "reply",
          questionId,
          replyId: added.id,
          parentId: parentId || "",
          replyToName: parentId ? parentAuthorName : String(q.authorName || ""),
          content: c.content ? c.content.slice(0, 180) : (c.images.length ? "[图片]" : ""),
          imageCount: c.images.length,
          targetType: q.sourceType === "tradeNote" ? "note" : "post",
          targetTitle:
            q.sourceType === "tradeNote"
              ? String(q.noteTitle || "")
              : excerptOf(q.content),
          createdAt: ts,
          read: false,
        });
        notifiedUids.add(String(recipientUid));
      } catch (e) {
        console.error("[qa] create reply notification failed:", e && e.message ? e.message : e);
      }
    }
    await notifyMentions({
      text: c.content,
      actorUid: uid,
      actorName: acc.username || "",
      questionId,
      replyId: added.id,
      parentId: parentId || "",
      q,
      content: c.content.slice(0, 180),
      imageCount: c.images.length,
      createdAt: ts,
      skip: notifiedUids,
    });
    // 收到回复 / @ / 提问提醒后点「查看原文」回到本帖，并在这里回复了：
    // 这个帖子里的未读提醒就算处理完了，自动标为已读。只点「查看原文」不回复不会到这一步，
    // 提醒仍保留；之后别人再回复，会照常生成新的未读提醒。
    await markQuestionInboxRead(uid, questionId, ts);
    return ok({ id: added.id, createdAt: ts, byAdmin: admin === true, parentId });
  }

  /** 删除自己的普通帖子；笔记分享帖要删除原笔记，走 tradeNoteDelete。 */
  async function deleteQuestion(event, uid) {
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("bad_request");
    let q = null;
    try {
      const doc = await questions().doc(id).get();
      q = doc.data && doc.data[0];
    } catch (e) {}
    if (!q || q.deleted === true) return fail("question_not_found");
    if (String(q.authorUid || "") !== String(uid)) return fail("not_found");
    if (q.sourceType === "tradeNote" || q.noteId || q.noteShareId) {
      return fail("bad_request");
    }
    const ts = Date.now();
    try {
      await questions().doc(id).update({ deleted: true, deletedAt: ts, updatedAt: ts });
    } catch (e) {
      return fail("server_error");
    }
    return ok({ id, deleted: true });
  }

  /** 编辑自己发布的普通帖子：正文 / blocks / images 可替换，作者、回复、浏览统计保留。 */
  async function editQuestion(event, uid) {
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("bad_request");
    const hasBlocks = Array.isArray(event.blocks);
    const hasContent = typeof event.content === "string";
    if (!hasBlocks && !hasContent) return fail("bad_request");
    let q = null;
    try {
      const doc = await questions().doc(id).get();
      q = doc.data && doc.data[0];
    } catch (e) {}
    if (!q || q.deleted === true) return fail("question_not_found");
    if (String(q.authorUid || "") !== String(uid)) return fail("not_found");
    if (isSharedNoteQuestion(q)) return fail("bad_request");
    if (rateLimited("qa-edit:" + uid, 30, 10 * 60 * 1000)) return fail("rate_limited");

    let next = null;
    if (hasBlocks) {
      next = parseContentPayload(event);
      if (next.error) return fail(next.error);
    } else {
      const c = cleanContent(event.content);
      if (c.error) return fail(c.error);
      const oldBlocks = storedBlocks(q);
      const images = oldBlocks.filter((b) => b.type === "image").map((b) => b.src);
      if (!c.content && !images.length) return fail("empty_content");
      // 只改文字时保留原帖图片和它们在正文中的原位置；多段文字合并到第一个文字块的位置。
      const out = [];
      let placed = false;
      for (const b of oldBlocks) {
        if (b.type === "image") {
          out.push({ type: "image", src: b.src });
        } else if (!placed && c.content) {
          out.push({ type: "text", text: c.content });
          placed = true;
        }
      }
      if (!placed && c.content) out.unshift({ type: "text", text: c.content });
      next = cleanBlocks(out);
      if (next.error) return fail(next.error);
    }

    const ts = Date.now();
    try {
      await questions().doc(id).update({
        content: next.content,
        images: next.images,
        blocks: next.blocks,
        updatedAt: ts,
        editedAt: ts,
      });
    } catch (e) {
      return fail("server_error");
    }
    return ok({
      id,
      content: next.content,
      excerpt: excerptOf(next.content),
      imageCount: next.images.length,
      updatedAt: ts,
      editedAt: ts,
    });
  }

  async function viewQuestion(event) {
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("question_not_found");
    let q = null;
    try {
      const doc = await questions().doc(id).get();
      q = doc.data && doc.data[0];
    } catch (e) {}
    if (!q || q.deleted === true) return fail("question_not_found");
    const next = num(q.viewCount) + 1;
    try {
      await questions().doc(id).update({ viewCount: next });
    } catch (e) {}
    return ok({ id, viewCount: next });
  }

  async function likeQuestion(event, uid, acc, admin) {
    if (!canParticipate(acc, admin)) return fail("not_member");
    if (!acc) return fail("account_not_found");
    if (acc.disabled === true) return fail("account_disabled");
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("bad_request");
    let q = null;
    try {
      const doc = await questions().doc(id).get();
      q = doc.data && doc.data[0];
    } catch (e) {}
    if (!q || q.deleted === true) return fail("question_not_found");

    let existing = null;
    try {
      const lr = await likes().where({ uid, questionId: id }).limit(1).get();
      existing = lr.data && lr.data[0];
    } catch (e) {}
    let liked;
    try {
      if (existing) {
        if (existing._id) await likes().doc(existing._id).remove();
        liked = false;
      } else {
        await likes().add({ uid, questionId: id, createdAt: Date.now() });
        liked = true;
      }
    } catch (e) {
      return fail("server_error");
    }
    const count = Math.max(0, num(q.likeCount) + (liked ? 1 : -1));
    try {
      await questions().doc(id).update({ likeCount: count, updatedAt: Date.now() });
    } catch (e) {}
    return ok({ liked, likeCount: count });
  }

  /** 当前登录账号收到的社区消息：回复我的帖子/回复/笔记，以及正文 @ 我的提醒。 */
  async function inbox(uid) {
    let rows = [];
    try {
      const res = await notifications().where({ recipientUid: uid }).limit(300).get();
      rows = res.data || [];
    } catch (e) {
      return fail("load_failed");
    }
    rows = rows.filter(
      (n) => n && String(n.recipientUid || "") === uid && n.read !== true
    );
    // 删除帖子 / 笔记后，旧回复和 @ 消息也不显示（数量归零由 qaUnread 同步处理）。
    const qById = (await liveQuestionMap()) || {};
    if (qById instanceof Map) {
      rows = rows.filter((n) => qById.has(String(n.questionId || "")));
    }
    rows = rows
      .sort((a, b) => num(b.createdAt) - num(a.createdAt))
      .slice(0, 100);
    const avatars = await loadAvatars(rows.map((n) => n.actorUid));
    return ok({
      items: rows.map((n) => {
        const q = qById instanceof Map ? qById.get(String(n.questionId || "")) || null : null;
        const targetType =
          n.targetType === "note" ||
          (!n.targetType && q && q.sourceType === "tradeNote")
            ? "note"
            : "post";
        const targetTitle =
          n.targetTitle ||
          (q
            ? q.sourceType === "tradeNote"
              ? String(q.noteTitle || "")
              : excerptOf(q.content)
            : "");
        return {
          id: n._id,
          type:
            n.type === "mention"
              ? "mention"
              : n.type === "question"
                ? "question"
                : "reply",
          targetType,
          targetTitle: String(targetTitle || "").slice(0, 120),
          questionId: n.questionId || "",
          replyId: n.replyId || "",
          parentId: n.parentId || "",
          actorUid: n.actorUid || "",
          actorName: n.actorName || "",
          actorRole: authorRoleFor(n.actorUid, n.actorName),
          actorAvatar: avatars[n.actorUid] || "",
          content: n.content || "",
          imageCount: num(n.imageCount),
          createdAt: num(n.createdAt),
        };
      }),
    });
  }

  async function inboxRead(event, uid) {
    const id = String(event.id || "").trim();
    if (!id || id.length > 128) return fail("bad_request");
    let n = null;
    try {
      const d = await notifications().doc(id).get();
      n = d.data && d.data[0];
    } catch (e) {}
    if (!n || String(n.recipientUid || "") !== uid) return fail("not_found");
    try {
      await notifications().doc(id).update({ read: true, readAt: Date.now() });
    } catch (e) {
      return fail("server_error");
    }
    return ok({ id, read: true });
  }

  /** 在原帖回复后，把收件人在这个帖子里的未读回复 / @ / 提问提醒标成已读。 */
  async function markQuestionInboxRead(uid, questionId, ts) {
    if (!uid || !questionId) return 0;
    let rows = [];
    try {
      const res = await notifications().where({ recipientUid: uid }).limit(1000).get();
      rows = res.data || [];
    } catch (e) {
      return 0;
    }
    let changed = 0;
    for (const n of rows) {
      if (!n || String(n.recipientUid || "") !== String(uid)) continue;
      if (n.read === true) continue;
      if (String(n.questionId || "") !== String(questionId)) continue;
      try {
        await notifications().doc(n._id).update({ read: true, readAt: ts || Date.now() });
        changed += 1;
      } catch (e) {}
    }
    return changed;
  }

  /** 右上角头像角标用：只读当前账号未读的社区回复 / @ 消息条数。 */
  async function unreadCount(uid) {
    let rows = [];
    try {
      const res = await notifications().where({ recipientUid: uid }).limit(1000).get();
      rows = res.data || [];
    } catch (e) {
      return fail("load_failed");
    }
    const unread = [];
    for (const n of rows) {
      if (!n || String(n.recipientUid || "") !== uid || n.read === true) continue;
      unread.push(n);
    }
    // 没有未读消息就直接返回，不再全量加载帖子（qaUnread 每个页面都会调用）。
    if (!unread.length) return ok({ count: 0 });
    const live = await liveQuestionMap();
    let count = 0;
    for (const n of unread) {
      if (live && !live.has(String(n.questionId || ""))) continue;
      count += 1;
    }
    return ok({ count });
  }

  async function hotDiscussions() {
    const now = Date.now();
    let rows = await loadQuestions();
    // 话题 / 股票榜也把回复内容算进去（回复是社区讨论的一部分）；每个帖子只计一次。
    let allReplies = await loadReplies();
    const repliesByQ = new Map();
    for (const r of allReplies) {
      const qid = String(r.questionId || "");
      if (!repliesByQ.has(qid)) repliesByQ.set(qid, []);
      repliesByQ.get(qid).push(r);
    }
    const topics = new Map();
    const stocks = new Map();

    function addTag(map, name, score, createdAt) {
      let cur = map.get(name);
      if (!cur) {
        cur = { name, score: 0, posts: 0, last: 0 };
        map.set(name, cur);
      }
      cur.score += score;
      cur.posts += 1;
      if (createdAt > cur.last) cur.last = createdAt;
    }

    for (const q of rows) {
      if (q.kind === "announcement") continue;
      const createdAt = num(q.createdAt) || now;
      const ageHours = Math.max(0, (now - createdAt) / 3600000);
      const engagement =
        4 + num(q.viewCount) + num(q.likeCount) * 3 + num(q.replyCount) * 5;
      const score = engagement * (1 + 6 / (ageHours + 2));
      // 主帖 + 回复的文本一起参与标签聚合；每个标签在同一帖子内去重。
      const texts = [String(q.content || "")];
      for (const r of repliesByQ.get(String(q._id || "")) || []) {
        texts.push(String(r.content || ""));
      }
      const text = texts.join("\n");
      const seenT = new Set();
      for (const t of topicTokens(text)) {
        if (seenT.has(t) || !hotTagOk(t, false)) continue;
        seenT.add(t);
        addTag(topics, t, score, createdAt);
      }
      for (const t of Array.isArray(q.noteTopics) ? q.noteTopics : []) {
        if (!t || seenT.has(t) || !hotTagOk(t, false)) continue;
        seenT.add(t);
        addTag(topics, t, score, createdAt);
      }
      const seenS = new Set();
      for (const s of stockTokens(text)) {
        if (seenS.has(s) || !hotTagOk(s, true)) continue;
        seenS.add(s);
        addTag(stocks, s, score, createdAt);
      }
      for (const s of Array.isArray(q.noteStocks) ? q.noteStocks : []) {
        if (!s || seenS.has(s) || !hotTagOk(s, true)) continue;
        seenS.add(s);
        addTag(stocks, s, score, createdAt);
      }
    }

    function top(map) {
      return [...map.values()]
        .sort((a, b) => b.score - a.score || b.last - a.last)
        .map((x) => ({
          name: x.name,
          posts: x.posts,
          score: Math.round(x.score * 10) / 10,
        }));
    }

    return ok({ stocks: top(stocks), topics: top(topics), updatedAt: now });
  }

  // ---------------- 缠学社区共享观察池 ----------------
  // 任何已登录且可进入社区的成员都能增删改；列表全员共享，备注是纯文本（最多 40 字）。

  const WATCH_SYM_RE = /^(?:(?:SH|SZ|BJ)\d{6}|HK\d{5}|US\.[A-Z0-9]+\.[A-Z0-9]+)$/;
  const WATCH_NOTE_MAX = 40;
  const WATCH_NAME_MAX = 30;

  function normalizeWatchSym(raw) {
    const sym = String(raw || "").trim().toUpperCase();
    return WATCH_SYM_RE.test(sym) ? sym : "";
  }

  function cleanWatchNote(raw) {
    return String(raw == null ? "" : raw).replace(/\s+/g, " ").trim().slice(0, WATCH_NOTE_MAX);
  }

  function watchView(row) {
    return {
      id: String((row && row._id) || (row && row.sym) || ""),
      sym: String((row && row.sym) || ""),
      name: String((row && row.name) || ""),
      note: String((row && row.note) || ""),
      createdBy: String((row && row.createdBy) || ""),
      createdByName: String((row && row.createdByName) || ""),
      createdAt: num(row && row.createdAt),
      updatedAt: num(row && row.updatedAt),
    };
  }

  async function watchPoolList() {
    try {
      const res = await watchPool().limit(1000).get();
      const items = (res.data || [])
        .map(watchView)
        .filter((x) => x.sym)
        .sort((a, b) => (a.createdAt - b.createdAt) || a.sym.localeCompare(b.sym));
      return ok({ items });
    } catch (e) {
      return fail("load_failed");
    }
  }

  async function watchPoolAdd(event, uid, acc) {
    const sym = normalizeWatchSym(event.sym);
    if (!sym) return fail("bad_request");
    const name = String(event.name || "").replace(/\s+/g, " ").trim().slice(0, WATCH_NAME_MAX);
    if (!name) return fail("bad_request");
    const note = cleanWatchNote(event.note);
    let existing = null;
    try {
      const got = await watchPool().doc(sym).get();
      existing = got.data && got.data[0];
    } catch (e) {}
    if (existing) return ok({ created: false, item: watchView(existing) });
    const now = Date.now();
    const row = {
      sym,
      name,
      note,
      createdBy: String(uid || ""),
      createdByName: String((acc && acc.username) || ""),
      createdAt: now,
      updatedAt: now,
    };
    try {
      await watchPool().doc(sym).set(row);
    } catch (e) {
      return fail("server_error");
    }
    return ok({ created: true, item: watchView(Object.assign({ _id: sym }, row)) });
  }

  async function watchPoolUpdate(event, uid, acc) {
    const sym = normalizeWatchSym(event.sym);
    if (!sym) return fail("bad_request");
    const note = cleanWatchNote(event.note);
    let existing = null;
    try {
      const got = await watchPool().doc(sym).get();
      existing = got.data && got.data[0];
    } catch (e) {}
    if (!existing) return fail("watch_not_found");
    const now = Date.now();
    try {
      await watchPool().doc(sym).update({
        note,
        updatedAt: now,
        updatedBy: String(uid || ""),
        updatedByName: String((acc && acc.username) || ""),
      });
    } catch (e) {
      return fail("server_error");
    }
    return ok({ item: watchView(Object.assign({}, existing, { note, updatedAt: now })) });
  }

  async function watchPoolRemove(event) {
    const sym = normalizeWatchSym(event.sym);
    if (!sym) return fail("bad_request");
    let existing = null;
    try {
      const got = await watchPool().doc(sym).get();
      existing = got.data && got.data[0];
    } catch (e) {}
    if (!existing) return ok({ removed: false, sym });
    try {
      await watchPool().doc(sym).remove();
    } catch (e) {
      return fail("server_error");
    }
    return ok({ removed: true, sym });
  }

  /**
   * 返回 undefined 表示不是 qa* 动作，交给 index.js 原来的 switch。
   */
  return async function handle(action, event) {
    if (typeof action !== "string" || action.indexOf("qa") !== 0) return undefined;
    try {
      await ensureCollections();
      if (action === "qaPreview") return await previewQuestions();

      const session = await resolveSession(event.token);
      if (!session) return fail("unauthorized");
      const uid = String(session.uid || "");
      if (!uid) return fail("unauthorized");
      const acc = await findAccount(uid);
      const admin = await isAdminUid(uid);
      if (acc && acc.disabled === true) return fail("account_disabled");
      if (!canParticipate(acc, admin)) return fail("not_member");

      if (action === "qaList") return await listQuestions(event);
      if (action === "qaGet") return await getQuestion(event);
      if (action === "qaMyPosts") return await myPosts(event, uid);
      if (action === "qaUserProfile") return await userProfile(event, uid);
      if (action === "qaMentionUsers") return await mentionUsers();
      if (action === "qaHot") return await hotDiscussions(event);
      if (action === "qaView") return await viewQuestion(event);

      if (action === "qaAsk") return await askQuestion(event, uid, acc, admin);
      if (action === "qaReply") return await replyQuestion(event, uid, acc, admin);
      if (action === "qaDelete") return await deleteQuestion(event, uid);
      if (action === "qaEdit") return await editQuestion(event, uid);
      if (action === "qaLike") return await likeQuestion(event, uid, acc, admin);
      if (action === "qaInbox") return await inbox(uid);
      if (action === "qaInboxRead") return await inboxRead(event, uid);
      if (action === "qaUnread") return await unreadCount(uid);
      if (action === "qaWatchList") return await watchPoolList();
      if (action === "qaWatchAdd") return await watchPoolAdd(event, uid, acc);
      if (action === "qaWatchUpdate") return await watchPoolUpdate(event, uid, acc);
      if (action === "qaWatchRemove") return await watchPoolRemove(event);
      return fail("unknown_action");
    } catch (e) {
      console.error("[qa] error:", action, e && e.stack ? e.stack : e);
      return fail("server_error");
    }
  };
};

module.exports.topicTokens = topicTokens;
module.exports.stockTokens = stockTokens;
module.exports.hotTagOk = hotTagOk;
