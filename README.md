# aibuilder.top 官网

燃灯 App（`huideng`）的官方网站与云函数，**已从 App 仓库拆分出来独立维护**。
本仓库只放官网相关代码，不包含 Flutter App 源码，构建时也不再读 App 的文件。

- 线上地址：<https://aibuilder.top/>
- GitHub：<https://github.com/dalidakun/aibuilder-web>
- CloudBase 环境：`randeng-d8gs968w22a3d98e8`
- 部署位置：静态托管根目录（官网）+ `/huideng` 子目录（App 更新检查与下载页）

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `site/` | 网页源码：页面、样式、脚本、数据 |
| `site/index.html` | 首页（缠学社区） |
| `site/questions/index.html` | 模拟练习（BTC 行情 / 模拟盘；原首页，含缠论 / 选股 / 大正藏经 iframe 轨道，`#app` 是燃灯 App 视图，iframe 到 `site/app/`） |
| `site/download.html`、`site/app/` | 下载页与 App 介绍页 |
| `site/post.html`、`site/note.html`、`site/notes/`、`site/review/`、`site/trade/`、`site/changelog.html` | 分享落地页、交易笔记、复盘、行情子页、更新日志 |
| `site/stocks/`、`site/stocks/{short,compare}/`、`site/assets/js/stocks.js`、`site/assets/stocks.css` | 选股工具（挂在「缠中说禅」菜单下）：不再有 `/stocks/` 总览页（该地址直接跳到中线临界点）；短线机会 `/stocks/short/`；个股性价比 / 板块潜力共用 `/stocks/compare/`（`#stock` / `#sector` 切换右侧，左侧同一板块列表），纯前端。短线机会 = |日线偏离| × |周线偏离| = 走势强度（双正为正、其余为负，数值不带 %；正数越大越强、负数绝对值越大越弱），左侧板块显示日线 / 周线 / 强度，点板块在右侧列出成分股；个股性价比 / 板块潜力共用左侧 257 个细分行业板块（884xxx 三级 + 最细一级 881xxx 二级，一只股票只落一个板块），左侧固定显示日线 / 周线偏离（和短线机会一样，去掉强度列），支持名称 / 代码 / 拼音首字母搜索，固定 MA250；比价表右键置顶/取消置顶/移到底部/移回上方；个股双击看不复权走势（带 5 年指标，默认折叠）；左侧栏可折叠；数据源与缓存见 `docs/A股比价网页版.md` |
| `site/pages/index.html`、`site/assets/course.css`、`site/assets/js/course.js` | 「网课报名」页：不再分期、不设截止时间；后台「报名开关」开启时显示“正在报名中”，关闭时显示“报名还未开启”并禁用提交；每天三场上课时间可选：早上场次 09:00–10:00、下午场次 15:00–16:00、晚上场次 19:00–20:00（每天 1-2 小时，连续 5 天；「选择上课场次 *」后用主色胶囊突出显示「每天1-2小时，连续5天」），报名时必须选择适合自己时间的场次（存 `courseSignups.session`：`morning` / `afternoon` / `evening`）；每个场次的已付费报名满 20 人后，在报满日之后的下一个周一对应时间开课（按北京时间；早上 09:00 / 下午 15:00 / 晚上 19:00，如周四报满 → 下周一对应时间，周一当天报满顺延到下一个周一），到点前仍可继续报名（20 人不是报名上限，卡片显示「已达开课人数」和「开课前仍可报名」，不再显示容易误以为停止报名的「已报满」）；到开课时间（含整点）后本期报名截止，该场次重新从 0 累计下一期人数，旧一期超出人数不带入下一期，`courseInfo` 的 `sessions` 新增 `startAt` 截止时间戳，`paidCount` 只算当前一期，场次卡片实时显示已报人数 / 还差人数 / 开课日期与对应时间；“当前报名人数”只在开启时显示在“正在报名中”旁边，等于早上 / 下午 / 晚上三个场次的已付费人数合计（只统计管理员在后台标记为“已付费”的报名）；另外恢复“累计报名人数”（此前已付费的 37 人 + 当前全部已付费人数，**不分场次**，早上 / 下午 / 晚上哪个场次都计入；已付费但未选场次的旧报名也计入）；课程介绍每项一行、过长省略；网课报名菜单入口默认隐藏，报名开关开启后由脚本显示；课程介绍后新增「学习模式」：报名后一年内先学基础课程，之后由老师线上陪跑，并分学前班、小学初阶、初中中阶、高中高阶四个班，每班有老师指导，零基础可以从学前班开始；课程价格与「如何报名」之间新增「你将会得到」权益区块：权益1 初阶课程 + 中高阶课程听课资格；权益2 线上陪跑 1 年的服务期限，咨询老师答疑。权益3 实操股票案例分享，以及其他市场案例学习；报名表单需要上课场次、姓名、手机号、推荐人姓名和推荐人手机号（必填，推荐人不能是本人）；报名会保存场次和推荐人信息，报名名单、提交成功弹窗与成员管理里都会显示；报名走云函数 `courseInfo` / `courseSignup`，存 `courseSignups`；课程价格改为随累计已付费人数逐人小幅上涨：以累计 67 人、当前价 720 元为基准，每增加 1 人，新报名价格按上一价上涨 1%（四舍五入到元，68 人 727 元、69 人 734 元、70 人 741 元），不再按每 20 人突然上涨 20%；价格区块显示「累计报名人数 / 下一位累计人数 / 下一位价格」，`courseInfo` 新增 `priceBase` / `priceBaseCount` / `priceStepPeople` / `priceStepPct`，`nextThreshold` 为当前累计人数 + 1（`firstThreshold` / `stepPeople` / `increasePct` 保留兼容）；课程价格区块不再单独显示「每人每年年费，起始价 500 元」这一行（`course-price__basis` 已去掉），下方备注 `coursePriceNote` 为「年费随累计已付费人数逐人上涨：以累计 67 人、720 元为基准，每增加 1 人，新报名价格在上一价基础上上涨 1%（四舍五入到元）。」；场次规则详见 `docs/网课报名-上课场次.md`；新报名提醒：待处理报名数为管理员全站头像右下角的绿色角标和个人账户「报名管理」入口的绿色角标（已付费 / 已取消不算，非管理员不显示），接口 `tradeCourseAdminPendingCount` / `tradeCourseAdminList.pendingCount`；提交成功弹窗和「查看报名信息」里用大号「当前价格」显示 `#courseInfoPrice`；弹窗底部「知道了」右侧有同大小同样式的「已付费」按钮：未点击时弹窗价跟页面当前价同步（提交时按后端返回的最新价显示，之后涨价也跟着变），扫码付款后点击「已付费」才把当前价锁定到本地 `lockedPrice`，并弹出管理员微信提示（本地 `assets/wx-admin.jpg` 二维码；1. 扫码或添加管理员微信liyankun007；2. 发送付款成功截图；3. 进入缠学社学习），之后涨价仍显示锁定价，再点「已付费」仍弹出该提示；「当前价格」和金额用红色 `#c62828` 加粗大字显示；提交成功弹窗左侧微信支付二维码在桌面端放大到与右侧文字区块上下对齐（320px 左列、随右栏高度等高），手机端仍单列 |
| `site/pages/admin.html`、`site/assets/admin.css`、`site/assets/js/admin.js` | 「网课报名管理」页（`/pages/admin.html`，仅 randeng 管理员可用）：复用网页账户登录态查看报名名单，支持搜索、修改报名状态和导出 CSV；报名列表「操作」下拉新增「加入成员」：选择后按报名时的姓名 / 手机号自动创建成员账号（同名自动加数字后缀，同手机号已是成员则不重复开户），成员管理列表自动出现，服务期限为加入当天（北京时间）起 1 年，同时把这条报名状态改成已付费（列表左侧「待处理」变「已付费」、统计数字同步变化）；将报名状态设为“已付费”时，会按手机号给对应成员账号自动写入一年服务期限（已有未到期的手续期限不覆盖）；全局「报名开关」（`courseRegistration/global`，未设置时默认开启）已移到管理员个人账户的「个人资料」面板；不再有期次切换、截止日期和推荐人统计页；报名名单额外显示推荐人姓名、推荐人手机号和「上课场次」，支持按推荐人 / 场次名搜索，CSV 增加上课场次列；上方「上课场次」卡显示各场次当前一期的已付费人数、进度和开课 / 截止时间（只统计已付费；到对应周一开课时间后重新累计下一期；没选场次的旧报名可在名单里下拉指定 / 修改场次，未指定前不计入场次人数）；接口 `tradeCourseAdminList` / `tradeCourseAdminRegistration` / `tradeCourseAdminStatus` / `tradeCourseAdminSession` / `tradeCourseAdminJoinMember` / `tradeCourseAdminDelete` |
| `site/assets/data/stock-boards.json` | 行业板块静态目录（320 个原始板块，带 `sub` 的 881xxx 表示可下钻到列出的三级行业；无 Key 时兜底） |
| `site/community.template.html` + `site/data/communities.json` | 20 个栏目邀请页（构建时生成 20 页） |
| `site/chan.template.html` + `site/data/chan-lessons.json` | 缠论读书会（108 课），左上角下载图标（整本 327 页 PDF，含插图/目录/书签），右上角整屏教学白板 |
| `site/legal.template.html` + `site/data/legal/*.md` | 隐私政策 / 用户协议 |
| `site/site.config.json` | 站点配置：域名、备案号、下载路径、云环境、接口凭证、导航 |
| `site/account/`、`site/assets/account.css`、`site/assets/js/account*.js` | 个人账户页（`/account/`）：所有页面右上角头像的入口，登录 / 改密 / 换头像 / 绑定邮箱 / 读书会消息 / 退出 / 安装到桌面都在这里；「大正藏经」链接紧挨在「退出登录」上面，点击独立页面打开；「缠学社区」「模拟练习」只在顶部菜单，不在个人账户重复；`/account/admin.html` 是管理员用的「成员管理」；管理员在「个人资料」面板还可切换网课报名开关。「安全 → 年费服务」是会员卡式的年费服务面板：显示服务期限 / 剩余天数 / 使用进度 / 状态，并列出网课报名同款三项年费权益；剩余不足 7 天（含已过期）时才显示「续费」按钮，同时在账户「消息」里收到一条续费提醒（可标记已读 / 立即续费，计入未读角标）；点「续费」弹出和网课报名「查看报名信息」一样的支付弹窗，按当前最新价续费，点「已付费」后服务期限顺延一年并提示「续费成功，你的服务期限延长至 …」。详见 `docs/个人账户.md` |
| `site/questions/`、`site/assets/qa.css`、`site/assets/js/qa-common.js`、`questions.js`、`question-detail.js`、`question-user.js` | 缠学社区（`/questions/`，顶部一级菜单第一项，参考 App 菩提空间）：顶部只有一个米白输入框（和主题同色系；添加图片、提示和更小的「仅发布」「提问」按钮都在框内底行；提示语分三行「输入$股票名称，进入股票聚焦 / 输入@姓名，可提及某人 / 输入#话题，进入讨论」，用「仅发布」发普通帖子（`kind:"post"`）、用「提问」发提问（`kind:"question"`，管理员会在个人账户「消息」收到该帖信息）；无外层卡片包裹；图文混排编辑器：图片插在光标处、下方自动出现新文字块可继续写，发布后按同样的图文顺序显示）；列表是紧凑卡片（72px 小图缩略、只预览第一个文字块（最多 100 个字符，超出加省略号）、显示「回复 / 浏览 / 分享」三个图标指标（点分享弹出微信二维码或复制帖子链接），没有点赞和右下角回复 / 查看详情；用户名后有 老师 / 教练 / 学员 身份标签（randeng 显示「李艳坤」+ 老师，其他账号都是学员），头像用用户本人的头像（没有上传过就用默认图标，不再用首字母）；帖子之间只用分割线、详情页无卡片边框；被回复内容的作者会在个人账户「消息」里收到回复消息，点正文进详情）；发帖成功不跳转、不刷新，原地在最新列表顶部显示）；下面四个按钮「全部 / 最新 / 最热 / 老师」（全部按最近动态，最新按主帖发布时间，最热按回复次数，老师只显示老师发布的帖子和分享到社区的笔记，按发布时间倒序），末尾「添加+」按钮可按账号自定义添加人物（如 李艳坤，只显示其帖子和笔记）或股票（如 燕京啤酒，显示全部 $燕京啤酒 的帖子）选项，存 localStorage，添加弹窗里可移除；顶部介绍、页脚均已去掉；输入框顶部显示按讨论热度排序的全部股票 / 话题胶囊；回复用 `parentId` 串成带连线的多级回复链（默认只显示第一级，点父回复展开下级）；必须登录成员列表中的学员或管理员才能查看；未登录或非成员只看到遮在模糊帖子背景上的「你还未登录」提示；学员 / 管理员可发帖、回复（点赞接口保留但页面不显示）；用户名后标注 老师 / 教练 / 学员（randeng → 李艳坤 + 老师），被回复者在个人账户「消息」里收到回复消息；输入框支持草稿自动保存 / Ctrl+S（顶部浮出「已保存」）、全屏输入、Ctrl+Z 撤销 / Ctrl+Y 重做、粘贴截图、添加 / 拖入图片，图片点击可放大到原始尺寸。点击任意用户头像或其右侧的姓名（列表 / 详情 / 回复）或帖子正文里的 `@姓名` 进入该用户主页 `/questions/user.html?uid=…`（或 `?name=…`）：只显示 TA 的普通帖子和分享到缠学社区的笔记，分「全部 / 帖子 / 笔记」三个 tab（未分享的私人笔记不显示；未登录显示登录门槛，登录后回到原主页）。详见 `docs/缠学社区.md` |
| `site/release.json` | 当前发布的版本信息（版本号 / versionCode / 日期 / 说明 / 包大小与 sha256） |
| `site/changelog.json` | 更新日志数据源 |
| `site/dist/` | 构建产物（已 gitignore，部署的就是它） |
| `site/downloads/` | 待下发的 APK（已 gitignore，发版时拷进来） |
| `cloudfunctions/api/` | 云函数：笔记/帖子/用户、行情、分享落地页（与 App 共用） |
| `tools/build_site.py` | 构建：模板 → `site/dist/`，生成 `version.json` |
| `tools/build_board_tree.py` | 维护板块目录里的二级 → 三级 `sub` 字段（选股工具页只列细分板块），并校验 230 个 884xxx 不重不漏 |
| `tools/audit_board_dupes.py` | 用同花顺 Key 全量复核：257 个细分板块有没有股票落在多个板块、二级板块是否等于其三级并集 |
| `tools/update_site.py` | 发版：收 APK → 写版本信息 → 构建 → 部署 → 回源验证 |
| `tools/extract_chan.py`、`extract_chan_mobi.py` | 从 Word 抽缠论 108 课到 `site/data/` |
| `tools/site_check.py`、`trade_page_test.js`、`note_api_test.js`、`test-badge-api.js`、`account_api_test.js`、`qa_api_test.js`、`qa_mention_test.js`、`qa_teacher_filter_test.js`、`course_api_test.js`、`course_cards_test.js` | 页面 / 接口自检（`node tools\account_api_test.js` 是个人账户自检，`node tools\qa_api_test.js` 是缠学社区自检，`node tools\qa_mention_test.js` 是缠学社区 @姓名 / 提问消息提醒自检，`node tools\qa_teacher_filter_test.js` 是「老师」/ 自定义人物筛选自检，`node tools\course_api_test.js` 是网课报名场次自检，`node tools\course_cards_test.js` 是「我的课程」卡片增删改自检，都用内存假数据库） |
| `docs/` | 官网设计文档 |

