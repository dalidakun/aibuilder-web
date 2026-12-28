// 网课报名价格配置：不再分期，报名随时开放。
// 累计已付费人数达到门槛后，新报名价格按档位上涨；已提交报名的价格保持不变。
const COURSE_BASE_PRICE = 500;
const COURSE_FIRST_THRESHOLD = 40;
const COURSE_STEP_PEOPLE = 20;
const COURSE_STEP_RATE = 1.2;
const COURSE_OPEN_THRESHOLD = 20;
// 历史已付费学员继续计入累计人数（原第 1 期的 37 位）。
const COURSE_STARTING_PAID = 37;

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

module.exports = {
  COURSE_BASE_PRICE,
  COURSE_FIRST_THRESHOLD,
  COURSE_STEP_PEOPLE,
  COURSE_STEP_RATE,
  COURSE_OPEN_THRESHOLD,
  COURSE_STARTING_PAID,
  coursePriceForCount,
  courseNextThreshold,
};
