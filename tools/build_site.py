"""aibuilder.top 官网构建脚本（独立仓库，不依赖 App 代码）。

把 site/ 下的模板渲染成 site/dist/ 里可直接部署的静态站点，并生成
version.json（App 更新检查用，随站点部署到 /huideng/ 子目录）。

版本号与安装包只认本仓库的两处：
  site/release.json          版本号 / versionCode / 发布说明
  site/downloads/huideng.apk  下发的安装包（不入 git）

用法:
  python tools/build_site.py --sync           # 重建站点（不部署）
  python tools/build_site.py --apk <路径>      # 临时用别的 APK 构建
  python tools/build_site.py --dry-run        # 只生成站点，部署交给 update_site.py
  python tools/update_site.py --apk <apk> --version 3.5.3+39   # 发新版并部署

发布到腾讯云 CloudBase 静态托管（根目录 + /huideng 子目录）:
  tcb hosting deploy site/dist -e <环境ID>
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import html
import json
import pathlib
import re
import shutil
import sys
import zipfile

try:
    from PIL import Image, ImageChops, ImageDraw, ImageFilter

    _HAS_PIL = True
except ImportError:  # 缺 Pillow 就照原样复制，页面里仍是 .png
    Image = None
    ImageChops = None
    ImageDraw = None
    ImageFilter = None
    _HAS_PIL = False

# Windows 控制台默认 GBK，中文输出会直接抛 UnicodeEncodeError（报错信息走 stderr）。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

ROOT = pathlib.Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
DIST = SITE / "dist"
CONFIG_PATH = SITE / "site.config.json"
CHANGELOG_PATH = SITE / "changelog.json"
RELEASE_PATH = SITE / "release.json"
DOWNLOADS = SITE / "downloads"
DEFAULT_APK = DOWNLOADS / "huideng.apk"

LEGAL_DOCS = {
    "privacy": {
        "title": "隐私政策",
        "source": SITE / "data" / "legal" / "privacy_policy.md",
    },
    "terms": {
        "title": "用户协议",
        "source": SITE / "data" / "legal" / "user_agreement.md",
    },
}

# 协议页由 site/data/legal/ 现场生成，模板本身不部署。
# 社区邀请页同理：community.template.html 只当模板，逐栏目渲染成
# dist/community/<slug>.html（数据真源是 site/data/communities.json）。
# 缠论读书会也一样：chan.template.html + site/data/chan-lessons.json
# 渲染成 dist/chan/index.html，正文数据由 tools/extract_chan.py 从 Word 抽出。
TEMPLATES = {"legal.template.html", "community.template.html", "chan.template.html"}


def site_html_sources() -> list[pathlib.Path]:
    """要渲染的页面源文件：site/ 及其子目录（app/、trade/），排除产物与模板。

    dist/ 是构建输出，必须排除，否则会把自己当输入再渲染一遍。
    """
    out = []
    for p in sorted(SITE.rglob("*.html")):
        rel = p.relative_to(SITE)
        if rel.parts[0] in {"dist", ".freebuff"}:
            continue
        if p.name in TEMPLATES or p.name.endswith(".partial.html"):
            continue
        out.append(p)
    return out


def whiteboard_ui_html() -> str:
    """所有带站内顶栏的页面共用的白板界面片段（不含脚本 / 样式标签）。"""
    return (SITE / "whiteboard.partial.html").read_text(encoding="utf-8").rstrip()


def inject_whiteboard_page(out: str, rel: str, asset_ver: str) -> str:
    """给带顶栏的页面统一注入白板样式、界面和脚本；缠论页已自带时不重复。"""
    if 'class="topnav"' not in out or 'id="cwbOpenTop"' not in out:
        return out
    if "chan-whiteboard.css" not in out:
        out = out.replace(
            "</head>",
            f'<link rel="stylesheet" href="{rel}assets/chan-whiteboard.css?v={asset_ver}">\n</head>',
            1,
        )
    if 'id="cwb"' not in out:
        out = out.replace("</body>", whiteboard_ui_html() + "\n</body>", 1)
    if "js/chan-whiteboard.js" not in out:
        out = out.replace(
            "</body>",
            f'<script src="{rel}assets/js/chan-whiteboard.js?v={asset_ver}" defer></script>\n</body>',
            1,
        )
    return out


# --------------------------------------------------------------------------
# 读取
# --------------------------------------------------------------------------


def load_config() -> dict:
    return json.loads(CONFIG_PATH.read_text(encoding="utf-8"))


def read_release() -> dict:
    """读 site/release.json：官网当前对外发布的版本信息。

    发版由 tools/update_site.py --apk ... --version x.y.z+NN 写入，
    单独改页面内容不需要动它。
    """
    if not RELEASE_PATH.is_file():
        raise SystemExit("缺 site/release.json，先跑：python tools/update_site.py --help")
    data = json.loads(RELEASE_PATH.read_text(encoding="utf-8"))
    version = str(data.get("version") or "").strip()
    code = data.get("versionCode")
    if not version or not isinstance(code, int):
        raise SystemExit("site/release.json 的 version / versionCode 不完整")
    return data


def _read_axml_strings(data: bytes) -> list[str]:
    """取出 AXML 首个字符串池里的全部字符串。"""
    if len(data) < 8 or int.from_bytes(data[0:2], "little") != 0x0003:
        return []

    strings: list[str] = []
    pos = 8  # 跳过 XML 文档头
    while pos + 8 <= len(data):
        ctype = int.from_bytes(data[pos : pos + 2], "little")
        chunk_size = int.from_bytes(data[pos + 4 : pos + 8], "little")
        if chunk_size < 8 or pos + chunk_size > len(data):
            break

        if ctype == 0x0001:  # RES_STRING_POOL_TYPE
            count = int.from_bytes(data[pos + 8 : pos + 12], "little")
            flags = int.from_bytes(data[pos + 16 : pos + 20], "little")
            strings_start = int.from_bytes(data[pos + 20 : pos + 24], "little")
            # 偏移表紧跟 28 字节的块头。
            offsets_at = pos + 28
            is_utf8 = bool(flags & 0x80)

            for i in range(count):
                at = offsets_at + i * 4
                if at + 4 > pos + chunk_size:
                    break
                off = int.from_bytes(data[at : at + 4], "little")
                p = pos + strings_start + off
                if p + 2 > len(data):
                    strings.append("")
                    continue
                if is_utf8:
                    # UTF-8：u8 utf16 长度、u8 utf8 长度、字节、0x00
                    n8 = data[p + 1]
                    strings.append(data[p + 2 : p + 2 + n8].decode("utf-8", "replace"))
                else:
                    # UTF-16：u16 字符数、内容、0x0000
                    n16 = int.from_bytes(data[p : p + 2], "little")
                    strings.append(
                        data[p + 2 : p + 2 + n16 * 2].decode("utf-16-le", "replace")
                    )
            return strings

        pos += chunk_size
    return []


def apk_version_code(path: pathlib.Path) -> int | None:
    """从 APK 的 AndroidManifest.xml 里读 manifest 节点的 versionCode。

    AndroidManifest.xml 是 AXML 二进制格式：这里按块结构取出字符串池，
    再遍历 START_ELEMENT 的属性表，找 name 为 versionCode 的那一项，
    取其 typedValue.data。取不到返回 None，由调用方决定是否算硬错误。
    """
    try:
        with zipfile.ZipFile(path) as zf:
            data = zf.read("AndroidManifest.xml")
    except (KeyError, zipfile.BadZipFile, OSError):
        return None

    strings = _read_axml_strings(data)
    if not strings:
        return None

    def s(idx: int) -> str:
        return strings[idx] if 0 <= idx < len(strings) else ""

    pos = 8
    while pos + 8 <= len(data):
        ctype = int.from_bytes(data[pos : pos + 2], "little")
        chunk_size = int.from_bytes(data[pos + 4 : pos + 8], "little")
        if chunk_size < 8 or pos + chunk_size > len(data):
            break

        # START_ELEMENT: 头 16 字节后是 attr 起始/大小/个数，再跟属性表。
        if ctype == 0x0102:
            name_idx = int.from_bytes(data[pos + 20 : pos + 24], "little")
            attr_start = int.from_bytes(data[pos + 24 : pos + 26], "little")
            attr_size = int.from_bytes(data[pos + 26 : pos + 28], "little")
            attr_count = int.from_bytes(data[pos + 28 : pos + 30], "little")

            if s(name_idx) == "manifest" and attr_size >= 20:
                base = pos + 16 + attr_start
                for i in range(attr_count):
                    a = base + i * attr_size
                    if a + 20 > len(data):
                        break
                    attr_name = s(int.from_bytes(data[a + 4 : a + 8], "little"))
                    if attr_name == "versionCode":
                        return int.from_bytes(data[a + 16 : a + 20], "little")

        pos += chunk_size
    return None


def copy_assets() -> None:
    """把 site/assets 复制到 dist，并把截图归一化成 JPEG。

    源图只读不动（体积大、尺寸也略有出入），产物统一成 852x1846 的
    JPEG q88：实测比原 PNG 小约 88%，且全平台支持，页面不会因为四张
    截图进 6MB 而拖慢首屏。HTML 里引用的是 shot-*.jpg。
    """
    if not _HAS_PIL:
        raise SystemExit(
            "缺 Pillow，无法压缩截图：pip install pillow\n"
            "（缺了它页面会引用不到 shot-*.jpg）"
        )

    dest = DIST / "assets"
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(SITE / "assets", dest)

    sources = list(dest.glob("shot-*.png")) + list(dest.glob("shot-*.jpg"))
    if not sources:
        print("提示      没有 shot-*.png/jpg，截图位将为空")

    for src in sorted(sources):
        target = dest / (src.stem + ".jpg")
        try:
            im = Image.open(src).convert("RGB")
        except (OSError, Image.UnidentifiedImageError) as exc:
            print(f"警告      跳过无法读取的截图 {src.name}（{exc}）")
            continue
        if im.size != SHOT_SIZE:
            im = im.resize(SHOT_SIZE, Image.LANCZOS)
        im.save(
            target,
            format="JPEG",
            quality=SHOT_QUALITY,
            optimize=True,
            progressive=True,
        )
        before = src.stat().st_size / 1024
        after = target.stat().st_size / 1024
        print(f"截图      {src.name} -> {target.name}   {before:.0f} -> {after:.0f} KB")
        if src != target and src.exists():
            src.unlink()


# 截图归一化尺寸与质量，须与 site.css 里的 aspect-ratio 保持一致。
SHOT_SIZE = (852, 1846)
SHOT_QUALITY = 88


def find_apk(explicit: str | None) -> pathlib.Path:
    if explicit:
        p = pathlib.Path(explicit)
        if not p.is_absolute():
            p = pathlib.Path.cwd() / p
        if not p.is_file():
            raise SystemExit(f"指定的 APK 不存在：{p}")
        return p
    if DEFAULT_APK.is_file():
        return DEFAULT_APK
    raise SystemExit(
        "site/downloads/huideng.apk 不存在。发新版请运行：\n"
        "  python tools/update_site.py --apk <App 打出来的 apk> --version x.y.z+NN\n"
        "或本次临时用 --apk 指定安装包路径。"
    )


def human_size(n: int) -> str:
    return f"{n / 1024 / 1024:.1f} MB"


def sha256_of(path: pathlib.Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------
# Markdown → HTML
# --------------------------------------------------------------------------


def inline_md(text: str) -> str:
    out = html.escape(text, quote=False)
    out = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", out)
    out = re.sub(
        r"\[([^\]]+)\]\(([^)]+)\)",
        r'<a href="\2">\1</a>',
        out,
    )
    return out


def _strip_legal_banner(md: str) -> str:
    """去掉协议开头的标题与生效日期行。

    这两处在页面模板里已经各有一处（页头大标题 + 生效日期徽章），
    正文里再出现一次就是重复。这里只动开头两行，正文内容不改。
    """
    lines = md.splitlines()
    i = 0
    # 跳过 md 允许的、开头那行之下的空行
    while i < len(lines) and not lines[i].strip():
        i += 1
    if i < len(lines) and re.match(r"^#\s+", lines[i].strip()):
        i += 1
    while i < len(lines) and not lines[i].strip():
        i += 1
    # 生效日期独占一行，或被整行加粗
    if i < len(lines) and re.search(r"生效日期", lines[i]):
        i += 1
    return "\n".join(lines[i:]).strip("\n")


def md_to_html(md: str) -> str:
    """把协议 md 转成 HTML。

    只覆盖这两份文件实际用到的语法：一到三级标题、有序/无序列表、
    加粗、行内链接、段落。够用即可，不引第三方库。
    """
    out: list[str] = []
    list_kind: str | None = None

    def close_list() -> None:
        nonlocal list_kind
        if list_kind:
            out.append(f"</{list_kind}>")
            list_kind = None

    body = _strip_legal_banner(md)

    for raw in body.splitlines():
        line = raw.rstrip()
        stripped = line.strip()

        if not stripped:
            close_list()
            continue

        m = re.match(r"^(#{1,6})\s+(.*)$", stripped)
        if m:
            close_list()
            level = min(len(m.group(1)), 3)
            out.append(f"<h{level}>{inline_md(m.group(2))}</h{level}>")
            continue

        m = re.match(r"^(\d+)[.)]\s+(.*)$", stripped)
        if m:
            if list_kind != "ol":
                close_list()
                out.append("<ol>")
                list_kind = "ol"
            out.append(f"<li>{inline_md(m.group(2))}</li>")
            continue

        m = re.match(r"^[-*+]\s+(.*)$", stripped)
        if m:
            if list_kind != "ul":
                close_list()
                out.append("<ul>")
                list_kind = "ul"
            out.append(f"<li>{inline_md(m.group(1))}</li>")
            continue

        close_list()
        out.append(f"<p>{inline_md(stripped)}</p>")

    close_list()
    return "\n".join(out)


def legal_updated(md: str) -> str:
    m = re.search(r"生效日期[:：]\s*(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日", md)
    if m:
        return f"{m.group(1)} 年 {int(m.group(2))} 月 {int(m.group(3))} 日"
    return ""


def write_qr(target: pathlib.Path, url: str) -> str:
    """生成下载页二维码 PNG。指向 download.html 这类固定地址，永不过期。"""
    try:
        import segno
    except ImportError:
        return ""
    qr = segno.make(url, error="m")
    qr.save(target, scale=10, border=3, dark="#1A1A1A", light="#FFFFFF")
    return url


# --------------------------------------------------------------------------
# 片段
# --------------------------------------------------------------------------


def beian_html(config: dict) -> str:
    """页脚备案号片段：ICP 备案号链工信部，公安备案号链公安部查询页。

    两个来源都是 site.config.json 的可选字段；谁没填就不渲染，
    保证备案下来之前（之后）站点都能随时构建。
    """
    parts: list[str] = []
    icp = (config.get("icpNumber") or "").strip()
    if icp:
        parts.append(
            f'<a href="https://beian.miit.gov.cn/" target="_blank" '
            f'rel="noopener noreferrer">{html.escape(icp)}</a>'
        )
    police = (config.get("policeRecordNumber") or "").strip()
    if police:
        # 公安备案号如「豫公网安备 41010202026XXX号」；
        # 记录码取备案号尾部数字（公安查询系统的 recordcode）。
        m = re.search(r"(\d{6,})", police.replace(" ", ""))
        code = m.group(1) if m else ""
        parts.append(
            f'<a href="https://beian.mps.gov.cn/#/query/webSearch?code={code}" '
            f'target="_blank" rel="noopener noreferrer">{html.escape(police)}</a>'
        )
    return "&nbsp;·&nbsp;".join(parts)


def render_log(releases: list[dict], latest: str) -> str:
    items = []
    for i, r in enumerate(releases):
        is_latest = r["version"] == latest
        cls = "log__item log__item--latest" if is_latest else "log__item"
        badge = '<span class="log__badge">当前版本</span>' if is_latest else ""
        items.append(
            f'<div class="{cls}">'
            f'<div class="log__ver">'
            f"<h3>v{html.escape(r['version'])}</h3>{badge}"
            f'<span class="log__date">{html.escape(r.get("date", ""))}</span>'
            f"</div>"
            f'<div class="log__body">{html.escape(r.get("notes", ""))}</div>'
            f"</div>"
        )
    return "\n".join(items)


# --------------------------------------------------------------------------
# 社区邀请页（八大宗派 + 十二法门，共 20 页）
#
# 数据真源是本仓库自带的 site/data/communities.json 与 site/assets/sect/*.png，
# 不再读 App 仓库。改栏目只需改 JSON，然后重跑：
#   python tools/build_site.py --sync
# --------------------------------------------------------------------------

COMMUNITY_TPL = SITE / "community.template.html"


def cloud_api() -> tuple[str, str]:
    """云函数网关地址与匿名凭证。

    社区邀请页、帖子分享页（site/post.html）都由浏览器直接调公开接口，
    这里取 site/site.config.json 的 api 段，避免两处写死。
    换环境 / 换 key 时与 App 的 lib/cloudbase_config.dart 一起改。
    """
    cfg = load_config().get("api") or {}
    env_id = (cfg.get("envId") or "").strip()
    api_key = (cfg.get("accessKey") or "").strip()
    if not env_id or not api_key:
        raise SystemExit("site/site.config.json 缺少 api.envId / api.accessKey")
    return (
        f"https://{env_id}.api.tcloudbasegateway.com/v1/functions/api",
        api_key,
    )


def load_communities() -> list[dict]:
    """读 site/data/communities.json：20 个栏目落地页的全部字段。"""
    path = SITE / "data" / "communities.json"
    if not path.is_file():
        raise SystemExit(f"缺 {path.relative_to(ROOT)}")
    data = json.loads(path.read_text(encoding="utf-8"))
    items = data.get("communities") or []
    if len(items) != 20:
        raise SystemExit(f"communities.json 的栏目数不是 20：{len(items)}")
    slugs = [c["slug"] for c in items]
    if len(set(slugs)) != len(slugs):
        raise SystemExit("communities.json 里 slug 有重复")
    for c in items:
        if not (SITE / c["icon"]).is_file():
            raise SystemExit(f"社区图标不存在：{(SITE / c['icon']).relative_to(ROOT)}")
    return items


def build_communities(common: dict) -> int:
    """渲染 20 页邀请页到 dist/community/，并把各自图标复制到 dist/assets/sect/。"""
    communities = load_communities()
    tpl = COMMUNITY_TPL.read_text(encoding="utf-8")

    icon_out = DIST / "assets" / "sect"
    icon_out.mkdir(parents=True, exist_ok=True)
    page_out = DIST / "community"
    page_out.mkdir(parents=True, exist_ok=True)

    for c in communities:
        # publishable key 本就是给客户端匿名用的（APK 里同样明文），
        # 放进页面只影响「谁都能调公开接口」——与 App 的权限面一致。
        values = {
            **common,
            "NAME": c["name"],
            "SLUG": c["slug"],
            "DESC": html.escape(c["desc"], quote=True),
            "INTRO": html.escape(c["intro"], quote=True),
            "ICON": f"../assets/sect/{c['slug']}.png",
            "DOWNLOAD_HREF": "../download.html",
            "COMMUNITY_KEY": f"{c['name']}社区",
        }
        out = tpl
        for key, value in values.items():
            out = out.replace("{{" + key + "}}", str(value))
        left = sorted(set(re.findall(r"\{\{([A-Z_]+)\}\}", out)))
        if left:
            raise SystemExit(f"community/{c['slug']}.html 还有未替换的占位符：{left}")
        (page_out / f"{c['slug']}.html").write_text(out, encoding="utf-8")
        shutil.copy2(SITE / c["icon"], icon_out / f"{c['slug']}.png")

    print(f"社区页    {len(communities)} 页 -> community/<slug>.html")
    return len(communities)


# --------------------------------------------------------------------------
# 全站侧边栏导航：顶部菜单栏统一改成左侧可折叠侧边栏
# --------------------------------------------------------------------------

SIDE_ICONS = {
    "trade": '<path d="M4 19.5V4.5"/><path d="M4 19.5h16"/><path d="M7.5 15.5l4-4.5 3 3 4.5-6"/>',
    "chan": (
        '<path d="M12 6.6C10.5 5.3 8.4 4.7 5.6 4.7V18c2.8 0 4.9.6 6.4 1.9'
        ' 1.5-1.3 3.6-1.9 6.4-1.9V4.7c-2.8 0-4.9.6-6.4 1.9Z"/><path d="M12 6.6V20"/>'
    ),
    "stocks": (
        '<circle cx="10.4" cy="10.4" r="6.2"/><path d="m15.1 15.1 4.7 4.7"/>'
        '<path d="m7.4 12.6 1.9-2.4 1.7 1.4 2.1-3"/>'
    ),
    "app": (
        '<path d="M12 3.6 20 7.3l-8 3.7-8-3.7z"/><path d="M4 12l8 3.7 8-3.7"/>'
        '<path d="M4 16.4l8 3.7 8-3.7"/>'
    ),
    "course": (
        '<path d="m3.5 9 8.5-4 8.5 4-8.5 4-8.5-4Z"/>'
        '<path d="M7 11.2V16c2.7 1.8 7.3 1.8 10 0v-4.8"/>'
        '<path d="M20.5 9v5"/>'
    ),
}

# 不是线条 SVG、而是用原图 alpha 做成的「可换色」图标：
# HTML 里只放一个 <span>，CSS 用 mask-image 显示形状、background-color: currentColor 上色，
# 这样默认 / 悬停 / 当前页 / 手机底部导航选中时都会跟着菜单文字一起变色。
ICON_MASKS = {
    "community": "assets/community-icon.png",
}

SIDE_LINKS = (
    ("community", "index.html", "缠学社区", ""),
    # 网课报名开关打开后，由顶部脚本去掉 hidden；独立夹在社区和缠中说禅之间，并做高亮强调。
    ("course", "pages/index.html", "网课报名", " hidden data-nav-course"),
    ("chan", "chan/index.html", "缠中说禅", ""),
    ("trade", "questions/index.html", "模拟练习", ""),
)

# 选股工具挂在「缠中说禅」二级菜单里；移动端从底部面板进入。
STOCK_TOOLS = (
    ("short", "短线走势类型", "筛选分钟级别的短线机会", "stocks/short/index.html"),
    ("mid", "中线临界点", "寻找中长线即将启动的股票", "stocks/compare/#mid"),
    ("stock", "个股性价比", "同一板块个股性价比比较", "stocks/compare/#stock"),
    ("sector", "板块潜力", "找到有潜力的活跃板块", "stocks/compare/#sector"),
)

# 每个一级菜单的子菜单：link = 普通子项；group = 再展开一层的分组。
SIDE_SUBMENUS = {
    "chan": (
        {"kind": "link", "slug": "lessons", "name": "股票108课", "href": "chan/index.html", "view": "chan"},
        {"kind": "group", "slug": "stocks", "name": "选股工具", "items": STOCK_TOOLS},
    ),
}

# 哪个页面高亮哪一项
# 交易复盘（review/index.html）不再进菜单：它现在挂在交易练习页右下角按钮上，
# 单独打开时高亮「交易练习」。
NAV_CURRENT = {
    "index.html": "community",
    "review/index.html": "trade",
    "chan/index.html": "chan",
    "pages/index.html": "course",
    "pages/admin.html": "course",
    "stocks/index.html": "chan",
    "stocks/short/index.html": "chan",
    "stocks/compare/index.html": "chan",
    "stocks/sector/index.html": "chan",
    "questions/index.html": "trade",
    "questions/detail.html": "community",
    "questions/user.html": "community",
}

# 子菜单里哪一项高亮（选股工具的四个子项 / 股票108课）。网课报名已改为独立一级入口。
NAV_SUB = {
    "chan/index.html": "lessons",
    "stocks/short/index.html": "short",
    "stocks/compare/index.html": "mid",
    "stocks/sector/index.html": "sector",
}

# 右上角头像 = 个人账户入口：不再在头像里展开菜单，账户 / 登录 / 换头像 /
# 绑定邮箱 / 消息 / 退出 / 安装到桌面全部在 /account/ 这个页面里。
# 头像是墨蓝圆底 + 灯金细环：没有上传过头像时显示姓氏首字；有自定义头像时图片
# 直接铺满圆内。头像先用浏览器缓存里的那张（换过头像的用户，切页不会闪回默认字）。
ACCOUNT_LINK = """<a class="topnav__account topnav__account--link" href="{rel}account/index.html" aria-label="个人账户" title="个人账户">
      <span class="topnav__account-avatar" id="navAvatarDisc" data-initial="未">
        <img src="{rel}assets/icon.png" alt="">
        <span class="topnav__account-badge" id="navAvatarBadge" hidden></span>
        <span class="topnav__account-badge topnav__account-badge--signup" id="navAvatarSignupBadge" hidden></span>
      </span>
      <span class="topnav__account-text">
        <span class="topnav__account-name" id="navAccountName">未登录</span>
        <span class="topnav__account-role" id="navAccountRole">登录</span>
      </span>
    </a>
    <nav class="topnav__adminmenu" id="topnavAdminMenu" aria-label="管理员入口">
      <a href="{rel}account/course-admin.html">课程管理</a>
      <a href="{rel}account/admin.html">成员管理</a>
      <a href="{rel}pages/admin.html">报名管理</a>
    </nav>"""

ACCOUNT_AVATAR_SCRIPT = """<script>
  (function () {
    var HEADER_IDENTITY_KEY = 'huideng.trade.headerIdentity';
    var COURSE_MENU_KEY = 'huideng.trade.courseMenuOpen.v1';
    var avatarUnreadN = 0;
    var avatarSignupN = 0;
    // 资源点节省：页头这些自动请求很容易每次开页都打一遍，按 TTL 缓存到本地。
    var UNREAD_CACHE_KEY = 'huideng.trade.unreadCache.v1';
    var SIGNUP_CACHE_KEY = 'huideng.trade.signupCache.v1';
    var ACCOUNT_CACHE_KEY = 'huideng.trade.headerAccount.v1';
    var COURSE_CHECK_KEY = 'huideng.trade.courseMenuCheckedAt.v1';
    var UNREAD_TTL_MS = 60000;
    var SIGNUP_TTL_MS = 60000;
    var ACCOUNT_TTL_MS = 30 * 60 * 1000;
    var COURSE_TTL_MS = 3 * 60 * 1000;
    function readCacheObj(key) {
      try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch (e) { return null; }
    }
    function writeCacheObj(key, obj) {
      try { localStorage.setItem(key, JSON.stringify(obj)); } catch (e) {}
    }
    function beijingTodayKey() {
      return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    }
    function headerInitial(name) {
      var raw = String(name || '').trim();
      return raw ? raw.charAt(0).toUpperCase() : '未';
    }
    function syncHeaderAvatarText() {
      var disc = document.getElementById('navAvatarDisc');
      var nameEl = document.getElementById('navAccountName');
      if (disc) disc.setAttribute('data-initial', headerInitial(nameEl ? nameEl.textContent : ''));
    }
    function syncAvatarBadgeLabel() {
      var link = document.querySelector('.topnav__account--link');
      if (!link) return;
      var parts = [];
      if (avatarUnreadN > 0) parts.push(avatarUnreadN + ' 条未读消息');
      if (avatarSignupN > 0) parts.push(avatarSignupN + ' 条新报名待处理');
      var nameEl = document.getElementById('navAccountName');
      var roleEl = document.getElementById('navAccountRole');
      var who = nameEl && nameEl.textContent && nameEl.textContent !== '未登录'
        ? nameEl.textContent + (roleEl && roleEl.textContent ? ' · ' + roleEl.textContent : '')
        : '个人账户';
      link.setAttribute('aria-label', parts.length ? who + '，' + parts.join('，') : who);
      link.title = parts.length ? who + ' · ' + parts.join(' · ') : who;
    }
    function applyAvatarUnreadBadge(count) {
      var badge = document.getElementById('navAvatarBadge');
      if (!badge) return;
      avatarUnreadN = Math.max(0, Number(count) || 0);
      if (!avatarUnreadN) {
        badge.hidden = true;
        badge.textContent = '';
      } else {
        badge.hidden = false;
        badge.textContent = avatarUnreadN > 99 ? '99+' : String(avatarUnreadN);
      }
      var unreadTokenNow = getUnreadToken();
      if (unreadTokenNow) {
        writeCacheObj(UNREAD_CACHE_KEY, { token: unreadTokenNow, count: avatarUnreadN, at: Date.now() });
      }
      syncAvatarBadgeLabel();
    }
    window.setAvatarUnreadBadge = applyAvatarUnreadBadge;
    function applyAvatarSignupBadge(count) {
      var badge = document.getElementById('navAvatarSignupBadge');
      if (!badge) return;
      avatarSignupN = Math.max(0, Number(count) || 0);
      if (!avatarSignupN) {
        badge.hidden = true;
        badge.textContent = '';
      } else {
        badge.hidden = false;
        badge.textContent = avatarSignupN > 99 ? '99+' : String(avatarSignupN);
      }
      var signupTokenNow = getUnreadToken();
      if (signupTokenNow && window.__headerIsAdmin === true) {
        writeCacheObj(SIGNUP_CACHE_KEY, { token: signupTokenNow, count: avatarSignupN, at: Date.now() });
      }
      syncAvatarBadgeLabel();
    }
    window.setAvatarSignupBadge = applyAvatarSignupBadge;
    var unreadInFlight = false;
    var unreadLastAt = 0;
    function getUnreadToken() {
      try { return localStorage.getItem('huideng.trade.token') || ''; } catch (e) { return ''; }
    }
    function refreshAvatarUnread(force) {
      var token = getUnreadToken();
      if (!token) { applyAvatarUnreadBadge(0); return; }
      if (window.__avatarBadgeFromAccount) return;
      if (unreadInFlight) return;
      if (!force) {
        var unreadCache = readCacheObj(UNREAD_CACHE_KEY);
        if (unreadCache && unreadCache.token === token && Date.now() - unreadCache.at < UNREAD_TTL_MS) {
          applyAvatarUnreadBadge(unreadCache.count);
          unreadLastAt = unreadCache.at;
          return;
        }
      }
      if (!force && Date.now() - unreadLastAt < 8000) return;
      unreadInFlight = true;
      unreadLastAt = Date.now();
      fetch('{{API_URL}}', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer {{API_KEY}}',
          'x-device-id': 'web'
        },
        body: JSON.stringify({ action: 'qaUnread', token: token })
      }).then(function (res) { return res.json(); }).then(function (j) {
        if (j && j.ok && getUnreadToken() === token && !window.__avatarBadgeFromAccount) {
          applyAvatarUnreadBadge(j.count);
        }
      }).catch(function () {}).then(function () {
        unreadInFlight = false;
        if (getUnreadToken() !== token) refreshAvatarUnread(true);
      });
    }
    window.refreshAvatarUnread = refreshAvatarUnread;
    var signupInFlight = false;
    var signupLastAt = 0;
    function refreshAvatarSignupBadge(force) {
      if (window.__avatarSignupBadgeFromAccount) return;
      var token = getUnreadToken();
      if (!token || window.__headerIsAdmin !== true) { applyAvatarSignupBadge(0); return; }
      if (signupInFlight) return;
      if (!force) {
        var signupCache = readCacheObj(SIGNUP_CACHE_KEY);
        if (signupCache && signupCache.token === token && Date.now() - signupCache.at < SIGNUP_TTL_MS) {
          applyAvatarSignupBadge(signupCache.count);
          signupLastAt = signupCache.at;
          return;
        }
      }
      if (!force && Date.now() - signupLastAt < 8000) return;
      signupInFlight = true;
      signupLastAt = Date.now();
      fetch('{{API_URL}}', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer {{API_KEY}}',
          'x-device-id': 'web'
        },
        body: JSON.stringify({ action: 'tradeCourseAdminPendingCount', token: token })
      }).then(function (res) { return res.json(); }).then(function (j) {
        if (j && j.ok && getUnreadToken() === token && !window.__avatarSignupBadgeFromAccount) {
          applyAvatarSignupBadge(j.pendingCount);
        }
      }).catch(function () {}).then(function () {
        signupInFlight = false;
        if (getUnreadToken() !== token) refreshAvatarSignupBadge(true);
      });
    }
    window.refreshAvatarSignupBadge = refreshAvatarSignupBadge;
    function applyHeaderAccountIdentity(account) {
      var nameEl = document.getElementById('navAccountName');
      var roleEl = document.getElementById('navAccountRole');
      var link = document.querySelector('.topnav__account--link');
      // 只有账号 randeng 的管理员头像才有下拉入口；其他账号不加 class、不显示任何弹出。
      try {
        document.documentElement.classList.toggle(
          'is-randeng-admin',
          String((account && account.username) || '').trim().toLowerCase() === 'randeng'
        );
      } catch (e) {}
      if (!nameEl || !roleEl) return;
      if (!account || !account.username) {
        nameEl.textContent = '未登录';
        roleEl.textContent = '登录';
        if (link) link.classList.remove('is-annual-member', 'is-member-soon', 'is-member-expired');
        syncHeaderAvatarText();
        syncAvatarBadgeLabel();
        try { localStorage.removeItem(HEADER_IDENTITY_KEY); } catch (e) {}
        return;
      }
      var raw = String(account.username || '').trim();
      var isTeacher = String(account.uid || '') === '2083489432081543168' || raw.toLowerCase() === 'randeng';
      var displayName = isTeacher ? '李艳坤' : raw;
      var isAdmin = account.isAdmin === true;
      var roleLabel = isAdmin ? '年度会员' : (isTeacher ? '老师' : (account.member === true ? '学员' : '普通账户'));
      var memberState = '';
      // 管理员始终只显示「年度会员」；普通年度会员按服务期显示状态。
      // 剩余 <= 7 天（含当天到期、不含已过期）显示「会员即将到期」，过期显示「会员已过期」。
      if (isAdmin) {
        memberState = 'active';
      } else if (account.member === true) {
        var expiry = String(account.serviceExpiresOn || '').trim();
        var expiryMs = /^\\d{4}-\\d{2}-\\d{2}$/.test(expiry) ? Date.parse(expiry + 'T00:00:00Z') : NaN;
        var todayMs = Date.parse(beijingTodayKey() + 'T00:00:00Z');
        if (isFinite(expiryMs)) {
          var daysLeft = Math.round((expiryMs - todayMs) / 86400000);
          if (daysLeft < 0) {
            roleLabel = '会员已过期';
            memberState = 'expired';
          } else if (daysLeft <= 7) {
            roleLabel = '会员即将到期';
            memberState = 'soon';
          } else {
            roleLabel = '年度会员';
            memberState = 'active';
          }
        }
      }
      nameEl.textContent = displayName;
      roleEl.textContent = roleLabel;
      if (link) {
        link.classList.toggle('is-annual-member', memberState === 'active');
        link.classList.toggle('is-member-soon', memberState === 'soon');
        link.classList.toggle('is-member-expired', memberState === 'expired');
      }
      syncHeaderAvatarText();
      if (typeof account.isAdmin === 'boolean') {
        try {
          localStorage.setItem(HEADER_IDENTITY_KEY, JSON.stringify({
            name: displayName,
            role: roleEl.textContent,
            memberState: memberState
          }));
        } catch (e) {}
      }
      syncAvatarBadgeLabel();
    }
    window.setHeaderAccountIdentity = applyHeaderAccountIdentity;
    function setCourseMenuVisible(open) {
      var on = open === true;
      var links = document.querySelectorAll('[data-nav-course]');
      for (var i = 0; i < links.length; i += 1) links[i].hidden = !on;
      try { localStorage.setItem(COURSE_MENU_KEY, on ? '1' : '0'); } catch (e) {}
    }
    window.setCourseMenuVisible = setCourseMenuVisible;
    var courseMenuInFlight = false;
    function refreshCourseMenu() {
      if (courseMenuInFlight) return;
      var cachedMenu = null;
      var lastCheck = 0;
      try {
        cachedMenu = localStorage.getItem(COURSE_MENU_KEY);
        lastCheck = Number(localStorage.getItem(COURSE_CHECK_KEY)) || 0;
      } catch (e) {}
      // 3 分钟内已经问过报名开关就不再问（网课报名页自己有 courseInfo，会拿最新值）。
      if (cachedMenu !== null && Date.now() - lastCheck < COURSE_TTL_MS) return;
      courseMenuInFlight = true;
      fetch('{{API_URL}}', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer {{API_KEY}}',
          'x-device-id': 'web'
        },
        body: JSON.stringify({ action: 'courseInfo' })
      }).then(function (res) { return res.json(); }).then(function (j) {
        if (j && j.ok) {
          setCourseMenuVisible(j.registrationOpen === true);
          try { localStorage.setItem(COURSE_CHECK_KEY, String(Date.now())); } catch (e) {}
        }
      }).catch(function () {}).then(function () {
        courseMenuInFlight = false;
      });
    }
    try {
      // 先按上次开关状态同步恢复菜单，避免每次切页都先隐藏再等 courseInfo 回来突然闪出。
      try {
        var cachedCourseMenu = localStorage.getItem(COURSE_MENU_KEY);
        if (cachedCourseMenu === '1') setCourseMenuVisible(true);
        else if (cachedCourseMenu === '0') setCourseMenuVisible(false);
      } catch (e) {}
      var img = document.querySelector('.topnav__account img');
      var cached = localStorage.getItem('huideng.trade.avatar');
      if (img && cached) img.src = cached;
      refreshCourseMenu();
      // 页头脚本执行时，手机底部导航 <nav class="bottomnav"> 还没被解析出来；
      // 缓存命中时上面那次同步只会改到顶栏链接，底部「网课报名」会一直带着 hidden。
      // DOM 解析完后再同步一次，底栏链接才会恢复正常显示 / 隐藏。
      function syncCourseMenuAfterDomReady() {
        try {
          var state = localStorage.getItem(COURSE_MENU_KEY);
          if (state === '1') setCourseMenuVisible(true);
          else if (state === '0') setCourseMenuVisible(false);
        } catch (e) {}
      }
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', syncCourseMenuAfterDomReady);
      } else {
        syncCourseMenuAfterDomReady();
      }
      var token = localStorage.getItem('huideng.trade.token') || '';
      if (token) {
        try {
          var savedIdentity = JSON.parse(localStorage.getItem(HEADER_IDENTITY_KEY) || 'null');
          var savedName = document.getElementById('navAccountName');
          var savedRole = document.getElementById('navAccountRole');
          if (savedIdentity && savedIdentity.name && savedIdentity.role && savedName && savedRole) {
            savedName.textContent = savedIdentity.name;
            savedRole.textContent = savedIdentity.role;
            var savedLink = document.querySelector('.topnav__account--link');
            var savedState = savedIdentity.memberState ||
              (savedIdentity.annual === true || savedIdentity.role === '年度会员' ? 'active' :
                (savedIdentity.role === '会员即将到期' ? 'soon' : (savedIdentity.role === '会员已过期' ? 'expired' : '')));
            if (savedLink) {
              savedLink.classList.toggle('is-annual-member', savedState === 'active');
              savedLink.classList.toggle('is-member-soon', savedState === 'soon');
              savedLink.classList.toggle('is-member-expired', savedState === 'expired');
            }
          } else {
            var savedUser = String(localStorage.getItem('huideng.trade.user') || '').trim();
            if (savedUser && savedName && savedRole) {
              var savedTeacher = savedUser.toLowerCase() === 'randeng';
              savedName.textContent = savedTeacher ? '李艳坤' : savedUser;
              savedRole.textContent = savedTeacher ? '老师' : '学员';
              var savedLinkPlain = document.querySelector('.topnav__account--link');
              if (savedLinkPlain) savedLinkPlain.classList.remove('is-annual-member', 'is-member-soon', 'is-member-expired');
            }
          }
          syncHeaderAvatarText();
          syncAvatarBadgeLabel();
        } catch (e) {}
      }
      refreshAvatarUnread(false);
      window.__headerIsAdmin = false;
      refreshAvatarSignupBadge(false);
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden) {
          refreshAvatarUnread(false);
          refreshAvatarSignupBadge(false);
        }
      });
      window.addEventListener('focus', function () {
        refreshAvatarUnread(false);
        refreshAvatarSignupBadge(false);
      });
      window.addEventListener('pageshow', function () {
        refreshAvatarUnread(false);
        refreshAvatarSignupBadge(false);
      });
      window.addEventListener('storage', function (e) {
        if (e && e.key === 'huideng.trade.token') {
          refreshAvatarUnread(true);
          refreshAvatarSignupBadge(true);
        }
      });
      if (!token) {
        applyAvatarUnreadBadge(0);
        applyAvatarSignupBadge(0);
        applyHeaderAccountIdentity(null);
        return;
      }
      var cachedAccount = readCacheObj(ACCOUNT_CACHE_KEY);
      if (cachedAccount && cachedAccount.token === token && cachedAccount.account &&
          Date.now() - cachedAccount.at < ACCOUNT_TTL_MS) {
        applyHeaderAccountIdentity(cachedAccount.account);
        window.__headerIsAdmin = cachedAccount.account.isAdmin === true;
        refreshAvatarSignupBadge(false);
        return;
      }
      fetch('{{API_URL}}', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer {{API_KEY}}',
          'x-device-id': 'web'
        },
        body: JSON.stringify({ action: 'tradeAccountGet', token: token })
      }).then(function (res) { return res.json(); }).then(function (j) {
        if (j && j.ok && j.account) {
          applyHeaderAccountIdentity(j.account);
          window.__headerIsAdmin = j.account.isAdmin === true;
          writeCacheObj(ACCOUNT_CACHE_KEY, { token: token, account: j.account, at: Date.now() });
          refreshAvatarSignupBadge(false);
        } else if (j && !j.ok) {
          applyHeaderAccountIdentity(null);
          window.__headerIsAdmin = false;
          applyAvatarSignupBadge(0);
        }
      }).catch(function () {});
    } catch (e) {}
  })();
