/**
 * 缠学社区提醒自检（内存假数据库，不连 CloudBase）：
 * node tools\qa_mention_test.js
 *
 * 覆盖：主帖 / 回复正文里 @李艳坤（老师显示名）或 @成员用户名，
 * 被提及的人收到对应帖子的 mention 消息；没被提及的人、自己 @ 自己不提醒；
 * 回复主帖作者且同时 @ 同一个人时只通知一次；
 * 顶部输入框「提问」（kind=question）给所有管理员发 question 消息，
 * 「仅发布」（kind=post）不发；提问正文 @ 同一位管理员时不重复通知。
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
  constructor(db, name) { this.db = db; this.name = name; this.rows = new Map(); this.seq = 0; }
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
  async count() { return { total: this.rows.size }; }
}
class MockDB {
  constructor() { this.cols = new Map(); }
  collection(name) { if (!this.cols.has(name)) this.cols.set(name, new Collection(this, name)); return this.cols.get(name); }
  async createCollection(name) { this.collection(name); }
}

const db = new MockDB();
const qa = createQuestions({ db, ok: (data) => ({ ok: true, ...data }), fail: (error) => ({ ok: false, error }) });

async function call(action, params) {
  return qa(action, Object.assign({ action }, params || {}));
}
function expectOk(res, label) {
  assert.strictEqual(res && res.ok, true, (label || "") + " -> " + JSON.stringify(res));
  return res;
}
function expectErr(res, code) {
  assert.strictEqual(res && res.ok, false, "expected fail " + code + " -> " + JSON.stringify(res));
  assert.strictEqual(res.error, code, JSON.stringify(res));
  return res;
}

async function main() {
  const users = db.collection("userAccounts");
  // randeng 在社区显示为「李艳坤」；它是管理员 / 老师账号（不在成员名单里也能参与）。
  await users.add({ uid: "u_admin", username: "randeng", usernameKey: "randeng", member: false });
  await users.add({ uid: "u_zhang", username: "张三", usernameKey: "张三", member: true });
  await users.add({ uid: "u_li", username: "李四", usernameKey: "李四", member: true });
  await db.collection("admins").add({ uid: "u_admin" });
  const sessions = db.collection("tradeSessions");
  await sessions.add({ _id: "tok_admin_1234567890abcdef", uid: "u_admin", expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_zhang_1234567890abcdef", uid: "u_zhang", expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_li_1234567890abcdef", uid: "u_li", expiresAt: Date.now() + 3600000 });
  const admin = "tok_admin_1234567890abcdef";
  const zhang = "tok_zhang_1234567890abcdef";
  const li = "tok_li_1234567890abcdef";

  const adminBefore = expectOk(await call("qaInbox", { token: admin })).items;
  assert.strictEqual(adminBefore.length, 0);

  // 1) 发帖正文 @李艳坤：李艳坤收到这个帖子的 mention 消息。
  const asked = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "@李艳坤 请帮忙看看 $贵州茅台 的这次回调 #缠论",
  }));
  let adminInbox = expectOk(await call("qaInbox", { token: admin })).items;
  assert.strictEqual(adminInbox.length, 1);
  let notice = adminInbox[0];
  assert.strictEqual(notice.type, "mention", "类型是 @ 提醒");
  assert.strictEqual(notice.questionId, asked.id, "指向被 @ 的那条帖子");
  assert.strictEqual(notice.replyId, "", "主帖里的 @ 不是回复提醒");
  assert.strictEqual(notice.targetType, "post");
  assert.strictEqual(notice.actorUid, "u_zhang");
  assert.strictEqual(notice.actorName, "张三");
  assert.strictEqual(notice.actorRole, "student");
  assert.ok(notice.targetTitle.indexOf("请帮忙看看") >= 0, "消息带帖子摘要");
  assert.ok(notice.content.indexOf("@李艳坤") >= 0, "消息带帖子正文");
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 1);
  assert.strictEqual(
    expectOk(await call("qaInbox", { token: li })).items.length,
    0,
    "没被提及的李四不会收到这条消息"
  );

  // 2) @成员用户名：张三 @李四，李四收到消息。
  const toLi = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "请问 @李四 对这个 $贵州茅台 的走势怎么看？",
  }));
  let liInbox = expectOk(await call("qaInbox", { token: li })).items;
  const liNotice = liInbox.find((x) => x.questionId === toLi.id);
  assert.ok(liNotice, "@李四 应收到消息");
  assert.strictEqual(liNotice.type, "mention");
  assert.strictEqual(liNotice.actorName, "张三");
  assert.ok(liNotice.targetTitle.indexOf("走势怎么看") >= 0);
  assert.ok(liNotice.content.indexOf("@李四") >= 0);
  assert.strictEqual(expectOk(await call("qaUnread", { token: li })).count, 1);

  // 3) 自己 @ 自己不提醒；同一条帖子里重复 @ 同一个人只发一条。
  const self = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "@张三 提醒自己一下",
  }));
  assert.ok(
    !expectOk(await call("qaInbox", { token: zhang })).items.some((x) => x.questionId === self.id),
    "自己 @ 自己不提醒"
  );
  const twice = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "@李艳坤 请看 $贵州茅台，@李艳坤 谢谢",
  }));
  adminInbox = expectOk(await call("qaInbox", { token: admin })).items;
  assert.strictEqual(
    adminInbox.filter((x) => x.questionId === twice.id).length,
    1,
    "同一条帖子重复 @ 同一个人只发一条"
  );
  assert.strictEqual(adminInbox.length, 2);
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 2);

  // 4) 回复正文 @李艳坤：同样收到 mention 消息，并带上回复 id。
  const postByLi = expectOk(await call("qaAsk", {
    token: li, kind: "post", content: "请问 #缠论 里的背驰 $宁德时代 怎么看？",
  }));
  const replied = expectOk(await call("qaReply", {
    token: zhang, questionId: postByLi.id, content: "@李艳坤 请看看这条回复的内容",
  }));
  adminInbox = expectOk(await call("qaInbox", { token: admin })).items;
  const replyNotice = adminInbox.find(
    (x) => x.questionId === postByLi.id && x.replyId === replied.id
  );
  assert.ok(replyNotice, "回复里 @李艳坤 也应收到消息");
  assert.strictEqual(replyNotice.type, "mention");
  assert.strictEqual(replyNotice.actorName, "张三");
  assert.ok(replyNotice.targetTitle.indexOf("背驰") >= 0);
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 3);

  // 5) 回复主帖作者且正文又 @ 同一个人：只发一条回复消息，不重复发 @ 消息。
  const both = expectOk(await call("qaReply", {
    token: zhang, questionId: postByLi.id, content: "@李四 我补充一下这条回复",
  }));
  liInbox = expectOk(await call("qaInbox", { token: li })).items;
  const bothNotices = liInbox.filter((x) => x.replyId === both.id);
  assert.strictEqual(bothNotices.length, 1, "回复 + @ 同一个人只通知一次");
  assert.strictEqual(bothNotices[0].type, "reply");
  assert.strictEqual(expectOk(await call("qaUnread", { token: li })).count, 3);

  // 6) 标记已读后，该条 @ 消息从收件箱和未读数里消失。
  const markTarget = adminInbox.find((x) => x.questionId === asked.id);
  expectErr(await call("qaInboxRead", { token: zhang, id: markTarget.id }), "not_found");
  expectOk(await call("qaInboxRead", { token: admin, id: markTarget.id }));
  adminInbox = expectOk(await call("qaInbox", { token: admin })).items;
  assert.ok(!adminInbox.some((x) => x.id === markTarget.id), "已读后不再显示");
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 2);

  // ---------------- 顶部输入框「提问」：kind=question 时通知管理员 ----------------
  await users.add({ uid: "u_admin2", username: "王老师", usernameKey: "王老师", member: true });
  await db.collection("admins").add({ uid: "u_admin2" });
  await sessions.add({ _id: "tok_admin2_1234567890abcde", uid: "u_admin2", expiresAt: Date.now() + 3600000 });
  const admin2 = "tok_admin2_1234567890abcde";
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 2);
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin2 })).count, 0);

  // 「仅发布」kind=post：管理员不会收到提问消息。
  const onlyPost = expectOk(await call("qaAsk", {
    token: li, kind: "post", content: "仅发布一条普通帖子 $贵州茅台 的走势",
  }));
  assert.strictEqual(onlyPost.kind, "post");
  assert.ok(
    !expectOk(await call("qaInbox", { token: admin })).items.some((x) => x.questionId === onlyPost.id),
    "仅发布不会给管理员发提问消息"
  );
  assert.ok(
    !expectOk(await call("qaInbox", { token: admin2 })).items.some((x) => x.questionId === onlyPost.id),
    "其他管理员也不会收到普通发布"
  );

  // 「提问」kind=question：所有管理员（admins 集合）都收到这个帖子的消息。
  const question = expectOk(await call("qaAsk", {
    token: li, kind: "question", content: "请问老师 $贵州茅台 的周线怎么看？",
  }));
  assert.strictEqual(question.kind, "question");
  adminInbox = expectOk(await call("qaInbox", { token: admin })).items;
  const qNotice = adminInbox.find((x) => x.questionId === question.id && x.type === "question");
  assert.ok(qNotice, "管理员收到提问消息");
  assert.strictEqual(qNotice.replyId, "");
  assert.strictEqual(qNotice.parentId, "");
  assert.strictEqual(qNotice.targetType, "post");
  assert.strictEqual(qNotice.actorUid, "u_li");
  assert.strictEqual(qNotice.actorName, "李四");
  assert.strictEqual(qNotice.actorRole, "student");
  assert.ok(qNotice.targetTitle.indexOf("周线怎么看") >= 0, "提问消息带帖子摘要");
  assert.ok(qNotice.content.indexOf("请问老师") >= 0, "提问消息带帖子正文");
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 3);
  const admin2Inbox = expectOk(await call("qaInbox", { token: admin2 })).items;
  assert.ok(
    admin2Inbox.some((x) => x.questionId === question.id && x.type === "question"),
    "其他管理员也收到提问消息"
  );
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin2 })).count, 1);
  assert.ok(
    !expectOk(await call("qaInbox", { token: zhang })).items.some((x) => x.questionId === question.id),
    "普通学员不会收到提问消息"
  );

  // 提问正文同时 @李艳坤：管理员只收到一条「提问」消息，不重复发 @消息。
  const questionMention = expectOk(await call("qaAsk", {
    token: li, kind: "question", content: "@李艳坤 请看看这条提问 $贵州茅台",
  }));
  adminInbox = expectOk(await call("qaInbox", { token: admin })).items;
  const qmNotices = adminInbox.filter((x) => x.questionId === questionMention.id);
  assert.strictEqual(qmNotices.length, 1, "提问 + @同一位管理员只发一条消息");
  assert.strictEqual(qmNotices[0].type, "question");
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 4);
  assert.ok(
    expectOk(await call("qaInbox", { token: admin2 })).items.some(
      (x) => x.questionId === questionMention.id && x.type === "question"
    ),
    "另一位管理员也收到该提问"
  );
  expectOk(await call("qaInboxRead", { token: admin, id: qNotice.id }));
  assert.strictEqual(expectOk(await call("qaUnread", { token: admin })).count, 3);

  // ---------------- 点「查看原文」到原帖回复后，未读回复 / @ 提醒自动消失 ----------------
  const autoReadPost = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "回复后自动已读测试帖",
  }));
  const replyByAdmin = expectOk(await call("qaReply", {
    token: admin, questionId: autoReadPost.id, content: "管理员回复测试帖",
  }));
  let zhangInbox = expectOk(await call("qaInbox", { token: zhang })).items;
  const replyNoticeToZhang = zhangInbox.find(
    (x) => x.questionId === autoReadPost.id && x.replyId === replyByAdmin.id
  );
  assert.ok(replyNoticeToZhang, "收到别人的回复提醒");
  const zhangUnreadBefore = expectOk(await call("qaUnread", { token: zhang })).count;
  // 只点「查看原文」打开帖子（qaGet）但还没回复：提醒不能被清掉
  expectOk(await call("qaGet", { id: autoReadPost.id, token: zhang }));
  assert.ok(
    expectOk(await call("qaInbox", { token: zhang })).items.some((x) => x.id === replyNoticeToZhang.id),
    "只查看原文不回复，回复提醒仍然保留"
  );
  // 在原帖回复 → 本帖未读提醒自动标已读，未读数同步下降
  expectOk(await call("qaReply", {
    token: zhang, questionId: autoReadPost.id, content: "张三回到原帖回复",
  }));
  zhangInbox = expectOk(await call("qaInbox", { token: zhang })).items;
  assert.ok(!zhangInbox.some((x) => x.id === replyNoticeToZhang.id), "在原帖回复后，回复提醒自动消失");
  assert.strictEqual(expectOk(await call("qaUnread", { token: zhang })).count, zhangUnreadBefore - 1, "未读数同步减少");

  // mention 提醒同理：管理员在这个帖子回复后，未读的 @ 提醒也一起清掉
  const adminThreadUnread = expectOk(await call("qaInbox", { token: admin })).items
    .filter((x) => x.questionId === postByLi.id);
  assert.ok(adminThreadUnread.length > 0, "管理员在这个帖子里还有未读的 @ 提醒");
  const adminUnreadBefore = expectOk(await call("qaUnread", { token: admin })).count;
  expectOk(await call("qaReply", {
    token: admin, questionId: postByLi.id, content: "管理员在原帖回复",
  }));
  assert.strictEqual(
    expectOk(await call("qaInbox", { token: admin })).items.filter((x) => x.questionId === postByLi.id).length,
    0,
    "@ 提醒也随原帖回复自动消失"
  );
  assert.ok(
    expectOk(await call("qaUnread", { token: admin })).count < adminUnreadBefore,
    "@ 提醒的未读数同步减少"
  );

  console.log("✓ 缠学社区提醒自检通过：@姓名 / 提问通知管理员 / 仅发布不通知 / 去重 / 不提醒自己 / 已读");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
