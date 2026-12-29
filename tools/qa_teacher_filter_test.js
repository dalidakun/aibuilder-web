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
  console.log("✓ 缠学社区「老师」/ 自定义人物 / 股票筛选自检通过：只显示对应帖子和笔记 / 不含已删除 / 不影响默认与最热");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
