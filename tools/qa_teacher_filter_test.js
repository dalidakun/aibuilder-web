/**
 * 缠学社区「老师」选项自检（内存假数据库，不连 CloudBase）：
 * node tools\qa_teacher_filter_test.js
 *
 * 覆盖：qaList {sort:"teacher"} 只返回老师发布的帖子和分享的笔记，
 * 学员帖子和学员笔记不出现；已删除的老师帖子不出现；默认排序 / 标签筛选不受影响。
 * 自定义人物选项的 qaList {authorUid} 只返回该用户的帖子和笔记。
 */
"use strict";

const assert = require("assert");
const createQuestions = require("../cloudfunctions/api/questions.js");

const TEACHER_UID = "2083489432081543168";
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
function expectFail(res, code) {
  assert.strictEqual(res && res.ok, false, "expected failure: " + JSON.stringify(res));
  if (code) assert.strictEqual(res.error, code, "expected " + code + ": " + JSON.stringify(res));
  return res;
}

async function main() {
  const users = db.collection("userAccounts");
  await users.add({ uid: TEACHER_UID, username: "randeng", usernameKey: "randeng", member: true });
  await users.add({ uid: "u_zhang", username: "张三", usernameKey: "张三", member: true });
  const sessions = db.collection("tradeSessions");
  await sessions.add({ _id: "tok_teacher_1234567890abcde", uid: TEACHER_UID, expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_zhang_1234567890abcdef", uid: "u_zhang", expiresAt: Date.now() + 3600000 });
  const zhang = "tok_zhang_1234567890abcdef";

  const q = db.collection("qaQuestions");
  const base = { kind: "post", replyCount: 0, likeCount: 0, viewCount: 0, deleted: false, lastReplyAt: 0, images: [] };
  const teacherPost = await q.add({ ...base, content: "老师的帖子 $贵州茅台", authorUid: TEACHER_UID, authorName: "randeng", createdAt: 100 });
  const teacherNote = await q.add({ ...base, sourceType: "tradeNote", noteId: "n1", noteTitle: "老师的复盘笔记", noteExcerpt: "老师笔记正文", content: "老师笔记正文 $贵州茅台", authorUid: TEACHER_UID, authorName: "randeng", createdAt: 200 });
  const studentPost = await q.add({ ...base, content: "学员的帖子 $贵州茅台", authorUid: "u_zhang", authorName: "张三", createdAt: 300 });
  const studentNote = await q.add({ ...base, sourceType: "tradeNote", noteId: "n2", noteTitle: "学员的复盘笔记", content: "学员笔记正文 $贵州茅台", authorUid: "u_zhang", authorName: "张三", createdAt: 400 });
  const deletedTeacher = await q.add({ ...base, content: "老师删掉的帖子", authorUid: TEACHER_UID, authorName: "randeng", createdAt: 500, deleted: true });
  // 以显示名 randeng 认定的旧老师数据也算老师。
  const legacyTeacher = await q.add({ ...base, content: "旧老师帖子", authorUid: "legacy_teacher_uid", authorName: "randeng", createdAt: 50 });

  const all = expectOk(await call("qaList", { token: zhang, limit: 50 }));
  assert.strictEqual(all.total, 5, "全部：学员 + 老师（含笔记），不含已删除");

  const teacher = expectOk(await call("qaList", { token: zhang, sort: "teacher", limit: 50 }));
  assert.strictEqual(teacher.sort, "teacher", "返回 sort=teacher");
  assert.strictEqual(teacher.total, 3, "老师：2 条老师内容和 1 条旧老师内容");
  assert.deepStrictEqual(teacher.items.map((x) => x.id), [teacherNote.id, teacherPost.id, legacyTeacher.id], "老师选项按发布时间倒序");
  assert.ok(teacher.items.every((x) => x.authorRole === "teacher"), "每一条 authorRole 都是 teacher");
  assert.ok(teacher.items.some((x) => x.id === teacherNote.id && x.sourceType === "tradeNote" && x.noteTitle === "老师的复盘笔记"), "包含老师分享的笔记");
  assert.ok(!teacher.items.some((x) => [studentPost.id, studentNote.id, deletedTeacher.id].indexOf(x.id) >= 0), "不含学员帖子和学员笔记、不含已删除");
  assert.strictEqual(teacher.items.find((x) => x.id === teacherPost.id).kind, "post", "老师的普通帖子 kind 仍是 post");

  const teacherStock = expectOk(await call("qaList", { token: zhang, sort: "teacher", stock: "贵州茅台", limit: 50 }));
  assert.strictEqual(teacherStock.total, 2, "老师 + 股票标签：只留老师内容里带该股票的");
  assert.ok(teacherStock.items.every((x) => x.authorRole === "teacher"), "标签筛选下仍只有老师");
  const studentStock = expectOk(await call("qaList", { token: zhang, stock: "贵州茅台", limit: 50 }));
  assert.strictEqual(studentStock.total, 4, "不加老师选项时，标签筛选仍包含学员内容");

  // $股票筛选只看原帖：回复里才出现 $宁德时代 的帖子不能因为回复被筛出来。
  const replyTag = await db.collection("qaReplies").add({
    questionId: teacherPost.id,
    parentId: "",
    authorUid: "u_zhang",
    authorName: "张三",
    content: "回复里才提到 $宁德时代 $贵州茅台 和 #回复新话题",
    images: [],
    createdAt: 500,
    deleted: false,
  });
  const replyOnlyStock = expectOk(await call("qaList", { token: zhang, stock: "宁德时代", limit: 50 }));
  assert.strictEqual(replyOnlyStock.total, 0, "原帖不含该股票：不把原帖当作匹配帖子");
  assert.strictEqual(replyOnlyStock.replyMatches.length, 1, "原帖不含、回复提到该股票：单独返回这条回复");
  assert.strictEqual(replyOnlyStock.replyMatches[0].id, replyTag.id, "返回的正是含该股票的那条回复");
  assert.strictEqual(replyOnlyStock.replyMatches[0].questionId, teacherPost.id, "回复带原帖 id 供跳转");
  assert.strictEqual(replyOnlyStock.replyTotal, 1, "相关回复总数 = 1");
  assert.strictEqual(replyOnlyStock.replyHasMore, false, "相关回复已加载完");
  const stillOwnStock = expectOk(await call("qaList", { token: zhang, stock: "贵州茅台", limit: 50 }));
  assert.strictEqual(stillOwnStock.total, 4, "原帖自身含 $贵州茅台 的照常显示；回复提到别的股票不影响");
  assert.strictEqual(stillOwnStock.replyMatches.length, 0, "原帖已经带该股票时，不再把它的回复重复列出来");
  const teacherReplyOnly = expectOk(await call("qaList", { token: zhang, sort: "teacher", stock: "宁德时代", limit: 50 }));
  assert.strictEqual(teacherReplyOnly.replyMatches.length, 0, "老师筛选下不显示学员的相关回复");
  const replyTopic = expectOk(await call("qaList", { token: zhang, topic: "回复新话题", limit: 50 }));
  assert.strictEqual(replyTopic.total, 1, "#话题筛选仍包含回复正文里的标签");
  assert.strictEqual(replyTopic.items[0].id, teacherPost.id);

  const hot = expectOk(await call("qaList", { token: zhang, sort: "hot", limit: 50 }));
  assert.strictEqual(hot.total, 5, "最热选项不受影响");

  // 自定义人物选项：按作者 uid 过滤（含普通帖子和分享笔记）。
  const person = expectOk(await call("qaList", { token: zhang, sort: "latest", authorUid: TEACHER_UID, limit: 50 }));
  assert.strictEqual(person.total, 2, "authorUid 过滤：只留这个人的帖子和笔记");
  assert.deepStrictEqual(person.items.map((x) => x.id), [teacherNote.id, teacherPost.id], "按发布时间倒序，含普通帖子和笔记");
  assert.ok(person.items.every((x) => x.authorUid === TEACHER_UID), "每条的 authorUid 都匹配");
  const personStock = expectOk(await call("qaList", { token: zhang, sort: "latest", authorUid: TEACHER_UID, stock: "贵州茅台", limit: 50 }));
  assert.strictEqual(personStock.total, 2, "人物 + 股票筛选可叠加");
  const personStudent = expectOk(await call("qaList", { token: zhang, sort: "latest", authorUid: "u_zhang", limit: 50 }));
  assert.strictEqual(personStudent.total, 2, "学员人物选项只显示学员自己的 2 条");
  assert.deepStrictEqual(personStudent.items.map((x) => x.id), [studentNote.id, studentPost.id], "学员普通帖和笔记都在、老师内容不在");

  // $股票筛选也识别不带 $ 的纯股票名称：原帖或回复里直接写「燕京啤酒」同样算。
  const plainPost = await q.add({
    ...base,
    content: "原帖只写 燕京啤酒 没有美元标签",
    authorUid: "u_zhang",
    authorName: "张三",
    createdAt: 600,
  });
  const plainReply = await db.collection("qaReplies").add({
    questionId: legacyTeacher.id,
    parentId: "",
    authorUid: "u_zhang",
    authorName: "张三",
    content: "回复也只写 燕京啤酒 没有美元标签",
    images: [],
    createdAt: 610,
    deleted: false,
  });
  const plainStock = expectOk(await call("qaList", { token: zhang, stock: "燕京啤酒", limit: 50 }));
  assert.strictEqual(plainStock.items.length, 1, "原帖不含 $燕京啤酒、只写纯文字燕京啤酒 → 仍作为原帖命中");
  assert.strictEqual(plainStock.items[0].id, plainPost.id, "命中的是纯股票名称原帖");
  assert.strictEqual(plainStock.replyMatches.length, 1, "回复里只写纯文字燕京啤酒 → 作为相关回复返回");
  assert.strictEqual(plainStock.replyMatches[0].id, plainReply.id, "命中的是纯股票名称回复");

  // 个人账户「帖子」编辑：只能改自己的普通帖子；文字可修改，原帖图片保留。
  const imageSrc = "data:image/png;base64,AAAA";
  const editable = await q.add({
    ...base,
    content: "旧的第一段\n旧的第二段",
    blocks: [
      { type: "text", text: "旧的第一段" },
      { type: "image", src: imageSrc },
      { type: "text", text: "旧的第二段" },
    ],
    images: [imageSrc],
    authorUid: "u_zhang",
    authorName: "张三",
    createdAt: 700,
    updatedAt: 700,
  });
  const edited = expectOk(await call("qaEdit", { token: zhang, id: editable.id, content: "修改后的正文 $贵州茅台" }));
  assert.strictEqual(edited.content, "修改后的正文 $贵州茅台", "编辑接口返回新正文");
  assert.ok(edited.editedAt > 0 && edited.updatedAt === edited.editedAt, "返回编辑时间 / 更新时间");
  assert.strictEqual(edited.imageCount, 1, "只改文字时图片数量保持不变");
  const editedDetail = expectOk(await call("qaGet", { token: zhang, id: editable.id }));
  assert.strictEqual(editedDetail.question.content, "修改后的正文 $贵州茅台", "重新读取详情已是修改后的正文");
  assert.strictEqual(editedDetail.question.blocks.length, 2, "多段文字合并成新文字块，图片块仍保留");
  assert.strictEqual(editedDetail.question.blocks[0].text, "修改后的正文 $贵州茅台");
  assert.strictEqual(editedDetail.question.blocks[1].type, "image");
  assert.strictEqual(editedDetail.question.blocks[1].src, imageSrc);
  assert.strictEqual(editedDetail.question.replyCount, 0, "编辑不改变回复统计");
  const mine = expectOk(await call("qaMyPosts", { token: zhang }));
  const mineEdited = mine.items.find((x) => x.id === editable.id);
  assert.ok(mineEdited && mineEdited.content === "修改后的正文 $贵州茅台" && mineEdited.editedAt > 0, "我的帖子列表返回修改后的正文和 editedAt");

  expectFail(await call("qaEdit", { token: "tok_teacher_1234567890abcde", id: editable.id, content: "别人改的" }));
  assert.strictEqual((await call("qaGet", { token: zhang, id: editable.id })).question.content, "修改后的正文 $贵州茅台", "别人不能编辑我的帖子");
  expectFail(await call("qaEdit", { token: "tok_teacher_1234567890abcde", id: teacherNote.id, content: "改分享笔记" }), "bad_request");
  expectFail(await call("qaEdit", { token: zhang, id: studentPost.id, content: "   " }), "empty_content");
  expectFail(await call("qaEdit", { token: zhang, id: editable.id }));

  // 共享观察池：任何已登录成员都可添加 / 编辑备注 / 删除，所有成员看到同一份列表。
  const teacherTok = "tok_teacher_1234567890abcde";
  assert.strictEqual(expectOk(await call("qaWatchList", { token: zhang })).items.length, 0, "共享观察池初始为空");
  const poolAdd = expectOk(await call("qaWatchAdd", {
    token: zhang, sym: "sh600519", name: "贵州茅台", note: "  白酒  龙头  ",
  }));
  assert.strictEqual(poolAdd.created, true, "学员可添加股票到共享观察池");
  assert.strictEqual(poolAdd.item.sym, "SH600519", "股票代码统一成大写");
  assert.strictEqual(poolAdd.item.note, "白酒 龙头", "备注去首尾空格并合并多余空白");
  const poolSeenByTeacher = expectOk(await call("qaWatchList", { token: teacherTok }));
  assert.strictEqual(poolSeenByTeacher.items.length, 1, "另一个成员也能看到同一只观察股票");
  assert.strictEqual(poolSeenByTeacher.items[0].name, "贵州茅台");
  assert.strictEqual(poolSeenByTeacher.items[0].createdByName, "张三", "记录添加人");
  const poolDup = expectOk(await call("qaWatchAdd", {
    token: teacherTok, sym: "SH600519", name: "贵州茅台", note: "不应覆盖",
  }));
  assert.strictEqual(poolDup.created, false, "重复添加同一只股票不会产生第二条");
  assert.strictEqual(poolDup.item.note, "白酒 龙头", "重复添加不会覆盖已有备注");
  const poolUpdated = expectOk(await call("qaWatchUpdate", {
    token: teacherTok, sym: "SH600519", note: "长期观察，等回调再买",
  }));
  assert.strictEqual(poolUpdated.item.note, "长期观察，等回调再买", "其他已登录成员也能编辑备注");
  const poolAfterUpdate = expectOk(await call("qaWatchList", { token: zhang }));
  assert.strictEqual(poolAfterUpdate.items.length, 1);
  assert.strictEqual(poolAfterUpdate.items[0].note, "长期观察，等回调再买", "备注修改对所有人生效");
  expectFail(await call("qaWatchAdd", { token: zhang, sym: "BTCUSDT", name: "比特币" }), "bad_request");
  expectFail(await call("qaWatchUpdate", { token: zhang, sym: "SZ000001", note: "不存在" }), "watch_not_found");
  const poolRemoved = expectOk(await call("qaWatchRemove", { token: zhang, sym: "SH600519" }));
  assert.strictEqual(poolRemoved.removed, true, "学员可删除共享观察股票");
  assert.strictEqual(expectOk(await call("qaWatchList", { token: teacherTok })).items.length, 0, "删除后所有成员都看不到");
  expectFail(await call("qaWatchList", {}), "unauthorized");
  console.log("✓ 缠学社区「老师」/ 自定义人物 / 股票筛选 / 帖子编辑自检通过");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
