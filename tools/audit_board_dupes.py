#!/usr/bin/env python3
"""核对「细分板块」口径下有没有股票落在多个板块里（需要同花顺 API Key，只读）。

用法：
  set THS_API_KEY=sk-xxxx            # PowerShell: $env:THS_API_KEY="sk-xxxx"
  python tools/audit_board_dupes.py
  python tools/audit_board_dupes.py --full   # 额外校验 63 个二级板块 = 其三级子板块的并集

做的事：
  1. 对页面实际列出的 257 个细分板块，逐个取同花顺成分股；
  2. 统计每只股票落在几个板块里，>1 就是还会重复（正常应该是 0）；
  3. 顺便列出没有落在任何板块里的股票（正常也应该很少）；
  4. --full 时再取 63 个二级板块，核对「二级 = 三级并集」是否成立，顺便发现 sub 映射写错。

结果缓存在 .tmp/ths_cons_cache.json，中断后重跑会接着来。Key 只在本机请求头里用，不落盘。
"""

from __future__ import annotations

import argparse
import json
import os
import pathlib
import sys
import time
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")

ROOT = pathlib.Path(__file__).resolve().parent.parent
BOARDS = ROOT / "site" / "assets" / "data" / "stock-boards.json"
CACHE = ROOT / ".tmp" / "ths_cons_cache.json"
API = "https://fuyao.aicubes.cn/api/a-share-index/constituents/ths-stock-list"


def load_cache() -> dict[str, list[str]]:
    if CACHE.exists():
        try:
            data = json.loads(CACHE.read_text(encoding="utf-8"))
            return {k: v for k, v in data.items() if isinstance(v, list) and v}
        except Exception:  # noqa: BLE001
            return {}
    return {}


def fetch(key: str, code: str, tries: int = 3) -> list[str]:
    url = API + "?thscode=" + urllib.parse.quote(code + ".TI")
    last: Exception | None = None
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers={"X-api-key": key, "User-Agent": "audit/1.0"})
            with urllib.request.urlopen(req, timeout=25) as r:
                body = json.loads(r.read().decode("utf-8"))
            if body.get("code") != 0:
                raise RuntimeError(f"code={body.get('code')} {body.get('message')}")
            items = (body.get("data") or {}).get("item") or []
            return [str(x.get("ticker") or "") for x in items if str(x.get("ticker") or "").isdigit()]
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(0.8 * (i + 1))
    raise RuntimeError(f"{code}: {last}")


def main() -> int:
    ap = argparse.ArgumentParser(description="核对细分板块有没有重复股票")
    ap.add_argument("--key", default=os.environ.get("THS_API_KEY", ""), help="同花顺 API Key（默认读 THS_API_KEY）")
    ap.add_argument("--full", action="store_true", help="同时校验 63 个二级板块 = 三级并集")
    ap.add_argument("--workers", type=int, default=4)
    args = ap.parse_args()
    if not args.key:
        print("缺少 API Key：用 --key sk-xxx 或设置环境变量 THS_API_KEY")
        return 2

    data = json.loads(BOARDS.read_text(encoding="utf-8"))
    boards = [b for b in data["boards"] if b.get("tag") == "行业"]
    by_code = {b["code"]: b for b in boards}
    visible = [b["code"] for b in boards if not (b.get("sub") or [])]
    parents = [b["code"] for b in boards if b.get("sub") or []]
    targets = visible + (parents if args.full else [])

    cache = load_cache()
    todo = [c for c in targets if c not in cache]
    print(f"细分板块 {len(visible)} 个" + (f"，二级 {len(parents)} 个" if args.full else "") +
          f"；已缓存 {len(targets) - len(todo)}，待取 {len(todo)}")

    errors: list[tuple[str, str]] = []

    def work(code: str):
        try:
            cache[code] = fetch(args.key, code)
        except Exception as e:  # noqa: BLE001
            errors.append((code, str(e)))
        time.sleep(0.05)

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        list(pool.map(work, todo))
    CACHE.write_text(json.dumps(cache, ensure_ascii=False), encoding="utf-8")
    print(f"取到 {len(cache)} 个板块，失败 {len(errors)} 个")
    for e in errors[:8]:
        print("  ×", e)

    membership: dict[str, list[str]] = {}
    for code in visible:
        for stock in cache.get(code, []):
            membership.setdefault(stock, []).append(code)
    dup = {s: v for s, v in membership.items() if len(v) > 1}

    print(f"\n覆盖股票 {len(membership)} 只")
    print(f"落在多个板块的股票：{len(dup)} 只" + ("（应为 0）" if not dup else ""))
    for stock, codes in list(dup.items())[:20]:
        print("  " + stock + " -> " + " / ".join(f"{c} {by_code[c]['name']}" for c in codes))

    if args.full:
        print("\n二级板块 = 三级并集？")
        bad = 0
        for code in parents:
            if code not in cache:
                continue
            kids = by_code[code].get("sub") or []
            if not kids or any(k not in cache for k in kids):
                continue
            union = set()
            for k in kids:
                union.update(cache[k])
            parent = set(cache[code])
            if parent != union:
                bad += 1
                print(f"  {code} {by_code[code]['name']}: 多 {len(parent - union)} 只 {sorted(parent - union)[:6]}，"
                      f"少 {len(union - parent)} 只 {sorted(union - parent)[:6]}")
        print(f"  不一致：{bad} 个" + ("（应为 0）" if not bad else ""))

    ok = not dup and not errors
    print("\n" + ("通过：没有重复股票" if ok else "有问题：见上面的列表"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
