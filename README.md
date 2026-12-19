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
| `site/index.html` | 首页（BTC 行情 / 模拟盘），`#app` 是燃灯 App 视图（iframe 到 `site/app/`） |
| `site/download.html`、`site/app/` | 下载页与 App 介绍页 |
| `site/post.html`、`site/note.html`、`site/notes/`、`site/review/`、`site/trade/`、`site/changelog.html` | 分享落地页、交易笔记、复盘、行情子页、更新日志 |
| `site/stocks/`、`site/stocks/{short,compare}/`、`site/assets/js/stocks.js`、`site/assets/stocks.css` | 选股工具（挂在「缠中说禅」菜单下）：不再有 `/stocks/` 总览页（该地址直接跳到中线临界点）；短线机会 `/stocks/short/`；个股性价比 / 板块潜力共用 `/stocks/compare/`（`#stock` / `#sector` 切换右侧，左侧同一板块列表），纯前端。短线机会 = |日线偏离| × |周线偏离| = 走势强度（双正为正、其余为负，数值不带 %；正数越大越强、负数绝对值越大越弱），左侧板块显示日线 / 周线 / 强度，点板块在右侧列出成分股；个股性价比 / 板块潜力共用左侧 257 个细分行业板块（884xxx 三级 + 最细一级 881xxx 二级，一只股票只落一个板块），左侧固定显示日线 / 周线偏离（和短线机会一样，去掉强度列），支持名称 / 代码 / 拼音首字母搜索，固定 MA250；比价表右键置顶/取消置顶/移到底部/移回上方；个股双击看不复权走势（带 5 年指标，默认折叠）；左侧栏可折叠；数据源与缓存见 `docs/A股比价网页版.md` |
| `site/pages/index.html`、`site/assets/course.css`、`site/assets/js/course.js` | 「网课报名」页：按期固定价（第 1 期 37 人、第 2 期 500 元，累计满 40 人后每 20 人下一期涨 20%）、课程介绍留白、推荐制报名表单（姓名 / 手机号 / 推荐人姓名与手机号）；报名走云函数 `courseInfo` / `courseSignup`，存 `courseSignups`、`courseReferrers`，推荐满 3 人自动标记高级课程资格；报名截止日期从 `courseDeadlines` 读取，未设置或选当天时显示“暂定”；是否开始报名由 `courseRegistration` 控制，未开始时显示“报名未开始”并禁用提交 |
| `site/pages/admin.html`、`site/assets/admin.css`、`site/assets/js/admin.js` | 「网课报名管理」页（`/pages/admin.html`，仅 randeng 管理员可用）：头像悬停/点击 → 我的账户 → 报名管理进入；复用网页账户登录态，查看报名名单与推荐人统计，支持开始/停止当期报名、设置当期报名截止日期、搜索、修改报名状态、标记/取消高级课兑换和导出 CSV；接口 `tradeCourseAdminList` / `tradeCourseAdminStatus` / `tradeCourseAdminDeadline` / `tradeCourseAdminRedeem` / `tradeCourseAdminOpen` |
| `site/assets/data/stock-boards.json` | 行业板块静态目录（320 个原始板块，带 `sub` 的 881xxx 表示可下钻到列出的三级行业；无 Key 时兜底） |
| `site/community.template.html` + `site/data/communities.json` | 20 个栏目邀请页（构建时生成 20 页） |
| `site/chan.template.html` + `site/data/chan-lessons.json` | 缠论读书会（108 课），含右上角整屏教学白板 |
| `site/legal.template.html` + `site/data/legal/*.md` | 隐私政策 / 用户协议 |
| `site/site.config.json` | 站点配置：域名、备案号、下载路径、云环境、接口凭证、导航 |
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
| `tools/site_check.py`、`trade_page_test.js`、`note_api_test.js`、`test-badge-api.js` | 页面 / 接口自检 |
| `docs/` | 官网设计文档 |

## 常用命令

```powershell
# 只改网页：重建 site/dist（不部署）
python tools\build_site.py --sync

# 发新版：App 那边 flutter build apk --release 之后
python tools\update_site.py --apk ..\5-huideng_apk\build\app\outputs\flutter-apk\app-release.apk --version 3.5.3+39 --notes "修复……"

# 也可以把 APK 拖到 tools\update_site.bat 上，或在命令行给 bat 传两个参数

# 只构建、不部署
python tools\update_site.py --apk <apk> --version 3.5.3+39 --no-deploy

# 单独部署静态站（根目录 + /huideng 子目录）
tcb hosting deploy site/dist -e randeng-d8gs968w22a3d98e8
tcb hosting deploy site/dist huideng -e randeng-d8gs968w22a3d98e8

# 部署云函数（改完 cloudfunctions/api 之后）
tcb fn code update api --dir cloudfunctions/api -e randeng-d8gs968w22a3d98e8
```

