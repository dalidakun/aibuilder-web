/**
 * 缠学社区用户主页自检（内存假数据库，不连 CloudBase）：
 * node tools\qa_profile_test.js
 *
 * 覆盖：头像/uid 进入主页、@姓名（含老师别名「李艳坤」和「@张三你好」前缀）解析、
 * 只返回该用户的普通帖子和分享到社区的笔记、微信标签/分页、未登录/非成员拒绝。
 */
"use strict";

const assert = require("assert");
const createQuestions = require("../cloudfunctions/api/questions.js");

const clone = (x) => JSON.parse(JSON.stringify(x));

class DocRef {
  constructor(coll, id) { this.coll = coll; this.id = id; }
  async get() { const row = this.coll.rows.get(this.id); return { data: row ? [clone(row)] : [] }; }
  async set(obj) { this.coll.rows.set(this.id, { ...clone(obj), _id: this.id }); return { id: this.id }; }
  async update(patch) {
    const row = this.coll.rows.get(this.id);
    if (!row) throw new Error("doc not found: " + this.id);
    Object.assign(row, clone(patch));
    return { updated: 1 };
  }
  async remove() { this.coll.rows.delete(this.id); return { deleted: 1 }; }
}
class Query {
  constructor(coll, filter) { this.coll = coll; this.filter = filter || {}; this.max = 0; this.skipN = 0; this.sorts = []; }
  limit(n) { this.max = n; return this; }
  skip(n) { this.skipN = Number(n) || 0; return this; }
  orderBy(field, dir) { this.sorts.push({ field, dir }); return this; }
  _rows() {
    let rows = [...this.coll.rows.values()].filter((row) => {
      for (const key of Object.keys(this.filter)) if (row[key] !== this.filter[key]) return false;
      return true;
    });
    rows.sort((a, b) => {
      for (const s of this.sorts) {
        const av = a[s.field], bv = b[s.field];
        if (av === bv) continue;
        return (av < bv ? -1 : 1) * (s.dir === "desc" ? -1 : 1);
      }
      return 0;
    });
    if (this.skipN) rows = rows.slice(this.skipN);
    if (this.max) rows = rows.slice(0, this.max);
    return rows;
  }
  async get() { return { data: this._rows().map(clone) }; }
  async count() { return { total: this._rows().length }; }
  async remove() { const rows = this._rows(); for (const r of rows) this.coll.rows.delete(r._id); return { deleted: rows.length }; }
}
class Collection {
  constructor(name) { this.name = name; this.rows = new Map(); this.seq = 0; }
  doc(id) { return new DocRef(this, String(id)); }
  where(filter) { return new Query(this, filter); }
  limit(n) { return new Query(this, {}).limit(n); }
  orderBy(field, dir) { return new Query(this, {}).orderBy(field, dir); }
  async add(obj) {
    this.seq += 1;
    const id = obj._id || this.name + "_" + this.seq + "_" + Date.now();
    this.rows.set(id, { ...clone(obj), _id: id });
    return { id };
  }
  async put(id, obj) { this.rows.set(id, { ...clone(obj), _id: id }); return { id }; }
  async count() { return { total: this.rows.size }; }
}
class MockDB {
  constructor() { this.cols = new Map(); }
  collection(name) { if (!this.cols.has(name)) this.cols.set(name, new Collection(name)); return this.cols.get(name); }
  async createCollection(name) { this.collection(name); }
}

const db = new MockDB();
const qa = createQuestions({ db, ok: (data) => ({ ok: true, ...data }), fail: (error) => ({ ok: false, error }) });

const T_TOKEN = "teacher-token-012345678901234567890";
const ZHANG_TOKEN = "zhang-token-0123456789012345678901";
const LI_TOKEN = "li-token-0123456789012345678901234";
const OUT_TOKEN = "out-token-012345678901234567890123";

const TEACHER_UID = "uid-teacher";
const ZHANG_UID = "uid-zhang";
const LI_UID = "uid-li";
const OUT_UID = "uid-out";
const AVATAR = "data:image/jpeg;base64,AAAA";

