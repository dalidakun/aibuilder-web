/**
 * 网课报名上课场次自检（不连 CloudBase）：node tools/course_api_test.js
 *
 * 1) course-config.js 的纯函数：三场时间、北京时间换日期、下一个周一、20 人开课统计。
 * 2) 用内存假数据库 + 假 CloudBase SDK 直接跑 index.js 的 courseInfo / courseSignup：
 *    场次必选且要合法 → 报名保存 session → 已付费人数按场次统计 → 满 20 人后
 *    在报满日之后的下一个星期一开课（不是当天，也不是同周的周一）。
 */
"use strict";

const assert = require("assert");
const Module = require("module");
const {
  COURSE_STARTING_PAID,
  COURSE_SESSIONS,
  COURSE_SESSION_THRESHOLD,
  courseDateKey,
  courseNextMondayKey,
  courseIsPaidStatus,
  courseIsPendingStatus,
  courseSessionByKey,
  courseSessionStats,
  coursePriceForCount,
  courseNextThreshold,
  COURSE_BASE_PRICE,
  COURSE_FIRST_THRESHOLD,
  COURSE_STEP_PEOPLE,
  COURSE_STEP_RATE,
} = require("../cloudfunctions/api/course-config.js");

const clone = (x) => JSON.parse(JSON.stringify(x));