## 常用命令

```powershell
# 只改网页：重建 site/dist（不部署）
python tools\build_site.py --sync

# 改了缠论课文或插图后：先重新生成 108 课 PDF，再构建站点
python tools\build_chan_pdf.py

# 个人账户云函数自检（内存假数据库，不连云端）
node tools\account_api_test.js

# 缠学社区云函数自检（内存假数据库，不连云端）
node tools\qa_api_test.js

# 网课报名场次自检（场次配置 / 下一个周一 / 20 人开课 / 报名接口）
node tools\course_api_test.js

# 发新版：App 那边 flutter build apk --release 之后
python tools\update_site.py --apk ..\5-huideng_apk\build\app\outputs\flutter-apk\app-release.apk --version 3.5.3+39 --notes "修复……"

# 也可以把 APK 拖到 tools\update_site.bat 上，或在命令行给 bat 传两个参数

# 只构建、不部署
python tools\update_site.py --apk <apk> --version 3.5.3+39 --no-deploy

# 单独部署静态站（根目录 + /huideng 子目录）
tcb hosting deploy site/dist -e randeng-d8gs968w22a3d98e8
tcb hosting deploy site/dist huideng -e randeng-d8gs968w22a3d98e8

# 部署云函数（改完 cloudfunctions/api 之后；要先进到函数目录，
# 当前 CLI 3.8.5 在根目录传 --dir 会把整个仓库打包）
Push-Location cloudfunctions\api
tcb fn code update api --dir . -e randeng-d8gs968w22a3d98e8
Pop-Location
```