async function seed() {
  const accounts = db.collection("userAccounts");
  await accounts.put("acc-teacher", { uid: TEACHER_UID, username: "randeng", member: true });
  await accounts.put("acc-zhang", { uid: ZHANG_UID, username: "张三", member: true });
  await accounts.put("acc-li", { uid: LI_UID, username: "李四", member: true });
  await accounts.put("acc-out", { uid: OUT_UID, username: "路人", member: false });
  await db.collection("tradeProfiles").put(ZHANG_UID, { avatar: AVATAR, updatedAt: 1 });

  const sessions = db.collection("tradeSessions");
  const expiresAt = Date.now() + 24 * 3600 * 1000;
  await sessions.put(T_TOKEN, { uid: TEACHER_UID, expiresAt });
  await sessions.put(ZHANG_TOKEN, { uid: ZHANG_UID, expiresAt });
  await sessions.put(LI_TOKEN, { uid: LI_UID, expiresAt });
  await sessions.put(OUT_TOKEN, { uid: OUT_UID, expiresAt });

  const questions = db.collection("qaQuestions");
  await questions.put("p_zhang_old", {
    authorUid: ZHANG_UID, authorName: "张三", kind: "post", content: "张三普通帖子一 #缠论",
    blocks: [{ type: "text", text: "张三普通帖子一 #缠论" }], images: [],
    createdAt: 1000, replyCount: 2, viewCount: 5, likeCount: 0, deleted: false,
  });
  await questions.put("p_zhang_new", {
    authorUid: ZHANG_UID, authorName: "张三", kind: "question", content: "@李四 请看看这篇帖子",
    blocks: [{ type: "text", text: "@李四 请看看这篇帖子" }], images: [],
    createdAt: 3000, replyCount: 0, viewCount: 1, likeCount: 0, deleted: false,
  });
  await questions.put("n_zhang_old", {
    authorUid: ZHANG_UID, authorName: "张三", kind: "post", sourceType: "tradeNote",
    noteId: "note-1", noteShareId: "share-1", noteTitle: "张三的笔记一", noteExcerpt: "笔记摘要一",
    content: "张三的笔记一\n笔记摘要一", blocks: [{ type: "text", text: "张三的笔记一\n笔记摘要一" }],
    images: [], createdAt: 2000, replyCount: 0, viewCount: 3, likeCount: 0, deleted: false,
  });
  await questions.put("n_zhang_new", {
    authorUid: ZHANG_UID, authorName: "张三", kind: "post", sourceType: "tradeNote",
    noteId: "note-2", noteShareId: "share-2", noteTitle: "张三的笔记二", noteExcerpt: "笔记摘要二",
    content: "张三的笔记二\n笔记摘要二", blocks: [{ type: "text", text: "张三的笔记二\n笔记摘要二" }],
    images: [], createdAt: 4000, replyCount: 0, viewCount: 6, likeCount: 0, deleted: false,
  });
  await questions.put("p_li", {
    authorUid: LI_UID, authorName: "李四", kind: "post", content: "李四的帖子",
    blocks: [{ type: "text", text: "李四的帖子" }], images: [],
    createdAt: 5000, replyCount: 0, viewCount: 2, likeCount: 0, deleted: false,
  });
  await questions.put("p_zhang_deleted", {
    authorUid: ZHANG_UID, authorName: "张三", kind: "post", content: "已删除的帖子",
    blocks: [{ type: "text", text: "已删除的帖子" }], images: [],
    createdAt: 6000, replyCount: 0, viewCount: 0, likeCount: 0, deleted: true,
  });
  await db.collection("qaReplies").put("reply-by-zhang", {
    questionId: "p_li", authorUid: ZHANG_UID, authorName: "张三", content: "回复不算主页帖子",
    createdAt: 7000, deleted: false,
  });
}

async function call(event) {
  return qa("qaUserProfile", Object.assign({ action: "qaUserProfile" }, event || {}));
}