// ───────────────────────── 内存假数据库 ─────────────────────────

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
    this.offset = 0;
    this.sorts = [];
  }
  limit(n) {
    this.max = n;
    return this;
  }
  skip(n) {
    this.offset = Number(n) || 0;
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
    if (this.offset) rows = rows.slice(this.offset);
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
  constructor(name) {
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
  skip(n) {
    return new Query(this, {}).skip(n);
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
  }
  collection(name) {
    if (!this.cols.has(name)) this.cols.set(name, new Collection(name));
    return this.cols.get(name);
  }
  async createCollection(name) {
    this.collection(name);
  }
  get command() {
    return { eq: (v) => v, in: (arr) => ({ $in: arr }) };
  }
}

// ───────────────────────── index.js 的假 CloudBase SDK ─────────────────────────

let activeDb = null;
const fakeCloudbase = {
  init() {
    return {
      database() {
        return activeDb;
      },
      parseContext() {
        return {};
      },
    };
  },
  parseContext() {
    return {};
  },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@cloudbase/node-sdk") return fakeCloudbase;
  return originalLoad.call(this, request, parent, isMain);
};
let api;
try {
  api = require("../cloudfunctions/api/index.js");
} finally {
  Module._load = originalLoad;
}

async function callMain(event) {
  const oldLog = console.log;
  console.log = function () {};
  try {
    return await api.main(event, { environment: "{}" });
  } finally {
    console.log = oldLog;
  }
}

// ───────────────────────── 纯函数测试 ─────────────────────────

function testConfig() {
  assert.strictEqual(COURSE_SESSION_THRESHOLD, 20, "每个场次的门槛是 20 人");
  assert.strictEqual(COURSE_SESSIONS.length, 3, "每天三场");
  assert.deepStrictEqual(
    COURSE_SESSIONS.map((s) => [s.key, s.label, s.startTime, s.endTime]),
    [
      ["morning", "早上场次", "09:00", "10:00"],
      ["afternoon", "下午场次", "15:00", "16:00"],
      ["evening", "晚上场次", "19:00", "20:00"],
    ],
    "早上 9 点、下午 15 点、晚上 19 点，每天 1-2 小时、连续 5 天"
  );
  assert.strictEqual(courseSessionByKey("morning").label, "早上场次");
  assert.strictEqual(courseSessionByKey("noon"), null, "未知场次不算合法");

  // 北京时间换算（云函数运行时可能是 UTC）。
  const mondayEarlyCst = Date.UTC(2026, 11, 27, 16, 30); // 2026-12-28（周一）00:30 北京时间
  assert.strictEqual(courseDateKey(mondayEarlyCst), "2026-12-28", "UTC 还是周日，北京已是周一");
  assert.strictEqual(
    courseNextMondayKey(mondayEarlyCst),
    "2027-01-04",
    "周一当天报满，开课日取之后的周一（7 天后），不是当天"
  );

  // 本周四（2026-12-24）报满 → 下周一（2026-12-28）。
  const thursday = Date.UTC(2026, 11, 24, 2, 0); // 2026-12-24 10:00 北京时间
  assert.strictEqual(courseDateKey(thursday), "2026-12-24");
  assert.strictEqual(courseNextMondayKey(thursday), "2026-12-28", "周四报满 → 下周一");
  // 周日 23:30 北京时间报满 → 第二天周一。
  const sundayLate = Date.UTC(2026, 11, 27, 15, 30); // 2026-12-27 23:30 北京时间
  assert.strictEqual(courseNextMondayKey(sundayLate), "2026-12-28", "周日报满 → 第二天周一");
  // 周五 00:30 北京时间（UTC 仍是周四）→ 下周一。
  const fridayEarly = Date.UTC(2026, 11, 24, 16, 30); // 2026-12-25 00:30 北京时间
  assert.strictEqual(courseDateKey(fridayEarly), "2026-12-25");
  assert.strictEqual(courseNextMondayKey(fridayEarly), "2026-12-28", "周五报满 → 下周一");

  const empty = courseSessionStats([], thursday);
  assert.strictEqual(empty.length, 3);
  for (const s of empty) {
    assert.strictEqual(s.paidCount, 0);
    assert.strictEqual(s.remaining, 20);
    assert.strictEqual(s.filled, false);
    assert.strictEqual(s.startDate, "");
    assert.strictEqual(s.started, false);
  }

  const paidAt = Date.UTC(2026, 11, 24, 2, 0, 0);
  function row(i, extra) {
    return {
      _id: "r" + i,
      name: "学员" + i,
      status: "paid",
      session: "morning",
      paidAt: paidAt + i * 60000,
      ...extra,
    };
  }

  // 19 个已付费：差 1 人，没有开课日期。
  const nineteen = [];
  for (let i = 0; i < 19; i += 1) nineteen.push(row(i));
  let stats = courseSessionStats(nineteen, paidAt + 86400000);
  assert.strictEqual(stats[0].paidCount, 19);
  assert.strictEqual(stats[0].remaining, 1);
  assert.strictEqual(stats[0].filled, false);
  assert.strictEqual(stats[0].startDate, "");
  assert.strictEqual(stats[1].paidCount, 0, "别的场次不受影响");

  // 未付费 / 未知场次的记录不计入。
  const noise = [
    ...nineteen,
    row(90, { status: "pending" }),
    row(91, { status: "cancelled" }),
    row(92, { session: "noon" }),
    row(93, { session: "" }),
  ];
  stats = courseSessionStats(noise, paidAt + 86400000);
  assert.strictEqual(stats[0].paidCount, 19, "只统计 status=paid 且场次有效的报名");
  assert.strictEqual(stats[0].filled, false);

  // 第 20 个已付费（周四）→ 下周一开课。数组故意乱序，按付费时间找第 20 人。
  const twenty = [row(19), ...nineteen].reverse();
  stats = courseSessionStats(twenty, paidAt + 86400000);
  assert.strictEqual(stats[0].paidCount, 20);
  assert.strictEqual(stats[0].remaining, 0);
  assert.strictEqual(stats[0].filled, true);
  assert.strictEqual(stats[0].startDate, "2026-12-28", "第 20 个已付费是周四 → 下周一开课");
  assert.strictEqual(stats[0].started, false, "还没到周一，是待开课");

  // 到周一（北京时间）就算已开课。
  const mondayMorning = Date.UTC(2026, 11, 27, 16, 0, 1); // 2026-12-28 00:00:01 北京时间
  stats = courseSessionStats(twenty, mondayMorning);
  assert.strictEqual(stats[0].startDate, "2026-12-28");
  assert.strictEqual(stats[0].started, true, "到开课日当天算已开课");

  // 第 21 个已付费不会把开课日期往后推；多出来的仍计入该场次。
  const twentyOne = [...twenty, row(20, { paidAt: paidAt + 20 * 86400000 })];
  stats = courseSessionStats(twentyOne, mondayMorning);
  assert.strictEqual(stats[0].paidCount, 21);
  assert.strictEqual(stats[0].filled, true);
  assert.strictEqual(stats[0].startDate, "2026-12-28", "开课日期看第 20 个已付费的时间");
  assert.strictEqual(stats[0].remaining, 0);

  // 下午、晚上场次各自计算。
  const mixed = [];
  for (let i = 0; i < 20; i += 1) mixed.push(row(i));
  mixed.push(row(100, { session: "afternoon", paidAt: Date.UTC(2026, 11, 25, 7, 0, 0) }));
  stats = courseSessionStats(mixed, mondayMorning);
  assert.strictEqual(stats[0].paidCount, 20);
  assert.strictEqual(stats[1].paidCount, 1);
  assert.strictEqual(stats[1].filled, false);
  assert.strictEqual(stats[2].paidCount, 0);
  assert.deepStrictEqual(
    stats.map((s) => s.startTime),
    ["09:00", "15:00", "19:00"]
  );

  // 旧数据没有 paidAt 时退回 updatedAt / createdAt。
  const legacy = [];
  for (let i = 0; i < 19; i += 1) legacy.push({ ...row(i), paidAt: 0, updatedAt: 0 });
  legacy.push({ ...row(19), paidAt: 0, updatedAt: 0, createdAt: Date.UTC(2026, 11, 24, 2, 0, 0) });
  stats = courseSessionStats(legacy, mondayMorning);
  assert.strictEqual(stats[0].startDate, "2026-12-28", "旧数据没有 paidAt 时用 createdAt 兜底");

  // 旧状态 confirmed 在后台同样显示为「已付费」，场次进度也照常计入。
  stats = courseSessionStats(
    [row(0), { ...row(1), status: "confirmed" }, { ...row(2), status: "pending" }],
    mondayMorning
  );
  assert.strictEqual(stats[0].paidCount, 2, "paid 和旧状态 confirmed 都算已付费");
  assert.strictEqual(courseIsPaidStatus("paid"), true);
  assert.strictEqual(courseIsPaidStatus("confirmed"), true);
  assert.strictEqual(courseIsPaidStatus("pending"), false);
  assert.strictEqual(courseIsPaidStatus("cancelled"), false);
  // 新报名提醒的「待处理」口径：没标 paid / confirmed / cancelled 的都算。
  assert.strictEqual(courseIsPendingStatus("pending"), true);
  assert.strictEqual(courseIsPendingStatus("contacted"), true);
  assert.strictEqual(courseIsPendingStatus(""), true);
  assert.strictEqual(courseIsPendingStatus("paid"), false);
  assert.strictEqual(courseIsPendingStatus("confirmed"), false);
  assert.strictEqual(courseIsPendingStatus("cancelled"), false);

  // 价格：满 50 人起，每增加 1 个已付费报名，新报名价格在上一档基础上上涨 1%，
  // 四舍五入到元。
  assert.strictEqual(COURSE_BASE_PRICE, 500);
  assert.strictEqual(COURSE_FIRST_THRESHOLD, 50);
  assert.strictEqual(COURSE_STEP_PEOPLE, 1, "每增加 1 人涨一档");
  assert.strictEqual(COURSE_STEP_RATE, 1.01, "每档上涨 1%");
  assert.strictEqual(coursePriceForCount(0), 500);
  assert.strictEqual(coursePriceForCount(49), 500, "未满 50 人仍是起始价");
  assert.strictEqual(coursePriceForCount(50), 505, "第 50 人起 500 × 1.01 = 505");
  assert.strictEqual(coursePriceForCount(51), 510, "51 人：510.05 四舍五入 = 510");
  assert.strictEqual(coursePriceForCount(52), 515);
  assert.strictEqual(coursePriceForCount(53), 520);
  assert.strictEqual(coursePriceForCount(59), 552);
  assert.strictEqual(coursePriceForCount(60), 558);
  assert.strictEqual(coursePriceForCount(61), 563);
  assert.strictEqual(coursePriceForCount(62), 569);
  for (let n = 50; n <= 120; n += 1) {
    assert.strictEqual(
      coursePriceForCount(n),
      Math.round(500 * Math.pow(1.01, n - 49)),
      "从 50 人起每多 1 人，价格在上一档基础上多乘 1 次 1.01，最后四舍五入到元"
    );
    assert.strictEqual(Number.isInteger(coursePriceForCount(n)), true, "价格四舍五入到元");
  }
  assert.strictEqual(courseNextThreshold(37), 50, "未满 50 人时，下一档门槛是 50 人");
  assert.strictEqual(courseNextThreshold(49), 50);
  assert.strictEqual(courseNextThreshold(50), 51, "满 50 人后下一档门槛就是当前人数 + 1");
  assert.strictEqual(courseNextThreshold(52), 53);
  assert.strictEqual(coursePriceForCount(courseNextThreshold(52)), 520);
}

// ───────────────────────── courseInfo / courseSignup 测试 ─────────────────────────

function signupBody(i, session) {
  const n = String(i).padStart(4, "0");
  return {
    action: "courseSignup",
    session,
    name: "测试学员" + i,
    phone: "1380000" + n,
    referrerName: "王老师",
    referrerPhone: "13900000000",
  };
}

async function testCourseApi() {
  const db = new MockDB();
  activeDb = db;

  // 空库：三场都是 0 人。
  let res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.registrationOpen, true, "报名开关没设置时默认开启");
  assert.strictEqual(res.sessionThreshold, 20);
  assert.strictEqual(res.price, 500, "空库：累计 37 人，未满 50 人，起始价 500");
  assert.strictEqual(res.nextThreshold, 50, "下一档门槛：到 50 人");
  assert.strictEqual(res.nextPrice, 505, "下一档价格：到 50 人时 505");
  assert.strictEqual(res.stepPeople, 1, "价格每 1 人一档");
  assert.strictEqual(res.increasePct, 1, "每档上涨 1%");
  assert.strictEqual(res.sessions.length, 3);
  assert.deepStrictEqual(
    res.sessions.map((s) => [s.key, s.label, s.startTime, s.endTime, s.paidCount, s.filled, s.startDate]),
    [
      ["morning", "早上场次", "09:00", "10:00", 0, false, ""],
      ["afternoon", "下午场次", "15:00", "16:00", 0, false, ""],
      ["evening", "晚上场次", "19:00", "20:00", 0, false, ""],
    ]
  );

  // 场次必选、必须是三种之一。
  res = await callMain({ ...signupBody(1, ""), session: "" });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "empty_session", "不选场次不能报名");
  res = await callMain(signupBody(1, "noon"));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "invalid_session", "未知场次不能报名");
  assert.strictEqual(db.collection("courseSignups").rows.size, 0, "校验失败不落库");

  // 报名成功：保存所选场次，默认「待处理」，不计入场次已付费人数。
  res = await callMain(signupBody(1, "morning"));
  assert.strictEqual(res.ok, true);
  assert.ok(Array.isArray(res.sessions) && res.sessions.length === 3, "报名响应带回各场次最新进度");
  assert.strictEqual(res.sessions[0].paidCount, 0, "待处理报名不计入已付费人数");
  const rows = db.collection("courseSignups").rows;
  const first = [...rows.values()].find((r) => r.phone === "13800000001");
  assert.ok(first, "报名已保存");
  assert.strictEqual(first.session, "morning", "报名记录保存所选场次");
  assert.strictEqual(first.status, "pending");
  assert.strictEqual(first.price, 500, "提交报名时按当时报价锁定价格（500）");

  // 同一个手机号（即使换个场次）不能重复报名。
  res = await callMain(signupBody(1, "afternoon"));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "already_signed");

  // 再报 19 个早场、3 个下午场、1 个晚场（都还是待处理）。
  for (let i = 2; i <= 20; i += 1) {
    res = await callMain(signupBody(i, "morning"));
    assert.strictEqual(res.ok, true, "早场第 " + i + " 个报名应成功");
  }
  for (let i = 21; i <= 23; i += 1) {
    res = await callMain(signupBody(i, "afternoon"));
    assert.strictEqual(res.ok, true);
  }
  res = await callMain(signupBody(24, "evening"));
  assert.strictEqual(res.ok, true);

  const signups = () => [...db.collection("courseSignups").rows.values()];
  const byPhone = (phone) => signups().find((r) => r.phone === phone);
  const markPaid = async (phone, paidAt) => {
    const row = byPhone(phone);
    await db.collection("courseSignups").doc(row._id).update({ status: "paid", paidAt });
  };
  // 当前报名人数必须始终等于三个场次已付费人数之和。
  const assertCurrentCount = (r) => {
    const total = r.sessions.reduce((sum, s) => sum + (Number(s.paidCount) || 0), 0);
    assert.strictEqual(r.paidCount, total, "当前报名人数 = 三个场次已付费人数合计");
    return total;
  };

  // 早场先付 19 人：未满，没有开课日期。
  const base = Date.now() - 3 * 3600 * 1000;
  for (let i = 1; i <= 19; i += 1) {
    await markPaid("1380000" + String(i).padStart(4, "0"), base + i * 60000);
  }
  res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.sessions[0].paidCount, 19);
  assert.strictEqual(res.sessions[0].remaining, 1);
  assert.strictEqual(res.sessions[0].filled, false);
  assert.strictEqual(res.sessions[0].startDate, "");
  assert.strictEqual(res.paidCount, 19, "全局已付费人数照常统计");
  assertCurrentCount(res);
  assert.strictEqual(
    res.cumulative,
    COURSE_STARTING_PAID + 19,
    "累计报名人数 = 历史 37 人 + 全部已付费 19 人"
  );

  // 下午场 3 人已付费：各自独立，早场还是 19 人。
  for (let i = 21; i <= 23; i += 1) {
    await markPaid("1380000" + String(i).padStart(4, "0"), base + i * 60000);
  }
  res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.sessions[0].paidCount, 19);
  assert.strictEqual(res.sessions[1].paidCount, 3);
  assert.strictEqual(res.sessions[1].filled, false);
  assert.strictEqual(res.sessions[1].startDate, "");
  assert.strictEqual(res.sessions[2].paidCount, 0, "晚场还没人付费");
  assert.strictEqual(res.paidCount, 22, "全局已付费人数合并所有场次");
  assertCurrentCount(res);
  assert.strictEqual(
    res.cumulative,
    COURSE_STARTING_PAID + 22,
    "累计报名人数不分场次：早场 19 + 下午场 3 都要计入"
  );
  assert.strictEqual(
    res.price,
    coursePriceForCount(59),
    "累计 59 人：满 50 人后每人 +1% 且四舍五入到元 → 552"
  );
  assert.strictEqual(res.price, 552);
  assert.strictEqual(res.nextThreshold, 60, "再增加 1 人到 60 人");
  assert.strictEqual(res.nextPrice, 558, "下一档价格：到 60 人时 558");

  // 早场第 20 人付费（报满）：之后的下一个周一开课。
  const t20 = base + 20 * 60000;
  await markPaid("13800000020", t20);
  res = await callMain({ action: "courseInfo" });
  const morning = res.sessions[0];
  const expectedStart = courseNextMondayKey(t20);
  assert.strictEqual(morning.paidCount, 20);
  assert.strictEqual(morning.remaining, 0);
  assert.strictEqual(morning.filled, true);
  assert.strictEqual(morning.startDate, expectedStart, "满 20 人后在报满日之后的下一个星期一开课");
  assert.strictEqual(morning.started, expectedStart <= courseDateKey(Date.now()));
  assert.strictEqual(res.sessions[1].paidCount, 3, "下午场不受早场报满影响");
  assert.strictEqual(res.paidCount, 23);
  assertCurrentCount(res);
  assert.strictEqual(
    res.cumulative,
    COURSE_STARTING_PAID + 23,
    "累计报名人数继续把三个场次的已付费报名合并计算"
  );

  // 第 21 个早场报名：报名时已经选了早场；变成已付费后仍算早场，开课日期不变。
  res = await callMain(signupBody(25, "morning"));
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.sessions[0].paidCount, 20, "新的待处理报名还不计入已付费");
  assert.strictEqual(res.cumulative, 60);
  assert.strictEqual(res.price, 558, "累计 60 人：当前报价 558");
  assert.strictEqual(
    byPhone("13800000025").price,
    558,
    "新报名按提交当时（60 人）的价格锁价，待处理期间不随涨价变化"
  );
  const t21 = t20 + 86400000;
  await markPaid("13800000025", t21);
  res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.sessions[0].paidCount, 21);
  assert.strictEqual(res.sessions[0].startDate, expectedStart, "第 21 人不会改变已确定的开课日期");
  assert.strictEqual(res.paidCount, 24);
  assertCurrentCount(res);
  assert.strictEqual(res.cumulative, COURSE_STARTING_PAID + 24, "第 21 个早场已付费同样计入累计");
  assert.strictEqual(res.price, 563, "累计 61 人：当前报价 563");
  assert.strictEqual(res.nextThreshold, 62);
  assert.strictEqual(res.nextPrice, 569, "下一档价格：到 62 人时 569");

  // 累计人数不分场次：管理员清空 / 改场次不影响累计人数；
  // 但当前报名人数只看三个场次的已付费合计，没有场次的已付费报名不计入。
  const afternoonRow = byPhone("13800000021");
  await db.collection("courseSignups").doc(afternoonRow._id).update({ session: "" });
  res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.paidCount, 23, "当前报名人数不含没有场次的已付费报名");
  assert.strictEqual(assertCurrentCount(res), 23, "清空场次后当前报名人数随场次合计减少");
  assert.strictEqual(res.cumulative, COURSE_STARTING_PAID + 24, "没有场次也照样计入累计报名人数");
  assert.strictEqual(res.sessions[1].paidCount, 2, "未选场次只影响该场次的进度");
  await db.collection("courseSignups").doc(afternoonRow._id).update({ session: "afternoon" });

  // 旧数据里的 confirmed 状态在后台也显示为「已付费」，同样计入累计与场次进度。
  const morningRow = byPhone("13800000025");
  await db.collection("courseSignups").doc(morningRow._id).update({ status: "confirmed" });
  res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.paidCount, 24, "confirmed 视同已付费计入全局");
  assertCurrentCount(res);
  assert.strictEqual(res.cumulative, COURSE_STARTING_PAID + 24, "confirmed 视同已付费计入累计");
  assert.strictEqual(res.sessions[0].paidCount, 21, "confirmed 视同已付费计入场次进度");
  await db.collection("courseSignups").doc(morningRow._id).update({ status: "paid" });

  // 管理员关闭报名后，不能再报名（已有功能回归）。
  await db.collection("courseRegistration").doc("global").set({ open: false, updatedAt: Date.now() });
  res = await callMain({ action: "courseInfo" });
  assert.strictEqual(res.registrationOpen, false);
  res = await callMain(signupBody(26, "evening"));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, "not_open");
  await db.collection("courseRegistration").doc("global").set({ open: true, updatedAt: Date.now() });
  res = await callMain(signupBody(26, "evening"));
  assert.strictEqual(res.ok, true, "重新开启后可以继续报名");
  assert.strictEqual(
    byPhone("13800000026").price,
    563,
    "报名提交时落库的价格跟随当前累计人数的报价（累计 61 人 → 563）"
  );
}

async function main() {
  testConfig();
  console.log("  ✓ 场次配置 / 北京时间换日期 / 下一个周一 / 20 人开课统计");
  await testCourseApi();
  console.log("  ✓ courseInfo / courseSignup：场次校验、保存、各场次进度与开课日期");
  console.log("课程场次自检通过。");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
