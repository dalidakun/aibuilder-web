/**
 * 缠学社区 $股票 / #话题 标记自检（纯函数，不连数据库）：
 * node tools\qa_stock_token_test.js
 *
 * `$`、`#` 前都不需要空格：前面直接是汉字 / 字母 / 数字时也要识别成股票 / 话题标签。
 */
"use strict";

const assert = require("assert");
const { stockTokens, topicTokens } = require("../cloudfunctions/api/questions.js");

assert.deepStrictEqual(
  stockTokens("看好$贵州茅台，关注$宁德时代"),
  ["贵州茅台", "宁德时代"],
  "汉字后面直接跟 $股票 要识别"
);
assert.deepStrictEqual(
  stockTokens("abc$贵州茅台 123$宁德时代 ok$贵州茅台 $比亚迪"),
  ["贵州茅台", "宁德时代", "贵州茅台", "比亚迪"],
  "字母 / 数字 / 空格后面跟 $股票 都识别"
);
assert.deepStrictEqual(
  stockTokens("今天$贵州茅台好强"),
  ["贵州茅台好强"],
  "$ 后直到标点 / 空白为止，和以前一致"
);
assert.deepStrictEqual(stockTokens("没有股票引用"), [], "普通文本不乱识别");
assert.deepStrictEqual(
  topicTokens("今天关注#新能源，继续学习。"),
  ["新能源"],
  "汉字后面直接跟 #话题 要识别"
);
assert.deepStrictEqual(
  topicTokens("abc#新能源 123#缠论 看好#价值投资"),
  ["新能源", "缠论", "价值投资"],
  "字母 / 数字 / 空格后面跟 #话题 都识别"
);
assert.deepStrictEqual(topicTokens("没有话题引用"), [], "普通文本不乱识别话题");

console.log("✓ $股票 / #话题 标记自检通过：$、# 前都不需要空格，汉字 / 字母 / 数字后也能激活");
