/**
 * 个人账户云函数自检（不连 CloudBase）：node tools/account_api_test.js
 *
 * 用内存假数据库跑 trade.js 的账户动作：
 *   管理员添加成员 → 默认密码（手机号后六位）登录 → 改密 → 手机号重设
 *   → 管理员重置 / 停用 → 重新启用；并确认非管理员调不动管理接口、
 *   网站的 tradeRegister 已经关闭。
 */
"use strict";

const assert = require("assert");
const crypto = require("crypto");
const createTrade = require("../cloudfunctions/api/trade.js");
const {
  COURSE_STARTING_PAID,
  COURSE_PRICE_BASE_COUNT,
  coursePriceForCount,
  courseNextThreshold,
} = require("../cloudfunctions/api/course-config.js");

const clone = (x) => JSON.parse(JSON.stringify(x));

class DocRef {
  constructor(coll, id) {
    this.coll = coll;
    this.id = id;
  }
  async get() {
    const row = this.coll.rows.get(this.id);
    return { data: row ? [clone(row)] : [] };
  }
  async set(obj) {
    this.coll.rows.set(this.id, { ...clone(obj), _id: this.id });
    return { id: this.id };
  }
  async update(patch) {
    const row = this.coll.rows.get(this.id);
    if (!row) throw new Error("doc not found: " + this.id);
    Object.assign(row, clone(patch));
    return { updated: 1 };
  }
  async remove() {
    this.coll.rows.delete(this.id);
    return { deleted: 1 };
  }
}

class Query {
  constructor(coll, filter) {
    this.coll = coll;
    this.filter = filter || {};
    this.max = 0;
    this.sorts = [];
  }
  limit(n) {
    this.max = n;
    return this;
  }
  skip() {
    return this;
  }
  orderBy(field, dir) {
    this.sorts.push({ field, dir });
    return this;
  }
  _rows() {
    let rows = [...this.coll.rows.values()].filter((row) => {
      for (const key of Object.keys(this.filter)) {
        if (row[key] !== this.filter[key]) return false;
      }
      return true;
    });
    rows.sort((a, b) => {
      for (const s of this.sorts) {
        const av = a[s.field];
        const bv = b[s.field];
        if (av === bv) continue;
        return (av < bv ? -1 : 1) * (s.dir === "desc" ? -1 : 1);
      }
      return 0;
    });
    if (this.max) rows = rows.slice(0, this.max);
    return rows;
  }
  async get() {
    return { data: this._rows().map(clone) };
  }
  async count() {
    return { total: this._rows().length };
  }
  async remove() {
    const rows = this._rows();
    for (const row of rows) this.coll.rows.delete(row._id);
    return { deleted: rows.length };
  }
}

class Collection {
  constructor(db, name) {
    this.db = db;
    this.name = name;
    this.rows = new Map();
    this.seq = 0;
  }
  doc(id) {
    return new DocRef(this, String(id));
  }
  where(filter) {
    return new Query(this, filter);
  }
  limit(n) {
    return new Query(this, {}).limit(n);
  }
  orderBy(field, dir) {
    return new Query(this, {}).orderBy(field, dir);
  }
  skip() {
    return new Query(this, {});
  }
  async add(obj) {
    this.seq += 1;
    const id = obj._id || this.name + "_" + this.seq + "_" + Date.now();
    this.rows.set(id, { ...clone(obj), _id: id });
    return { id };
  }
  async count() {
    return { total: this.rows.size };
  }
}

class MockDB {
  constructor() {
    this.cols = new Map();
    this.seq = 0;
  }
  collection(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Collection(this, name));
    return this.cols.get(name);
  }
  async createCollection(name) {
    this.collection(name);
  }
  get command() {
    return { eq: (v) => v };
  }
}

const db = new MockDB();
const handler = createTrade({
  db,
  ok: (data) => ({ ok: true, ...data }),
  fail: (error) => ({ ok: false, error }),
  hashPassword: (password, salt) =>
    crypto.scryptSync(password, salt, 32).toString("hex"),
  normalizeUsername: (raw) => {
    const u = String(raw || "").trim();
    return /^[\u4e00-\u9fa5a-zA-Z0-9_]{2,}$/.test(u) ? u : null;
  },
  app: null,
});

async function call(action, params) {
  return handler(action, Object.assign({ action }, params || {}), "");
}

function expectOk(res) {
  assert.strictEqual(res && res.ok, true, "expected ok, got " + JSON.stringify(res));
  return res;
}

function expectFail(res, code) {
  assert.strictEqual(res && res.ok, false, "expected failure, got " + JSON.stringify(res));
  if (code) assert.strictEqual(res.error, code, JSON.stringify(res));
  return res;
}

function bjTodayKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function oneYearAfterKey(key) {
  const [y, m, d] = String(key).split("-").map(Number);
  return new Date(Date.UTC(y + 1, m - 1, d)).toISOString().slice(0, 10);
}

