"""方案风险判定 —— 决定一条操作能不能不问就做。

群机器人和关了逐条确认的网页端共用: 说得清楚的直接做, 要人拿主意的先出方案。
要人拿主意的是这几种: 删档、没认准是哪一件、位置不明确或没登记过、库里没有要新建。
误操作真正会造成损失的就是它们。群里一次改三条以上也先问一句。
"""
from __future__ import annotations

from typing import Any

_MUTATIONS = {"take_out", "put_in", "consume", "create_item", "delete_item"}
MULTI_THRESHOLD = 3

# 这两种"没认准"是同一类风险: 系统从多个候选里挑了一个替用户做主。
# fuzzy = 只有名字相近的; ambiguous = 多处同名, _plan_one 预选了第一条。
_UNSURE_MATCHES = {"fuzzy", "ambiguous"}


def undecided(op: dict[str, Any]) -> str:
    """方案里的这一条为什么要人拿主意。空串 = 说得清楚, 按预选的做就行。"""
    intent = op.get("intent")
    if op.get("selected") == "skip":        # 库里没有、又不能新建, 做了也什么都不会发生
        return ""
    if intent == "delete_item":
        return "包含删除物品档案"
    if op.get("matched_by") in _UNSURE_MATCHES:
        return "有物品没认准, 是从几个候选里挑的"
    if op.get("location_options"):
        return "有操作的目标位置不明确"
    if intent in ("put_in", "create_item") and op.get("location_name") and not op.get("location_id"):
        return "说的位置没登记过"
    if intent == "put_in" and op.get("selected") == "new":      # 说了"新增"的是 create_item, 不用再问
        return "库里没有, 要新建"
    return ""


def plan_risk(operations: list[dict[str, Any]]) -> tuple[bool, str]:
    """返回 (是否高风险, 中文原因)。低风险时原因是空串。"""
    mutations = [o for o in operations or [] if o.get("intent") in _MUTATIONS and o.get("pending", True)]
    for op in sorted(mutations, key=lambda o: o.get("intent") != "delete_item"):    # 有删档的先说删档
        why = undecided(op)
        if why:
            return True, why
    if len(mutations) >= MULTI_THRESHOLD:
        return True, f"一次要改 {len(mutations)} 条记录"
    return False, ""
