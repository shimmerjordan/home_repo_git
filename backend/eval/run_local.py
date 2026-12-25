"""本地快速通道的评测: 不联网、不问模型, 一条命令跑完。

  python -m eval.run_local            # 总表 + 每一条接错的、没接住的
  python -m eval.run_local -q         # 只要总表

报四个数: 接住率 (该接的接了几成)、接住的里面对的比例、误接 (该交给模型却自己答了, 必须是 0)、
耗时。量的是用户最后看到的那份方案, 不只是解析结果。有误接或接错就退出 1, 没接住的不算错
—— 交给模型就是了。
"""
from __future__ import annotations

import argparse
import re
import statistics
import sys
import time
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tests"))

from _fixtures import make_session                          # noqa: E402
from app import models                                      # noqa: E402
from app.config import AppConfig                            # noqa: E402
from app.llm import intent as I                             # noqa: E402
from app.services.inventory import locations_inside         # noqa: E402
from app.services.risk import undecided                     # noqa: E402
from eval.local_cases import CASES, Case                    # noqa: E402
from eval.run_eval import SEEDS, _target_of                 # noqa: E402

VERBS = {"取": "take_out", "用": "consume", "放": "put_in", "挪": "move", "新": "put_in", "删": "delete_item"}


def _shown(result) -> list[str]:
    return [c["item_name"] for c in result.get("candidates") or []]


def _wanted_op(verb: str, spec: str) -> tuple:
    """"透明胶带×2>书桌" → (意图, 名字, 是否新建, 数量, 放哪, 要不要人挑)"""
    name, unsure, qty, to = re.fullmatch(r"(.+?)(\?)?(?:×(\d+))?(?:>(.+))?", spec).groups()
    return VERBS[verb], name, verb == "新", int(qty or 1), to, bool(unsure)


def _got_op(op) -> tuple:
    kind, name = _target_of(op)
    intent = "move" if op.get("keep_quantity") else "put_in" if op["intent"] == "create_item" else op["intent"]
    to = (op.get("location_path") or "").split(" / ")[-1] or op.get("location_name")
    return (intent, name, kind == "new", op["quantity"] if intent not in ("delete_item", "move") else 1,
            to if intent in ("put_in", "move") else None, op.get("matched_by") == "ambiguous" and bool(undecided(op)))


def check(case: Case, result: dict, db) -> str:
    """跟期望对不上的地方, 空串 = 对。"""
    ops = [op for op in result.get("operations") or [] if op.get("pending")]
    want_ops, wrong = [], []
    for part in re.split(r"\s*;\s*", case.want):
        verb, _, rest = part.partition(" ")
        specs = re.split(r"\s*,\s*", rest)
        if verb in VERBS:
            want_ops += [_wanted_op(verb, s) for s in specs]
        elif verb == "在":
            there = {op["item_name"] for op in result.get("operations") or []
                     if op["intent"] == "put_in" and not op.get("pending")}
            if there != set(specs):
                wrong.append(f"说本来就在的是 {sorted(there)}")
        elif verb == "找":
            if result["intent"] != "find" or set(_shown(result)) != set(specs):
                wrong.append(f"找到 {_shown(result)}")
        elif verb == "看":
            loc = db.query(models.Location).filter_by(name=rest).one()
            inside = locations_inside(db.query(models.Location).all(), [loc.id])
            there = {it.name for it in db.query(models.Item).all() if it.location_id in inside and it.quantity}
            if result["intent"] != "list" or set(_shown(result)) != there:
                wrong.append(f"列出 {_shown(result)}")
        elif verb == "位":
            if result["intent"] != "list" or rest not in result["speech"] or _shown(result):
                wrong.append(result["speech"])
        elif verb == "急":
            if rest not in result["speech"].split("可以用")[0]:
                wrong.append(f"没先说 {rest}: {result['speech']}")
        elif verb == "荐":
            must, _, fine = rest.partition(" + ")
            groups = [set(g.split("|")) for g in must.split()]
            got = set(_shown(result))
            lost = ["或".join(sorted(g)) for g in groups if not g & got]
            extra = got - set(fine.split()) - set().union(*groups)
            if lost or extra:
                wrong.append(f"漏了 {lost} 多了 {sorted(extra)}")
    if sorted(want_ops, key=str) != sorted((_got_op(op) for op in ops), key=str):
        wrong.append(f"要做 {[_got_op(op) for op in ops]}")
    return "; ".join(wrong)


def run(cases: list[Case]) -> list[dict]:
    cfg = AppConfig()
    seeded: dict[str | None, object] = {}
    rows = []
    for case in cases:
        db = seeded.get(case.fixture)
        if db is None:
            db = seeded[case.fixture] = make_session()
            SEEDS[case.fixture](db)
        db.query(models.Item).all()
        started = time.perf_counter()
        parsed = I.answer_locally(case.text, db, cfg)
        ms = (time.perf_counter() - started) * 1000
        why = ""
        if parsed:
            result = I.execute_intent(db, case.text, parsed, cfg, plan_only=True)
            why = "该交给模型: " + result["speech"] if case.want == "模型" else check(case, result, db)
        rows.append(dict(case=case, caught=bool(parsed), why=why, ms=ms))
        # 只出方案, 不该写库; 真写了就让后面的句子全乱, 不如当场停下。
        assert not (db.new or db.dirty or db.deleted), case.text
        db.rollback()
    return rows


def report(rows: list[dict], quiet: bool = False) -> int:
    by_group: dict[str, list[dict]] = defaultdict(list)
    for r in rows:
        by_group[r["case"].group].append(r)
    print(f"{'句数':>5}{'该接':>6}{'接住':>6}{'接对':>6}{'误接':>6}   分类")

    def line(name: str, rs: list[dict]) -> None:
        mine = [r for r in rs if r["case"].want != "模型"]
        caught = [r for r in mine if r["caught"]]
        print(f"{len(rs):>7}{len(mine):>8}{len(caught):>8}{sum(not r['why'] for r in caught):>8}"
              f"{sum(r['caught'] for r in rs if r['case'].want == '模型'):>8}   {name}")
    for name, rs in by_group.items():
        line(name, rs)
    line("合计", rows)

    mine = [r for r in rows if r["case"].want != "模型"]
    caught = [r for r in mine if r["caught"]]
    stolen = [r for r in rows if r["case"].want == "模型" and r["caught"]]
    wrong = [r for r in caught if r["why"]]
    ms = sorted(r["ms"] for r in rows)
    print(f"\n接住率 {len(caught)}/{len(mine)} = {len(caught) / max(1, len(mine)):.1%}, "
          f"接住的里面对 {1 - len(wrong) / max(1, len(caught)):.1%}, 误接 {len(stolen)}/{len(rows) - len(mine)}, "
          f"耗时中位 {statistics.median(ms):.1f} ms / 最慢 {ms[-1]:.1f} ms")
    for title, rs in (("接错", wrong), ("误接", stolen)):
        for r in rs:
            print(f"  {title}: {r['case'].text}\n      期望 {r['case'].want}\n      {r['why']}")
    if not quiet:
        for r in mine:
            if not r["caught"]:
                print(f"  没接住: {r['case'].text}  (期望 {r['case'].want})")
    return 1 if wrong or stolen else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-q", "--quiet", action="store_true", help="不列没接住的")
    args = ap.parse_args()
    return report(run(CASES), args.quiet)


if __name__ == "__main__":
    raise SystemExit(main())
