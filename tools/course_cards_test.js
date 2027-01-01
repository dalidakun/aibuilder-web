/**
 * 「我的课程」卡片自检（内存假数据库，不连 CloudBase）：
 * node tools\course_cards_test.js
 *
 * 覆盖：管理员新增 / 编辑 / 删除课程卡片，普通成员只读，
 * 名称 / 链接 / 图片 / 标签 / 时间戳校验与排序。
 */
"use strict";

const assert = require("assert");
const createTrade = require("../cloudfunctions/api/trade.js");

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
  constructor(coll, filter) { this.coll = coll; this.filter = filter || {}; this.max = 0; this.skips = 0; this.sorts = []; }
  limit(n) { this.max = n; return this; }
  skip(n) { this.skips = Number(n) || 0; return this; }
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
    if (this.skips) rows = rows.slice(this.skips);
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
  async remove() { this.rows.clear(); return { deleted: 1 }; }
  async count() { return { total: this.rows.size }; }
}
class MockDB {
  constructor() { this.cols = new Map(); }
  collection(name) { if (!this.cols.has(name)) this.cols.set(name, new Collection(name)); return this.cols.get(name); }
  async createCollection(name) { this.collection(name); }
  get command() { return { eq: (v) => v, neq: (v) => ({ $neq: v }) }; }
}

const db = new MockDB();
const handler = createTrade({
  db,
  ok: (data) => ({ ok: true, ...data }),
  fail: (error) => ({ ok: false, error }),
  hashPassword: () => "",
  normalizeUsername: (raw) => String(raw || "").trim() || null,
  app: null,
});

async function call(action, params) {
  return handler(action, Object.assign({ action }, params || {}), "");
}
function expectOk(res, label) {
  assert.strictEqual(res && res.ok, true, (label || "") + " expected ok, got " + JSON.stringify(res));
  return res;
}
function expectFail(res, code) {
  assert.strictEqual(res && res.ok, false, "expected failure, got " + JSON.stringify(res));
  if (code) assert.strictEqual(res.error, code, JSON.stringify(res));
  return res;
}

const ADMIN_TOKEN = "course_card_admin_token_123456789012";
const MEMBER_TOKEN = "course_card_member_token_12345678901";
const IMAGE = "data:image/jpeg;base64,AAAA";

async function seed() {
  const users = db.collection("userAccounts");
  await users.add({ _id: "acc_admin", uid: "uid_admin", username: "randeng", member: true });
  await users.add({ _id: "acc_member", uid: "uid_member", username: "张三", member: true });
  await db.collection("admins").add({ _id: "adm_1", uid: "uid_admin" });
  const expiresAt = Date.now() + 3600000;
  await db.collection("tradeSessions").add({ _id: ADMIN_TOKEN, uid: "uid_admin", expiresAt });
  await db.collection("tradeSessions").add({ _id: MEMBER_TOKEN, uid: "uid_member", expiresAt });
}