构建需要本机 Python 3，可选 `Pillow`（页面截图转 JPG）和 `segno`（下载二维码）。
没有也能构建，只是截图不压缩、二维码不生成。重新生成缠论 PDF 另需 `reportlab`
（`pip install reportlab Pillow`）；PDF 本身已放在 `site/assets/chan/chan-108.pdf`，只改网页时不用重跑。

## 内容改在哪里

- 页面文案、导航、备案号、下载路径、云环境：`site/site.config.json`
- 20 个栏目（名称 / slug / 简介 / 正文 / 图标）：`site/data/communities.json` + `site/assets/sect/<slug>.png`
- 隐私政策、用户协议：`site/data/legal/*.md`
- 更新日志：`site/changelog.json`
- 缠论 108 课：`site/data/chan-lessons.json`（`tools/extract_chan.py` 生成）+ `site/assets/chan/`
- 缠论教学白板：`site/assets/chan-whiteboard.css` + `site/assets/js/chan-whiteboard.js`，
  入口和面板写在 `site/chan.template.html`，内容存浏览器 `localStorage["chan:wb:v1"]`，
  详见 `docs/缠论读书会-页面说明.md`
- 行情 / 交易 / 复盘页：`site/trade/`、`site/questions/index.html`、`site/assets/js/trade.js`
- A股比价页（菜单名「选股工具」）：不再有总览页，`site/stocks/index.html` 只做 `/stocks/` → `/stocks/compare/#mid` 跳转；短线走势类型 `site/stocks/short/index.html`；中线临界点 / 个股性价比 / 板块潜力共用 `site/stocks/compare/index.html`（`#mid` / `#stock` / `#sector`）；`site/stocks/sector/index.html` 只做旧地址跳转 + `site/assets/{stocks.css,js/stocks.js,data/stock-boards.json,data/stock-initials.json}`，
  短线走势类型左侧板块显示日线 / 周线偏离与 |日线偏离| × |周线偏离| 强度，右侧列成分股；中线临界点左侧改成按「主板 / 创业板 / 科创板 + 日线 / 周线」分区的股票偏离度（先选分区再选周期，一次只算一份，当天缓存、可暂停 / 断点续算）、右侧是选中个股同周期的 K 线（和双击弹窗同一套），板块潜力仍是板块 ÷ 沪深300 曲线；个股性价比左侧只显示板块名，右侧是财务指标表；板块工具共用 257 个细分板块、固定 MA250；比价表右键置顶/取消置顶/移到底部/移回上方；个股双击看不复权走势（短线走势类型 / 个股性价比都带 5 年指标，默认折叠）；左侧栏可折叠；板块 / 个股都支持名称、代码、拼音首字母搜索，个股首字母索引由 `tools/build_stock_initials.py` 生成；数据源与缓存见 `docs/A股比价网页版.md`
