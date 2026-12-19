// 网课报名的期次与价格配置。
// 第 1 期已结束（37 人），第 2 期报名中；后续新增期次在 COURSE_TERMS 里追加。
const COURSE_BASE_PRICE = 500;
const COURSE_FIRST_THRESHOLD = 40;
const COURSE_STEP_PEOPLE = 20;
const COURSE_STEP_RATE = 1.2;
const COURSE_ADVANCED_REFERRALS = 3;

const COURSE_TERMS = [
  { term: 1, label: "第一期", status: "finished", headcount: 37 },
  { term: 2, label: "第二期", status: "open", headcount: 0 },
];

function courseCurrentTerm() {
  for (let i = COURSE_TERMS.length - 1; i >= 0; i -= 1) {
    if (COURSE_TERMS[i].status === "open") return COURSE_TERMS[i];
  }
  return COURSE_TERMS[COURSE_TERMS.length - 1];
}

function coursePriorCount(term) {
  let n = 0;
  for (const t of COURSE_TERMS) {
    if (Number(t.term) < Number(term)) n += Number(t.headcount) || 0;
  }
  return n;
}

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
  COURSE_ADVANCED_REFERRALS,
  COURSE_TERMS,
  courseCurrentTerm,
  coursePriorCount,
  coursePriceForCount,
  courseNextThreshold,
};
