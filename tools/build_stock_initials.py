#!/usr/bin/env python3
"""生成 A 股「名称 + 拼音首字母」索引，供比价关系页左侧搜索使用。

数据源：东方财富行情列表（沪 / 深 / 北 A 股，约 5900 只）。
拼音：pypinyin（只取每个汉字的首字母；英文 / 数字原样保留）。

用法：
  python tools/build_stock_initials.py
  python tools/build_stock_initials.py --out site/assets/data/stock-initials.json

生成的文件：
  {"updated":"YYYY-MM-DD","source":"...","stocks":[["代码","名称","首字母"], ...]}

注意：这是可选的维护脚本，日常构建不需要跑；新股 / 改名后重跑一次即可。
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import pathlib
import re
import sys
import time
import urllib.parse
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parent.parent
DEFAULT_OUT = ROOT / "site" / "assets" / "data" / "stock-initials.json"

API = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeData"
# 沪市主板 / 科创板、深市主板 / 创业板、北交所 A 股
NODE = "hs_a"
PAGE_SIZE = 100
MAX_PAGES = 100
HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Referer": "https://finance.sina.com.cn/",
}


def fetch_page(page: int) -> list[dict]:
    params = {
        "page": str(page),
        "num": str(PAGE_SIZE),
        "sort": "symbol",
        "asc": "1",
        "node": NODE,
        "symbol": "",
        "_s_r_a": "page",
    }
    url = API + "?" + urllib.parse.urlencode(params)
    last_err: Exception | None = None
    for attempt in range(5):
        try:
            req = urllib.request.Request(url, headers=HEADERS)
            with urllib.request.urlopen(req, timeout=30) as resp:
                raw = resp.read().decode("utf-8", "replace").strip()
            if not raw or raw == "null":
                return []
            payload = json.loads(raw)
            return payload if isinstance(payload, list) else []
        except Exception as e:  # noqa: BLE001
            last_err = e
            time.sleep(1.0 * (attempt + 1))
    raise last_err or RuntimeError("请求失败")


def initials_of(name: str) -> str:
    from pypinyin import Style, lazy_pinyin

    # 新浪列表会带 XD / DR / XR（除权除息）、N / C（新股）临时前缀；
    # 首字母按去掉前缀后的名字算，否则搜「xhb」会匹配不到「XD新华保」。
    clean = re.sub(r"^(XD|DR|XR)(?=[\u4e00-\u9fff])", "", name, flags=re.I)
    clean = re.sub(r"^[NC](?=[\u4e00-\u9fff])", "", clean, flags=re.I)
    parts = lazy_pinyin(clean, style=Style.FIRST_LETTER, errors="default")
    raw = "".join(parts).upper()
    # 去掉 *ST 前缀里的 *、名称里的 - / 空格等；保留字母和数字
    return re.sub(r"[^A-Z0-9]", "", raw)


def main() -> int:
    ap = argparse.ArgumentParser(description="生成 A 股拼音首字母索引")
    ap.add_argument("--out", default=str(DEFAULT_OUT), help="输出 JSON 路径")
    args = ap.parse_args()

    out = pathlib.Path(args.out)
    if not out.is_absolute():
        out = ROOT / out

    stocks: dict[str, str] = {}
    page = 1
    while page <= MAX_PAGES:
        try:
            rows = fetch_page(page)
        except Exception as e:  # noqa: BLE001
            print(f"[失败] 第 {page} 页：{e}", file=sys.stderr)
            return 1
        if not rows:
            break
        for row in rows:
            code = str(row.get("code") or "").strip()
            name = str(row.get("name") or "").strip()
            if not re.fullmatch(r"\d{6}", code) or not name:
                continue
            stocks[code] = name
        print(f"[抓取] 第 {page} 页：累计 {len(stocks)}")
        if len(rows) < PAGE_SIZE:
            break
        page += 1
        time.sleep(0.2)

    if not stocks:
        print("[失败] 没有抓到任何 A 股", file=sys.stderr)
        return 1

    out.parent.mkdir(parents=True, exist_ok=True)
    items = []
    for code in sorted(stocks):
        name = stocks[code]
        items.append([code, name, initials_of(name)])
    payload = {
        "updated": dt.date.today().isoformat(),
        "source": "新浪财经 A 股列表（沪 / 深 / 北）",
        "stocks": items,
    }
    out.write_text(
        json.dumps(payload, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    print(f"[完成] {len(items)} 只 -> {out.relative_to(ROOT)}  {out.stat().st_size / 1024:.0f} KB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