构建需要本机 Python 3，可选 `Pillow`（页面截图转 JPG）和 `segno`（下载二维码）。
没有也能构建，只是截图不压缩、二维码不生成。

## 内容改在哪里

- 页面文案、导航、备案号、下载路径、云环境：`site/site.config.json`
- 20 个栏目（名称 / slug / 简介 / 正文 / 图标）：`site/data/communities.json` + `site/assets/sect/<slug>.png`
- 隐私政策、用户协议：`site/data/legal/*.md`
- 更新日志：`site/changelog.json`
- 缠论 108 课：`site/data/chan-lessons.json`（`tools/extract_chan.py` 生成）+ `site/assets/chan/`
- 缠论教学白板：`site/assets/chan-whiteboard.css` + `site/assets/js/chan-whiteboard.js`，
  入口和面板写在 `site/chan.template.html`，内容存浏览器 `localStorage["chan:wb:v1"]`，
  详见 `docs/缠论读书会-页面说明.md`
- 行情 / 交易 / 复盘页：`site/trade/`、`site/index.html`、`site/assets/js/trade.js`
- A股比价页（菜单名「选股工具」）：不再有总览页，`site/stocks/index.html` 只做 `/stocks/` → `/stocks/compare/#mid` 跳转；短线走势类型 `site/stocks/short/index.html`；中线临界点 / 个股性价比 / 板块潜力共用 `site/stocks/compare/index.html`（`#mid` / `#stock` / `#sector`）；`site/stocks/sector/index.html` 只做旧地址跳转 + `site/assets/{stocks.css,js/stocks.js,data/stock-boards.json,data/stock-initials.json}`，
  短线走势类型左侧板块显示日线 / 周线偏离与 |日线偏离| × |周线偏离| 强度，右侧列成分股；中线临界点左侧改成按「主板 / 创业板 / 科创板 + 日线 / 周线」分区的股票偏离度（先选分区再选周期，一次只算一份，当天缓存、可暂停 / 断点续算）、右侧是选中个股同周期的 K 线（和双击弹窗同一套），板块潜力仍是板块 ÷ 沪深300 曲线；个股性价比左侧只显示板块名，右侧是财务指标表；板块工具共用 257 个细分板块、固定 MA250；比价表右键置顶/取消置顶/移到底部/移回上方；个股双击看不复权走势（短线走势类型 / 个股性价比都带 5 年指标，默认折叠）；左侧栏可折叠；板块 / 个股都支持名称、代码、拼音首字母搜索，个股首字母索引由 `tools/build_stock_initials.py` 生成；数据源与缓存见 `docs/A股比价网页版.md`
- 首页左右轨道：`site/index.html` 的 `stocksPane` + `site/assets/js/trade.js` 的 `PANES`（选股工具作为第四页）
- 顶部导航：`tools/build_site.py` 的 `SIDE_LINKS` / `SIDE_ICONS` / `SIDE_SUBMENUS` / `NAV_CURRENT`（新增页面或子菜单时一起改）；**手机端（≤760px）三个主入口自动变成底部 App 式导航**（`render_side` 生成的 `.bottomnav`，样式在 `site/assets/site.css`），顶部只留 logo 和账户；「缠中说禅」下有三个子菜单：**股票108课** / **选股工具**（二级菜单，内含短线走势类型 / 中线临界点 / 个股性价比 / 板块潜力四个工具，桌面鼠标移入「选股工具」时在右侧单独面板展开）/ **网课报名**（`site/pages/index.html`），桌面鼠标悬停展开（下拉与「缠中说禅」四字左对齐），点「缠中说禅」默认和点「股票108课」一样跳到 108 课；**手机端点底部「缠中说禅」会从底部往上弹出这三个入口（`.navsheet`，点「选股工具」进入单独的工具面板），点名字直接进对应页面**；左侧 logo 是 `site/assets/site-logo.png`（手机只露左边圆形标），账户头像在右侧边缘
- 安装到桌面（PWA）：`tools/build_site.py` 的 `pwa_manifest()` / `pwa_sw_js()` 生成 `manifest.json` 与 `sw.js`，
  构建末尾由 `inject_pwa()` 给所有页面注入 manifest、安装脚本和 iOS 主屏幕 meta；
  交互在 `site/assets/js/pwa.js`，头像菜单里的入口在 `TRADE_ACCOUNT_SIDE`（`data-act="install"`）。
  装到桌面后的名称取 `site.config.json` 的 `pwaName` / `pwaShortName`（现在是「缠学社」，站点文案里的 `siteName` 仍是「燃灯」）。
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