- 模拟练习页左右轨道：`site/questions/index.html` 的 `stocksPane` + `site/assets/js/trade.js` 的 `PANES`（选股工具作为第四页）
- 个人账户：所有页面右上角头像都直接链到 `/account/index.html`（有未读回复时头像右上角显示朱红色数字角标；管理员有已提交的待处理新报名时，头像右下角另显示绿色角标，两种角标互不遮挡）（`tools/build_site.py` 的 `ACCOUNT_LINK` / `ACCOUNT_AVATAR_SCRIPT`），**普通账号没有头像下拉菜单**（点头像直接进个人账户）；只有账号 **randeng** 的管理员，鼠标悬停右上角头像时会在下方弹出「课程管理 / 成员管理 / 报名管理」三个入口（课程管理在成员管理上面）（其他学员、其他账号和手机宽度不显示）。原来的登录 / 我的账户 / 绑定邮箱 / 消息 / 安装到桌面 / 退出登录都搬进了 `site/account/` 这一页。登录后是**左侧子菜单 + 右侧只显示对应内容**的两栏布局（左侧按互动 / 安全 / 更多分组：线上陪跑课程 `#courses`（位于笔记上方，按「线上陪跑课程 → 初阶基础课程（必看）→ 中阶课程 → 高阶课程」四个区块固定顺序显示，没有课程的区块连标题都不显示；内有由「课程管理」维护的紧凑课程卡片（280px 宽，缩略图在上、小字号标题在卡片底部，可多张自动换行）：每张可自定义名称、跳转链接、封面图、标签、时间戳，点击在新窗口打开链接；未设置自定义封面时默认缩略图有 6 套配色自动变化，不会所有卡片同一个样式；默认种子卡片为「网课陪跑课程12月31日」）、笔记 `#notes`、消息 `#messages`、申请教练 `#coach`；个人资料 `#profile`、更改密码 `#security`、绑定邮箱 `#email`；安装到桌面 `#install`、课程管理（链接 `course-admin.html`，仅管理员，在成员管理上面；添加 / 编辑课程时必选所属课程区块）、成员管理、报名管理（管理员有待处理新报名时显示同款绿色数字角标 `navSignupBadge`）、大正藏经、退出登录；登录后默认打开「线上陪跑课程」；页面右侧内容占满可用宽度、顶部留白收紧；整个左侧菜单可在右下角按钮折叠/展开，折叠后左侧收成竖向窄图标栏（文字隐藏），折叠按钮保持原水平线向左移动并仍在底部，右侧内容保持原尺寸，窄屏收起为一个当前菜单按钮（点开下拉选择全部菜单，当前面板内容直接显示在下方）；桌面端笔记区左侧列表、右侧正文两栏、展开时右侧整体高度与左侧菜单一致，笔记 15 秒自动保存并提示「已自动保存」，可分享到微信等外部平台或缠学社区，带 $股票 / #话题 的分享会进入对应社区筛选页）。网站不开放注册：管理员在 `/account/admin.html` 添加成员（姓名 = 用户名，初始密码 = 手机号后六位），成员登录后可用原密码改密，或用「姓名 + 绑定手机号」重设密码。之前自行注册的旧账号（不在成员管理列表、也非管理员）不能再登录，旧会话也会失效：提示用姓名和手机号后 6 位重新登录；如果登录不上，请联系管理员微信 liyankun007。云函数动作在 `cloudfunctions/api/trade.js` 的「个人账户（管理员开通）」一段，详见 `docs/个人账户.md`；管理员 = `admins` 集合里的 uid，或账号名 `randeng`（线上已有）
- 缠学社区（原「学习提问」）：`/`（`/index.html`）是**顶部一级菜单第一项**（手机底部导航第一项），参考 App 菩提空间 —— **不显示 App 的「话题 / 推荐 / 关注」栏目，也不显示顶部标题 / 介绍 / 返回个人账户和页脚**；输入框顶部有按讨论热度排序的全部股票 / 话题胶囊；页面滚动后右上角有回到顶部的悬浮箭头。下面是**米白输入框**（和整体米黄同色系；添加图片、提示和更小的「仅发布」「提问」按钮都在框内底行；提示语分三行「输入$股票名称，进入股票聚焦 / 输入@姓名，可提及某人 / 输入#话题，进入讨论」，用「仅发布」发普通帖子（`kind:"post"`）、用「提问」发提问（`kind:"question"`，管理员会在个人账户「消息」收到该帖信息）、无外层卡片包裹），是**图文混排编辑器**（图片插在光标处、下方自动出现新文字块可继续写），直接发布；发布后详情页按 `blocks` 的文字 → 图片 → 文字原顺序显示全文与大图；下面是**全部帖子**（微信 / 推特式紧凑卡片：72px 小图缩略、只预览第一个文字块（最多 100 个字符，超出加省略号）、显示「回复 / 浏览 / 分享」三个图标指标（点分享弹出微信二维码或复制帖子链接），没有点赞和右下角回复 / 查看详情；用户名后有 老师 / 教练 / 学员 身份标签（randeng 显示「李艳坤」+ 老师，其他账号都是学员），头像用用户本人的头像（没有上传过就用默认图标，不再用首字母）；帖子之间只用分割线、详情页无卡片边框；被回复内容的作者会在个人账户「消息」里收到回复消息，点正文即进详情）；发帖成功不跳转、不刷新，原地在最新列表顶部显示并清空输入框，可切换 **最新**（主帖 `createdAt` 新的在前，哪怕还没人回复）/ **最热**（`replyCount` 回复次数多的在前）/ **老师**（只显示老师的帖子和分享的笔记），另有「添加+」按钮可按账号自定义人物 / 股票选项（存 localStorage，弹窗里可移除）以及刷新图标 / 加载更多。正文里的 `$股票` / `#话题` 仍可点击按标签筛选（筛选页顶部输入框提示语为「请在这里输入内容」，发布时自动在正文前补当前 `$股票` / `#话题` 标识，已有同名标签不重复）；每条内容下方是回复链：`.qa-node__rail::after` 画头像竖线，`parentId` 指向被回复的回复、显示「回复 @某人」；详情页桌面端左栏显示原帖、右栏上面是回复输入框、下面是多级回复链（第一级默认显示，点父回复展开下级；两栏更宽、各自可独立滚动，左栏滚动条到右栏的间距已收紧；窄屏上下排列），可以回复主帖或点某条回复进行回复。必须登录成员列表中的学员或管理员才能查看；未登录或非成员只看到遮在模糊帖子背景上的「你还未登录」提示；学员 / 管理员可发帖、回复（点赞接口保留但页面不显示）；用户名后标注 老师 / 教练 / 学员（randeng → 李艳坤 + 老师），被回复者在个人账户「消息」里收到回复消息。输入框支持草稿自动保存 / Ctrl+S（顶部浮出「已保存」）、全屏输入、Ctrl+Z 撤销 / Ctrl+Y 重做；共用 `site/assets/js/qa-common.js` 的 composer：粘贴截图 / 添加图片 / 拖入图片（最多 3 张，长边 1800px 压缩），点击图片打开 `#qaViewer` 可放大到原始尺寸；`qaHot` 接口和聚合逻辑仍保留但首页不显示热门块；云函数在 `cloudfunctions/api/questions.js`（`qa*` 动作），详见 `docs/缠学社区.md`
- 大正藏经：不再占主菜单；个人账户左侧「退出登录」上面有「大正藏经」链接，点击**直接跳独立页面** `/app/index.html`（不再是右侧 iframe / 面板）。`/app/index.html` 现在可以直接独立打开（不再跳回首页）；旧的 `/questions/index.html#app` 链接会跳到 `/app/index.html`。个人账户里不再放「缠学社区」「模拟练习」入口（和顶部菜单重复）
- 首页走势图背景：右上角截图按钮后面的半圆按钮可选素白 / 墨黑 / 米黄（默认，没选过就是米黄），存 `localStorage["huideng.trade.chartbg"]`；顶部菜单栏、浮在图上的交易面板 / 持仓小卡片、右侧 TRADE 自选竖条及展开后的右侧面板、手机自选星标和弹层也跟着换色（顶部只在首页交易这一轨）。颜色集中在 `site/assets/js/trade.js` 的 `CHART_BG_LIST`，CSS 在 `site/assets/trade.css` 末尾；截图的底色也跟着当前主题走
- 顶部导航：`tools/build_site.py` 的 `SIDE_LINKS` / `SIDE_ICONS` / `SIDE_SUBMENUS` / `NAV_CURRENT` / `NAV_SUB`（新增页面或子菜单时一起改）；**手机端（≤760px）三个主入口（缠学社区 / 缠中说禅 / 模拟练习）自动变成底部 App 式导航**（`render_side` 生成的 `.bottomnav`，样式在 `site/assets/site.css`），顶部只留 logo 和账户；一级菜单只有三个，**「缠中说禅」带下拉子菜单：股票108课 / 选股工具（「网课报名」入口默认隐藏，随报名开关显示）**，其中「选股工具」再向右展开四个工具：短线走势类型 / 中线临界点 / 个股性价比 / 板块潜力，桌面悬停、触屏点一下展开；**手机端点底部「缠中说禅」从底部弹出同一组入口（`.navsheet`），点「选股工具」再展开四个工具名**；左侧 logo 是 `site/assets/site-logo.png`（手机只露左边圆形标），账户头像在右侧边缘。**「缠学社区」的图标不是线条 SVG，而是用 `ml1.png` 的 alpha 做的 mask（`site/assets/community-icon.png`，`ICON_MASKS`），颜色由 `currentColor` 跟随菜单文字**（默认 / 悬停 / 当前页 / 手机底部导航选中自动换色）
- 安装到桌面（PWA）：`tools/build_site.py` 的 `pwa_manifest()` / `pwa_sw_js()` 生成 `manifest.json` 与 `sw.js`，
  构建末尾由 `inject_pwa()` 给所有页面注入 manifest、安装脚本和 iOS 主屏幕 meta；
  交互在 `site/assets/js/pwa.js`，入口是个人账户页「更多 → 安装到桌面」（`#installBtn`）。
  装到桌面后的名称取 `site.config.json` 的 `pwaName` / `pwaShortName`（现在是「缠学社」，站点文案里的 `siteName` 仍是「燃灯」）。
  manifest 的 `start_url` 是 `./index.html`（顶部一级菜单第一项「缠学社区」）：桌面 / 手机从安装图标双击或点开时默认进缠学社区；`id` 仍是 `./index.html`，保持已有安装的 PWA 身份不变。
  安装图标由 `write_pwa_icons()` 从 `site/assets/app-icon.png` 现场生成：`icon-192/512.png` 是抠掉黑底、保留圆角并留 4% 边距的桌面图标，
  `icon-maskable-512.png` 给 Android、`icon-180.png` 给 iOS 主屏幕（apple-touch-icon）；换图标只换 `app-icon.png`，重跑构建即可。
  `display_override` 用了 `window-controls-overlay`：Chrome / Edge 稳定版里 manifest 只是「允许」，装好后还要在应用标题栏点一次
  带「隐藏标题栏」提示的 caret 按钮才真正进入 WCO（选择按 App 记住）；进入后不再有「燃灯 + 卸载」那条横条；
  `orientation` 固定 `portrait`，手机点图标启动时不会先横屏闪一下（图表全屏仍可临时锁横屏）；
  `sw.js` 在断网时返回一张自动重试的提示页（每 3 秒探测一次，网络恢复自动刷新，不用手动点）

