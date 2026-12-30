/**
 * 学习提问云函数自检（内存假数据库）：node tools/qa_api_test.js
 * 覆盖：公开可读 / 未登录不可写 / 非学员不可写 / 学员提问 / 他人回复 / 管理员回复带教练标记 /
 *       图片与字数校验 / 回复计数 / 列表不返回图片。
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
  constructor(coll, filter) { this.coll = coll; this.filter = filter || {}; this.max = 0; this.sorts = []; }
  limit(n) { this.max = n; return this; }
  skip(n) { this.skipN = n; return this; }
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

const IMG = "data:image/jpeg;base64," + "A".repeat(600);

async function main() {
  // 账号：管理员 randeng、学员张三（member）、学员李四（member）、老账号（非学员）
  const users = db.collection("userAccounts");
  await users.add({ uid: "u_admin", username: "randeng", usernameKey: "randeng", member: false });
  await users.add({ uid: "u_zhang", username: "张三", usernameKey: "张三", member: true });
  await users.add({ uid: "u_li", username: "李四", usernameKey: "李四", member: true });
  await users.add({ uid: "u_legacy", username: "老用户", usernameKey: "老用户" });
  await db.collection("admins").add({ uid: "u_admin" });
  const sessions = db.collection("tradeSessions");
  await sessions.add({ _id: "tok_admin_1234567890abcdef", uid: "u_admin", expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_zhang_1234567890abcdef", uid: "u_zhang", expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_li_1234567890abcdef", uid: "u_li", expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_legacy_1234567890abcde", uid: "u_legacy", expiresAt: Date.now() + 3600000 });
  await sessions.add({ _id: "tok_expired_1234567890abcde", uid: "u_zhang", expiresAt: Date.now() - 1000 });
  const AVATAR = "data:image/jpeg;base64," + "C".repeat(100);
  await db.collection("tradeProfiles").add({ _id: "u_zhang", avatar: AVATAR, updatedAt: Date.now() });
  const admin = "tok_admin_1234567890abcdef";
  const zhang = "tok_zhang_1234567890abcdef";
  const li = "tok_li_1234567890abcdef";
  const legacy = "tok_legacy_1234567890abcde";

  // 公开列表初始为空
  expectOk(await call("qaList", {}));
  assert.strictEqual((expectOk(await call("qaList", {}))).total, 0);

  // 未登录 / 过期 token 不能提问
  expectErr(await call("qaAsk", { content: "没登录" }), "unauthorized");
  expectErr(await call("qaAsk", { token: "tok_expired_1234567890abcde", content: "过期" }), "unauthorized");

  // 非学员的老账号不能提问，但能看列表
  expectErr(await call("qaAsk", { token: legacy, content: "我不是学员" }), "not_member");
  expectOk(await call("qaList", {}));

  // 学员提问（带图片）
  const asked = expectOk(await call("qaAsk", {
    token: zhang, content: "  第一课里说的背驰，和 MACD 面积有什么关系？\n第二行  ", images: [IMG],
  }));
  assert.ok(asked.id);
  const qid = asked.id;

  // 公开列表：有摘要；新版把图文 blocks 按顺序返回，列表可直接按图文混排预览
  const list = expectOk(await call("qaList", {}));
  assert.strictEqual(list.total, 1);
  assert.strictEqual(list.items[0].authorName, "张三");
  assert.strictEqual(list.items[0].imageCount, 1);
  assert.strictEqual(list.items[0].replyCount, 0);
  assert.strictEqual(list.items[0].coachReplied, false);
  assert.ok(list.items[0].excerpt.indexOf("背驰") >= 0);
  assert.strictEqual(list.items[0].blocks[0].type, "text");
  assert.strictEqual(list.items[0].blocks[1].type, "image");
  assert.strictEqual(list.items[0].blocks[1].src, IMG);

  // 公开详情：有图片原文、还没有回复
  let detail = expectOk(await call("qaGet", { id: qid }));
  assert.strictEqual(detail.question.authorName, "张三");
  assert.strictEqual(detail.question.authorRole, "student");
  assert.strictEqual(detail.question.authorAvatar, AVATAR);
  assert.strictEqual(detail.question.content.indexOf("\r"), -1);
  assert.strictEqual(detail.question.images.length, 1);
  assert.strictEqual(detail.replies.length, 0);
  expectErr(await call("qaGet", { id: "not_exist" }), "question_not_found");

  // 未登录 / 非学员不能回复
  expectErr(await call("qaReply", { questionId: qid, content: "路人回复" }), "unauthorized");
  expectErr(await call("qaReply", { token: legacy, questionId: qid, content: "老用户回复" }), "not_member");
  expectErr(await call("qaReply", { token: zhang, questionId: "nope", content: "回复不存在的提问" }), "question_not_found");

  // 另一个学员回复（不带图片）
  const r1 = expectOk(await call("qaReply", { token: li, questionId: qid, content: "我也想知道，等教练回答。" }));
  assert.ok(r1.id);
  detail = expectOk(await call("qaGet", { id: qid }));
  assert.strictEqual(detail.replies.length, 1);
  assert.strictEqual(detail.replies[0].authorName, "李四");
  assert.strictEqual(detail.replies[0].byAdmin, false);
  assert.strictEqual(detail.question.replyCount, 1);
  assert.strictEqual(detail.question.coachReplied, false);

  // 管理员回复（带图片）→ byAdmin=true，列表里 coachReplied=true
  expectOk(await call("qaReply", { token: admin, questionId: qid, content: "看这两张图的面积对比。", images: [IMG, IMG] }));
  detail = expectOk(await call("qaGet", { id: qid }));
  assert.strictEqual(detail.replies.length, 2);
  assert.strictEqual(detail.replies[0].byAdmin, false);
  assert.strictEqual(detail.replies[1].byAdmin, true);
  assert.strictEqual(detail.replies[1].authorName, "randeng");
  assert.strictEqual(detail.replies[1].authorRole, "teacher"); // randeng 在社区显示为老师
  assert.strictEqual(detail.replies[1].images.length, 2);
  assert.strictEqual(detail.question.replyCount, 2);
  assert.strictEqual(detail.question.coachReplied, true);
  const list2 = expectOk(await call("qaList", {}));
  assert.strictEqual(list2.items[0].replyCount, 2);
  assert.strictEqual(list2.items[0].coachReplied, true);
  assert.ok(list2.items[0].lastReplyAt >= list2.items[0].createdAt);

  // 校验：空内容、超长、图片太多、坏图片
  expectErr(await call("qaAsk", { token: zhang, content: "   " }), "empty_content");
  expectErr(await call("qaAsk", { token: zhang, content: "x".repeat(2001) }), "too_long");
  expectErr(await call("qaAsk", { token: zhang, content: "图太多", images: [IMG, IMG, IMG, IMG] }), "too_many_images");
  expectErr(await call("qaAsk", { token: zhang, content: "坏图", images: ["data:text/html;base64,AAAA"] }), "bad_image");
  expectErr(await call("qaReply", { token: zhang, questionId: qid, content: "" }), "empty_content");
  expectErr(await call("qaReply", { token: zhang, questionId: qid, content: "x".repeat(2001) }), "too_long");
  expectErr(await call("qaAsk", { token: admin, content: "图片过大", images: ["data:image/jpeg;base64," + "A".repeat(300000)] }), "image_too_large");

  // 分页
  const p1 = expectOk(await call("qaList", { offset: 0, limit: 1 }));
  assert.strictEqual(p1.items.length, 1);
  assert.strictEqual(p1.total, 1);
  assert.strictEqual(p1.hasMore, false);
  // 管理员也可以提问（上面的管理员回复已经验证可回复）
  expectOk(await call("qaAsk", { token: admin, content: "教练也可以提问" }));
  assert.strictEqual((expectOk(await call("qaList", {}))).total, 2);

  // ---------------- 缠学社区：帖子 / 回复链 / 热榜 / 点赞 / 浏览 ----------------
  const postA = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "看好 $贵州茅台 的长期价值 #价值投资",
  }));
  await new Promise((resolve) => setTimeout(resolve, 5)); // 保证 postB 的 createdAt 更新
  const postB = expectOk(await call("qaAsk", {
    token: li, kind: "question", content: "请问 #缠论 里的背驰，$宁德时代 #新能源 怎么看？",
  }));
  assert.ok(postA.id && postB.id);
  assert.strictEqual(postA.kind, "post");

  // 回复链：postA ← 李四 rA ← 管理员 rB（回复 rA）；张三 rC 直接回复 postA
  const rA = expectOk(await call("qaReply", {
    token: li, questionId: postA.id, content: "我先回复：我也关注 #价值投资 里的 $贵州茅台。",
  }));
  const rB = expectOk(await call("qaReply", {
    token: admin, questionId: postA.id, parentId: rA.id, content: "教练回复：周线 $贵州茅台 先看趋势。",
  }));
  const rC = expectOk(await call("qaReply", {
    token: zhang, questionId: postA.id, content: "谢谢教练，我再看一下。",
  }));
  assert.strictEqual(rA.parentId, "");
  assert.strictEqual(rB.parentId, rA.id);
  let postDetail = expectOk(await call("qaGet", { id: postA.id }));
  assert.strictEqual(postDetail.question.kind, "post");
  assert.strictEqual(postDetail.replies.length, 3);
  assert.strictEqual(postDetail.replies.find((x) => x.id === rB.id).parentId, rA.id);
  assert.strictEqual(postDetail.question.replyCount, 3);
  assert.strictEqual(postDetail.question.coachReplied, true);
  // 回复消息：只发给被回复内容的作者（rA→张三；rB→李四；rC 自己回复自己不提醒）
  const liInbox = expectOk(await call("qaInbox", { token: li }));
  assert.strictEqual(liInbox.items.length, 1);
  assert.strictEqual(expectOk(await call("qaUnread", { token: li })).count, 1);
  const nB = liInbox.items[0];
  assert.strictEqual(nB.replyId, rB.id);
  assert.strictEqual(nB.questionId, postA.id);
  assert.strictEqual(nB.parentId, rA.id);
  assert.strictEqual(nB.actorName, "randeng");
  assert.strictEqual(nB.actorRole, "teacher");
  assert.strictEqual(nB.content, "教练回复：周线 $贵州茅台 先看趋势。");
  const zhangInbox = expectOk(await call("qaInbox", { token: zhang }));
  assert.strictEqual(expectOk(await call("qaUnread", { token: zhang })).count, zhangInbox.items.length);
  assert.ok(zhangInbox.items.some((x) => x.replyId === rA.id && x.actorName === "李四" && x.parentId === "" && x.actorRole === "student"));
  assert.ok(!zhangInbox.items.some((x) => x.replyId === rC.id)); // 自己回复自己不提醒
  expectErr(await call("qaInbox", {}), "unauthorized");
  expectErr(await call("qaInboxRead", { token: zhang, id: nB.id }), "not_found");
  expectOk(await call("qaInboxRead", { token: li, id: nB.id }));
  assert.strictEqual(expectOk(await call("qaInbox", { token: li })).items.length, 0);
  assert.strictEqual(expectOk(await call("qaUnread", { token: li })).count, 0);
  expectErr(await call("qaUnread", {}), "unauthorized");
  expectErr(await call("qaReply", {
    token: zhang, questionId: postA.id, parentId: "no_such_reply", content: "x",
  }), "reply_not_found");
  expectErr(await call("qaReply", {
    token: zhang, questionId: qid, parentId: rA.id, content: "x",
  }), "reply_not_found");

  // 点赞 / 取消点赞；未登录 / 非学员拒绝
  expectErr(await call("qaLike", { id: postA.id }), "unauthorized");
  expectErr(await call("qaLike", { token: legacy, id: postA.id }), "not_member");
  const lk1 = expectOk(await call("qaLike", { token: zhang, id: postA.id }));
  assert.strictEqual(lk1.liked, true);
  assert.strictEqual(lk1.likeCount, 1);
  const likedList = expectOk(await call("qaList", { token: zhang }));
  const likedItem = likedList.items.find((x) => x.id === postA.id);
  assert.strictEqual(likedItem.liked, true);
  assert.strictEqual(likedItem.likeCount, 1);
  const lk2 = expectOk(await call("qaLike", { token: zhang, id: postA.id }));
  assert.strictEqual(lk2.liked, false);
  assert.strictEqual(lk2.likeCount, 0);
  const lk3 = expectOk(await call("qaLike", { token: li, id: postA.id }));
  assert.strictEqual(lk3.likeCount, 1);

  // 浏览数只有 qaView 加；qaGet 不重复加
  const v1 = expectOk(await call("qaView", { id: postA.id }));
  assert.strictEqual(v1.viewCount, 1);
  postDetail = expectOk(await call("qaGet", { id: postA.id }));
  assert.strictEqual(postDetail.question.viewCount, 1);
  expectErr(await call("qaView", { id: "nope" }), "question_not_found");

  // 列表：kind / 回复链（列表回复不带图片 data URL）/ 最新、最热两种排序
  const latestFeed = expectOk(await call("qaList", {}));
  assert.strictEqual(latestFeed.sort, "latest");
  assert.strictEqual(latestFeed.items[0].id, postB.id); // 最新 = 主帖发布时间最新
  const allFeed = expectOk(await call("qaList", { sort: "all" }));
  assert.strictEqual(allFeed.sort, "all");
  assert.strictEqual(allFeed.total, latestFeed.total);
  const activity = (x) => Math.max(Number(x.createdAt) || 0, Number(x.lastReplyAt) || 0);
  assert.strictEqual(activity(allFeed.items[0]), Math.max(...allFeed.items.map(activity))); // 全部 = 最近有新回复 / 新发布的排前面
  for (let i = 1; i < allFeed.items.length; i += 1) {
    assert.ok(activity(allFeed.items[i - 1]) >= activity(allFeed.items[i]));
  }
  const feed = expectOk(await call("qaList", { sort: "hot" }));
  assert.strictEqual(feed.sort, "hot");
  const postItem = feed.items.find((x) => x.id === postA.id);
  assert.strictEqual(postItem.kind, "post");
  assert.strictEqual(postItem.replies.length, 3);
  assert.strictEqual(postItem.replies.find((x) => x.id === rB.id).byAdmin, true);
  assert.strictEqual(postItem.replies.find((x) => x.id === rB.id).parentId, rA.id);
  // 列表现在按图文 blocks 返回（旧提问 qid 的 blocks 为「正文 + 图片」）
  const qidFeed = feed.items.find((x) => x.id === qid);
  assert.deepStrictEqual(qidFeed.blocks.map((x) => x.type), ["text", "image"]);
  assert.ok(JSON.stringify(feed).includes("data:image"));
  assert.strictEqual(feed.items[0].id, postA.id);
  assert.strictEqual(feed.items[1].id, qid); // 最热 = 回复数 3 条 > 2 条 > 0 条
  assert.ok([...feed.items].slice(1).every((x, i, arr) => i === 0 || arr[i - 1].replyCount >= x.replyCount));
  assert.strictEqual(feed.items.find((x) => x.id === qid).kind, "question");
  assert.ok(feed.items.findIndex((x) => x.id === postB.id) >= 0);
  assert.strictEqual(postItem.liked, false); // 张三取消了，李四的赞不算张三的 liked

  // 标签筛选：$股票 / #话题（回复里的标签也算）
  const byTopic = expectOk(await call("qaList", { topic: "价值投资" }));
  assert.strictEqual(byTopic.total, 1);
  assert.strictEqual(byTopic.items[0].id, postA.id);
  const byStock = expectOk(await call("qaList", { stock: "贵州茅台" }));
  assert.strictEqual(byStock.total, 1);
  assert.strictEqual(byStock.items[0].id, postA.id);
  assert.strictEqual((expectOk(await call("qaList", { topic: "不存在的话题" }))).total, 0);

  // 热门榜：$股票 / #话题 按累计热度降序
  const hot = expectOk(await call("qaHot", {}));
  const hotMoutai = hot.stocks.find((x) => x.name === "贵州茅台");
  const hotValue = hot.topics.find((x) => x.name === "价值投资");
  assert.ok(hotMoutai && hotValue);
  assert.strictEqual(hot.stocks[0].name, "贵州茅台");
  assert.strictEqual(hot.topics[0].name, "价值投资");
  assert.ok(hotMoutai.score > hot.stocks.find((x) => x.name === "宁德时代").score);
  for (let i = 1; i < hot.stocks.length; i += 1) assert.ok(hot.stocks[i - 1].score >= hot.stocks[i].score);
  for (let i = 1; i < hot.topics.length; i += 1) assert.ok(hot.topics[i - 1].score >= hot.topics[i].score);
  // 纯数字话题不入热榜（和 App 一致）
  expectOk(await call("qaAsk", { token: zhang, content: "路过看看 #2026 和 #第三期" }));
  const hot2 = expectOk(await call("qaHot", {}));
  assert.ok(!hot2.topics.some((x) => x.name === "2026"));
  assert.ok(hot2.topics.some((x) => x.name === "第三期"));

  // 图文混排 blocks：text → image → text → image → text 按发布顺序原样保存 / 返回
  const mixed = expectOk(await call("qaAsk", {
    token: zhang,
    blocks: [
      { type: "text", text: "看图一" },
      { type: "image", src: IMG },
      { type: "text", text: "图片下面的文字 #价值投资 $贵州茅台" },
      { type: "image", src: IMG },
      { type: "text", text: "最后的文字" },
    ],
  }));
  let mixedDetail = expectOk(await call("qaGet", { id: mixed.id }));
  assert.deepStrictEqual(mixedDetail.question.blocks.map((x) => x.type), ["text", "image", "text", "image", "text"]);
  assert.strictEqual(mixedDetail.question.blocks[2].text, "图片下面的文字 #价值投资 $贵州茅台");
  assert.strictEqual(mixedDetail.question.images.length, 2);
  assert.strictEqual(mixedDetail.question.content, "看图一\n图片下面的文字 #价值投资 $贵州茅台\n最后的文字");
  const mixedList = expectOk(await call("qaList", {}));
  const mixedItem = mixedList.items.find((x) => x.id === mixed.id);
  assert.ok(mixedItem);
  assert.deepStrictEqual(mixedItem.blocks.map((x) => x.type), ["text", "image", "text", "image", "text"]);
  assert.strictEqual(mixedItem.blocks[1].src, IMG);
  // 回复也可以是图文混排
  const mixedReply = expectOk(await call("qaReply", {
    token: li, questionId: mixed.id,
    blocks: [
      { type: "text", text: "回复上图" },
      { type: "image", src: IMG },
      { type: "text", text: "图下继续" },
    ],
  }));
  mixedDetail = expectOk(await call("qaGet", { id: mixed.id }));
  const mixedReplyView = mixedDetail.replies.find((x) => x.id === mixedReply.id);
  assert.deepStrictEqual(mixedReplyView.blocks.map((x) => x.type), ["text", "image", "text"]);
  assert.strictEqual(mixedReplyView.content, "回复上图\n图下继续");
  expectErr(await call("qaAsk", { token: zhang, blocks: [{ type: "text", text: "x".repeat(2001) }] }), "too_long");
  expectErr(await call("qaAsk", { token: zhang, blocks: [
    { type: "text", text: "图多" }, { type: "image", src: IMG }, { type: "image", src: IMG },
    { type: "image", src: IMG }, { type: "image", src: IMG },
  ] }), "too_many_images");
  expectErr(await call("qaAsk", { token: zhang, blocks: [{ type: "video", src: "x" }] }), "bad_block");

  // ---------------- 点「查看原文」到原帖回复后，未读回复提醒自动消失 ----------------
  const noticePost = expectOk(await call("qaAsk", {
    token: zhang, kind: "post", content: "回复提醒自动已读测试帖",
  }));
  const peerReply = expectOk(await call("qaReply", {
    token: li, questionId: noticePost.id, content: "李四回复了测试帖",
  }));
  let noticeInbox = expectOk(await call("qaInbox", { token: zhang })).items;
  const noticeBefore = noticeInbox.find((x) => x.questionId === noticePost.id && x.replyId === peerReply.id);
  assert.ok(noticeBefore, "别人回复后，作者收到一条未读回复提醒");
  const unreadBefore = expectOk(await call("qaUnread", { token: zhang })).count;
  // 只点「查看原文」打开帖子（qaGet）但还没回复：提醒不能被清掉
  expectOk(await call("qaGet", { id: noticePost.id, token: zhang }));
  assert.ok(
    expectOk(await call("qaInbox", { token: zhang })).items.some((x) => x.id === noticeBefore.id),
    "只查看原文不回复，回复提醒仍然保留"
  );
  // 在原帖回复一条 → 本帖未读提醒自动标已读，未读数同步下降
  expectOk(await call("qaReply", {
    token: zhang, questionId: noticePost.id, parentId: peerReply.id, content: "张三在原帖回复了",
  }));
  noticeInbox = expectOk(await call("qaInbox", { token: zhang })).items;
  assert.ok(!noticeInbox.some((x) => x.id === noticeBefore.id), "在原帖回复后，回复提醒自动消失");
  assert.ok(!noticeInbox.some((x) => x.questionId === noticePost.id), "同一个帖子的未读提醒一起清掉");
  assert.strictEqual(expectOk(await call("qaUnread", { token: zhang })).count, unreadBefore - 1, "未读数同步减少");
  // 之后别人再回复，仍然会产生新的未读提醒
  const laterReply = expectOk(await call("qaReply", {
    token: li, questionId: noticePost.id, content: "李四后来又直接回复了主帖",
  }));
  noticeInbox = expectOk(await call("qaInbox", { token: zhang })).items;
  assert.ok(noticeInbox.some((x) => x.questionId === noticePost.id && x.replyId === laterReply.id), "之后的新回复照常提醒");
  assert.strictEqual(expectOk(await call("qaUnread", { token: zhang })).count, unreadBefore, "新回复让未读数重新加一");

console.log("✓ 缠学社区接口自检通过：公开读 / 帖子 / 全部与最新最热排序 / 回复链 / 管理员身份标签 / 热榜 / 标签筛选 / 点赞与浏览 / 图文混排 blocks / 图片与字数校验");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