async function main() {
  const users = db.collection("userAccounts");
  const salt = "owner-salt";
  await users.add({
    username: "randeng",
    usernameKey: "randeng",
    uid: "web_owner_account",
    salt,
    passwordHash: crypto.scryptSync("ownerpass123", salt, 32).toString("hex"),
    hasPassword: true,
    member: true,
    createdAt: Date.now() - 100000,
  });
  await db.collection("admins").add({ uid: "web_owner_account" });

  // 之前自行注册的旧账号：不在成员管理里，不能再登录，旧会话也必须失效。
  const legacySalt = "legacy-salt";
  await users.add({
    username: "旧账号",
    usernameKey: "旧账号",
    uid: "web_legacy_account",
    salt: legacySalt,
    passwordHash: crypto.scryptSync("oldpass123", legacySalt, 32).toString("hex"),
    hasPassword: true,
    createdAt: Date.now() - 200000,
  });

  const owner = expectOk(
    await call("tradeLogin", { username: "randeng", password: "ownerpass123" })
  );
  assert.ok(owner.token);
  const ownerToken = owner.token;

  expectFail(
    await call("tradeLogin", { username: "旧账号", password: "oldpass123" }),
    "relogin_required"
  );
  const legacyToken = "legacy_session_token_12345678901234567890";
  await db.collection("tradeSessions").add({
    _id: legacyToken,
    uid: "web_legacy_account",
    createdAt: Date.now() - 1000,
    expiresAt: Date.now() + 100000,
  });
  expectFail(await call("tradeAccountGet", { token: legacyToken }), "unauthorized");
  assert.strictEqual(
    (await db.collection("tradeSessions").doc(legacyToken).get()).data.length,
    0,
    "旧注册账号的已有会话会失效，并提示重新登录"
  );

  // 网课报名总开关：管理员可切换，列表接口同步返回当前开关状态
  const courseClosed = expectOk(await call("tradeCourseAdminRegistration", { token: ownerToken, open: false }));
  assert.strictEqual(courseClosed.registrationOpen, false);
  assert.strictEqual(expectOk(await call("tradeCourseAdminList", { token: ownerToken })).registrationOpen, false);
  const courseOpened = expectOk(await call("tradeCourseAdminRegistration", { token: ownerToken, open: true }));
  assert.strictEqual(courseOpened.registrationOpen, true);
  expectFail(await call("tradeCourseAdminRegistration", { token: "not-a-token", open: false }), "unauthorized");

  // 网站注册入口已关闭
  expectFail(
    await call("tradeRegister", { username: "陌生人", password: "abc12345" }),
    "registration_disabled"
  );
  expectFail(
    await call("tradeEmailCode", { email: "a@b.com", scene: "register" }),
    "registration_disabled"
  );

  // 未登录 / 普通用户不能调管理接口
  expectFail(await call("tradeAdminMembers", {}), "unauthorized");

  // 管理员添加成员：姓名 = 用户名，初始密码 = 手机号后六位
  const added = expectOk(
    await call("tradeAdminMemberAdd", {
      token: ownerToken,
      username: "张三",
      phone: "138 0013 8000",
    })
  );
  assert.strictEqual(added.member.username, "张三");
  assert.strictEqual(added.member.phone, "13800138000");
  assert.strictEqual(added.member.mustChangePassword, true);
  assert.strictEqual(added.member.isAdmin, false);
  const memberUid = added.member.uid;

  expectFail(
    await call("tradeAdminMemberAdd", { token: ownerToken, username: "张三", phone: "13800138001" }),
    "username_taken"
  );
  expectFail(
    await call("tradeAdminMemberAdd", { token: ownerToken, username: "李四", phone: "13800138000" }),
    "phone_taken"
  );
  expectFail(
    await call("tradeAdminMemberAdd", { token: ownerToken, username: "王五", phone: "1380013800" }),
    "invalid_phone"
  );
  // 管理员添加成员时姓名不限字数，添加后也能用长姓名登录
  const longName = "这是一个超过二十个字的学员姓名用于验证长度不受限制";
  const longPhone = "13900139009";
  const longAdded = expectOk(
    await call("tradeAdminMemberAdd", { token: ownerToken, username: longName, phone: longPhone })
  );
  assert.strictEqual(longAdded.member.username, longName);
  assert.strictEqual(longAdded.member.username.length > 20, true);
  const longLogin = expectOk(
    await call("tradeLogin", { username: longName, password: longPhone.slice(-6) })
  );
  assert.ok(longLogin.token);

  // 服务期限：报名被标记为已付费时自动给一年，也可以由管理员手动设置
  assert.strictEqual(added.member.serviceExpiresOn, "");
  const paidSignup = await db.collection("courseSignups").add({
    name: "张三", phone: "13800138000", referrerName: "李老师", referrerPhone: "13700137000",
    price: 500, status: "pending", session: "morning", createdAt: Date.now(),
  });
  expectOk(await call("tradeCourseAdminStatus", { token: ownerToken, id: paidSignup.id, status: "paid" }));
  const membersAfterPaid = expectOk(await call("tradeAdminMembers", { token: ownerToken }));
  const paidMember = membersAfterPaid.members.find((m) => m.uid === memberUid);
  assert.ok(paidMember && /^\d{4}-\d{2}-\d{2}$/.test(paidMember.serviceExpiresOn), "已付费后自动写入服务期限");
  assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(paidMember.serviceStartedOn), "已付费后自动写入服务期限起始日");
  assert.strictEqual(paidMember.serviceStartedOn, bjTodayKey(), "已付费后从当天起算服务期限");
  assert.strictEqual(
    paidMember.serviceExpiresOn,
    oneYearAfterKey(bjTodayKey()),
    "直接选已付费：服务期限为 1 年"
  );
  assert.strictEqual(paidMember.referrerName, "李老师", "成员管理显示推荐人姓名");
  assert.strictEqual(paidMember.referrerPhone, "13700137000", "成员管理显示推荐人手机号");
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "李老师" })).total,
    1,
    "成员管理可以按推荐人搜索"
  );
  const adminCourseList = expectOk(await call("tradeCourseAdminList", { token: ownerToken }));
  const adminCourseRow = adminCourseList.signups.find((s) => s.id === paidSignup.id);
  assert.strictEqual(adminCourseRow.referrerName, "李老师", "报名管理列表返回推荐人姓名");
  assert.strictEqual(adminCourseRow.referrerPhone, "13700137000", "报名管理列表返回推荐人手机号");
  assert.strictEqual(adminCourseRow.session, "morning", "报名管理列表返回上课场次");
  assert.strictEqual(adminCourseList.sessionThreshold, 20, "报名管理列表返回场次门槛");
  assert.strictEqual(
    adminCourseList.sessionStats.find((s) => s.key === "morning").paidCount,
    1,
    "已付费的早场报名计入早场人数"
  );
  assert.strictEqual(
    adminCourseList.sessionStats.find((s) => s.key === "afternoon").paidCount,
    0,
    "其他场次不受影响"
  );
  await db.collection("courseSignups").add({
    name: "被推荐甲", phone: "13300133001", referrerName: longName, referrerPhone: longPhone,
    price: 500, status: "paid", createdAt: Date.now() - 1000,
  });
  await db.collection("courseSignups").add({
    name: "被推荐乙", phone: "13300133002", referrerName: longName, referrerPhone: longPhone,
    price: 500, status: "pending", createdAt: Date.now() - 2000,
  });
  await db.collection("courseSignups").add({
    name: "被推荐丙", phone: "13300133003", referrerName: longName, referrerPhone: longPhone,
    price: 500, status: "cancelled", createdAt: Date.now() - 3000,
  });
  await db.collection("courseSignups").add({
    name: "被推荐丁", phone: "13300133004", referrerName: longName, referrerPhone: "13300139999",
    price: 500, status: "paid", createdAt: Date.now() - 4000,
  });
  // 新报名提醒：管理员头像 / 报名管理入口的绿色角标 = 待处理报名数。
  assert.strictEqual(
    expectOk(await call("tradeCourseAdminPendingCount", { token: ownerToken })).pendingCount,
    1,
    "待处理报名数只统计还没处理的报名（已付费 / 已取消不算）"
  );
  assert.strictEqual(
    expectOk(await call("tradeCourseAdminList", { token: ownerToken })).pendingCount,
    1,
    "报名管理列表也返回待处理数量"
  );
  const notifySignup = await db.collection("courseSignups").add({
    name: "报名提醒测试", phone: "13200132000", referrerName: "提醒推荐人", referrerPhone: "13200132001",
    price: 500, status: "pending", session: "evening", createdAt: Date.now(),
  });
  assert.strictEqual(
    expectOk(await call("tradeCourseAdminPendingCount", { token: ownerToken })).pendingCount,
    2,
    "有新人报名后待处理数量加一"
  );
  expectOk(await call("tradeCourseAdminStatus", { token: ownerToken, id: notifySignup.id, status: "cancelled" }));
  assert.strictEqual(
    expectOk(await call("tradeCourseAdminPendingCount", { token: ownerToken })).pendingCount,
    1,
    "取消后不再算待处理，绿色角标数字回落"
  );
  expectOk(await call("tradeCourseAdminDelete", { token: ownerToken, id: notifySignup.id }));
  expectFail(await call("tradeCourseAdminPendingCount", { token: longLogin.token }), "forbidden");
  expectFail(await call("tradeCourseAdminPendingCount", {}), "unauthorized");
  // 管理员可以给旧报名（没有场次）指定 / 修改场次，指定后计入该场次已付费人数。
  const listBeforeSession = expectOk(await call("tradeCourseAdminList", { token: ownerToken }));
  const oldPaidRow = listBeforeSession.signups.find((s) => s.phone === "13300133001");
  assert.strictEqual(oldPaidRow.session, "", "旧报名没有场次时返回空串");
  assert.strictEqual(
    expectOk(await call("tradeCourseAdminSession", {
      token: ownerToken, id: oldPaidRow.id, session: "afternoon",
    })).session,
    "afternoon"
  );
  const listAfterSession = expectOk(await call("tradeCourseAdminList", { token: ownerToken }));
  assert.strictEqual(
    listAfterSession.signups.find((s) => s.id === oldPaidRow.id).session,
    "afternoon",
    "报名管理列表显示管理员指定的场次"
  );
  assert.strictEqual(
    listAfterSession.sessionStats.find((s) => s.key === "afternoon").paidCount,
    1,
    "指定场次后计入该场次已付费人数"
  );
  assert.strictEqual(
    listAfterSession.sessionStats.find((s) => s.key === "morning").paidCount,
    1,
    "原来场次的人数不受影响"
  );
  expectFail(
    await call("tradeCourseAdminSession", { token: ownerToken, id: oldPaidRow.id, session: "noon" }),
    "bad_request"
  );
  expectFail(
    await call("tradeCourseAdminSession", { token: ownerToken, id: "missing", session: "evening" }),
    "not_found"
  );
  expectFail(
    await call("tradeCourseAdminSession", { token: "not-a-token", id: oldPaidRow.id, session: "evening" }),
    "unauthorized"
  );
  // 传空串可以清空场次。
  expectOk(await call("tradeCourseAdminSession", { token: ownerToken, id: oldPaidRow.id, session: "" }));
  assert.strictEqual(
    expectOk(await call("tradeCourseAdminList", { token: ownerToken }))
      .sessionStats.find((s) => s.key === "afternoon").paidCount,
    0,
    "清空场次后不再计入该场次"
  );
  const longAfterReferrals = expectOk(await call("tradeAdminMembers", { token: ownerToken }))
    .members.find((m) => m.uid === longAdded.member.uid);
  assert.strictEqual(longAfterReferrals.referralCount, 2, "只统计已付费的推荐人数");
  assert.deepStrictEqual(
    longAfterReferrals.referrals.map((s) => s.name).sort(),
    ["被推荐甲", "被推荐丁"].sort(),
    "成员管理只返回已付费的被推荐学员（手机号不匹配时按姓名兜底）"
  );
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "被推荐甲" })).total,
    1,
    "成员管理可以按被推荐学员搜索"
  );
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "被推荐丁" })).total,
    1,
    "成员管理可以搜索按姓名兜底归属的被推荐学员"
  );
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "被推荐乙" })).total,
    0,
    "未付费的推荐学员不显示也不参与搜索"
  );
  const customExpiry = expectOk(
    await call("tradeAdminMemberUpdate", {
      token: ownerToken, uid: memberUid, serviceExpiresOn: "2030-01-02",
    })
  );
  assert.strictEqual(customExpiry.member.serviceExpiresOn, "2030-01-02", "管理员可以手动设置服务期限");
  expectFail(
    await call("tradeAdminMemberUpdate", {
      token: ownerToken, uid: memberUid, serviceStartedOn: "2030-01-03",
    }),
    "invalid_service_range"
  );
  const customRange = expectOk(
    await call("tradeAdminMemberUpdate", {
      token: ownerToken, uid: memberUid, serviceStartedOn: "2029-12-31",
    })
  );
  assert.strictEqual(customRange.member.serviceStartedOn, "2029-12-31", "管理员可以手动设置服务期限起始日");
  expectFail(
    await call("tradeAdminMemberUpdate", {
      token: ownerToken, uid: memberUid, serviceExpiresOn: "2030-02-31",
    }),
    "invalid_service_expiry"
  );
  const batchExpiry = expectOk(
    await call("tradeAdminMembersBatch", {
      token: ownerToken, uids: [memberUid, longAdded.member.uid],
      serviceStartedOn: "2030-12-01", serviceExpiresOn: "2031-05-06",
    })
  );
  assert.strictEqual(batchExpiry.updated, 2);
  expectFail(
    await call("tradeAdminMembersBatch", {
      token: ownerToken, uids: [memberUid], serviceStartedOn: "2031-05-07", serviceExpiresOn: "2031-05-06",
    }),
    "invalid_service_range"
  );
  const batchList = expectOk(await call("tradeAdminMembers", { token: ownerToken })).members;
  assert.strictEqual(
    batchList.filter((m) => m.serviceStartedOn === "2030-12-01" && m.serviceExpiresOn === "2031-05-06").length,
    2,
    "批量设置服务期限起始和截止"
  );
  expectOk(await call("tradeAdminMembersBatch", {
    token: ownerToken, uids: [memberUid], disabled: true,
  }));
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken })).members.find((m) => m.uid === memberUid).disabled,
    true,
    "批量停用"
  );
  expectOk(await call("tradeAdminMembersBatch", {
    token: ownerToken, uids: [memberUid], disabled: false,
  }));
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken })).members.find((m) => m.uid === memberUid).disabled,
    false,
    "批量启用"
  );

  // 默认密码：手机号后六位 138000
  expectFail(await call("tradeLogin", { username: "张三", password: "138001" }), "wrong_password");
  expectFail(await call("tradeLogin", { username: "不存在的人", password: "whatever" }), "account_not_found");
  const login1 = expectOk(await call("tradeLogin", { username: "张三", password: "138000" }));
  assert.strictEqual(login1.mustChangePassword, true);
  const login2 = expectOk(await call("tradeLogin", { username: "13800138000", password: "138000" }));
  assert.ok(login2.token);

  // 普通成员不能调管理接口
  expectFail(await call("tradeAdminMembers", { token: login1.token }), "forbidden");
  expectFail(
    await call("tradeAdminMemberAdd", { token: login1.token, username: "李四", phone: "13900139000" }),
    "forbidden"
  );

  const info = expectOk(await call("tradeAccountGet", { token: login1.token }));
  assert.strictEqual(info.account.username, "张三");
  assert.strictEqual(info.account.phoneMasked, "138****8000");
  assert.strictEqual(info.account.mustChangePassword, true);
  assert.strictEqual(info.account.isAdmin, false);
  assert.strictEqual(info.account.member, true);
  assert.ok(!("passwordHash" in info.account));
  assert.ok(!("salt" in info.account));

  // 改密：原密码错误不行，新密码 = 默认密码不行，成功之后旧密码失效
  expectFail(
    await call("tradePasswordChange", { token: login1.token, oldPassword: "bad", newPassword: "abc12345" }),
    "wrong_password"
  );
  expectFail(
    await call("tradePasswordChange", { token: login1.token, oldPassword: "138000", newPassword: "138000" }),
    "password_unchanged"
  );
  expectFail(
    await call("tradePasswordChange", { token: login1.token, oldPassword: "138000", newPassword: "138000" }),
    "password_unchanged"
  );
  expectOk(
    await call("tradePasswordChange", { token: login1.token, oldPassword: "138000", newPassword: "abc12345" })
  );
  // 当前会话保留，其它设备（login2）上的会话失效
  expectOk(await call("tradeAccountGet", { token: login1.token }));
  expectFail(await call("tradeAccountGet", { token: login2.token }), "unauthorized");
  expectFail(await call("tradeLogin", { username: "张三", password: "138000" }), "wrong_password");
  const login3 = expectOk(await call("tradeLogin", { username: "张三", password: "abc12345" }));
  assert.strictEqual(login3.mustChangePassword, false);
  assert.strictEqual(
    (expectOk(await call("tradeAccountGet", { token: login3.token }))).account.mustChangePassword,
    false
  );

  // 新密码不能是手机号后六位（自己设的也算）
  expectFail(
    await call("tradePasswordChange", { token: login3.token, oldPassword: "abc12345", newPassword: "138000" }),
    "password_is_default"
  );

  // 用绑定手机号重设：姓名 / 手机号必须对得上同一个账号
  expectFail(
    await call("tradeResetPasswordByPhone", { username: "张三", phone: "13800138001", newPassword: "newpass1" }),
    "reset_mismatch"
  );
  expectFail(
    await call("tradeResetPasswordByPhone", { username: "李四", phone: "13800138000", newPassword: "newpass1" }),
    "reset_mismatch"
  );
  expectFail(
    await call("tradeResetPasswordByPhone", { username: "张三", phone: "13800138000", newPassword: "138000" }),
    "password_is_default"
  );
  expectOk(
    await call("tradeResetPasswordByPhone", {
      username: "张三",
      phone: "13800138000",
      newPassword: "newpass1",
    })
  );
  // 重设后旧会话全部失效
  expectFail(await call("tradeAccountGet", { token: login3.token }), "unauthorized");
  expectFail(await call("tradeLogin", { username: "张三", password: "abc12345" }), "wrong_password");
  const login4 = expectOk(await call("tradeLogin", { username: "张三", password: "newpass1" }));

  // 管理员列表 / 搜索
  const listed = expectOk(await call("tradeAdminMembers", { token: ownerToken }));
  assert.strictEqual(listed.total, 3);
  assert.ok(listed.members.some((m) => m.username === longName), "成员列表保留完整长姓名");
  const zhangsan = listed.members.find((m) => m.uid === memberUid);
  assert.ok(zhangsan);
  assert.strictEqual(zhangsan.phone, "13800138000");
  assert.strictEqual(zhangsan.mustChangePassword, false);
  assert.strictEqual(expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "张" })).total, 1);
  // 纯数字只按成员本人手机号的后缀匹配；中段数字、推荐人 / 被推荐人的手机号都不再算命中。
  assert.strictEqual(expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "8000" })).total, 1, "手机号后四位找到对应成员");
  assert.strictEqual(expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "8001" })).total, 0, "手机号中段不再当成命中");
  assert.strictEqual(expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "3001" })).total, 0, "不再命中被推荐学员的手机号");
  assert.strictEqual(expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "zzz" })).total, 0);

  // 管理员重置为手机号后六位，并踢掉所有会话
  expectOk(await call("tradeAdminMemberResetPassword", { token: ownerToken, uid: memberUid }));
  expectFail(await call("tradeAccountGet", { token: login4.token }), "unauthorized");
  const login5 = expectOk(await call("tradeLogin", { username: "张三", password: "138000" }));
  assert.strictEqual(login5.mustChangePassword, true);

  // 编辑姓名 / 手机号：还在默认密码状态时，改手机号会跟着换默认密码
  const renamed = expectOk(
    await call("tradeAdminMemberUpdate", {
      token: ownerToken,
      uid: memberUid,
      username: "张三丰",
      phone: "13912345678",
    })
  );
  assert.strictEqual(renamed.member.username, "张三丰");
  assert.strictEqual(renamed.member.phone, "13912345678");
  expectFail(await call("tradeLogin", { username: "张三", password: "138000" }), "account_not_found");
  expectFail(await call("tradeLogin", { username: "张三丰", password: "138000" }), "wrong_password");
  const login6 = expectOk(await call("tradeLogin", { username: "张三丰", password: "345678" }));
  assert.strictEqual(login6.uid, memberUid);

  // 已改过密码的账号：管理员只改登记手机号，不重置密码
  expectOk(
    await call("tradePasswordChange", { token: login6.token, oldPassword: "345678", newPassword: "mysecret9" })
  );
  expectOk(
    await call("tradeAdminMemberUpdate", { token: ownerToken, uid: memberUid, phone: "13700001111" })
  );
  expectFail(await call("tradeLogin", { username: "张三丰", password: "001111" }), "wrong_password");
  expectOk(await call("tradeLogin", { username: "张三丰", password: "mysecret9" }));

  // 设为管理员 / 取消管理员（不能把自己取消掉）
  expectOk(
    await call("tradeAdminMemberUpdate", { token: ownerToken, uid: memberUid, admin: true })
  );
  const login7 = expectOk(await call("tradeLogin", { username: "张三丰", password: "mysecret9" }));
  assert.strictEqual(
    (expectOk(await call("tradeAccountGet", { token: login7.token }))).account.isAdmin,
    true
  );
  expectOk(await call("tradeAdminMembers", { token: login7.token }));
  expectFail(
    await call("tradeAdminMemberUpdate", { token: ownerToken, uid: "web_owner_account", admin: false }),
    "cannot_remove_self_admin"
  );
  expectOk(await call("tradeAdminMemberUpdate", { token: ownerToken, uid: memberUid, admin: false }));

  // 停用 / 启用
  expectFail(
    await call("tradeAdminMemberSetDisabled", { token: ownerToken, uid: "web_owner_account", disabled: true }),
    "cannot_disable_self"
  );
  expectOk(await call("tradeAdminMemberSetDisabled", { token: ownerToken, uid: memberUid, disabled: true }));
  expectFail(await call("tradeAccountGet", { token: login7.token }), "unauthorized");
  expectFail(await call("tradeLogin", { username: "张三丰", password: "mysecret9" }), "account_disabled");
  expectFail(
    await call("tradeResetPasswordByPhone", {
      username: "张三丰",
      phone: "13700001111",
      newPassword: "newpass2",
    }),
    "account_disabled"
  );
  expectOk(await call("tradeAdminMemberSetDisabled", { token: ownerToken, uid: memberUid, disabled: false }));
  const login8 = expectOk(await call("tradeLogin", { username: "张三丰", password: "mysecret9" }));

  // 退出登录后该 token 失效
  expectOk(await call("tradeLogout", { token: login8.token }));
  expectFail(await call("tradeAccountGet", { token: login8.token }), "unauthorized");

  // 管理列表绝不泄露哈希
  const listed2 = expectOk(await call("tradeAdminMembers", { token: ownerToken }));
  const raw = JSON.stringify(listed2);
  assert.ok(!raw.includes("passwordHash"));
  assert.ok(!raw.includes("salt"));

  // 交易复盘：按登录账号 uid 存云端（不是浏览器缓存），换账号读不到别人的。
  expectFail(await call("tradeReviewGet", {}), "unauthorized");
  expectFail(
    await call("tradeReviewSave", { tradeId: "trade-1", html: "<p>未登录</p>" }),
    "unauthorized"
  );
  const reviewBefore = expectOk(await call("tradeReviewGet", { token: ownerToken }));
  assert.deepStrictEqual(reviewBefore.reviews, {});
  assert.deepStrictEqual(reviewBefore.resets, []);
  assert.ok(reviewBefore.account && Array.isArray(reviewBefore.account.history));

  const savedReview = expectOk(
    await call("tradeReviewSave", {
      token: ownerToken,
      tradeId: "trade-1",
      html: '<div>复盘重点 <b>耐心等待买点</b></div><img src="data:image/png;base64,AAAA">',
    })
  );
  assert.ok(savedReview.saved === true && savedReview.at > 0);
  const dirtyReview = expectOk(
    await call("tradeReviewSave", {
      token: ownerToken,
      tradeId: "trade-xss",
      html:
        '<script>alert(1)</script><img src=x onerror=alert(1)>' +
        '<img src="data:image/jpeg;base64,BBBB">' +
        '<a href="javascript:alert(1)">链接</a>' +
        '<a href="https://example.com">外链</a>' +
        '<span onclick="alert(1)" style="color:#123456;position:fixed">文字</span>',
    })
  );
  assert.ok(dirtyReview.saved === true);
  const reviewAfter = expectOk(await call("tradeReviewGet", { token: ownerToken }));
  assert.strictEqual(
    reviewAfter.reviews["trade-1"].html,
    '<div>复盘重点 <b>耐心等待买点</b></div><img src="data:image/png;base64,AAAA" alt="">'
  );
  const cleaned = reviewAfter.reviews["trade-xss"].html;
  assert.ok(cleaned.indexOf("script") < 0 && cleaned.indexOf("onerror") < 0 && cleaned.indexOf("onclick") < 0);
  assert.ok(cleaned.indexOf("javascript:") < 0 && cleaned.indexOf("position") < 0);
  assert.ok(cleaned.indexOf('src="data:image/jpeg;base64,BBBB"') >= 0);
  assert.ok(cleaned.indexOf('href="https://example.com"') >= 0);
  assert.ok(cleaned.indexOf("color:#123456") >= 0);

  // 同一 tradeId 再次保存是更新同一条，不会重复增加。
  const countBefore = db.collection("tradeReviews").rows.size;
  expectOk(
    await call("tradeReviewSave", {
      token: ownerToken,
      tradeId: "trade-1",
      html: "<p>更新后的复盘</p>",
    })
  );
  assert.strictEqual(db.collection("tradeReviews").rows.size, countBefore);
  assert.strictEqual(
    expectOk(await call("tradeReviewGet", { token: ownerToken })).reviews["trade-1"].html,
    "<p>更新后的复盘</p>"
  );
  // 另一个登录账号读不到 owner 的复盘。
  const otherLogin = expectOk(await call("tradeLogin", { username: "张三丰", password: "mysecret9" }));
  const otherReview = expectOk(await call("tradeReviewGet", { token: otherLogin.token }));
  assert.deepStrictEqual(otherReview.reviews, {});
  expectOk(await call("tradeLogout", { token: otherLogin.token }));

  // 重置资金事件也跟着账号存云端，供复盘页分阶段。
  expectOk(await call("tradeReset", { token: ownerToken, amount: 50000 }));
  const afterReset = expectOk(await call("tradeReviewGet", { token: ownerToken }));
  assert.strictEqual(afterReset.resets.length, 1);
  assert.strictEqual(afterReset.resets[0].amount, 50000);
  assert.ok(afterReset.resets[0].at > 0);

  // 报名列表「操作 → 加入成员」：自动成为成员并标为已付费，服务期限 = 加入当天（北京时间）+ 1 年。
  const joinPhone = "13800009999";
  const joinSignup = await db.collection("courseSignups").add({
    name: "新成员甲", phone: joinPhone, referrerName: "李老师", referrerPhone: "13700137000",
    price: 600, status: "pending", session: "morning", createdAt: Date.now(),
  });
  const pendingBeforeJoin = expectOk(
    await call("tradeCourseAdminList", { token: ownerToken })
  ).pendingCount;
  expectFail(await call("tradeCourseAdminJoinMember", { id: joinSignup.id }), "unauthorized");
  const joined = expectOk(
    await call("tradeCourseAdminJoinMember", { token: ownerToken, id: joinSignup.id })
  );
  assert.strictEqual(joined.alreadyMember, false);
  assert.strictEqual(joined.member.username, "新成员甲");
  assert.strictEqual(joined.member.phone, joinPhone);
  assert.ok(joined.member.uid);
  const joinNow = new Date(Date.now() + 8 * 3600 * 1000);
  const expectedJoinStart = joinNow.toISOString().slice(0, 10);
  const expectedJoinEnd = oneYearAfterKey(expectedJoinStart);
  assert.strictEqual(joined.serviceStartedOn, expectedJoinStart, "服务期限从加入当天开始");
  assert.strictEqual(joined.serviceExpiresOn, expectedJoinEnd, "服务期限截止 = 加入当天 + 1 年");
  assert.strictEqual(joined.member.serviceStartedOn, expectedJoinStart);
  assert.strictEqual(joined.member.serviceExpiresOn, expectedJoinEnd);
  assert.strictEqual(joined.status, "paid", "选择加入成员后这条报名变成已付费");
  const listAfterJoin = expectOk(await call("tradeCourseAdminList", { token: ownerToken }));
  assert.strictEqual(
    listAfterJoin.signups.find((s) => s.id === joinSignup.id).status,
    "paid",
    "报名列表里待处理变成已付费"
  );
  assert.strictEqual(
    listAfterJoin.pendingCount,
    pendingBeforeJoin - 1,
    "左侧待处理统计同步少一条"
  );

  // 成员管理列表里自动出现，且带服务期限。
  const afterJoin = expectOk(await call("tradeAdminMembers", { token: ownerToken })).members;
  const joinedMember = afterJoin.find((m) => m.username === "新成员甲");
  assert.ok(joinedMember, "加入成员后成员管理列表自动出现该学员");
  assert.strictEqual(joinedMember.phone, joinPhone);
  assert.strictEqual(joinedMember.serviceExpiresOn, expectedJoinEnd);
  assert.strictEqual(joinedMember.mustChangePassword, true);

  // 新成员可用手机号后六位默认密码登录。
  const joinLogin = expectOk(
    await call("tradeLogin", { username: "新成员甲", password: joinPhone.slice(-6) })
  );
  assert.strictEqual(joinLogin.uid, joined.member.uid);
  assert.ok(joinLogin.token);
  // 普通成员不能调用「加入成员」管理接口。
  expectFail(
    await call("tradeCourseAdminJoinMember", { token: joinLogin.token, id: joinSignup.id }),
    "forbidden"
  );

  // 再点一次「加入成员」：不重复开户、不覆盖已有服务期限。
  const joinedAgain = expectOk(
    await call("tradeCourseAdminJoinMember", { token: ownerToken, id: joinSignup.id })
  );
  assert.strictEqual(joinedAgain.alreadyMember, true);
  assert.strictEqual(joinedAgain.member.uid, joined.member.uid);
  assert.strictEqual(joinedAgain.serviceExpiresOn, expectedJoinEnd);
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken }))
      .members.filter((m) => m.phone === joinPhone).length,
    1,
    "同一手机号只创建一个成员账号"
  );

  // 同名账号已存在时自动在姓名后加数字，也能加入成员。
  const joinSignup2 = await db.collection("courseSignups").add({
    name: "新成员甲", phone: "13800009998", referrerName: "李老师", referrerPhone: "13700137000",
    price: 600, status: "paid", createdAt: Date.now() + 1,
  });
  const joined2 = expectOk(
    await call("tradeCourseAdminJoinMember", { token: ownerToken, id: joinSignup2.id })
  );
  assert.strictEqual(joined2.member.username, "新成员甲2", "同名账号自动加数字后缀");
  assert.strictEqual(joined2.usernameAdjusted, true);
  assert.strictEqual(joined2.serviceExpiresOn, expectedJoinEnd);
  expectFail(
    await call("tradeCourseAdminJoinMember", { token: ownerToken, id: "missing" }),
    "not_found"
  );

  // 成员列表按推荐人次从多到少排行（推荐人次 = 已付费的报名推荐）。
  const referrerTop = expectOk(
    await call("tradeAdminMemberAdd", { token: ownerToken, username: "推荐王", phone: "13600000001" })
  ).member;
  const referrerSecond = expectOk(
    await call("tradeAdminMemberAdd", { token: ownerToken, username: "推荐李", phone: "13600000002" })
  ).member;
  for (let i = 0; i < 3; i += 1) {
    await db.collection("courseSignups").add({
      name: "推荐学员A" + i, phone: "1350000000" + i, referrerName: "推荐王", referrerPhone: "13600000001",
      price: 500, status: "paid", createdAt: Date.now() + i,
    });
  }
  await db.collection("courseSignups").add({
    name: "推荐学员B", phone: "13500000010", referrerName: "推荐李", referrerPhone: "13600000002",
    price: 500, status: "paid", createdAt: Date.now(),
  });
  const ranking = expectOk(await call("tradeAdminMembers", { token: ownerToken }));
  const counts = ranking.members.map((m) => m.referralCount);
  for (let i = 1; i < counts.length; i += 1) {
    assert.ok(counts[i - 1] >= counts[i], "成员列表按推荐人次从多到少排行：" + counts.join(","));
  }
  const topIndex = ranking.members.findIndex((m) => m.uid === referrerTop.uid);
  const secondIndex = ranking.members.findIndex((m) => m.uid === referrerSecond.uid);
  assert.strictEqual(topIndex, 0, "推荐 3 人的成员排第一");
  assert.strictEqual(ranking.members[topIndex].referralCount, 3);
  assert.strictEqual(ranking.members[secondIndex].referralCount, 1);
  assert.ok(topIndex < secondIndex);
  const rankingFiltered = expectOk(
    await call("tradeAdminMembers", { token: ownerToken, q: "推荐" })
  );
  assert.deepStrictEqual(
    rankingFiltered.members.map((m) => m.username),
    ["推荐王", longName, "推荐李"],
    "搜索后的成员列表也按推荐人次排行"
  );
  assert.deepStrictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken, q: "0001" })).members.map((m) => m.username),
    ["推荐王"],
    "手机号后四位只返回手机号后缀匹配的那位学员"
  );

  // 年费续费：学员点「已付费」→ 原到期日 + 1 年（价格按当前最新报名价）。
  const currentCoursePrice = () => {
    let paid = 0;
    for (const row of db.collection("courseSignups").rows.values()) {
      if (row.status === "paid" || row.status === "confirmed") paid += 1;
    }
    return coursePriceForCount(COURSE_STARTING_PAID + paid);
  };
  const renewBefore = expectOk(await call("tradeAccountGet", { token: joinLogin.token })).account;
  assert.strictEqual(renewBefore.serviceExpiresOn, expectedJoinEnd);
  const renewed = expectOk(
    await call("tradeServiceRenew", { token: joinLogin.token, expectedExpiresOn: expectedJoinEnd })
  );
  assert.strictEqual(renewed.renewed, true);
  assert.strictEqual(renewed.oldExpiresOn, expectedJoinEnd);
  assert.strictEqual(renewed.serviceStartedOn, expectedJoinStart, "续费后开始日期不变");
  assert.strictEqual(renewed.serviceExpiresOn, oneYearAfterKey(expectedJoinEnd), "续费后在原到期日上加一年");
  assert.strictEqual(renewed.price, currentCoursePrice(), "续费按当前网课最新价");
  const renewAfter = expectOk(await call("tradeAccountGet", { token: joinLogin.token })).account;
  assert.strictEqual(renewAfter.serviceExpiresOn, oneYearAfterKey(expectedJoinEnd));
  assert.strictEqual(
    expectOk(await call("tradeAdminMembers", { token: ownerToken })).members
      .find((m) => m.uid === joined.member.uid).serviceExpiresOn,
    oneYearAfterKey(expectedJoinEnd),
    "成员管理里的服务期限同步延长"
  );
  const renewalRows = [...db.collection("serviceRenewals").rows.values()];
  assert.strictEqual(renewalRows.length, 1, "续费留一条记录");
  assert.strictEqual(renewalRows[0].uid, joined.member.uid);
  assert.strictEqual(renewalRows[0].price, renewed.price);
  assert.strictEqual(renewalRows[0].oldExpiresOn, expectedJoinEnd);
  assert.strictEqual(renewalRows[0].serviceExpiresOn, renewed.serviceExpiresOn);

  // 旧的 expectedExpiresOn 不能再次顺延（防重复点击 / 并发重复续费）。
  expectFail(
    await call("tradeServiceRenew", { token: joinLogin.token, expectedExpiresOn: expectedJoinEnd }),
    "service_changed"
  );
  assert.strictEqual(
    expectOk(await call("tradeAccountGet", { token: joinLogin.token })).account.serviceExpiresOn,
    renewed.serviceExpiresOn
  );
  expectFail(await call("tradeServiceRenew", {}), "unauthorized");

  // 已过期学员续费：从今天起重新给一年（不是从过期日接）。
  expectOk(
    await call("tradeAdminMemberUpdate", {
      token: ownerToken, uid: joined.member.uid,
      serviceStartedOn: "2020-01-01", serviceExpiresOn: "2020-12-31",
    })
  );
  const renewedExpired = expectOk(
    await call("tradeServiceRenew", { token: joinLogin.token, expectedExpiresOn: "2020-12-31" })
  );
  assert.strictEqual(renewedExpired.serviceStartedOn, expectedJoinStart);
  assert.strictEqual(renewedExpired.serviceExpiresOn, expectedJoinEnd);
  assert.strictEqual(renewedExpired.oldExpiresOn, "2020-12-31");

  // 补到价格基准后的下一位（至少累计 68 人），续费展示 / 记录的是新的最新价。
  const paidNow = [...db.collection("courseSignups").rows.values()]
    .filter((r) => r.status === "paid" || r.status === "confirmed").length;
  const countNow = COURSE_STARTING_PAID + paidNow;
  const targetCount = Math.max(
    courseNextThreshold(countNow),
    COURSE_PRICE_BASE_COUNT + 1
  );
  for (let i = countNow; i < targetCount; i += 1) {
    await db.collection("courseSignups").add({
      name: "续费涨价档" + i, phone: "1340000" + String(1000 + i),
      price: 500, status: "paid", createdAt: Date.now(),
    });
  }
  const latestPrice = currentCoursePrice();
  assert.notStrictEqual(latestPrice, renewedExpired.price, "新增 1 人后价格已经变化");
  const renewedLatest = expectOk(
    await call("tradeServiceRenew", { token: joinLogin.token, expectedExpiresOn: expectedJoinEnd })
  );
  assert.strictEqual(renewedLatest.price, latestPrice, "续费按当前最新价格记录");
  assert.strictEqual(renewedLatest.serviceExpiresOn, oneYearAfterKey(expectedJoinEnd));

  // 年费续费提醒的「标记已读」：按到期日记，续费换到期日后自动清空。
  const latestExpiry = renewedLatest.serviceExpiresOn;
  assert.strictEqual(
    expectOk(await call("tradeAccountGet", { token: joinLogin.token })).account.serviceReminderReadOn,
    "",
    "未标记已读时为空"
  );
  expectFail(
    await call("tradeServiceReminderRead", { token: joinLogin.token, expiresOn: "1999-01-01" }),
    "service_changed"
  );
  expectOk(await call("tradeServiceReminderRead", { token: joinLogin.token, expiresOn: latestExpiry }));
  assert.strictEqual(
    expectOk(await call("tradeAccountGet", { token: joinLogin.token })).account.serviceReminderReadOn,
    latestExpiry
  );
  const renewedAfterRead = expectOk(
    await call("tradeServiceRenew", { token: joinLogin.token, expectedExpiresOn: latestExpiry })
  );
  assert.strictEqual(
    expectOk(await call("tradeAccountGet", { token: joinLogin.token })).account.serviceReminderReadOn,
    "",
    "续费换到期日后，提醒已读记录清空"
  );
  assert.strictEqual(renewedAfterRead.serviceExpiresOn, oneYearAfterKey(latestExpiry));

  console.log("✓ 个人账户接口自检通过：添加 / 登录 / 改密 / 手机号重设 / 管理 / 停用 / 交易复盘云端保存 / 年费续费");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