## 与 App 的边界（App 不受影响的关键）

App 只通过**固定 URL** 依赖官网，源码层面不再互相引用：

| App 侧文件 | 依赖的官网地址 |
| --- | --- |
| `lib/update_service.dart` | `https://randeng-d8gs968w22a3d98e8-1461892767.tcloudbaseapp.com/huideng/version.json` |
| `lib/post_share.dart` | `https://aibuilder.top/post/<id>.html` |
| `lib/community_invite.dart` | `https://aibuilder.top/community/<slug>.html`、`/download.html` |
| `lib/cloudbase_config.dart` | 云环境 `randeng-d8gs968w22a3d98e8`（云函数 `api` 与本仓库 `cloudfunctions/api` 是同一套） |

所以：**改网页页面、样式、文案、数据，不会影响 App。** 但下面这些是双方契约，改之前要两边一起动：

1. 域名 `aibuilder.top`、路径 `/post/`、`/community/`、`/download.html`；
2. `/huideng/version.json` 的字段（`version`、`versionCode`、`downloadUrl`、`notes`、`apkSize`、`sha256`）；
3. 云函数 `api` 的 action 入参与返回结构（App 和网页都调它）；
4. 云环境 `envId` / `accessKey`（App 在 `lib/cloudbase_config.dart`，本仓库在 `site/site.config.json` 的 `api` 段）；
5. 20 个栏目的 slug：App 的 `lib/community_invite.dart` 里也有一份，新增或改名栏目要两边同步。