async function main() {
  await seed();

  // uid（头像链接）：只返回张三的普通帖子和分享笔记，不含李四、已删除、回复。
  let res = await call({ token: LI_TOKEN, uid: ZHANG_UID });
  assert.strictEqual(res.ok, true, "成员可按 uid 查看用户主页");
  assert.strictEqual(res.user.uid, ZHANG_UID);
  assert.strictEqual(res.user.name, "张三");
  assert.strictEqual(res.user.displayName, "张三");
  assert.strictEqual(res.user.role, "student");
  assert.strictEqual(res.user.avatar, AVATAR, "主页头像取 tradeProfiles");
  assert.deepStrictEqual(res.counts, { all: 4, posts: 2, notes: 2 });
  assert.deepStrictEqual(
    res.items.map((x) => x.id),
    ["n_zhang_new", "p_zhang_new", "n_zhang_old", "p_zhang_old"],
    "默认「全部」按发布时间倒序，包含普通帖和分享笔记"
  );
  assert.ok(res.items.every((x) => x.authorUid === ZHANG_UID), "只显示这个用户自己的内容");
  assert.ok(res.items.every((x) => x.authorAvatar === AVATAR), "列表项带头像");
  assert.strictEqual(res.total, 4);
  assert.strictEqual(res.hasMore, false);

  // 帖子 tab：不含笔记分享。
  res = await call({ token: LI_TOKEN, uid: ZHANG_UID, tab: "posts" });
  assert.deepStrictEqual(res.items.map((x) => x.id), ["p_zhang_new", "p_zhang_old"]);
  assert.strictEqual(res.total, 2);
  assert.deepStrictEqual(res.counts, { all: 4, posts: 2, notes: 2 }, "切 tab 后计数保持完整");

  // 笔记 tab：只含分享到社区的笔记。
  res = await call({ token: LI_TOKEN, uid: ZHANG_UID, tab: "notes" });
  assert.deepStrictEqual(res.items.map((x) => x.id), ["n_zhang_new", "n_zhang_old"]);
  assert.ok(res.items.every((x) => x.sourceType === "tradeNote"));
  assert.strictEqual(res.total, 2);

  // 分页：limit=1 时下一次 offset=1 取到第二新的「全部」内容。
  res = await call({ token: LI_TOKEN, uid: ZHANG_UID, tab: "all", limit: 1, offset: 0 });
  assert.deepStrictEqual(res.items.map((x) => x.id), ["n_zhang_new"]);
  assert.strictEqual(res.hasMore, true);
  assert.strictEqual(res.total, 4);
  res = await call({ token: LI_TOKEN, uid: ZHANG_UID, tab: "all", limit: 1, offset: 1 });
  assert.deepStrictEqual(res.items.map((x) => x.id), ["p_zhang_new"]);

  // 帖子里的 @张三 / @张三你好 通过 name 进入同一个主页。
  res = await call({ token: LI_TOKEN, name: "张三" });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.user.uid, ZHANG_UID, "@姓名 能解析到用户");
  res = await call({ token: LI_TOKEN, name: "@张三你好" });
  assert.strictEqual(res.ok, true, "支持 @张三你好 这种后面紧跟正文的写法");
  assert.strictEqual(res.user.uid, ZHANG_UID);

  // 老师显示名「李艳坤」也能解析到 randeng。
  res = await call({ token: ZHANG_TOKEN, name: "李艳坤" });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.user.uid, TEACHER_UID);
  assert.strictEqual(res.user.displayName, "李艳坤");
  assert.strictEqual(res.user.role, "teacher");
  assert.deepStrictEqual(res.counts, { all: 0, posts: 0, notes: 0 });
  assert.deepStrictEqual(res.items, []);

  // 找不到的用户返回 user_not_found，不泄露其他内容。
  res = await call({ token: LI_TOKEN, uid: "uid-nope" });
  assert.deepStrictEqual(res, { ok: false, error: "user_not_found" });
  res = await call({ token: LI_TOKEN, name: "不存在的人" });
  assert.deepStrictEqual(res, { ok: false, error: "user_not_found" });

  // 仅成员 / 管理员可用，和社区其它读接口一致。
  res = await call({ uid: ZHANG_UID });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "unauthorized");
  res = await call({ token: OUT_TOKEN, uid: ZHANG_UID });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "not_member");

  // @ 自动提示的成员列表：只含当前仍可进入社区的成员 / 管理员，不泄露手机号等字段。
  const mentionUsers = await qa("qaMentionUsers", { token: LI_TOKEN });
  assert.strictEqual(mentionUsers.ok, true);
  assert.deepStrictEqual(
    mentionUsers.users.map((u) => u.name).sort(),
    ["张三", "李四", "李艳坤"].sort(),
    "@ 候选只含仍可进入社区的成员 / 管理员（显示老师别名李艳坤）"
  );
  const teacherRow = mentionUsers.users.find((u) => u.name === "李艳坤");
  assert.deepStrictEqual(
    Object.keys(teacherRow).sort(),
    ["name", "role", "uid", "username"],
    "候选只返回显示名 / 用户名 / 身份 / uid，不返回手机号等隐私字段"
  );
  assert.strictEqual(teacherRow.role, "teacher");
  assert.strictEqual(teacherRow.username, "randeng");
  const noTokenMention = await qa("qaMentionUsers", {});
  assert.strictEqual(noTokenMention.ok, false);
  assert.strictEqual(noTokenMention.error, "unauthorized");

  console.log("✓ 用户主页自检通过：uid / @姓名 / 帖子与分享笔记 / 分页 / 权限");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
