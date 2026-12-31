// 网课报名价格与上课场次配置：不再分期，报名随时开放。
// 累计已付费人数达到门槛后，每多 1 人，新报名价格在上一档基础上上涨 1%；
// 已提交报名的价格保持不变。
//
// 上课场次：每天三场（早上 / 下午 / 晚上），每天 1-2 小时、连续 5 天。
// 学员报名时选择一个场次；某个场次的已付费人数达到 20 人后，
// 在达到 20 人那一天的「之后一个星期一」开课（按北京时间算；周一当天报满则顺延到下周一）。
const COURSE_BASE_PRICE = 500;
const COURSE_FIRST_THRESHOLD = 40;
const COURSE_STEP_PEOPLE = 1;
const COURSE_STEP_RATE = 1.01;
const COURSE_OPEN_THRESHOLD = 20;
// 历史已付费学员继续计入累计人数（原第 1 期的 37 位）。
const COURSE_STARTING_PAID = 37;

const COURSE_SESSION_THRESHOLD = 20;
const COURSE_SESSIONS = [
  { key: "morning", label: "早上场次", startTime: "09:00", endTime: "10:00" },
  { key: "afternoon", label: "下午场次", startTime: "15:00", endTime: "16:00" },
  { key: "evening", label: "晚上场次", startTime: "19:00", endTime: "20:00" },
];
// 北京时间固定 UTC+8（无夏令时）。
const COURSE_TZ_OFFSET_MS = 8 * 60 * 60 * 1000;

function coursePriceForCount(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n < COURSE_FIRST_THRESHOLD) return COURSE_BASE_PRICE;
  const steps = 1 + Math.floor((n - COURSE_FIRST_THRESHOLD) / COURSE_STEP_PEOPLE);
  return Math.round(COURSE_BASE_PRICE * Math.pow(COURSE_STEP_RATE, steps) * 100) / 100;
}

function courseNextThreshold(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n < COURSE_FIRST_THRESHOLD) return COURSE_FIRST_THRESHOLD;
  return COURSE_FIRST_THRESHOLD +
    (Math.floor((n - COURSE_FIRST_THRESHOLD) / COURSE_STEP_PEOPLE) + 1) * COURSE_STEP_PEOPLE;
}

function coursePad2(n) {
  return (n < 10 ? "0" : "") + n;
}

/** 毫秒时间戳 → 北京时间的日期 YYYY-MM-DD。 */
function courseDateKey(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "";
  const d = new Date(n + COURSE_TZ_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return "";
  return (
    d.getUTCFullYear() +
    "-" +
    coursePad2(d.getUTCMonth() + 1) +
    "-" +
    coursePad2(d.getUTCDate())
  );
}

/**
 * 某天（北京时间）之后的下一个星期一，返回 YYYY-MM-DD。
 * 严格在当天之后：周一当天算出来的也是 7 天后的周一，周日算出来是第二天。
 */
function courseNextMondayKey(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "";
  const d = new Date(n + COURSE_TZ_OFFSET_MS);
  if (Number.isNaN(d.getTime())) return "";
  const days = (8 - d.getUTCDay()) % 7 || 7;
  const target = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + days)
  );
  return (
    target.getUTCFullYear() +
    "-" +
    coursePad2(target.getUTCMonth() + 1) +
    "-" +
    coursePad2(target.getUTCDate())
  );
}

/** 按 key 找场次定义（morning / afternoon / evening），找不到返回 null。 */
function courseSessionByKey(key) {
  const k = String(key || "");
  for (const s of COURSE_SESSIONS) {
    if (s.key === k) return s;
  }
  return null;
}

/** 是否已付费：当前状态写 paid，旧数据里的 confirmed 在后台同样显示为「已付费」。 */
function courseIsPaidStatus(status) {
  const s = String(status || "");
  return s === "paid" || s === "confirmed";
}

/** 是否待处理（新报名）：还没标成已付费 / 已取消的都算；旧数据的 contacted / 空状态也算。 */
function courseIsPendingStatus(status) {
  const s = String(status || "pending");
  return s !== "paid" && s !== "confirmed" && s !== "cancelled";
}

/** 报名记录变成「已付费」的时间：优先 paidAt，旧数据退回 updatedAt / createdAt。 */
function courseSessionPaidAt(row) {
  return (
    Number(row && (row.paidAt || row.updatedAt || row.createdAt)) || 0
  );
}

/**
 * 每个场次的已付费人数、还差多少人以及开课日期。
 * rows 可以传全部报名（只统计 status === "paid" 且选了场次的），也可以只传已付费的。
 *
 * 满 20 人的判定：按「变成已付费的时间」从早到晚排序，第 20 个人的付费时间
 * 就是报满的时间；开课日期取那天（北京时间）之后的下一个星期一。
 * 之后继续报名该场次的人，仍然计入这个已开课的场次（名额不是硬上限）。
 */
function courseSessionStats(rows, nowMs) {
  const nowValue = Number(nowMs) || Date.now();
  const todayKey = courseDateKey(nowValue);
  const paid = (Array.isArray(rows) ? rows : []).filter(
    (r) => r && courseIsPaidStatus(r.status) && courseSessionByKey(r.session)
  );
  return COURSE_SESSIONS.map((def) => {
    const list = paid.filter((r) => r.session === def.key);
    list.sort((a, b) => {
      const diff =
        courseSessionPaidAt(a) - courseSessionPaidAt(b) ||
        (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0);
      if (diff) return diff;
      const ai = String(a._id || "");
      const bi = String(b._id || "");
      return ai < bi ? -1 : ai > bi ? 1 : 0;
    });
    const paidCount = list.length;
    const filled = paidCount >= COURSE_SESSION_THRESHOLD;
    let startDate = "";
    if (filled) {
      const twentieth = list[COURSE_SESSION_THRESHOLD - 1];
      startDate = courseNextMondayKey(
        courseSessionPaidAt(twentieth) || nowValue
      );
    }
    return {
      key: def.key,
      label: def.label,
      startTime: def.startTime,
      endTime: def.endTime,
      threshold: COURSE_SESSION_THRESHOLD,
      paidCount,
      remaining: Math.max(0, COURSE_SESSION_THRESHOLD - paidCount),
      filled,
      startDate,
      started: filled && startDate !== "" && startDate <= todayKey,
    };
  });
}

module.exports = {
  COURSE_BASE_PRICE,
  COURSE_FIRST_THRESHOLD,
  COURSE_STEP_PEOPLE,
  COURSE_STEP_RATE,
  COURSE_OPEN_THRESHOLD,
  COURSE_STARTING_PAID,
  COURSE_SESSIONS,
  COURSE_SESSION_THRESHOLD,
  coursePriceForCount,
  courseNextThreshold,
  courseDateKey,
  courseNextMondayKey,
  courseSessionByKey,
  courseIsPaidStatus,
  courseIsPendingStatus,
  courseSessionStats,
};