## 从 App 仓库拆出来的说明

拆分前这些内容都在 `E:\5-huideng_apk`（仓库 `huideng`）里，`tools/build_site.py`
会直接解析 App 的 `lib/*.dart` 和 `pubspec.yaml`。拆分时做了两件事：

1. 把构建期依赖落成数据：`site/data/communities.json`、`site/assets/sect/`、
   `site/data/legal/`，云配置写进 `site/site.config.json`；
2. 版本号 / APK 不再读 `pubspec.yaml` 和 `build/`，改由 `site/release.json` +
   `site/downloads/huideng.apk` 提供，发版时用 `tools/update_site.py --apk ... --version ...` 写入。

App 仓库里的 `site/`、`cloudfunctions/`、官网脚本和文档已经删除，只在 README 里留了指向本仓库的说明。
Git 历史仍保留在 `huideng` 仓库里，需要查旧提交可以去那边看。

## 部署注意

- `site/dist/` 会整体上传到根目录与 `/huideng`，根目录的 `__auth/` 等系统文件不在 dist 里，不会被覆盖。
- 批量上传偶尔会漏首页 / 入口文件，遇到线上没更新时单独再传一次：
  `tcb hosting deploy site/dist/index.html index.html -e randeng-d8gs968w22a3d98e8`
- CDN 有几分钟缓存，发版后可以用无痕窗口确认。
- APK 30MB+，不要提交进 git；`site/downloads/` 已在 `.gitignore` 里。