async function main() {
  await seed();

  // 列表：未登录被拒；普通成员可读、为空；普通成员不能走管理列表。
  expectFail(await call("tradeCourseCardList", {}), "unauthorized");
  let res = expectOk(await call("tradeCourseCardList", { token: MEMBER_TOKEN }));
  assert.deepStrictEqual(res.courses, []);
  expectFail(await call("tradeCourseCardAdminList", { token: MEMBER_TOKEN }), "forbidden");
  res = expectOk(await call("tradeCourseCardAdminList", { token: ADMIN_TOKEN }));
  assert.deepStrictEqual(res.courses, []);

  // 参数校验
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "", url: "https://a.com" }), "empty_title");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "x".repeat(101), url: "https://a.com" }), "title_too_long");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "课程", url: "" }), "invalid_url");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "课程", url: "javascript:alert(1)" }), "invalid_url");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "课程", url: "https://a.com", image: "javascript:alert(1)" }), "invalid_image");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "课程", url: "https://a.com", timestamp: "not-a-date" }), "invalid_timestamp");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "课程", url: "https://a.com" }), "invalid_section");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, title: "课程", url: "https://a.com", section: "master" }), "invalid_section");
  expectFail(await call("tradeCourseCardSave", { token: MEMBER_TOKEN, title: "课程", url: "https://a.com" }), "forbidden");

  // 新增：名称 / 链接 / 所属区块必填，其余字段默认空。
  res = expectOk(await call("tradeCourseCardSave", {
    token: ADMIN_TOKEN, title: "  网课陪跑课程12月31日  ", url: "https://www.mixlink.com/mcu/h5/bridge?share_cfg_id=abc&cid=def",
    section: "online",
  }));
  const firstId = res.id;
  assert.ok(firstId);
  assert.strictEqual(res.course.title, "网课陪跑课程12月31日");
  assert.strictEqual(res.course.url, "https://www.mixlink.com/mcu/h5/bridge?share_cfg_id=abc&cid=def");
  assert.strictEqual(res.course.image, "");
  assert.deepStrictEqual(res.course.tags, []);
  assert.strictEqual(res.course.timestamp, 0);
  assert.strictEqual(res.course.section, "online");

  // 新增：自定义图片 / 标签（去重、去 #）/ 时间戳；不带协议的链接自动补 https。
  const ts = Date.now() + 60000;
  res = expectOk(await call("tradeCourseCardSave", {
    token: ADMIN_TOKEN, title: "第二门课", url: "example.com/course",
    image: IMAGE, tags: "回放, 基础课，#回放", timestamp: ts, section: "beginner",
  }));
  const secondId = res.id;
  assert.strictEqual(res.course.url, "https://example.com/course");
  assert.strictEqual(res.course.image, IMAGE);
  assert.deepStrictEqual(res.course.tags, ["回放", "基础课"]);
  assert.strictEqual(res.course.timestamp, ts);
  assert.strictEqual(res.course.section, "beginner");

  // 成员列表：按四个区块的固定顺序排，区块内才按时间倒序（beginner 不能跑到 online 前面）。
  res = expectOk(await call("tradeCourseCardList", { token: MEMBER_TOKEN }));
  assert.strictEqual(res.courses.length, 2);
  assert.deepStrictEqual(res.courses.map((c) => c.id), [firstId, secondId]);
  assert.deepStrictEqual(res.courses.map((c) => c.section), ["online", "beginner"]);
  assert.strictEqual(res.courses[1].image, IMAGE);
  assert.strictEqual(res.courses[1].timestamp, ts);

  // 编辑：改名称 / 区块 / 链接 / 标签 / 时间戳，并去掉图片；仍是同一条记录。
  res = expectOk(await call("tradeCourseCardSave", {
    token: ADMIN_TOKEN, id: firstId, title: "改名后的课程", url: "https://aibuilder.top/new",
    image: "", tags: ["新标签"], timestamp: 1767196800000, section: "advanced",
  }));
  assert.strictEqual(res.id, firstId);
  assert.strictEqual(res.course.title, "改名后的课程");
  assert.strictEqual(res.course.image, "");
  assert.deepStrictEqual(res.course.tags, ["新标签"]);
  assert.strictEqual(res.course.timestamp, 1767196800000);
  assert.strictEqual(res.course.section, "advanced");
  res = expectOk(await call("tradeCourseCardList", { token: MEMBER_TOKEN }));
  assert.strictEqual(res.courses.length, 2);
  assert.deepStrictEqual(res.courses.map((c) => c.id), [secondId, firstId]);
  assert.deepStrictEqual(res.courses.map((c) => c.section), ["beginner", "advanced"]);
  assert.strictEqual(res.courses.find((c) => c.id === firstId).title, "改名后的课程");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, id: firstId, title: "x", url: "https://a.com" }), "invalid_section");
  expectFail(await call("tradeCourseCardSave", { token: ADMIN_TOKEN, id: "no_such_id", title: "x", url: "https://a.com", section: "online" }), "not_found");
  expectFail(await call("tradeCourseCardSave", { token: MEMBER_TOKEN, id: firstId, title: "x", url: "https://a.com" }), "forbidden");

  // 删除：仅管理员；删除后列表少一条。
  expectFail(await call("tradeCourseCardDelete", { token: MEMBER_TOKEN, id: firstId }), "forbidden");
  expectFail(await call("tradeCourseCardDelete", { token: ADMIN_TOKEN, id: "no_such_id" }), "not_found");
  res = expectOk(await call("tradeCourseCardDelete", { token: ADMIN_TOKEN, id: firstId }));
  assert.strictEqual(res.deleted, true);
  res = expectOk(await call("tradeCourseCardAdminList", { token: ADMIN_TOKEN }));
  assert.deepStrictEqual(res.courses.map((c) => c.id), [secondId]);
  res = expectOk(await call("tradeCourseCardList", { token: MEMBER_TOKEN }));
  assert.deepStrictEqual(res.courses.map((c) => c.id), [secondId]);
  expectFail(await call("tradeCourseCardDelete", { token: ADMIN_TOKEN, id: firstId }), "not_found");

  // 兼容老数据：没有 section 的历史课程归到线上陪跑课程。
  await db.collection("courseCards").add({
    _id: "legacy_course", title: "老课程", url: "https://example.com/legacy",
    image: "", tags: [], timestamp: 0, createdAt: Date.now() - 1000, updatedAt: Date.now() - 1000,
  });
  res = expectOk(await call("tradeCourseCardList", { token: MEMBER_TOKEN }));
  assert.strictEqual(res.courses.length, 2);
  assert.deepStrictEqual(res.courses.map((c) => c.section), ["online", "beginner"]);
  assert.strictEqual(res.courses.find((c) => c.id === "legacy_course").section, "online");

  console.log("✓ 线上陪跑课程卡片自检通过：四区块排序 / 列表 / 新增 / 编辑 / 删除 / 字段校验 / 权限");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