</script>"""


TOPNAV_SCRIPT = """<script>
  (function () {
    var g = document.querySelector('[data-nav-group="chan"]');
    if (!g) return;
    var trigger = g.querySelector('[data-nav-toggle]');
    var subtoggles = g.querySelectorAll('[data-nav-subtoggle]');
    function setSub(btn, open) {
      var sg = btn.closest('[data-nav-subgroup]');
      if (!sg) return;
      sg.classList.toggle('is-open', open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    function closeSubs() {
      Array.prototype.forEach.call(subtoggles, function (b) { setSub(b, false); });
    }
    // 右侧放不下就翻到左侧，避免二级菜单被视口裁掉。
    function placeSub(btn) {
      var sg = btn.closest('[data-nav-subgroup]');
      if (!sg) return;
      sg.classList.remove('is-left');
      var rect = sg.getBoundingClientRect();
      var need = 318;
      var spaceRight = window.innerWidth - rect.right;
      var spaceLeft = rect.left;
      if (spaceRight < need && spaceLeft > spaceRight) sg.classList.add('is-left');
    }
    function set(open) {
      g.classList.toggle('is-open', open);
      if (trigger) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (!open) closeSubs();
    }
    // 选股工具是二级菜单：鼠标移上去才在右侧展开四个工具；触屏点一下也能展开。
    Array.prototype.forEach.call(subtoggles, function (b) {
      b.addEventListener('mouseenter', function () { placeSub(b); });
      b.addEventListener('focus', function () { placeSub(b); });
      b.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        placeSub(b);
        var sg = b.closest('[data-nav-subgroup]');
        setSub(b, !(sg && sg.classList.contains('is-open')));
      });
    });
    if (trigger) {
      // 点「缠中说禅」默认等同于点「股票108课」：首页切到缠论 pane，其它页跳到 108 课。
      trigger.addEventListener('click', function () {
        set(false);
        // 鼠标还停在触发项上时，先压住 :hover 展开，移开后再恢复。
        g.classList.add('is-dismissed');
      });
      trigger.addEventListener('focus', function () {
        trigger.setAttribute('aria-expanded', 'true');
      });
      trigger.addEventListener('blur', function () {
        if (!g.contains(document.activeElement)) set(false);
      });
      g.addEventListener('mouseenter', function () {
        trigger.setAttribute('aria-expanded', 'true');
      });
      g.addEventListener('mouseleave', function () {
        g.classList.remove('is-dismissed');
        if (!g.classList.contains('is-open') && !g.contains(document.activeElement)) {
          trigger.setAttribute('aria-expanded', 'false');
        }
      });
    }
    document.addEventListener('click', function (e) {
      if (g.contains(e.target)) return;
      if (g.contains(document.activeElement) && document.activeElement.blur) document.activeElement.blur();
      set(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (g.contains(document.activeElement) && document.activeElement.blur) document.activeElement.blur();
      set(false);
    });
  })();
</script>"""

NAVSHEET_SCRIPT = """<script>
  (function () {
    var sheet = document.getElementById('chanSheet');
    var trigger = document.querySelector('.bottomnav [data-nav-sheet]');
    if (!sheet || !trigger) return;
    function resetPanels() {
      var main = sheet.querySelector('[data-sheet-panel="main"]');
      if (main) main.hidden = false;
      Array.prototype.forEach.call(sheet.querySelectorAll('[data-sheet-panel="sub"]'), function (p) {
        p.hidden = true;
      });
    }
    function setSheet(open) {
      sheet.hidden = !open;
      trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
      document.documentElement.classList.toggle('navsheet-open', open);
      if (!open) resetPanels();
    }
    trigger.addEventListener('click', function (e) {
      // 手机端不跳走：直接往上弹「缠中说禅」的三个入口
      e.preventDefault();
      setSheet(true);
    });
    sheet.addEventListener('click', function (e) {
      var openBtn = e.target.closest('[data-sheet-open]');
      if (openBtn) {
        e.preventDefault();
        var slug = openBtn.getAttribute('data-sheet-open');
        var panel = sheet.querySelector('#sheet-panel-' + slug);
        var main = sheet.querySelector('[data-sheet-panel="main"]');
        if (panel && main) {
          main.hidden = true;
          panel.hidden = false;
        }
        return;
      }
      var back = e.target.closest('[data-sheet-back]');
      if (back) {
        e.preventDefault();
        resetPanels();
        return;
      }
      if (e.target.closest('[data-sheet-close]') || e.target.closest('.navsheet__item')) {
        setSheet(false);
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !sheet.hidden) setSheet(false);
    });
    window.addEventListener('resize', function () {
      if (!sheet.hidden && window.innerWidth > 760) setSheet(false);
    });
  })();
</script>"""


CHAN_WHITEBOARD_TOPBAR_BUTTON = (
    '<button type="button" class="topnav__wb" id="cwbOpenTop" aria-haspopup="dialog" '
    'aria-controls="cwb" aria-label="打开教学白板" title="打开教学白板">'
    '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" '
    'stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4.4" width="18" height="13.2" rx="2.2"/>'
    '<path d="M7 9h5.5M7 12.4h8.5"/><path d="m8.2 21 3.2-3.4M15.8 21l-3.2-3.4"/></svg>'
    '<span>白板</span></button>'
)


def render_side(common: dict, rel: str, current: str, extra: str = "", views: bool = False, sub: str = "") -> str:
    """渲染全站统一的顶部横向菜单。

    一级菜单：缠学社区 / 网课报名（报名开关开启后才显示）/ 缠中说禅 / 模拟练习。
    「网课报名」是独立一级入口，用实心绿底高亮，不再放进缠中说禅子菜单。
    「缠中说禅」带下拉子菜单：股票108课、选股工具（二级展开四个工具）。
    移动端（≤760px）换成底部导航，网课报名同样作为高亮的独立项；点「缠中说禅」从底部弹出子入口。
    """
    stock_slugs = {slug for slug, _name, _desc, _href in STOCK_TOOLS}
    stock_page = sub in stock_slugs

    items = []
    for key, href, label, extra_attrs in SIDE_LINKS:
        on = key == current
        attrs = f' data-nav="{key}"' + extra_attrs
        if views and key in {"trade", "chan"}:
            attrs += f' data-view="{key}"'
        if on:
            attrs += ' aria-current="page"'
        cls = "topnav__item is-on" if on else "topnav__item"
        if key == "course":
            cls += " topnav__item--course"
        if key in ICON_MASKS:
            icon = f'<span class="topnav__ico topnav__ico--{key}" aria-hidden="true"></span>'
        else:
            icon = (
                f'<svg class="topnav__ico" viewBox="0 0 24 24" aria-hidden="true" fill="none"'
                f' stroke="currentColor" stroke-width="1.7" stroke-linecap="round"'
                f' stroke-linejoin="round">{SIDE_ICONS[key]}</svg>'
            )
        if key != "chan":
            items.append(
                f'<a class="{cls}" href="{rel}{href}"{attrs} aria-label="{label}">'
                f'{icon}<span>{label}</span></a>'
            )
            continue

        sub_parts = []
        lessons_on = sub == "lessons"
        lessons_view = ' data-view="chan"' if views else ""
        lessons_cur = ' aria-current="page"' if lessons_on else ""
        lessons_cls = "topnav__subitem is-on" if lessons_on else "topnav__subitem"
        sub_parts.append(
            f'<a class="{lessons_cls}" role="menuitem" href="{rel}chan/index.html"'
            f' data-nav-sub="lessons"{lessons_view}{lessons_cur}><strong>股票108课</strong></a>'
        )

        subgroup_cls = "topnav__subgroup is-on" if stock_page else "topnav__subgroup"
        sub_parts.append(
            f'<div class="{subgroup_cls}" data-nav-subgroup="stocks">'
            '<button class="topnav__subhead" type="button" aria-haspopup="menu"'
            ' aria-expanded="false" aria-controls="nav-sub-stocks" data-nav-subtoggle>'
            '<strong>选股工具</strong>'
            '<svg class="topnav__subcaret" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
            ' stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            '<path d="m6 9 6 6 6-6"/></svg></button>'
            '<div class="topnav__subtools" id="nav-sub-stocks" role="group" aria-label="选股工具">'
        )
        for slug, name, desc, sub_href in STOCK_TOOLS:
            active = sub == slug
            tool_cls = "topnav__subitem is-on" if active else "topnav__subitem"
            tool_cur = ' aria-current="page"' if active else ""
            sub_parts.append(
                f'<a class="{tool_cls}" role="menuitem" href="{rel}{sub_href}"'
                f' data-nav-sub="{slug}"{tool_cur}><strong>{name}</strong>'
                f'<small>{desc}</small></a>'
            )
        sub_parts.append('</div></div>')

        caret = (
            '<svg class="topnav__caret" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
            ' stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
            '<path d="m7 10 5 5 5-5"/></svg>'
        )
        items.append(
            f'<div class="topnav__group" data-nav-group="{key}">'
            f'<a class="{cls} topnav__item--group" href="{rel}{href}"{attrs} data-nav-toggle'
            f' aria-haspopup="menu" aria-expanded="false" aria-label="{label}">'
            f'{icon}<span>{label}</span>{caret}</a>'
            f'<div class="topnav__sub" role="menu" aria-label="{label}子菜单">'
            + "".join(sub_parts) + '</div></div>'
        )
    menu = "\n      ".join(items)

    # 手机端底部 App 式导航：入口和顶部菜单一致（网课报名同样按开关显隐）
    bnav = []
    for key, href, label, extra_attrs in SIDE_LINKS:
        on = key == current
        attrs = f' data-nav="{key}"' + extra_attrs
        if views and key in {"trade", "chan"}:
            attrs += f' data-view="{key}"'
        if on:
            attrs += ' aria-current="page"'
        bcls = "bottomnav__item is-on" if on else "bottomnav__item"
        if key == "course":
            bcls += " bottomnav__item--course"
        if key in ICON_MASKS:
            bicon = f'<span class="bottomnav__ico bottomnav__ico--{key}" aria-hidden="true"></span>'
        else:
            bicon = (
                f'<svg class="bottomnav__ico" viewBox="0 0 24 24" aria-hidden="true" fill="none"'
                f' stroke="currentColor" stroke-width="1.8" stroke-linecap="round"'
                f' stroke-linejoin="round">{SIDE_ICONS[key]}</svg>'
            )
        sheet_attr = " data-nav-sheet" if key == "chan" else ""
        bnav.append(
            f'<a class="{bcls}" href="{rel}{href}"{attrs}{sheet_attr}>'
            f'{bicon}<span class="bottomnav__label">{label}</span></a>'
        )
    bottom_nav = (
        '<nav class="bottomnav" aria-label="底部导航">\n  '
        + "\n  ".join(bnav)
        + '\n</nav>'
    )

    stock_sheet_items = "\n    ".join(
        f'<a class="navsheet__item navsheet__item--tool" href="{rel}{sub_href}">{name}</a>'
        for slug, name, desc, sub_href in STOCK_TOOLS
    )
    nav_sheet = f"""<div class="navsheet" id="chanSheet" hidden>
  <div class="navsheet__backdrop" data-sheet-close></div>
  <div class="navsheet__panel" data-sheet-panel="main" role="dialog" aria-modal="true" aria-label="缠中说禅">
    <a class="navsheet__item" href="{rel}chan/index.html">股票108课</a>
    <button class="navsheet__item navsheet__item--sub" type="button" data-sheet-open="stocks" aria-haspopup="dialog" aria-controls="sheet-panel-stocks"><span>选股工具</span><svg class="navsheet__subcaret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg></button>
  </div>
  <div class="navsheet__panel navsheet__panel--sub" data-sheet-panel="sub" id="sheet-panel-stocks" role="dialog" aria-modal="true" aria-label="选股工具" hidden><button class="navsheet__back" type="button" data-sheet-back><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg><span>选股工具</span></button><div class="navsheet__grid" id="sheet-sub-stocks">
    {stock_sheet_items}
  </div></div>
</div>"""

    brand = (
        f'<a class="topnav__brand topnav__brand--site" href="{rel}index.html" '
        f'aria-label="进入缠学社区" title="缠学社区">'
        f'<img class="topnav__logo" src="{rel}assets/site-logo.png?v={common.get("SITE_LOGO_VER", "")}" '
        f'alt="缠学社"></a>'
    )
    # 所有页面（含首页、选股工具、读书会、协议页…）右上角都只留一个头像链接，
    # 点进去就是个人账户页面。
    if not extra:
        extra = ACCOUNT_LINK.format(rel=rel)

    left_tools_html = f"\n    {CHAN_WHITEBOARD_TOPBAR_BUTTON}"
    header = f"""<header class="topnav">
  <div class="topnav__inner">
    {brand}{left_tools_html}
    <nav class="topnav__menu" aria-label="主导航">
      {menu}
    </nav>
    {extra}
  </div>
  {ACCOUNT_AVATAR_SCRIPT}
  {TOPNAV_SCRIPT}
</header>
{bottom_nav}
{nav_sheet}
{NAVSHEET_SCRIPT}"""
    # 下面这个头像未读角标脚本在 SITE_NAV 里，必须在插入页面之前替换掉 API 占位符，
    # 否则页面循环按 key 替换时 SITE_NAV 还没插入，不会再处理这些占位符。
    header = header.replace("{{API_URL}}", str(common.get("API_URL", "")))
    header = header.replace("{{API_KEY}}", str(common.get("API_KEY", "")))
    return header


# --------------------------------------------------------------------------
# 缠论读书会（/chan/）：108 课正文全部写进一个静态页面
# --------------------------------------------------------------------------

CHAN_TPL = SITE / "chan.template.html"
CHAN_DATA = SITE / "data" / "chan-lessons.json"
CHAN_PDF = SITE / "assets" / "chan" / "chan-108.pdf"


def _chan_paragraph(block: dict, fig_no: list[int], rel: str) -> str:
    kind = block["t"]
    if kind == "p":
        return f'<p>{html.escape(block["x"])}</p>'
    if kind == "date":
        return f'<p class="chan-stamp">{html.escape(block["x"])}</p>'
    if kind == "h":
        # 书里的小标题：缠论点睛 / 投资微言 / 注释
        return f'<p class="chan-subhead">{html.escape(block["x"])}</p>'
    if kind == "note":
        # 脚注：小字、浅底，跟在每课末尾
        return f'<p class="chan-footnote">{html.escape(block["x"])}</p>'
    if kind == "img":
        fig_no[0] += 1
        w, h = block.get("w") or 0, block.get("h") or 0
        inline = bool(w) and w < 120
        size = f' width="{w}" height="{h}"' if w and h else ""
        if block.get("cap"):
            caption = f'<figcaption>{html.escape(block["cap"])}</figcaption>'
        elif inline:
            caption = ""
        else:
            caption = f"<figcaption>图 {fig_no[0]}</figcaption>"
        cls = "chan-fig chan-fig--inline" if inline else "chan-fig"
        return (
            f'<figure class="{cls}">'
            f'<img src="{rel}{block["src"]}"{size} loading="lazy" decoding="async"'
            f' alt="本课插图 {fig_no[0]}">'
            f"{caption}</figure>"
        )
    if kind == "table":
        rows = "".join(
            "<tr>" + "".join(f"<td>{html.escape(c)}</td>" for c in row) + "</tr>"
            for row in block.get("rows", [])
        )
        return f'<table class="chan-table">{rows}</table>'
    return ""


def _chan_lesson_html(lesson: dict, rel: str) -> str:
    no = lesson["no"]
    title = html.escape(lesson["short"], quote=True)
    first = ' is-on' if no == 1 else ""
    meta = []
    if lesson.get("date"):
        day, _, clock = lesson["date"].partition(" ")
        meta.append(
            f'<time datetime="{day}T{clock}">{lesson["date"]}</time>'
        )
    minutes = max(1, round(lesson["chars"] / 480))
    meta.append(f"<span>约 {minutes} 分钟</span>")
    meta.append(f"<span>{lesson['chars']:,} 字</span>")

    fig_no = [0]
    body = "".join(_chan_paragraph(b, fig_no, rel) for b in lesson["blocks"])

    return (
        f'<section class="chan-lesson{first}" id="l{no:03d}" data-no="{no}"'
        f' data-title="第 {no} 课 · {title}">\n'
        f'  <header class="chan-lesson__head">\n'
        f'    <p class="chan-lesson__eyebrow">第 {no} 课</p>\n'
        f'    <h2 class="chan-lesson__title">{title}</h2>\n'
        f'    <p class="chan-lesson__meta">{"".join(meta)}</p>\n'
        f'  </header>\n'
        f'  <div class="chan-prose">\n{body}\n  </div>\n'
        f'  <section class="chan-comments" data-lesson-comments="{no}"'
        f' aria-label="第 {no} 课提问"></section>\n'
        f"</section>"
    )


def _chan_toc_html(lessons: list[dict]) -> str:
    rows = []
    for lesson in lessons:
        no = lesson["no"]
        search = f'第{no}课 第 {no} 课 {lesson["title"]} {lesson["short"]}'.lower()
        rows.append(
            f'<li><a href="#l{no:03d}" data-no="{no}"'
            f' data-search="{html.escape(search, quote=True)}">'
            f'<span class="chan-toc__no">{no:02d}</span>'
            f'<span class="chan-toc__txt">{html.escape(lesson["short"])}</span></a></li>'
        )
    return "\n".join(rows)


def build_chan(common: dict) -> int:
    """渲染 108 课单页到 dist/chan/index.html。

    正文数据来自 tools/extract_chan.py 抽出的 JSON；这里只做 HTML 拼装，
    正文、插图、翻页链接全在构建期定死，部署后没有任何接口依赖。
    """
    if not CHAN_DATA.is_file():
        raise SystemExit(
            f"缺 {CHAN_DATA.relative_to(ROOT)}，先跑：python tools/extract_chan.py"
        )

    lessons = json.loads(CHAN_DATA.read_text(encoding="utf-8"))
    tpl = CHAN_TPL.read_text(encoding="utf-8")
    if not CHAN_PDF.is_file():
        raise SystemExit(
            f"缺 {CHAN_PDF.relative_to(ROOT)}，先跑：python tools/build_chan_pdf.py"
        )
    pdf_ver = hashlib.md5(CHAN_PDF.read_bytes()).hexdigest()[:8]
    pdf_size = f"{CHAN_PDF.stat().st_size / 1024 / 1024:.1f} MB"

    articles = []
    rel = "../"
    for lesson in lessons:
        articles.append(_chan_lesson_html(lesson, rel))

    chars = sum(l["chars"] for l in lessons)
    toc = _chan_toc_html(lessons)
    values = {
        **common,
        "REL": rel,
        "CHAN_COUNT": str(len(lessons)),
        "CHAN_CHARS": f"{chars / 10000:.1f} 万",
        "CHAN_ARTICLES": "\n".join(articles),
        "CHAN_TOC": toc,
        "CHAN_PDF_VER": pdf_ver,
        "CHAN_PDF_SIZE": pdf_size,
        "WHITEBOARD_UI": whiteboard_ui_html(),
        "SITE_NAV": render_side(common, rel, "chan", sub="lessons"),
    }
    out = tpl
    for key, value in values.items():
        out = out.replace("{{" + key + "}}", str(value))
    left = sorted(set(re.findall(r"\{\{([A-Z_]+)\}\}", out)))
    if left:
        raise SystemExit(f"chan/index.html 还有未替换的占位符：{left}")

    target = DIST / "chan" / "index.html"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(out, encoding="utf-8")
    print(
        f"缠论页    {len(lessons)} 课 / {chars:,} 字 -> chan/index.html"
        f"  {target.stat().st_size / 1024:.0f} KB"
    )
    return 1


# --------------------------------------------------------------------------
# 安装到桌面（PWA）：manifest + service worker + 全站注入安装入口
# --------------------------------------------------------------------------

PWA_MANIFEST = "manifest.json"
PWA_SW = "sw.js"
# 安装图标的源图：奶油色圆角方图（山 + 月），黑色外底在构建时抠成透明。
PWA_ICON_SRC = "app-icon.png"
# 桌面图标四周留白：只留一小圈，图标尽量撑满任务栏槽位；圆角靠边缘的
# 浅色描边来交代，不靠大面积透明边，否则任务栏里会显得很小。
PWA_ICON_PADDING = 0.04

# 头像菜单 →「安装到桌面」的界面在 site/assets/js/pwa.js，这里只负责让浏览器
# 认为整站可安装。路径一律写相对形式：dist 会同时部署到域名根目录和 /huideng
# 子目录，相对路径在两处都指向自己那一份，不用为两个地址各生成一套。
PWA_SHORTCUTS = (
    ("缠学社区", "./index.html"),
    ("模拟练习", "./questions/index.html"),
    ("缠中说禅", "./chan/index.html"),
    ("选股工具", "./stocks/index.html"),
    ("大正藏经", "./app/index.html"),
)


def write_pwa_icons() -> None:
    """由 site/assets/app-icon.png 生成安装图标。

    源图是「奶油色圆角方图 + 黑色外底」：
    - 先把与四角相连的黑色外底整片抠成透明（画面里的黑色山形是闭合的，
      不会被抠掉），得到圆角图标；
    - icon-192 / icon-512：透明圆角 + 四周 4% 留白，Windows 任务栏 /
      桌面快捷方式缩到 24px 也不会糊成一块方砖；
    - icon-maskable-512 / icon-180：透明处补同色奶油铺满整块方图，
      Android 自适应图标和 iOS 主屏幕会自己再裁形状 / 加圆角。
    """
    if not _HAS_PIL:
        return
    src_path = SITE / "assets" / PWA_ICON_SRC
    if not src_path.is_file():
        return

    src = Image.open(src_path).convert("RGBA")
    # thresh 取 200：黑色外底连抗锯齿的深色边一起抠掉，留下干净的奶油边
    ImageDraw.floodfill(src, (0, 0), (0, 0, 0, 0), thresh=200)

    alpha = src.getchannel("A")
    cream = src.getpixel((src.width // 2, max(1, src.height // 16)))
    # 透明处的 RGB 也填成奶油色：缩小时边缘不会渗出一圈黑边
    pre = Image.composite(src, Image.new("RGBA", src.size, cream), alpha)
    pre.putalpha(alpha)

    for size in (192, 512):
        inner = max(1, round(size * (1 - 2 * PWA_ICON_PADDING)))
        icon = pre.resize((inner, inner), Image.LANCZOS)
        canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        canvas.alpha_composite(icon, ((size - inner) // 2, (size - inner) // 2))

        # 沿图标边缘描一圈很淡的暖色线：Windows 标题栏 / 任务栏也是米黄底色，
        # 不描边的话透明圆角会和背景糊在一起，看起来还是一块方形。
        ring_px = max(3, round(size * 0.064))
        if ring_px % 2 == 0:
            ring_px += 1
        a = canvas.getchannel("A")
        ring = ImageChops.subtract(a, a.filter(ImageFilter.MinFilter(ring_px)))
        stroke = Image.new("RGBA", canvas.size, (150, 126, 88, 0))
        stroke.putalpha(ring.point(lambda v: int(v * 0.95)))
        canvas.alpha_composite(stroke)

        canvas.save(SITE / "assets" / f"icon-{size}.png", optimize=True)

    for size, name in ((512, "icon-maskable-512.png"), (180, "icon-180.png")):
        flat = Image.new("RGBA", (size, size), cream)
        flat.alpha_composite(pre.resize((size, size), Image.LANCZOS))
        flat.convert("RGB").save(SITE / "assets" / name, optimize=True)


def pwa_manifest(config: dict, icon_ver: str) -> dict:
    name = config.get("pwaName") or config["siteName"]
    short = config.get("pwaShortName") or name
    # 图标 URL 带内容指纹：Chrome 144+ 只在 manifest 的 icons 字段变化时才重新下载
    # 图标，URL 不变的话换了图也不会更新桌面 / 任务栏图标。
    icon192 = f"./assets/icon-192.png?v={icon_ver}"
    icon512 = f"./assets/icon-512.png?v={icon_ver}"
    icon_maskable = f"./assets/icon-maskable-512.png?v={icon_ver}"
    icon = [{"src": icon192, "sizes": "192x192", "type": "image/png"}]
    return {
        "id": "./index.html",
        "name": name,
        "short_name": short,
        "description": config.get("pwaDescription") or config["description"],
        "lang": "zh-CN",
        # 安装到桌面 / 手机主屏幕后，双击图标默认打开顶部一级菜单第一项「缠学社区」。
        # id 保持 ./index.html，已有安装的 PWA 身份不变，只更新启动页。
        "start_url": "./index.html",
        "scope": "./",
        "display": "standalone",
        # 用 Edge 默认的标准标题栏（应用名 + 最小化 / 最大化 / 关闭）。
        # 标准标题栏里的「卸载 / 拼图 / ⋮」是 Edge 的浏览器 UI，网页侧无法单独隐藏；
        # 若改用 WCO 虽能去掉它们，但会在密码管理旁多出「显示标题栏」切换按钮，
        # 权衡后仍保留标准标题栏。
        # 手机装到桌面后锁竖屏：orientation 留空 / any 时，启动瞬间会跟随传感器
        # 先横屏一下再转回竖屏（闪一下）。图表全屏仍可在页面里用
        # Screen Orientation API 临时锁横屏，退出全屏后回到这里的竖屏默认值。
        "orientation": "portrait",
        "background_color": "#F4F0E6",
        "theme_color": "#F4F0E6",
        "icons": [
            {"src": icon192, "sizes": "192x192", "type": "image/png", "purpose": "any"},
            {"src": icon512, "sizes": "512x512", "type": "image/png", "purpose": "any"},
            # maskable：不切角的整块方图，logo 在中间约 67% 的圆内，在 80% 安全区里
            {"src": icon_maskable, "sizes": "512x512", "type": "image/png", "purpose": "maskable"},
        ],
        "shortcuts": [
            {"name": label, "short_name": label, "url": url, "icons": icon}
            for label, url in PWA_SHORTCUTS
        ],
        "prefer_related_applications": False,
    }


# service worker 只做两件事：满足 Android Chrome 的安装条件（要求有 fetch 处理），
# 以及断网时给一句中文提示。不缓存任何页面 / 接口，联网时永远走网络，
# 避免部署新内容后用户还停在旧缓存里。标题里的 App 名由构建时替换。
PWA_SW_JS_TEMPLATE = r"""/* 官网的 service worker：只为「安装到桌面」与断网兜底，不缓存页面。 */
const OFFLINE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>网络断了 · {{APP_NAME}}</title>
<style>
  html, body { height: 100%; margin: 0; }
  body {
    display: grid; place-items: center; padding: 24px;
        background: #F4F0E6; color: #142A3A; text-align: center;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  h1 { margin: 0 0 10px; font-size: 20px; }
        p { margin: 0; color: #526272; font-size: 14px; line-height: 1.8; }
        .state { margin: 14px 0 0; font-size: 13px; color: #687680; }
  button {
    margin: 16px 0 0; height: 34px; padding: 0 18px; border: 0; border-radius: 8px;
        background: #0F2A43; color: #FCFAF5; font: inherit; font-size: 13.5px;
    font-weight: 600; cursor: pointer;
  }
</style>
</head>
<body>
  <div>
    <h1>网络断了</h1>
    <p>连上网络后会自动重新打开，不用手动刷新。</p>
    <p class="state" id="state">正在等待网络…</p>
    <button type="button" id="retry">立即重试</button>
  </div>
  <script>
    (function () {
      var retry = document.getElementById('retry');
      function reload() { location.reload(); }
      if (retry) retry.addEventListener('click', reload);
      // 每 3 秒探测一次当前地址：拿到 200 就说明网络回来了，立刻刷新。
      // service worker 只接管页面导航，这里的 HEAD 请求不会被它拦住。
      function probe() {
        fetch(location.href, { method: 'HEAD', cache: 'no-store' })
          .then(function (res) { if (res.ok) reload(); })
          .catch(function () {});
      }
      function loop() { probe(); setTimeout(loop, 3000); }
      setTimeout(loop, 1500);
      window.addEventListener('online', function () { setTimeout(probe, 300); });
    })();
  </script>
</body>
</html>`;

self.addEventListener('install', function () {
  self.skipWaiting();
});

self.addEventListener('activate', function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', function (event) {
  // 只兜底页面导航；静态资源、接口一律交给浏览器按原样处理
  if (event.request.mode !== 'navigate') return;
  if (new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(
    fetch(event.request).catch(function () {
      return new Response(OFFLINE_HTML, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    })
  );
});
"""


def pwa_sw_js(app_name: str) -> str:
    return PWA_SW_JS_TEMPLATE.replace("{{APP_NAME}}", app_name)


def inject_pwa(dist: pathlib.Path, asset_ver: str, app_name: str) -> int:
    """给每个页面补上 manifest、安装脚本和 iOS 主屏幕相关 meta。

    统一在构建末尾做，而不是改每个模板：协议页、20 个社区邀请页、缠论页都是
    单独渲染的，模板一处一处加容易漏；以后新增页面也会自动带上。
    """
    count = 0
    for page in sorted(dist.rglob("*.html")):
        rel = "../" * (len(page.relative_to(dist).parts) - 1)
        out = page.read_text(encoding="utf-8")
        tags = []
        if 'rel="manifest"' not in out:
            # 带资源指纹：已安装的桌面 / 手机 PWA 下次打开页面就会重新取 manifest，及时换启动页。
            tags.append(f'<link rel="manifest" href="{rel}manifest.json?v={asset_ver}">')
        if 'name="application-name"' not in out:
            tags.append(f'<meta name="application-name" content="{app_name}">')
        if "mobile-web-app-capable" not in out:
            tags.append('<meta name="mobile-web-app-capable" content="yes">')
        if "apple-mobile-web-app-capable" not in out:
            tags.append('<meta name="apple-mobile-web-app-capable" content="yes">')
        if 'name="apple-mobile-web-app-title"' not in out:
            tags.append(f'<meta name="apple-mobile-web-app-title" content="{app_name}">')
        if 'rel="apple-touch-icon"' not in out:
            tags.append(f'<link rel="apple-touch-icon" href="{rel}assets/icon-180.png">')

        changed = False
        if tags and "</head>" in out:
            out = out.replace("</head>", "\n".join(tags) + "\n</head>", 1)
            changed = True
        if "assets/js/pwa.js" not in out and "</body>" in out:
            script = f'<script src="{rel}assets/js/pwa.js?v={asset_ver}" defer></script>\n'
            out = out.replace("</body>", script + "</body>", 1)
            changed = True
        if changed:
            page.write_text(out, encoding="utf-8")
            count += 1
    return count


# --------------------------------------------------------------------------
# 构建
# --------------------------------------------------------------------------


def build(args: argparse.Namespace) -> pathlib.Path:
    config = load_config()
    api_url, api_key = cloud_api()
    release = read_release()
    version = release["version"]
    version_code = int(release["versionCode"])
    today = _dt.date.today().isoformat()
    release_date = str(release.get("releaseDate") or today)

    apk = find_apk(args.apk)
    apk_size = apk.stat().st_size
    try:
        apk_label = str(apk.relative_to(ROOT))
    except ValueError:
        apk_label = str(apk)
    print(f"版本      v{version} (build {version_code})   ← site/release.json")
    print(f"APK       {apk_label}   {human_size(apk_size)}")

    # 版本一致性校验：APK 里的 versionCode 必须等于 pubspec 的 build 号。
    if not args.skip_verify:
        code = apk_version_code(apk)
        if code is None:
            print("警告      读不出 APK 的 versionCode，跳过校验（不影响构建）")
        elif code != version_code:
            raise SystemExit(
                f"版本号对不上：APK 内 versionCode={code}，"
                f"但 site/release.json 是 {version_code}。\n"
                f"请用正确版本发版：python tools/update_site.py --apk <apk> "
                f"--version {version}+{code}"
            )
        else:
            print(f"校验      APK versionCode={code} ✓")

    base = config["baseUrl"].rstrip("/")
    apk_url = base + config["apkPath"]
    # 页面按钮用不含前导斜杠的相对路径：本站所有页面都在同一目录，
    # 这样本地预览、正式域名、以及将来放到 /xxx/ 子路径下都能指到同一个文件；
    # 绝对的 apk_url 只留给 version.json（App 更新检查需要绝对地址）。
    apk_href = config["apkPath"].lstrip("/")
    apk_filename = config.get("apkFilename") or "huideng.apk"

    # 更新日志：--notes 传入时把新版本插到最前。
    changelog = json.loads(CHANGELOG_PATH.read_text(encoding="utf-8"))
    releases = changelog["releases"]
    notes = (release.get("notes") or "").strip()
    if not notes:
        notes = next(
            (r.get("notes", "") for r in releases if r["version"] == version),
            "",
        )
    if args.notes:
        notes = args.notes
        releases = [r for r in releases if r["version"] != version]
        releases.insert(
            0,
            {
                "version": version,
                "versionCode": version_code,
                "date": release_date,
                "notes": notes,
            },
        )
        changelog["releases"] = releases
        CHANGELOG_PATH.write_text(
            json.dumps(changelog, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        print(f"更新日志  已插入 v{version}（{release_date}）")

    # 页面文案里的 APK 体积会随每次构建变，下载页/首页都要跟着更新，
    # 所以所有页面都吃同一份 common 变量。
    # ASSET_VER = assets 下全部 css/js 的内容指纹，拼在 link/script 的查询串里。
    # 没有它浏览器会长期缓存旧样式和旧脚本，改了用户看不到（已实际踩过）。
    # 取整目录而不是单个 site.css：trade.css / trade.js 改动同样要能刷掉缓存。
    h = hashlib.md5()
    for asset in sorted((SITE / "assets").rglob("*")):
        if asset.is_file() and asset.suffix.lower() in {".css", ".js"}:
            h.update(asset.read_bytes())
    css_ver = h.hexdigest()[:8]

    # 大正藏经页的内容指纹：只改这页的 HTML 文案时 ASSET_VER 不会变，
    # 首页 iframe 的 URL 就不会换，浏览器 / CDN 会继续拿缓存里的旧页面。
    # 这里单独按页面源文件算一个指纹，首页把它拼在 app/index.html?v= 后面。
    app_page = SITE / "app" / "index.html"
    app_ver = hashlib.md5(app_page.read_bytes()).hexdigest()[:8] if app_page.is_file() else "0"

    # 品牌 logo 单独给一个内容指纹：换图后文件名不变，只靠 CDN/浏览器缓存
    # 就会一直显示旧图（已经踩过一次），拼在 src 的查询串上才能立刻刷新。
    # 图直接从 App 仓库里那张取（config.brandLogoSrc），换图后重跑构建即可，
    # 不必再手工 copy 到 site/assets——之前漏了这一步，线上一直挂着旧图。
    brand_logo = config.get("brandLogo") or "assets/icon.png"
    brand_src_rel = (config.get("brandLogoSrc") or "").strip()
    brand_src = (ROOT / brand_src_rel) if brand_src_rel else None
    brand_file = brand_src if (brand_src and brand_src.is_file()) else (SITE / brand_logo)
    try:
        logo_ver = hashlib.md5(brand_file.read_bytes()).hexdigest()[:8]
    except OSError:
        logo_ver = "0"

    # 顶部左侧品牌横幅单独用 site-logo.png：它和 note 页 24px 方形小 logo 不是同一张图，
    # 这里单独算内容指纹，换图后不用动品牌图配置。
    site_logo_file = SITE / "assets" / "site-logo.png"
    try:
        site_logo_ver = hashlib.md5(site_logo_file.read_bytes()).hexdigest()[:8]
    except OSError:
        site_logo_ver = "0"

    # 大正藏经页首屏海报同理：文件名固定，换图后只有拼上内容指纹才会刷掉
    # 浏览器 / CDN 缓存（站点已经因为固定文件名显示过旧图）。
    poster_file = SITE / "assets" / "app-poster.webp"
    try:
        poster_ver = hashlib.md5(poster_file.read_bytes()).hexdigest()[:8]
    except OSError:
        poster_ver = "0"

    common = {
        "SITE_NAME": config["siteName"],
        # 站点品牌（头部 logo + 名字）与 App 名分开：App 叫「燃灯」，
        # 站点对外叫「缠学社」。没配 brandName 时退回 siteName，
        # 老的「燃灯」模板不用改也能照常渲染。
        "BRAND_NAME": config.get("brandName") or config["siteName"],
        "BRAND_LOGO": brand_logo,
        "BRAND_LOGO_VER": logo_ver,
        "SITE_LOGO_VER": site_logo_ver,
        "ASSET_VER": css_ver,
        "APP_VER": app_ver,
        # 大正藏经页首屏海报的内容指纹（见上面的 poster_ver）。
        "POSTER_VER": poster_ver,
        "TAGLINE": config["tagline"],
        "DESCRIPTION": config["description"],
        "BASE_URL": base,
        "APK_URL": apk_url,
        "APK_HREF": apk_href,
        "APK_FILENAME": apk_filename,
        "APK_SIZE": human_size(apk_size),
        "APK_SHA256": sha256_of(apk) if not args.no_hash else "",
        "VERSION": version,
        "VERSION_CODE": str(version_code),
        "RELEASE_DATE": release_date,
        "NOTES": notes or "本次更新以修复与体验优化为主。",
        "YEAR": str(_dt.date.today().year),
        "MIN_ANDROID": config.get("minAndroid", ""),
        "PACKAGE_NAME": config.get("packageName", ""),
        "PLATFORM": config.get("platform", "Android"),
        "CONTACT_EMAIL": config.get("contactEmail", ""),
        "RELEASE_COUNT": str(len(releases)),
        "CHANGELOG_PREVIEW": render_log(releases[:3], version),
        "CHANGELOG_ALL": render_log(releases, version),
        "BEIAN_HTML": beian_html(config),
        "API_URL": api_url,
        "API_KEY": api_key,
        # 行情页可选的自建反代（site.config.json 的 market 段）。
        # 留空 = 直连 Binance；填了就会顶到数据源列表最前面。
        "MARKET_REST": (config.get("market") or {}).get("restBase", ""),
        "MARKET_WS": (config.get("market") or {}).get("wsBase", ""),
    }

    DIST.mkdir(parents=True, exist_ok=True)

    # 安装图标由 app-icon.png 现场生成（圆角 / maskable / iOS 三套），必须在
    # copy_assets() 之前写回 site/assets，否则 dist 里还是上一次的图。
    write_pwa_icons()

    # 图标内容指纹：拼进 manifest 的图标 URL。Chrome 144+ 只在图标 URL 变化时
    # 才重新下载图标，URL 固定的话换了图不会更新桌面 / 任务栏图标。
    icon_hash = hashlib.md5()
    for _name in ("icon-192.png", "icon-512.png", "icon-maskable-512.png"):
        icon_hash.update((SITE / "assets" / _name).read_bytes())
    icon_ver = icon_hash.hexdigest()[:8]

    copy_assets()

    # 品牌图以 config.brandLogoSrc 为准：同步进 dist，并回写 site/assets 里的副本，
    # 页面引用的一直是 site/assets/<brandLogo>，这样换图只需重跑构建。
    if brand_src and brand_src.is_file() and brand_src != SITE / brand_logo:
        shutil.copy2(brand_src, DIST / brand_logo)
        shutil.copy2(brand_src, SITE / brand_logo)
        print(f"品牌图    {brand_src.relative_to(ROOT)} -> "
              f"{(SITE / brand_logo).relative_to(ROOT)}   v={logo_ver}")

    # 按钮链到 /downloads/xxx.apk，这里必须把包也放进 dist，
    # 否则部署后点击 404——链接和文件要成对落地。
    apk_dest = DIST / "downloads" / apk_filename
    apk_dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(apk, apk_dest)
    print(f"安装包    downloads/{apk_filename}   {human_size(apk_dest.stat().st_size)}")

    # 二维码指向 download.html（固定地址，页面内容随版本更新），所以只需生成一次。
    qr_target = DIST / "assets" / "qr-download.png"
    qr_url = write_qr(qr_target, f"{base}/download.html")
    if qr_url:
        print(f"二维码    assets/qr-download.png  ->  {qr_url}")
    else:
        print("警告      未安装 segno，跳过二维码生成（pip install segno）")

    # 顶层页面 REL=''，app/、trade/ 这类子目录页面 REL='../'。
    # 子目录模板里所有指向站点根的相对链接/资源都写成 {{REL}}xxx，
    # 顶层页面展开后就是原样，所以老页面一个字都不用改。
    pages = 0
    for src in site_html_sources():
        rel_path = src.relative_to(SITE)
        rel = "../" * (len(rel_path.parts) - 1)
        page = dict(common)
        page["REL"] = rel
        # 安装包按钮用相对路径（见上面 apk_href 的说明）：子目录要多退一级，
        # 否则部署后点下载会 404。
        page["APK_HREF"] = rel + apk_href

        nav_key = NAV_CURRENT.get(rel_path.as_posix(), "")
        nav_sub = NAV_SUB.get(rel_path.as_posix(), "")
        # 右上角统一走 ACCOUNT_LINK（render_side 里按 rel 生成），不再有头像下拉菜单。
        extra = ""
        page["SITE_NAV"] = render_side(
            common, rel, nav_key, extra=extra, views=rel_path.as_posix() == "questions/index.html", sub=nav_sub
        )

        out = src.read_text(encoding="utf-8")
        for key, value in page.items():
            out = out.replace("{{" + key + "}}", str(value))
        left = sorted(set(re.findall(r"\{\{([A-Z_]+)\}\}", out)))
        if left:
            raise SystemExit(f"{rel_path} 还有未替换的占位符：{left}")
        out = inject_whiteboard_page(out, rel, common["ASSET_VER"])

        target = DIST / rel_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(out, encoding="utf-8")
        pages += 1

    # 协议页：由 assets/agreements/ 的原文生成，保证与 App 内展示一致。
    legal_tpl = (SITE / "legal.template.html").read_text(encoding="utf-8")
    for slug, meta in LEGAL_DOCS.items():
        md = meta["source"].read_text(encoding="utf-8")
        out = legal_tpl
        for key, value in {
            **common,
            "REL": "",  # 协议页在站点根目录
            "APK_HREF": apk_href,
            "LEGAL_TITLE": meta["title"],
            "LEGAL_SLUG": slug,
            "LEGAL_UPDATED": legal_updated(md),
            "LEGAL_BODY": md_to_html(md),
            "LEGAL_NAV_A": ' aria-current="page"' if slug == "privacy" else "",
            "LEGAL_NAV_B": ' aria-current="page"' if slug == "terms" else "",
            "SITE_NAV": render_side(common, "", ""),
        }.items():
            out = out.replace("{{" + key + "}}", value)
        out = inject_whiteboard_page(out, "", common["ASSET_VER"])
        (DIST / f"{slug}.html").write_text(out, encoding="utf-8")
        pages += 1

    # 栏目邀请页：20 个社区各一页 + 各自图标（须在 copy_assets 之后，
    # 因为 copy_assets 会整个重建 dist/assets/）。
    pages += build_communities(common)

    # 缠论读书会：108 课正文一张静态页。
    pages += build_chan(common)

    # 安装到桌面：manifest + service worker + 给所有页面注入安装入口。
    # 放在最后统一注入，协议页 / 社区邀请页 / 缠论页这些单独渲染的页面也覆盖到。
    # App 名单独取 pwaName：站点文案仍叫「燃灯」，装到桌面后叫「缠学社」。
    pwa_name = config.get("pwaName") or config["siteName"]
    pwa_short = config.get("pwaShortName") or pwa_name
    (DIST / PWA_MANIFEST).write_text(
        json.dumps(pwa_manifest(config, icon_ver), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (DIST / PWA_SW).write_text(pwa_sw_js(pwa_short), encoding="utf-8")
    pwa_pages = inject_pwa(DIST, css_ver, pwa_short)
    print(f"PWA       {PWA_MANIFEST} / {PWA_SW} / 安装入口 {pwa_pages} 页 / {pwa_name}")

    # App 内更新检查用的版本信息。
    (DIST / "version.json").write_text(
        json.dumps(
            {
                "version": version,
                "versionCode": version_code,
                "downloadPage": f"{base}/download.html",
                "downloadUrl": apk_url,
                "notes": notes or "",
                "apkSize": apk_size,
                "sha256": common["APK_SHA256"],
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )

    total = len([p for p in DIST.rglob("*") if p.is_file()])
    print(f"输出      {total} 个文件 -> {DIST.relative_to(ROOT)}")
    print(f"          下载直链 {apk_url}")
    print(f"          更新检查 {base}/version.json")

    if args.dry_run:
        print("\n--dry-run：未部署。")
    return DIST


def main() -> int:
    ap = argparse.ArgumentParser(description="构建燃灯官网静态站点")
    ap.add_argument("--notes", help="覆盖本次更新说明，写入 changelog.json")
    ap.add_argument("--apk", help="本次构建用的 APK（默认 site/downloads/huideng.apk）")
    ap.add_argument("--sync", action="store_true", help="只重建站点，不改更新日志")
    ap.add_argument("--dry-run", action="store_true", help="只生成，不部署")
    ap.add_argument("--no-hash", action="store_true", help="跳过 SHA-256 计算（大文件更快）")
    ap.add_argument("--skip-verify", action="store_true", help="跳过 APK versionCode 校验")
    args = ap.parse_args()
    if args.sync and args.notes:
        raise SystemExit("--sync 与 --notes 不能同时用")
    build(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
