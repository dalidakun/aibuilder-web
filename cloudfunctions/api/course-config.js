// 网课报名价格与上课场次配置：不再分期，报名随时开放。
// 价格自 2027 年 1 月起改为逐人小幅上涨：以累计 67 人、当前价 720 元为基准，
// 每多 1 名已付费学员，新报名价格按上一价 × 1.01 后四舍五入到元；
// 累计人数不超过基准人数时维持 720 元；已提交报名的价格保持不变。
//
// 上课场次：每天三场（早上 / 下午 / 晚上），每天 1-2 小时、连续 5 天。
// 学员报名时选择一个场次；某个场次的已付费人数达到 20 人后，
// 在达到 20 人那一天的「之后一个星期一」开课（按北京时间算；周一当天报满则顺延到下周一）。
const COURSE_BASE_PRICE = 500; // 2026 年 12 月最初起始价（仅用于历史说明）
const COURSE_PRICE_BASE_COUNT = 67;
const COURSE_PRICE_BASE = 720;
const COURSE_FIRST_THRESHOLD = COURSE_PRICE_BASE_COUNT;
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
  const n = Math.max(0, Math.floor(Number(count) || 0));
  let price = COURSE_PRICE_BASE;
  for (
    let at = COURSE_PRICE_BASE_COUNT;
    at < n;
    at += COURSE_STEP_PEOPLE
  ) {
    price = Math.round(price * COURSE_STEP_RATE);
  }
  return price;
}

function courseNextThreshold(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  return n + COURSE_STEP_PEOPLE;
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

/** 北京时间某天某个时刻（HH:MM）对应的毫秒时间戳。 */
function courseBeijingDateTimeMs(dateKey, timeText) {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ""));
  const tm = /^(\d{2}):(\d{2})$/.exec(String(timeText || ""));
  if (!dm || !tm) return 0;
  const hour = Number(tm[1]);
  const minute = Number(tm[2]);
  if (hour > 23 || minute > 59) return 0;
  return Date.UTC(
    Number(dm[1]),
    Number(dm[2]) - 1,
    Number(dm[3]),
    hour - 8,
    minute
  );
}

/** 报满后的下一个周一、该场次开课时间对应的时间戳（即本期报名截止时间）。 */
function courseNextSessionStartMs(paidAtMs, sessionDef) {
  const dateKey = courseNextMondayKey(paidAtMs);
  return courseBeijingDateTimeMs(
    dateKey,
    sessionDef && sessionDef.startTime
  );
}

function courseEmptyCycle() {
  return {
    paidCount: 0,
    remaining: COURSE_SESSION_THRESHOLD,
    filled: false,
    startDate: "",
    startAt: 0,
    started: false,
  };
}

/**
 * 当前一期的状态：按「变成已付费的时间」从早到晚分组。
 * 每期第 20 人的付费时间决定本期开课时间（之后的下一个周一 + 场次开始时间）；
 * 满 20 人后到开课时间之前继续报名的人仍计入本期。到开课时间后本期截止，
 * 之后的已付费报名从 0 重新累计下一期（已截止的旧一期记录保留，但不计入当前人数）。
 */
function courseSessionCycle(list, def, nowValue) {
  let startIndex = 0;
  while (startIndex < list.length) {
    let endIndex = startIndex;
    let cutoffAt = 0;
    let cutoffDate = "";
    while (endIndex < list.length) {
      const paidAt = courseSessionPaidAt(list[endIndex]);
      if (cutoffAt && paidAt >= cutoffAt) break;
      endIndex += 1;
      if (endIndex - startIndex === COURSE_SESSION_THRESHOLD) {
        const twentiethAt = courseSessionPaidAt(list[endIndex - 1]) || nowValue;
        cutoffDate = courseNextMondayKey(twentiethAt);
        cutoffAt = courseBeijingDateTimeMs(cutoffDate, def.startTime);
      }
    }
    const paidCount = endIndex - startIndex;
    if (!cutoffAt) {
      return {
        paidCount,
        remaining: Math.max(0, COURSE_SESSION_THRESHOLD - paidCount),
        filled: false,
        startDate: "",
        startAt: 0,
        started: false,
      };
    }
    if (nowValue < cutoffAt) {
      return {
        paidCount,
        remaining: 0,
        filled: true,
        startDate: cutoffDate,
        startAt: cutoffAt,
        started: false,
      };
    }
    if (endIndex >= list.length) return courseEmptyCycle();
    startIndex = endIndex;
  }
  return courseEmptyCycle();
}

/**
 * 每个场次的已付费人数、还差多少人以及开课日期。
 * rows 可以传全部报名（只统计 status === "paid" 且选了场次的），也可以只传已付费的。
 *
 * paidCount 只统计当前一期；到下一个周一对应开课时间后，旧一期截止，
 * 之后的已付费报名重新从 0 累计，见 courseSessionCycle。
 */
function courseSessionStats(rows, nowMs) {
  const nowValue = Number(nowMs) || Date.now();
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
    const cycle = courseSessionCycle(list, def, nowValue);
    return {
      key: def.key,
      label: def.label,
      startTime: def.startTime,
      endTime: def.endTime,
      threshold: COURSE_SESSION_THRESHOLD,
      ...cycle,
    };
  });
}

module.exports = {
  COURSE_BASE_PRICE,
  COURSE_PRICE_BASE_COUNT,
  COURSE_PRICE_BASE,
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
  courseNextSessionStartMs,
  courseSessionByKey,
  courseIsPaidStatus,
  courseIsPendingStatus,
  courseSessionStats,
};
