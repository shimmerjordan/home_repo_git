"""Voice-text → structured intent → DB action.

Pipeline:
  0. Try to answer without a model: plain sentences (quick.py), "what's in X" (needs.py),
     everyday situations (situations.py). Milliseconds, and it still works when the model is down.
  1. Build a compact inventory summary scoped to the query.
  2. Ask the LLM (via OpenAI-compatible chat) to choose an intent + parameters.
     Prefer tool-calling; fall back to JSON mode for providers that don't support tools.
  3. Validate the response, compute confidence, optionally execute.
"""
from __future__ import annotations

import logging
import re
import uuid
from typing import Any, Awaitable, Callable

from sqlalchemy.orm import Session

from .. import models
from ..config import AppConfig
from ..services import inventory
from ..services.inventory import Places, location_path, mentions, name_key, record_stock_change, search_items
from ..services.logbuffer import app_log
from ..services.risk import undecided
from ..services.summary import build_summary

log = logging.getLogger("storage.intent")
from . import needs, quick, situations
from .client import LLMClient, LLMError, LLMTruncated
from .lexicon import Lexicon


SYSTEM_PROMPT = """你是家庭仓储管家的语义解析器, 同时要给出温暖、口语化的中文回答。
你的工作:
1. 阅读用户语句和当前的库存摘要
2. 注意位置层级最上层可能是"家"(如 我家 / 老家 / 父母家),"家"下面才是房间。用户没特别说"在老家"之类的话, 默认指主要居住的家
3. 选择一个意图: find / take_out / put_in / consume / list / create_item / delete_item / assist / unknown
   - take_out: "借出" — 我拿出来用一下, **稍后需要归位**(如 "我拿了卷尺"/"借走螺丝刀"/"拿出充电宝")
   - consume:  "消耗完" — 用完了/扔了/吃了/送人了, **不会归位**(如 "我喝完了一瓶水"/"用完最后一支牙膏"/"吃了两片药"/"扔了过期面包")
   - delete_item: "把这条记录删掉" — 用户要**移除物品档案本身**, 不是消耗库存
     (如 "把充电宝从库里删了"/"删除这条记录"/"这个物品不要了, 删掉")
     与 consume 的区别: consume 是东西用完了但档案还在(可以再补货); delete_item 是这条记录压根不该存在
     后端不会立即执行, 会让用户在界面上二次确认
   - 如果用户没明示但语义模糊(如"拿了 X"), 默认 take_out (借出, 提示归位); "用了/喝了/吃了/扔了/丢了/送了" 这类完成态明显是 consume
   - assist: 用户表达"需求/症状/问题"(如 "我发烧了家里有什么药"、"想擦地板用什么"),
     需要你从库存里挑选可能解决该需求的所有相关物品。把 item_id 全部放进 candidates,
     并在 recommendations 里给出 [{item_id, purpose}] 说明每件物品的用途, speech 用一句
     人话总结(如"家里有这几样可以试: 布洛芬退烧 / 体温计 / 维C")
4. 在候选物品中匹配用户最可能指的物品(基于名称/别名/分类/上下文做语义匹配, 如果用户说"在老家", 优先匹配老家下面的物品)
5. 给出 0~1 之间的 confidence:
   - 物品名/位置和用户说法明确一致 -> 0.9+
   - 通过别名/语义推断 -> 0.6~0.85
   - 多个候选难以区分或缺关键信息 -> <0.5
   - 库存里没找到匹配 -> <0.3
6. speech 字段: 用一句温暖的中文话术回答用户(不超过60字), 风格参考下面的例子, 适当口语化:
   - 找到: "找到啦, 充电宝在卧室床头柜, 库存 1 个"
   - 模糊找到: "你可能想找的是充电宝, 放在卧室床头柜哦"
   - 没找到: "暂未找到这种东西, 可能还没登记进来"
   - 借出 (take_out): "已记录取出充电宝 1 个, 用完记得归位哦"
   - 消耗 (consume): "已记录用完 1 瓶水, 剩 2 瓶"
   - 存入成功: "好的, 已存入螺丝刀到工具箱, 现在共 3 件"
   - 新增成功: "记下啦, 充电宝放在卧室床头柜了"
   - 不确定: "我不太确定, 是想找充电宝吗"

批量操作 (最重要, 这里出错代价最大):
- 用户一句话涉及**多个物品**时 (无论查询还是操作), 必须把每个物品**各自一条**列进 operations 数组,
  一条不落。绝不能只处理第一个, 也绝不能把多个物品塞进同一条的 item_name 里
- 先在心里数一遍用户提到了几个物品, operations 的条数必须等于这个数
- operations 里每条包含: intent / item_id / item_name / location_id / location_name / quantity / force_new
- **数量各自算**: "两瓶水和三包纸巾" -> 水 quantity=2, 纸巾 quantity=3。没说数量就是 1
- 例1 "把手表、铅笔、橡皮放进书桌1" -> 三条 put_in; 位置从"位置列表"里找 id 填 location_id, 找不到就填 location_name="书桌1"
- 例2 "我消耗了一瓶水和两片药" -> 两条 consume (quantity 分别 1 和 2)
- 例3 "手表和铅笔在哪" -> 两条 find
- 例4 "拿了卷尺, 顺便把螺丝刀放回工具箱" -> 一条 take_out + 一条 put_in
- 例5 "我用完了洗手液, 拿了螺丝刀和卷尺, 把两个充电器放回书桌1" -> 四条 (consume/take_out/take_out/put_in)
- 顶层 intent 填第一个操作的意图, speech 一句话总结全部操作
- 只有一个物品/操作时 operations 留空, 继续用顶层字段

物品匹配 (第二重要):
- **不确定就不要猜 item_id**。把 item_id 留空 (null)、把 item_name 填成用户说的原词、
  把你觉得可能的几个 id 放进 candidates, 并调低 confidence。后端会让用户在界面上挑,
  你猜错了会把库存加到别人头上, 而留空只是多点一下
- 只有当库存里那条记录的**名称或别名和用户说的基本一致**时才填 item_id
- 语义相近但不是同一样东西 (充电宝 vs 充电器 / 洗发水 vs 洗手液 / 螺丝刀 vs 螺丝) 一律**不要**填 item_id

force_new (全新物品, 不要匹配):
- 用户说"**新增/新建/添加/录入/新买的/记一个新的** X" 时, 说明 X 是全新物品:
  intent 用 create_item, 并且 **force_new=true**, item_id 必须留空
- 这种情况下就算库存里有同名的也不要匹配 —— 用户的意思是再建一条新档案
- 反之 "把X放进Y" / "X放回Y" 是归位/入库, 不是新增: 用 put_in, force_new=false
- "又买了两瓶水" / "补货" 这类是补库存: 用 put_in, 优先匹配已有档案 (包括"库存为0的旧档案"那一段)
- **多物品句里, force_new 要每条操作各自判断, 不能因为句子里出现一次"新增"就全部设 true**:
  "新增手表和铅笔到书桌1" -> 两条都是 force_new=true (两个都是新东西);
  "新增一个订书机到书桌1, 再把卷尺也放进去" -> 只有订书机 force_new=true, 卷尺是已有物品收纳, 用 put_in / force_new=false

否定 (用户明确说不要的物品):
- 用户说"别拿/不要/不用/除了/甭" 某个物品时, 那个物品**不要出现在 operations 里**,
  也不要出现在顶层字段: "拿卷尺, 别拿螺丝刀" 只输出卷尺这一条, 螺丝刀完全不提

数量与量词:
- 一打=12; 一双/一对/一副 记的是这个计数单位本身、不换算成只数 (比如"两双袜子" quantity=2);
  "半瓶/半包"这类按 1 记 (quantity 只能是整数, 不做分数)

注意:
- "我刚拿了X"对应 take_out (借出, 待归位); "我用完了X" / "X 喝完了" / "扔了X" 对应 consume (永久减库存, 不待归位)
- "我把X放在Y了"对应 put_in (归位; 如果有 take_out 待归位的同名物品, 自动抵消)
- create_item 必须包含 item_name 和(可选) location_id
- 如果完全无法理解, intent=unknown, confidence=0
"""


INTENT_SCHEMA_HINT = """{
  "intent": "find|take_out|put_in|consume|list|create_item|delete_item|assist|unknown",
  "confidence": 0.0,
  "speech": "string (中文, 给用户的简短回答)",
  "item_id": null,                // 已存在物品 id (find/take_out/put_in)
  "item_name": null,              // create_item 用
  "location_id": null,            // put_in / create_item 可用
  "quantity": 1,
  "candidates": [123, 456],       // 备选 item_id, 当不确定时给出
  "operations": [                 // 一句话涉及多个物品时列出全部 (含 find 查询), 单操作留空
    {"intent": "consume|find|take_out|put_in|create_item|delete_item", "item_id": 12, "item_name": "矿泉水",
     "location_id": null, "location_name": null, "quantity": 1, "force_new": false}
  ],
  "reasoning": "string (一句解释)"
}"""


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "submit_intent",
            "description": "Submit the parsed intent for the user's voice query.",
            "parameters": {
                "type": "object",
                "properties": {
                    "intent": {
                        "type": "string",
                        "enum": ["find", "take_out", "put_in", "consume", "list", "create_item", "delete_item", "assist", "unknown"],
                    },
                    "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                    "speech": {"type": "string"},
                    "item_id": {"type": ["integer", "null"]},
                    "item_name": {"type": ["string", "null"]},
                    "location_id": {"type": ["integer", "null"]},
                    "location_name": {
                        "type": ["string", "null"],
                        "description": "目标位置名称 (位置列表里找不到 id 时填)",
                    },
                    "quantity": {"type": "integer", "default": 1},
                    "force_new": {
                        "type": "boolean",
                        "default": False,
                        "description": "true = 用户说的是全新物品(新增/新建/添加/录入/新买的), 不要匹配任何已有物品",
                    },
                    "candidates": {
                        "type": "array",
                        "items": {"type": "integer"},
                        "default": [],
                    },
                    "operations": {
                        "type": "array",
                        "description": "一句话涉及多个物品时列出全部操作 (查询/取出/存入/消耗/新建都算); 单操作留空用顶层字段",
                        "items": {
                            "type": "object",
                            "properties": {
                                "intent": {
                                    "type": "string",
                                    "enum": ["find", "take_out", "put_in", "consume", "create_item", "delete_item"],
                                },
                                "item_id": {"type": ["integer", "null"]},
                                "item_name": {"type": ["string", "null"]},
                                "location_id": {"type": ["integer", "null"]},
                                "location_name": {
                                    "type": ["string", "null"],
                                    "description": "目标位置名称 (位置列表里找不到 id 时填)",
                                },
                                "quantity": {"type": "integer", "default": 1},
                                "force_new": {
                                    "type": "boolean",
                                    "default": False,
                                    "description": "true = 全新物品, 不要匹配已有物品。每条操作独立判断, "
                                                   "不要因为句子里出现一次'新增'就给所有条目都设 true",
                                },
                            },
                            "required": ["intent"],
                        },
                        "default": [],
                    },
                    "recommendations": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "item_id": {"type": "integer"},
                                "purpose": {"type": "string"},
                            },
                            "required": ["item_id", "purpose"],
                        },
                        "default": [],
                    },
                    "reasoning": {"type": "string"},
                },
                "required": ["intent", "confidence", "speech"],
            },
        },
    }
]


# delete_item 也算 mutation(低置信度要确认), 但它在执行层是唯一"只解析不执行"的动作。
MUTATION_INTENTS = {"take_out", "put_in", "consume", "create_item", "delete_item"}
# Batch entries may additionally be read-only lookups ("手表和铅笔在哪").
BATCH_INTENTS = MUTATION_INTENTS | {"find"}


# "新增/新建/添加..." 这类措辞 = 全新物品, 不要往已有档案上匹配 (用户明确要求)。
# 只信 prompt 是不够的 —— 模型偶尔会把"新增X到Y"解析成 put_in, 所以后端再兜一道。
FORCE_NEW_VERBS = re.compile(r"新增|新建|新添|添加|录入|新登记|记一个新|新买的|买了个新")
# 反例: 这些措辞是补库存/归位, 即使句中出现"买"也**不能**当成全新物品。
RESTOCK_HINTS = re.compile(r"补货|补充|又买|再买|补上|添满")

# 分句边界: 标点, 以及"再/然后/接着/另外"这类起新动作的连接词。
# 整句 force_new 兜底只作用于含"新增"措辞的那个分句 —— "新增跑步机到书房,
# 再放两个螺丝到工具箱" 里"新增"只管跑步机, 螺丝是另一件事。把它也升级成
# 新建会给已有的螺丝静默建一条重复档案, 而不升级的话最坏只是回一句
# "库里没有X, 要新建吗" (T4 之后 put_in 找不到就是这个行为) —— 问比乱写安全。
_CLAUSE_SPLIT = re.compile(r"[,，;；。!!?？\n]|再|然后|接着|另外|顺便")


def _force_new_clause_span(utterance: str) -> tuple[int, int] | None:
    """含"新增"措辞的那个分句在原句里的 [起, 止) 区间; 没有就 None。

    用区间而不是 `name in clause` 子串判断: "把螺丝放进工具箱, 再新增一把螺丝刀"
    里 "螺丝" 是 "螺丝刀" 的子串, 子串判断会把已有的螺丝也升级成建新档。
    """
    pos = 0
    for part in _CLAUSE_SPLIT.split(utterance or ""):
        start = (utterance or "").find(part, pos)
        if start < 0:
            start = pos
        end = start + len(part)
        if part and FORCE_NEW_VERBS.search(part):
            return (start, end)
        pos = end
    return None

# 量词 → 倍数。只收有确定倍数的; "些/若干/几"这类模糊词不进表 (维持 1)。
#
# 为什么"双/对/副"是 1 而不是 2: 它们的计数单位就是"双"本身 —— 家里记袜子记的是
# 几双, 不是几只, 所以"两双袜子"记 2。放进表里不是为了乘, 是为了**认出**这个数字:
# 不认识"双"的话, "拿两双袜子" 会走到默认值 1, 那个 2 就丢了。
# "打"不同: 没人会记"1 打铅笔", 一打就该展开成 12。
_QUANTIFIER_MAP = {"打": 12, "双": 1, "对": 1, "副": 1}
_QUANTIFIER_RE = re.compile(
    r"([一二两三四五六七八九十\d]+)\s*(" + "|".join(_QUANTIFIER_MAP) + r")")
_CN_NUM = {"一": 1, "二": 2, "两": 2, "三": 3, "四": 4, "五": 5,
           "六": 6, "七": 7, "八": 8, "九": 9, "十": 10}

# 否定: 只处理"整句里明确不要某个东西"这种情形。条件句 ("如果没有就…")
# 和指代 ("把它放回去") 不在范围内 —— 那需要多轮上下文, 是另一件事。
NEGATION_HINTS = re.compile(r"别|不要|不用|除了|甭")
# "别忘/别客气"这类是习语, "别针"是东西, "不用的/不要的"这类是定语 (形容物品本身), 都不是
# "不要这个物品"。误判的代价是静默丢掉用户真正要做的操作, 比漏判严重得多。
_NEG_FALSE_FRIENDS = re.compile(r"别忘|别客气|不用谢|不用管|不要紧|别针|特别|分别|别人")
_NEG_ATTRIBUTIVE = re.compile(r"(别|不要|不用|甭)的")


def _looks_force_new(text: str) -> bool:
    """整句里是否有"这是个新物品"的明确措辞。"""
    if not text:
        return False
    if RESTOCK_HINTS.search(text):
        return False
    return bool(FORCE_NEW_VERBS.search(text))


def _cn_int(s: str) -> int | None:
    if s.isdigit():
        return int(s)
    if len(s) == 1:
        return _CN_NUM.get(s)
    return None


def _quantity_from_text(utterance: str, item_name: str, given: int | None) -> int:
    """LLM 没给数量时, 从量词里兜一个。给了正数就用它的 —— 结果永远 >= 1
    (负数/零是模型偶尔把"少了两个"解析成 -2 这类数据损坏, 原样落库会让
    take_out 的 max(0, q-(-2)) 变成加库存)。

    "模型没给" 这个信息靠 `given is None` 表达, 所以 `_op_from_parsed` **不能**
    把它钳成 1 —— 一旦钳了, 量词兜底对单物品句就永远介入不了。曾经试过改判
    `given > 1` 来绕开这点, 那会让模型明确给出的 1 也被忽略:
    "拿一打铅笔和一个电池" 里电池给了 1 却被算成 12, 等于把量词渗透这个 bug
    从另一个门放了回来。正确的做法是保住 None, 这里只认正数。

    量词要挑**离这个物品名最近、且同一分句内的前置量词**: "拿一打铅笔和两双
    袜子" 里铅笔是 12、袜子是 2; "拿一打铅笔, 再把牙膏放进抽屉" 里牙膏没带
    量词, 不该跟着变成 12 —— 量词和物品名必须同一分句 (复用 A4 的
    _CLAUSE_SPLIT)。量词匹配区间也不许和物品名本身重叠: "三打印纸"里的
    "打"是"打印纸"的一部分, 不是量词。
    """
    if given is not None and given > 0:
        return given
    text = utterance or ""
    name = item_name or ""
    idx = text.find(name) if name else -1
    name_end = idx + len(name) if idx >= 0 else -1

    # 物品名所在分句的 [起, 止) 区间; 找不到就整句都算 (没有分句信号可用)。
    clause_start, clause_end = 0, len(text)
    if idx >= 0:
        pos = 0
        for part in _CLAUSE_SPLIT.split(text):
            start = text.find(part, pos)
            if start < 0:
                start = pos
            end = start + len(part)
            if start <= idx < end:
                clause_start, clause_end = start, end
                break
            pos = end

    matches: list[tuple[int, int]] = []
    for m in _QUANTIFIER_RE.finditer(text):
        if not (clause_start <= m.start() < clause_end):
            continue
        if idx >= 0 and m.start() < name_end and m.end() > idx:
            continue
        n = _cn_int(m.group(1))
        if n:
            matches.append((m.end(), n * _QUANTIFIER_MAP[m.group(2)]))
    if not matches:
        return 1
    before = [q for end, q in matches if idx >= 0 and end <= idx]
    best = before[-1] if before else matches[0][1]
    return max(1, best or 1)


def _told_about(utterance: str, name: str, names: list[str]) -> dict[str, Any]:
    """这样东西说没说几件 (counted), 是怎么放下的 (how, 见 quick.manner)。

    names 是这句话里的全部物品名和位置名, 先盖住: "补胎工具包"里的"补"、"3个抽屉柜"里的数都不算。
    只看它自己那个分句; 没提到任何东西的分句 ("超市买的, 牛奶放冰箱") 说的是整件事, 也看。
    """
    text = said = utterance or ""
    for n in sorted({n for n in (*names, name) if n}, key=len, reverse=True):
        text = text.replace(n, "\0" * len(n))
    at, start, mine, rest = said.find(name) if name else -1, 0, [], []
    for a, b in [*(m.span() for m in _CLAUSE_SPLIT.finditer(text)), (len(text), len(text))]:
        if at < 0 or start <= at < a:
            mine.append(text[start:a])
        elif "\0" not in text[start:a]:
            rest.append(text[start:a])
        start = b
    return {"counted": any(map(quick.says_count, mine)), "how": next(filter(None, map(quick.manner, mine + rest)), "")}


def _is_negated(utterance: str, item_name: str) -> bool:
    """物品名前面 6 个字以内出现否定词 —— "拿卷尺, 别拿螺丝刀" 里只有螺丝刀被否定。

    先把窗口里 `_NEG_FALSE_FRIENDS` (习语) 和 `_NEG_ATTRIBUTIVE` (定语) 命中的
    片段抹掉 (替换成等长空格), 再看剩下的有没有真否定 —— 避免"别忘了拿X"
    "不用的X"这类假朋友被误判成"不要X"。
    """
    if not item_name or not NEGATION_HINTS.search(utterance or ""):
        return False
    idx = utterance.find(item_name)
    if idx < 0:
        return False
    window = utterance[max(0, idx - 6):idx]
    window = _NEG_FALSE_FRIENDS.sub(lambda m: " " * len(m.group()), window)
    window = _NEG_ATTRIBUTIVE.sub(lambda m: " " * len(m.group()), window)
    return bool(NEGATION_HINTS.search(window))


def _coerce_int(val: Any) -> int | None:
    """LLM 偶尔把 id 给成字符串 "12" 或 "null"。"""
    if val is None or isinstance(val, bool):
        return None
    try:
        return int(val)
    except (TypeError, ValueError):
        return None


def _op_from_parsed(parsed: dict[str, Any]) -> dict[str, Any] | None:
    """Extract a single operation dict from a top-level parsed intent (or None).

    quantity 这里**不钳成 1**, 保留 None: "模型没给数量"是量词兜底
    (_quantity_from_text) 唯一的触发信号, 钳掉之后 "拿一打电池" 这类单物品句
    永远只会取 1 个。三个调用点产出的 op 最终都会过 _normalize_operations,
    下限在那里统一兜。
    """
    if parsed.get("intent") not in BATCH_INTENTS:
        return None
    return {
        "intent": parsed["intent"],
        "item_id": _coerce_int(parsed.get("item_id")),
        "item_name": parsed.get("item_name"),
        "location_id": _coerce_int(parsed.get("location_id")),
        "location_name": parsed.get("location_name"),
        "quantity": _coerce_int(parsed.get("quantity")),
        "force_new": bool(parsed.get("force_new")),
        **{k: parsed[k] for k in ("counted", "how") if k in parsed},
    }


# 少数模型会把 intent 写成同义词, 映射回来比直接丢掉好。
_INTENT_ALIASES = {
    "take": "take_out", "takeout": "take_out", "borrow": "take_out", "remove": "take_out",
    "put": "put_in", "putin": "put_in", "store": "put_in", "add": "put_in", "restock": "put_in",
    "use": "consume", "used": "consume", "finish": "consume", "discard": "consume",
    "create": "create_item", "new": "create_item", "new_item": "create_item",
    "delete": "delete_item", "remove_item": "delete_item",
    "search": "find", "lookup": "find", "query": "find", "where": "find",
}


def _op_key(op: dict[str, Any]) -> tuple:
    """去重键。多 tool_call 合并 (见 parse_intent) 会产生完全重复的条目。"""
    return (
        op["intent"], op.get("item_id"),
        (op.get("item_name") or "").strip().lower(),
        op.get("location_id"), (op.get("location_name") or "").strip().lower(),
        op["quantity"],
    )


def _normalize_operations(parsed: dict[str, Any], utterance: str = "") -> list[dict[str, Any]]:
    """Coerce parsed['operations'] into a clean list of batch ops.

    以前这里对任何看不懂的条目直接 `continue` —— 静默丢一条操作, 用户完全无从察觉。
    现在: 别名映射一次, 丢弃的写进 parsed['_dropped_ops'] 让上层能记日志, 并去重。
    """
    ops: list[dict[str, Any]] = []
    dropped: list[Any] = []
    seen: set[tuple] = set()
    sentence_force_new = _looks_force_new(utterance)
    names = [str(raw.get(k) or "") for raw in parsed.get("operations") or [] if isinstance(raw, dict)
             for k in ("item_name", "location_name")]
    for raw in parsed.get("operations") or []:
        if not isinstance(raw, dict):
            dropped.append(raw)
            continue
        intent = str(raw.get("intent") or "").strip()
        intent = _INTENT_ALIASES.get(intent.lower(), intent)
        if intent not in BATCH_INTENTS:
            dropped.append(raw)
            continue
        op = {
            "intent": intent,
            "item_id": _coerce_int(raw.get("item_id")),
            "item_name": raw.get("item_name"),
            "location_id": _coerce_int(raw.get("location_id")),
            "location_name": raw.get("location_name"),
            "quantity": _quantity_from_text(utterance, raw.get("item_name") or "",
                                            _coerce_int(raw.get("quantity"))),
            "force_new": bool(raw.get("force_new")),
        }
        # 本地通道自己就知道, 模型给的 1 分不出是说了"一个"还是没说。
        op.update(_told_about(utterance, op["item_name"] or "", names))
        op.update({k: raw[k] for k, kind in (("counted", bool), ("how", str)) if isinstance(raw.get(k), kind)})
        op["counted"] = op["counted"] or op["quantity"] > 1
        # create_item 本身就是"建一条新的", 语义上等价于 force_new。
        if op["intent"] == "create_item":
            op["force_new"] = True
        # 反过来: 模型给了 force_new=true 却仍写成 put_in (字段没同步) ——
        # 按它自己给的 force_new 校正 intent, 只改这一条自己的, 不影响其它条目。
        elif op["intent"] == "put_in" and op["force_new"]:
            op["intent"] = "create_item"
        if _is_negated(utterance, op["item_name"] or ""):
            dropped.append(op)
            continue
        if _op_key(op) in seen:
            continue
        seen.add(_op_key(op))
        ops.append(op)
    # 句子明确是新增措辞, 而 LLM 一条都没标 force_new —— 说明它没做这个判断,
    # 那就按"新增"所在的那个分句来兜底。只要它标了任何一条, 就尊重它的判断,
    # 一个字都不改。
    if sentence_force_new and ops and not any(o.get("force_new") for o in ops):
        span = _force_new_clause_span(utterance)
        for o in ops:
            name = o.get("item_name") or ""
            if o["intent"] != "put_in" or not name or span is None:
                continue
            idx = (utterance or "").find(name)
            if idx >= 0 and span[0] <= idx < span[1]:
                o["intent"] = "create_item"
                o["force_new"] = True
    if dropped:
        parsed["_dropped_ops"] = dropped
    return ops


# ---- per-session lookup cache -------------------------------------------------
# plan / apply 一批 5 个物品会把 Location.all() / Item.all() 各查 5~10 遍。这里按 session
# 缓存整表, 任何 flush / rollback 立刻清空 —— 语义与"每次现查"完全一致 (session 是
# autoflush=False, 查询本来就只看得到已 flush 的数据)。
from sqlalchemy import event as _sa_event
from sqlalchemy.orm import Session as _SaSession

_CACHE_KEY = "_intent_cache"


def _cache(db: Session) -> dict:
    return db.info.setdefault(_CACHE_KEY, {})


def _clear_cache(session, *_args) -> None:
    session.info.pop(_CACHE_KEY, None)


_sa_event.listen(_SaSession, "after_flush", _clear_cache)
_sa_event.listen(_SaSession, "after_rollback", _clear_cache)
_sa_event.listen(_SaSession, "after_commit", _clear_cache)


def _all_locations(db: Session) -> list[models.Location]:
    c = _cache(db)
    if "locations" not in c:
        c["locations"] = db.query(models.Location).all()
    return c["locations"]


def _all_items(db: Session) -> list[models.Item]:
    c = _cache(db)
    if "items" not in c:
        c["items"] = db.query(models.Item).all()
    return c["items"]


def _resolve_location(
    db: Session, ref: dict[str, Any]
) -> tuple[int | None, list[models.Location]]:
    """把 location_id / location_name 解析成真实 Location id。

    返回 (命中id, 歧义候选)。对得上的恰好一个就用它, 多个就一个都不选, 把候选交回给调用方
    让用户挑 (两个房间各有一个"柜子"也是这样)。怎么算对得上见 Places.resolve。
    """
    if ref.get("location_id"):
        loc = db.get(models.Location, ref["location_id"])
        if loc:
            return loc.id, []
    name = name_key(ref.get("location_name"))
    candidates = Places(_all_locations(db)).resolve(name)
    if len(candidates) == 1:
        return candidates[0].id, []
    if candidates:
        # 名字长度最接近的排前面, 同长按全路径排 —— 只影响展示顺序, 不影响"不猜"。
        candidates.sort(key=lambda l: (abs(len(l.name or "") - len(name)),
                                       location_path(l)))
        return None, candidates
    return None, []


# 截断重试的放大倍数与硬上限。一次翻 4 倍足够覆盖"思考块吃掉大半预算"的情况。
TRUNCATION_RETRY_FACTOR = 4
TRUNCATION_RETRY_CAP = 16384


async def _ask(call: Callable[[int | None], Awaitable[dict[str, Any]]],
               text: str, cfg: AppConfig) -> dict[str, Any]:
    """调一次模型; 输出被 max_tokens 截断时用更大的预算重试一次。

    截断为什么必须重试而不能将就: tool_use 的 input JSON 断在一半时,
    operations 数组可能整个丢空 —— 用户说了四件事, 后端一件都没收到,
    却仍然按"成功"往下走。宁可多打一次请求。
    """
    try:
        return await call(None)
    except LLMTruncated as exc:
        bigger = min(TRUNCATION_RETRY_CAP,
                     max(exc.max_tokens, cfg.llm.max_tokens) * TRUNCATION_RETRY_FACTOR)
        log.warning("意图解析被截断 (max_tokens=%s), 用 %s 重试一次: %s",
                    exc.max_tokens, bigger, text[:60])
        app_log.warning("AI 输出被 max_tokens=%s 截断, 已用 %s 重试 —— "
                        "建议在 设置 → AI 模型 → 高级 里把“回答长度上限”调到 4096 以上",
                        exc.max_tokens, bigger)
        return await call(bigger)


def _came_up_empty(db: Session, text: str, parsed: dict[str, Any]) -> bool:
    """通用解析没落到任何一件东西上, 值得换"说处境 → 推荐"的问法再试一次。

    典型是"药在哪""帮我拿点止血的东西": 听着像找某样东西, 说的其实是一类。
    """
    ops = [op for op in parsed.get("operations") or [] if isinstance(op, dict)] or [parsed]
    intents = {str(op.get("intent")) for op in ops}
    if not intents & MUTATION_INTENTS and parsed["intent"] in ("assist", "unknown"):
        return True
    if not intents <= {"find", "take_out"}:
        return False
    if "take_out" in intents and "了" in text:
        return False      # "我拿了吹风机" 是在记账, 不是求推荐
    for op in ops:
        if _same_name_items(db, str(op.get("item_name") or "")):
            return False
        # 名字跟原话一个字都不沾的不作数: 小模型会给"药在哪"配一个保鲜膜的 id。
        for it in _items_by_id(db, [op.get("item_id"), *(op.get("candidates") or [])]):
            if set(f"{it.name}{it.aliases or ''}") & set(text):
                return False
    return True


def answer_locally(text: str, db: Session, cfg: AppConfig, *, loose: bool = False) -> dict[str, Any] | None:
    """不问模型就能答的: 说得明白的、问某处有什么的、常见的处境。答不了就是 None。

    loose = 模型连不上, 能答多少算多少。
    """
    text = quick.after_wake_word(text, cfg.voice.wake_words)
    items, locations = _all_items(db), _all_locations(db)
    lex = Lexicon(items, locations)
    parsed = quick.parse(text, lex, loose=loose)
    if not parsed:
        way, places = needs.route(text, items, locations)
        parsed = (needs.list_contents(places, items, locations) if way == "contents"
                  else situations.advise(text, lex, command=way == "command", loose=loose))
    return parsed and {**parsed, "source": "local"}


async def parse_intent(text: str, db: Session, cfg: AppConfig, *, force_ai: bool = False) -> dict[str, Any]:
    """解析一次意图。

    说得明白的不问模型 (见 answer_locally), 其余才问; 模型连不上时再放宽一点, 照字面能答的先答。
    parsed["source"] 是谁答的: local / ai。force_ai = 人看过本地的答案, 要模型重想。
    """
    parsed = None if force_ai else answer_locally(text, db, cfg)
    if parsed:
        return {"parsed": parsed, "summary": None}
    try:
        out = await _ask_model(text, db, cfg)
    except LLMError as exc:
        parsed = None if force_ai else answer_locally(text, db, cfg, loose=True)
        if not parsed:
            raise
        log.warning("模型没答上来 (%s), 按字面答: %s", exc, text[:60])
        return {"parsed": {**parsed, "notice": f"模型{exc.brief}, 先按字面找的"}, "summary": None}
    out["parsed"]["source"] = "ai"
    return out


async def _ask_model(text: str, db: Session, cfg: AppConfig) -> dict[str, Any]:
    """"我摔倒了"这类只说处境的走推荐, 其余走通用解析 (分流见 needs.route)。

    推荐那边说"这不是在求推荐", 或者通用解析一件东西都没对上, 就换另一条路再问一次,
    最多两次模型调用。
    """
    items = _all_items(db)
    way, _ = needs.route(text, items, _all_locations(db))

    def advise() -> Awaitable[dict[str, Any]]:
        return _ask(lambda n: needs.recommend(text, items, cfg, max_tokens=n), text, cfg)

    advice = await advise() if way == "need" else None
    if advice and advice["kind"] == "need":
        return {"parsed": advice, "summary": None}

    result = await _ask(lambda n: _parse_once(text, db, cfg, max_tokens=n), text, cfg)
    intent = result["parsed"]["intent"]
    if advice and intent == "list" and advice["recommendations"]:
        return {"parsed": advice, "summary": None}      # "有哪些工具": 要的是那几件, 不是一句话
    if _came_up_empty(db, text, result["parsed"]):
        try:
            advice = advice or await advise()
        except LLMError as exc:
            log.warning("补问推荐失败, 沿用通用解析的结果: %s", exc)
            return result
        if advice["recommendations"] or (
                intent in ("assist", "unknown") and advice["kind"] != "command"):
            return {"parsed": advice, "summary": None}
    return result


async def _parse_once(
    text: str, db: Session, cfg: AppConfig, *, max_tokens: int | None
) -> dict[str, Any]:
    summary = build_summary(db, text, fast_mode=cfg.llm.fast_mode)

    user_msg = (
        f"用户语句: {text}\n\n"
        f"当前库存摘要:\n{summary['text']}\n\n"
        f"请基于以上摘要和用户语句解析意图。"
    )
    if cfg.llm.supports_tools:
        user_msg += "\n请调用 submit_intent 工具返回结果。"
    else:
        user_msg += f"\n请按以下 JSON schema 返回:\n{INTENT_SCHEMA_HINT}"

    messages = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {"role": "user", "content": user_msg},
    ]

    client = LLMClient(cfg.llm)
    parsed: dict[str, Any]
    if cfg.llm.supports_tools:
        result = await client.chat(messages, tools=TOOLS,
                                   force_tool="submit_intent", max_tokens=max_tokens)
        calls = [tc["arguments"] for tc in result["tool_calls"] if tc.get("arguments")]
        if calls:
            parsed = calls[0]
            # Some models emit one submit_intent call per operation instead of
            # filling the operations array — merge every extra call in, so a
            # batch utterance ("我消耗了A和B") never silently drops operations.
            if len(calls) > 1:
                ops = list(parsed.get("operations") or [])
                if not ops:
                    first = _op_from_parsed(parsed)
                    if first:
                        ops.append(first)
                for extra in calls[1:]:
                    extra_ops = extra.get("operations") or []
                    if not extra_ops:
                        one = _op_from_parsed(extra)
                        extra_ops = [one] if one else []
                    ops.extend(extra_ops)
                if ops:
                    parsed["operations"] = ops
        elif result["content"] or result["tool_calls"]:
            # Fallback if model ignored the tool, or called it with nothing in it.
            parsed = await client.chat_json(messages, schema_hint=INTENT_SCHEMA_HINT,
                                            max_tokens=max_tokens)
        else:
            raise LLMError("Model returned neither tool call nor content")
    else:
        parsed = await client.chat_json(messages, schema_hint=INTENT_SCHEMA_HINT,
                                        max_tokens=max_tokens)

    # Validate & coerce.
    parsed.setdefault("intent", "unknown")
    try:
        parsed["confidence"] = max(0.0, min(1.0, float(parsed.get("confidence", 0.0))))
    except (TypeError, ValueError):
        parsed["confidence"] = 0.0
    parsed.setdefault("speech", "")
    parsed.setdefault("quantity", 1)
    parsed.setdefault("candidates", [])
    parsed.setdefault("recommendations", [])
    parsed.setdefault("operations", [])
    parsed.setdefault("force_new", False)
    return {"parsed": parsed, "summary": summary}


def _find_exact_item(db: Session, name: str) -> models.Item | None:
    """Exact name/alias match. Fuzzy matches intentionally ignored."""
    return next(iter(_same_name_items(db, name)), None)


def _cand_dicts(items: list[models.Item]) -> list[dict[str, Any]]:
    """Serialize items as IntentCandidate dicts, best match first."""
    return [
        {
            "item_id": it.id,
            "item_name": it.name,
            "location_path": location_path(it.location) if it.location else None,
            "score": max(0.0, 1.0 - i * 0.05),
        }
        for i, it in enumerate(items)
    ]


def _find_item_for_op(
    db: Session, op: dict[str, Any]
) -> tuple[models.Item | None, list[models.Item], str]:
    """Resolve one operation to an existing item.

    Returns (命中项, 候选列表, matched_by)。matched_by 是 exact / fuzzy / none。
    候选列表**必须**带回前端 —— 模糊匹配拿 top-1 就执行是误操作的根源:
    用户说"存入充电宝", 库里只有"充电器", 以前会直接给充电器加库存且不告诉任何人。
    """
    if op.get("item_id"):
        item = db.get(models.Item, op["item_id"])
        if item:
            return item, [item], "exact"
    name = (op.get("item_name") or "").strip()
    if not name:
        return None, [], "none"
    exact = _find_exact_item(db, name)
    if exact:
        return exact, [exact], "exact"
    # 以前是 limit=1 —— 候选本就查得到, 只是被丢掉了。
    matches = search_items(db, name, limit=5)
    if matches:
        return matches[0], matches, "fuzzy"
    return None, [], "none"


_OP_VERB = {"find": "查找", "take_out": "取出", "put_in": "存入", "consume": "用完",
            "create_item": "新增", "delete_item": "删除"}

# ---------------------------------------------------------------------------
# 待确认方案 (plan) —— 只解析不落库
#
# 为什么要有这一层: 老流程是"边解析边落库", 而 put_in/take_out/consume 在 item_id
# 缺失时会退化成 `candidates_objs[0]` —— 兜底查询用的还是**整句话**。于是
# "把新买的洗发水放进浴室柜子" 会命中"洗手液"并直接给它加库存, 用户只看到一句
# 汇总话术, 完全不知道加错了人头。plan 把"AI 认为是谁"变成"AI 建议是谁 + 全部候选",
# 由用户在界面上逐条确认。模糊命中一律**不预选已有物品**, 默认按新物品处理。
#
# 关了逐条确认、或者在群里说, 走的也是这份方案: 用不着人拿主意的按预选项直接做 (_execute_plan)。
# ---------------------------------------------------------------------------

# 允许"建一条新物品"的意图。取出/用完一个不存在的东西没有意义。
ALLOW_NEW_INTENTS = {"put_in", "create_item"}
# 方案里可选项的 key: "new" = 新建, "skip" = 跳过, "i:<id>" = 已有物品。
OPT_NEW = "new"
OPT_SKIP = "skip"


def _opt_key(item_id: int) -> str:
    return f"i:{item_id}"


def parse_option_key(key: str) -> tuple[str, int | None]:
    """把前端回传的 key 解析成 (kind, item_id)。"""
    key = (key or "").strip()
    if key == OPT_NEW:
        return OPT_NEW, None
    if key == OPT_SKIP:
        return OPT_SKIP, None
    if key.startswith("i:"):
        return "item", _coerce_int(key[2:])
    return OPT_SKIP, None


def _same_name_items(db: Session, name: str) -> list[models.Item]:
    return inventory.same_name_items(_all_items(db), name)


def _option_dict(it: models.Item, kind: str, score: float | None, adds: int | None = None,
                 still_out: int = 0) -> dict[str, Any]:
    loc = location_path(it.location) if it.location else "未指定位置"
    return {
        "key": _opt_key(it.id),
        "kind": kind,
        "item_id": it.id,
        "label": it.name,
        "sublabel": f"{loc} ×{it.quantity}",
        "score": score,
        "quantity": adds,
        "stock": it.quantity,
        "still_out": still_out,     # 拿走过、还没放回的件数。放下的先算这几件, 界面上要说明为什么件数会加
    }


def _where(items: list[models.Item]) -> str:
    """同名的几件分别在哪。"""
    return f"{items[0].name}在 {len(items)} 个地方都有: " + " ; ".join(
        f"{location_path(it.location) or '未登记位置'} (×{it.quantity})" for it in items)


def _do_find(db: Session, op: dict[str, Any]) -> dict[str, Any]:
    """只读查询一条 op。find 不改数据, 没必要让用户确认。"""
    item, cands, how = _find_item_for_op(db, op)
    same: list[models.Item] = []
    if how == "exact" and not op.get("item_id"):
        same = [it for it in _same_name_items(db, op["item_name"]) if (it.quantity or 0) > 0]
    if same:
        item, cands = same[0], same
    r: dict[str, Any] = {
        "intent": "find", "item_id": None, "item_name": op.get("item_name"),
        "quantity": op["quantity"], "executed": False, "transaction_id": None,
        "speech": "", "candidates": _cand_dicts(cands), "matched_by": how,
        "pending": False, "location_path": None, "remaining": None,
        "location_options": [],
    }
    if not item:
        r["speech"] = f"没找到{op.get('item_name') or '该物品'}"
        return r
    loc = location_path(item.location) if item.location else "未登记位置"
    r.update(item_id=item.id, item_name=item.name, executed=True,
             location_path=location_path(item.location) if item.location else None,
             remaining=item.quantity)
    r["speech"] = (_where(same) if len(same) > 1 else f"{item.name}在{loc}(×{item.quantity})" if item.quantity
                   else f"{item.name}用完了, 原来放在{loc}")
    return r


def _said_where(items: list[models.Item], text: str) -> list[models.Item]:
    """同名的几件里, 原话提到了所在位置的那些。大家都有的那段 (都在"我家") 分不出谁是谁, 不算。"""
    said = name_key(text)
    places = {it.id: {name_key(p) for p in location_path(it.location).split(" / ")} for it in items}
    shared = set.intersection(*places.values())
    return [it for it in items if any(len(p) > 1 and mentions(said, p) for p in places[it.id] - shared)]


def _how_many(op: dict[str, Any], items: list[models.Item], inside: set[int] | None, out: dict[int, int]) -> dict[int, int]:
    """记到这几件里的哪一件, 就给它加几件。0 = 件数不变, 只是换个地方。

    "把充电宝放到书桌"没说几件, 曾经一律加一件: 家里就一个充电宝, 挪了次地方变成两个。
    inside 是说的那个位置和它里面的所有位置, 没说放哪就是 None。out 是各拿走了几件还没还。
    """
    said, counted, how = op["quantity"], op.get("counted"), op.get("how")
    if op["intent"] != "put_in" or how in ("new", "taken"):
        return {it.id: said for it in items}

    def adds(it: models.Item) -> int:
        if it.id in out:                # 拿走过没还的, 放下的就是那几件
            return said if counted else out[it.id]
        if not it.quantity:
            return said
        if how == "move" or (how == "back" and said <= it.quantity):       # 没说过拿走, 数就没减过
            return 0
        if counted and said != it.quantity:
            return said
        there = inside is None or it.location_id in inside
        return said if there and quick.runs_out(it) else 0      # "把牛奶放进冰箱", 冰箱里本来就有: 是新买的
    return {it.id: adds(it) for it in items}


def _already_there(op: dict[str, Any], item: models.Item) -> dict[str, Any]:
    """说要放, 但它本来就记在那儿、也没记过拿走: 没有要改的, 告诉一声就行。"""
    place = location_path(item.location) if item.location else ""
    return {
        "intent": op["intent"], "item_id": item.id, "item_name": item.name, "quantity": op["quantity"],
        "executed": False, "transaction_id": None, "keep_quantity": True,
        "speech": f"{item.name}本来就在{place}, 还是 {item.quantity} 件" if place
        else f"{item.name}还是 {item.quantity} 件, 没登记过放在哪",
        "candidates": _cand_dicts([item]), "matched_by": "exact", "pending": False,
        "location_id": item.location_id, "location_path": place or None, "remaining": item.quantity,
        "location_options": [],
    }


def _plan_one(db: Session, op: dict[str, Any], text: str = "") -> dict[str, Any]:
    """给一条 op 算出候选选项和预选项。不碰数据库写入。"""
    intent = op["intent"]
    name = (op.get("item_name") or "").strip()
    allow_new = intent in ALLOW_NEW_INTENTS
    force_new = bool(op.get("force_new")) and allow_new

    # LLM 直接点名的那个 (可能既不在 exact 也不在 fuzzy 里)。先查它, 因为下面可能要借它的名字。
    llm_item = db.get(models.Item, op["item_id"]) if op.get("item_id") else None

    # 模型偶尔只给 item_id 不给 item_name。这时没有名字可用来"新建", 只能沿用它点的那条 ——
    # 不兜住的话会预选 "新建" 但名字是空的, 前端确认按钮永远点不下去。
    # 必须在算 exact/fuzzy **之前**补上, 否则拿空名字去查, 同名判定必然落空。
    borrowed_name = False
    if not name and llm_item is not None:
        name = llm_item.name or ""
        borrowed_name = True

    exact_items = _same_name_items(db, name) if name else []
    if intent in ("take_out", "consume"):       # 有货的才拿得出来
        exact_items = [it for it in exact_items if (it.quantity or 0) > 0] or exact_items
    told = _said_where(exact_items, text) if len(exact_items) > 1 else []
    # 最可能的排最前, 预选的就是它: 先看原话说的位置, 再看模型点的那条。
    exact_items.sort(key=lambda it: (it not in told, it is not llm_item))
    exact_ids = {it.id for it in exact_items}
    fuzzy_items = [it for it in search_items(db, name, limit=5) if it.id not in exact_ids] if name else []
    if llm_item is not None and llm_item.id not in exact_ids and llm_item not in fuzzy_items:
        fuzzy_items.insert(0, llm_item)

    loc_id, loc_ambig = _resolve_location(db, op)
    loc = db.get(models.Location, loc_id) if loc_id else None
    if not allow_new:       # 只有往里放才非要弄清是哪个位置
        loc_ambig = []
    unplaced = bool(loc_ambig or (allow_new and op.get("location_name") and not loc))      # 说了放哪, 但还没弄清是哪儿
    inside = inventory.locations_inside(_all_locations(db), [loc_id]) if loc else set() if unplaced else None
    found = exact_items + fuzzy_items
    out: dict[int, int] = {}
    if intent == "put_in" and op.get("how") not in ("new", "taken"):
        out = {i: slot["qty"] for i, slot in inventory.still_out(db, [it.id for it in found]).items()}
    adds = _how_many(op, found, inside, out) if allow_new else {}

    options: list[dict[str, Any]] = []
    new_opt = {
        "key": OPT_NEW, "kind": "new", "item_id": None,
        "label": f"新建「{name or '未命名'}」", "sublabel": "", "score": None, "quantity": op["quantity"],
    }
    if allow_new and force_new:
        options.append(new_opt)
    for it in exact_items:
        options.append(_option_dict(it, "exact", 1.0, adds.get(it.id), out.get(it.id, 0)))
    for i, it in enumerate(fuzzy_items):
        options.append(_option_dict(it, "fuzzy", round(max(0.05, 0.6 - i * 0.1), 2), adds.get(it.id), out.get(it.id, 0)))
    if allow_new and not force_new:
        options.append(new_opt)

    # 预选 + 理由。这里的取舍是本功能的核心: **模糊命中绝不预选已有物品。**
    if not name:
        # 既没名字也没 id, 什么都干不了。
        selected, matched_by = OPT_SKIP, "none"
        reason = "没听出是哪件东西"
    elif borrowed_name and llm_item is not None:
        # 名字是从 item_id 反查来的 —— 用户根本没说物品名(比如"把它放回书桌1"),
        # 那就没有"新建"的余地, 直接用模型点的那条。
        selected, matched_by = _opt_key(llm_item.id), "exact"
        reason = f"按上下文认成「{name}」"
    elif force_new:
        selected, matched_by = OPT_NEW, "created"
        reason = "说了新增 → 默认建新"
    elif llm_item is not None and not exact_items and not allow_new:
        # 只有 id 没同名记录, 且这条不能新建 (取出/用完) —— 就用模型点的那条, 但明说是猜的。
        selected, matched_by = _opt_key(llm_item.id), "fuzzy"
        reason = f"库里没有「{name}」, 这是最接近的一条"
    elif len(exact_items) == 1:
        selected, matched_by = _opt_key(exact_items[0].id), "exact"
        reason = "名称一致"
    elif len(told) == 1:
        selected, matched_by = _opt_key(told[0].id), "exact"
        reason = "名称和位置都对得上"
    elif len(exact_items) > 1:
        selected, matched_by = _opt_key(exact_items[0].id), "ambiguous"
        reason = f"{len(exact_items)} 处同名, 请选"
    elif allow_new:
        selected, matched_by = OPT_NEW, "created"
        reason = ("库里没有, 默认建新" if not fuzzy_items
                  else "库里没有; 下面几个只是名字相近")
    elif fuzzy_items:
        selected, matched_by = _opt_key(fuzzy_items[0].id), "fuzzy"
        reason = "只有名字相近的, 请复核"
    else:
        selected, matched_by = OPT_SKIP, "none"
        reason = f"库里没有「{name or '该物品'}」"

    item_id = parse_option_key(selected)[1]
    chosen = db.get(models.Item, item_id) if item_id else None
    keep = adds.get(item_id) == 0
    # 说"放回书房", 它就记在书房的书桌上: 没换地方, 别把位置改粗了。
    # 说"放到柜子", 它在柜子里的盒子里: 那是拿出来放, 除非说的是放回去、或者又买了些。
    if loc and loc.kind not in ("home", "room") and op.get("how") not in ("back", "new"):
        inside = {loc_id}
    if keep and (inside is None or chosen.location_id in inside):
        # 同名的还有别处的, 说的多半是别处那件要挪过来; 只此一件, 那就没有要改的。
        others = [it for it in exact_items if inside and it.location_id not in inside and adds[it.id] == 0]
        if not others:
            return _already_there(op, chosen)
        item_id = others[0].id
        selected, matched_by = _opt_key(item_id), "ambiguous"
        reason = f"{len(exact_items)} 处同名, 请选"
    elif intent == "put_in" and chosen and loc and chosen.location_id in inside:
        loc, loc_id = chosen.location, chosen.location_id
    if loc_ambig:
        reason += f"; 位置「{op.get('location_name')}」有 {len(loc_ambig)} 个候选, 请选一个"
    elif allow_new and op.get("location_name") and not loc:
        reason += f"; 没有登记过「{op['location_name']}」, 请选放哪"
    return {
        "intent": intent,
        "item_id": item_id,
        "item_name": name,
        "quantity": adds.get(item_id) or op["quantity"],
        "keep_quantity": keep,
        "executed": False,
        "transaction_id": None,
        "speech": "",
        "candidates": _cand_dicts(found),
        "matched_by": matched_by,
        "pending": True,
        "location_id": loc_id,
        "location_name": op.get("location_name"),
        "location_path": location_path(loc) if loc else None,
        "location_options": [
            {"location_id": l.id, "name": l.name, "path": location_path(l)}
            for l in loc_ambig
        ],
        "remaining": None,
        # 方案专属字段
        "options": options,
        "selected": selected,
        "allow_new": allow_new,
        "force_new": force_new,
        "new_name_default": name,
        "reason": reason,
    }


def _describe(op: dict[str, Any]) -> str:
    """方案里的一条会做什么, 名字用库里登记的那个: "取出5号电池×2"。"""
    chosen = next((o for o in op["options"] if o["key"] == op["selected"] and o["item_id"]), None)
    verb = "放回" if chosen and chosen["still_out"] else _OP_VERB[op["intent"]]
    what = verb + (chosen["label"] if chosen else op["item_name"] or "这个物品")
    if op["intent"] == "delete_item":
        return what
    if op.get("keep_quantity"):
        return f"把{chosen['label']}挪到{op['location_path'] or '别处'}"
    place = f"到{op['location_path']}" if op["intent"] in ALLOW_NEW_INTENTS and op["location_path"] else ""
    return f"{what}×{op['quantity']}{place}"


def _question(op: dict[str, Any]) -> str:
    """只有一条要确认时怎么问。这句会念出来。"""
    if op["selected"] == OPT_SKIP:
        return op["reason"]
    if op["location_options"]:
        return f"位置「{op['location_name']}」不明确, 有 {len(op['location_options'])} 个候选, 请选一个"
    if op["selected"] == OPT_NEW and op["intent"] == "put_in":
        return f"库里没有{op['item_name']}, 要新建吗? 请确认"
    if op["intent"] in ALLOW_NEW_INTENTS and op["location_name"] and not op["location_path"]:
        return f"没有登记过「{op['location_name']}」, {op['item_name']}放哪? 请选一个位置"
    return f"要{_describe(op)} 吗? 请确认"


def plan_operations(
    db: Session, text: str, ops: list[dict[str, Any]], base: dict[str, Any]
) -> dict[str, Any]:
    """把一串 op 变成"待确认方案"。只读, 不落库。"""
    # find 是只读的, 当场查掉当作信息行展示; 只有会改数据的才进"待确认"。
    # "从柜子里拿出充电宝, 放到书桌": 前一条刚减掉, 后一条要加回来, 不是挪地方。
    gone = {name_key(o.get("item_name")) for o in ops if o["intent"] in ("take_out", "consume")}
    planned = [_do_find(db, op) if op["intent"] == "find" else
               _plan_one(db, {**op, "how": "taken"} if name_key(op.get("item_name")) in gone else op, text)
               for op in ops]
    base["stage"] = "plan"
    base["plan_id"] = str(uuid.uuid4())
    base["operations"] = planned
    base["needs_confirmation"] = True
    base["executed"] = False
    intents = {o["intent"] for o in ops}
    base["intent"] = ops[0]["intent"] if len(intents) == 1 else "batch"
    # 方案阶段的候选给前端做 3D 高亮用: 汇总各条的候选。
    seen: set[int] = set()
    merged_cands: list[dict[str, Any]] = []
    for r in planned:
        for c in r["candidates"]:
            if c["item_id"] in seen:
                continue
            seen.add(c["item_id"])
            merged_cands.append(c)
    base["candidates"] = merged_cands
    todo = [r for r in planned if r["pending"]]
    found = [r["speech"] for r in planned if not r["pending"] and r["speech"]]
    if len(todo) > 1:
        base["speech"] = f"识别到 {len(todo)} 个操作, 请在屏幕上确认后执行"
    elif len(todo) == 1:
        base["speech"] = _question(todo[0])
    else:
        base["speech"] = "; ".join(found) or "没有需要执行的操作"
    if found and todo:
        base["speech"] = "; ".join(found) + " —— " + base["speech"]
    return base


def _create_item(
    db: Session, name: str, qty: int, loc_id: int | None,
) -> tuple[models.Item, models.Transaction]:
    """建一条全新物品, **不做同名合并**。

    用户说"新增 X 到 Y"就是要一条新档案 —— 哪怕库里已经有同名的。
    合并需求由方案界面上的候选项承担 (选已有物品即为合并)。
    """
    item = models.Item(name=name, quantity=0)
    db.add(item)
    db.flush()
    return item, record_stock_change(db, item, "put_in", qty, loc_id, note="语音新增")


def decisions_from_plan(plan: dict[str, Any]) -> list[dict[str, Any]]:
    """方案里每条都按预选的那一项做。查找是只读的, 本来就在那儿的没得改, 都不用做。"""
    return [{
        "intent": op["intent"],
        "option_key": op.get("selected") or OPT_SKIP,
        "new_item_name": op.get("new_name_default") or op.get("item_name"),
        "location_id": op.get("location_id"),
        "location_name": op.get("location_name"),
        "quantity": op.get("quantity") or 1,
        "keep_quantity": bool(op.get("keep_quantity")),
    } for op in plan.get("operations") or [] if op.get("pending", op.get("intent") != "find")]


def apply_operations(
    db: Session, text: str, decisions: list[dict[str, Any]], base: dict[str, Any]
) -> dict[str, Any]:
    """执行用户确认过的方案。**单事务** —— 要么全成要么全不动。

    decisions 每条: {intent, option_key, new_item_name, location_id, location_name, quantity, keep_quantity}
    option_key: "new" / "skip" / "i:<item_id>"
    keep_quantity: 放到已有的那件上时件数不变, 只换位置 (这时不看 quantity)。
    """
    results: list[dict[str, Any]] = []
    fragments: list[str] = []
    mutated = False
    for d in decisions:
        intent = d.get("intent") or "put_in"
        if intent not in MUTATION_INTENTS:
            continue
        qty = max(1, _coerce_int(d.get("quantity")) or 1)
        kind, item_id = parse_option_key(d.get("option_key") or "")
        loc_id, loc_ambig = _resolve_location(db, d)
        if intent not in ALLOW_NEW_INTENTS:
            loc_ambig = []
        r: dict[str, Any] = {
            "intent": intent, "item_id": item_id,
            "item_name": (d.get("new_item_name") or "").strip() or None,
            "quantity": qty, "executed": False, "transaction_id": None,
            "speech": "", "candidates": [], "matched_by": "", "pending": False,
            "location_path": None, "remaining": None, "location_options": [],
        }
        if kind == OPT_SKIP:
            r["speech"] = f"已跳过{_OP_VERB.get(intent, intent)}{r['item_name'] or '这一条'}"
            results.append(r)
            fragments.append(r["speech"])
            continue
        # 注意顺序: 用户明确选了 skip 的条目在上面就返回了 —— 他都说不执行了,
        # 位置明不明确无关紧要, 回"位置不明确"会让人以为是系统没搞定。
        if loc_ambig:
            # 位置没能唯一确定 —— 宁可这条不落库, 也不要猜一个位置糊弄过去。
            r["speech"] = f"位置「{d.get('location_name')}」不明确, 没执行"
            r["pending"] = True
            r["location_options"] = [
                {"location_id": l.id, "name": l.name, "path": location_path(l)}
                for l in loc_ambig
            ]
            results.append(r)
            fragments.append(r["speech"])
            continue

        unknown = "" if loc_id else (d.get("location_name") or "").strip()      # 说了放哪, 但没登记过

        if kind == OPT_NEW:
            name = (d.get("new_item_name") or "").strip()
            if not name:
                r["speech"] = "新物品缺少名称, 这条没执行"
                results.append(r)
                fragments.append(r["speech"])
                continue
            item, tx = _create_item(db, name, qty, loc_id)
            mutated = True
            r.update(item_id=item.id, item_name=item.name, executed=True,
                     transaction_id=tx.id, matched_by="created")
            r["speech"] = f"已新增{item.name}×{qty}" + (
                f" 到{location_path(item.location)}" if item.location
                else f", 没有登记过「{unknown}」, 先不记位置" if unknown else " 到未指定位置")
        else:
            item = db.get(models.Item, item_id) if item_id else None
            if item is None:
                r["speech"] = "目标物品已不存在, 这条没执行"
                results.append(r)
                fragments.append(r["speech"])
                continue
            r["item_name"] = item.name
            r["matched_by"] = "confirmed"
            if intent == "delete_item":
                # cascade 会连带删掉该物品的全部历史流水, 且不可恢复。
                # 界面上已经二次确认过了, 这里如实执行。
                name = item.name
                db.delete(item)
                db.flush()
                mutated = True
                r.update(executed=True)
                r["speech"] = f"已永久删除{name}"
                results.append(r)
                fragments.append(r["speech"])
                continue
            # create_item 但用户挑了已有物品 => 意思是合并进去, 等价于 put_in。
            action = "put_in" if intent == "create_item" else intent
            if action == "put_in" and d.get("keep_quantity") and item.quantity:     # 用完了的又放下一件, 那是有了一件
                action, qty = "move", item.quantity
                r.update(keep_quantity=True, quantity=qty)
                if not loc_id or loc_id == item.location_id:
                    place = location_path(item.location) if item.location else ""
                    r.update(location_path=place or None, remaining=item.quantity)
                    r["speech"] = (f"没有登记过「{unknown}」, {item.name}的位置没改" if unknown
                                   else f"{item.name}本来就在{place}, 没有要改的" if place else f"{item.name}没有要改的")
                    results.append(r)
                    fragments.append(r["speech"])
                    continue
            tx = record_stock_change(db, item, action, qty, loc_id, note="语音操作")
            mutated = True
            r.update(executed=True, transaction_id=tx.id)
            if action == "move":
                r["speech"] = f"已把{item.name}挪到{location_path(item.location)}(共{item.quantity})"
            elif action == "put_in":
                loc_text = location_path(item.location) if item.location else "原位置"
                r["speech"] = f"已存入{item.name}×{qty}到{loc_text}(共{item.quantity})"
                if unknown:
                    r["speech"] = f"已存入{item.name}×{qty}(共{item.quantity}), 没有登记过「{unknown}」, 位置没改"
            else:
                r["speech"] = f"已{_OP_VERB[action]}{item.name}×{qty}(剩{item.quantity})"
        r["location_path"] = location_path(item.location) if item.location else None
        r["remaining"] = item.quantity
        results.append(r)
        fragments.append(r["speech"])

    if mutated:
        db.commit()

    tx_ids = [r["transaction_id"] for r in results if r["transaction_id"]]
    base["stage"] = "applied"
    base["operations"] = results
    base["executed"] = bool(tx_ids)
    base["transaction_id"] = tx_ids[0] if tx_ids else None
    base["needs_confirmation"] = False
    base["confidence"] = 1.0
    intents = {r["intent"] for r in results}
    base["intent"] = results[0]["intent"] if len(intents) == 1 and results else "batch"
    base["speech"] = "; ".join(f for f in fragments if f) or "没有需要执行的操作"
    return base


def _execute_plan(db: Session, text: str, plan: dict[str, Any]) -> dict[str, Any]:
    """不用人拿主意的方案, 按预选的直接做。"""
    planned, intent, confidence = plan["operations"], plan["intent"], plan["confidence"]
    apply_operations(db, text, decisions_from_plan(plan), plan)
    done = iter(plan["operations"])
    rows = []
    for p in planned:
        r = p
        if p["pending"]:
            r = next(done)
            # 是怎么认出来的、还有哪些名字相近, 方案里都有 —— 界面靠它们给"认错了, 改成…"。
            r.update(item_name=r["item_name"] or p["item_name"], matched_by=p["matched_by"], candidates=p["candidates"])
            if p["selected"] == OPT_SKIP:
                r["speech"] = p["reason"]
        rows.append(r)
    plan.update(
        stage="direct", plan_id=None, intent=intent, confidence=confidence, operations=rows,
        candidates=_cand_dicts(_items_by_id(db, [r["item_id"] for r in rows if r["executed"] or r.get("keep_quantity")])),
        speech="; ".join(r["speech"] for r in rows if r["speech"]),
    )
    return plan


def _single_op(
    intent: str, item: models.Item | None, qty: int, *,
    executed: bool = False,
    matched_by: str = "", candidates: list[dict[str, Any]] | None = None,
    speech: str = "",
) -> dict[str, Any]:
    """把单条(非批量)操作也表述成一条 operation 记录。

    前端因此只需要一套渲染与改判逻辑, 不用为单条/批量分叉。
    """
    return {
        "intent": intent,
        "item_id": item.id if item else None,
        "item_name": item.name if item else None,
        "quantity": qty,
        "executed": executed,
        "transaction_id": None,
        "speech": speech,
        "candidates": candidates if candidates is not None else (_cand_dicts([item]) if item else []),
        "matched_by": matched_by,
        "pending": False,
        "location_path": location_path(item.location) if (item and item.location) else None,
        "remaining": item.quantity if item else None,
        "location_options": [],
    }


def _items_by_id(db: Session, ids: list[Any]) -> list[models.Item]:
    """按给定顺序取物品; 不存在的 id (模型编的) 直接略过。"""
    by_id = {it.id: it for it in _all_items(db)}
    return [by_id[i] for i in dict.fromkeys(_coerce_int(x) for x in ids) if i in by_id]


def _find_targets(db: Session, text: str, parsed: dict[str, Any],
                  cand_ids: list[Any]) -> list[models.Item]:
    """单条"X 在哪"要展示的物品, 最像的排第一。

    整句检索只在模型什么线索都没给时才用: 拿"药在哪"整句去撞, 捞出来的是名字里
    碰巧有同一个字的东西, 比回答"没找到"更糟。
    """
    name = (parsed.get("item_name") or "").strip()
    named = _items_by_id(db, [parsed.get("item_id")])
    # 同名的可能分散在好几个地方, 一次说全。模型认准了就不再带上它列的其他候选。
    others = (_same_name_items(db, named[0].name) if named
              else _same_name_items(db, name) + _items_by_id(db, cand_ids))
    hits = dict.fromkeys(named + [it for it in others if (it.quantity or 0) > 0])
    return list(hits) or search_items(db, name or text, limit=5)


def _assist_result(db: Session, parsed: dict[str, Any], base: dict[str, Any]) -> dict[str, Any]:
    """推荐结果。只留库里真有、还没用完的。"""
    recs = {_coerce_int(r.get("item_id")): r
            for r in parsed.get("recommendations") or [] if isinstance(r, dict)}
    picked = [it for it in _items_by_id(db, list(recs) or parsed.get("candidates") or [])
              if (it.quantity or 0) > 0]
    base["candidates"] = _cand_dicts(picked)
    base["recommendations"] = [
        {"item_id": it.id, **{k: str(recs.get(it.id, {}).get(k) or "") for k in ("need", "purpose")}}
        for it in picked]
    base["missing"] = [m for m in parsed.get("missing") or []
                       if isinstance(m, dict) and isinstance(m.get("name"), str)]
    if not base["speech"]:
        names = "、".join(it.name for it in picked[:5])
        base["speech"] = f"家里可能用得上的有: {names}" if names else "家里没登记能用上的东西"
    return base


def execute_intent(
    db: Session, text: str, parsed: dict[str, Any], cfg: AppConfig,
    *, plan_only: bool = False,
) -> dict[str, Any]:
    """Materialize the parsed intent. Returns the IntentResult-shaped dict.

    plan_only=True 时**任何会改数据的操作都不执行**, 只返回待确认方案
    (见 plan_operations)。只读意图 (find/list/assist) 不受影响。
    网页端在 voice.confirm_before_apply 打开时走这条; 群机器人先走一遍拿方案判断风险 (见 botflow)。

    plan_only=False 也不是闭眼就做: 有要人拿主意的 (见 risk.undecided) 照样回方案,
    把握低于门槛的先问一句 (needs_confirmation + pending_action)。
    """
    result = _execute(db, text, parsed, cfg, plan_only=plan_only)
    if parsed.get("notice"):        # 说在最前面, 免得照字面找的结果被当成模型想过的
        result["speech"] = f"{parsed['notice']}。{result['speech']}"
    return result


def _execute(
    db: Session, text: str, parsed: dict[str, Any], cfg: AppConfig, *, plan_only: bool,
) -> dict[str, Any]:
    # 等模型回答的几秒里别人可能改过库存。手里的旧数写回去, 会把那次改动盖掉。
    db.expire_all()
    _clear_cache(db)
    intent = parsed.get("intent", "unknown")
    confidence = float(parsed.get("confidence", 0.0))
    speech = parsed.get("speech", "")
    threshold = cfg.voice.confidence_threshold

    base = {
        "intent": intent,
        "confidence": confidence,
        "speech": speech,
        "needs_confirmation": False,
        "pending_action": None,
        "candidates": [],
        "recommendations": [],
        "missing": [],
        "executed": False,
        "transaction_id": None,
        "operations": [],
        "stage": "direct",
        "plan_id": None,
        "source": parsed.get("source", "ai"),
        "raw": parsed,
    }

    ops = _normalize_operations(parsed, text)
    dropped = list(parsed.get("_dropped_ops") or [])
    if dropped:
        # 以前这里是静默 continue —— 用户说了四件事只做成三件也毫无提示。
        app_log.warning("AI 返回了 %d 条无法识别的操作, 已忽略: %r",
                        len(dropped), dropped[:3])
    if not ops and not dropped:
        # 单条操作时模型走顶层字段而不填 operations (SYSTEM_PROMPT 就是这么要求的)。
        # 合成一条**再过一遍 _normalize_operations** —— 否则量词/否定/force_new 兜底
        # 对单物品句全部不生效, 而那恰恰是最常见的说法。
        # `not dropped` 这个前提很要紧: operations 里的条目刚因为否定被丢掉时,
        # 绝不能从顶层字段把它重建出来 —— 用户说的是"别拿"。
        single = _op_from_parsed(parsed)
        if single:
            synth: dict[str, Any] = {"operations": [single]}
            ops = _normalize_operations(synth, text)
            if synth.get("_dropped_ops"):
                dropped.extend(synth["_dropped_ops"])

    has_mutation = any(o["intent"] in MUTATION_INTENTS for o in ops)
    if intent == "assist" and not has_mutation:
        # 必须排在批量分支前面: 模型常把推荐顺手再写成几条 find, 走进批量那边推荐就全丢了。
        return _assist_result(db, parsed, base)

    if not ops and dropped:
        # 用户明确说了"别拿X"这类话, 而且没有别的要做的。不执行, 但要说清楚。
        base["speech"] = "好的, 那就不动了"
        base["intent"] = parsed.get("intent") or "unknown"
        return base

    if has_mutation:
        # 直接执行走的也是这份方案, 认成哪一件只有一套规则。曾经各写各的: "把7号电池放进浴室柜子",
        # 方案说要新建, 直接执行却给 5号电池 加了一件, 还把它搬进了浴室。
        plan = plan_operations(db, text, ops, base)
        todo = [o for o in plan["operations"] if o["pending"]]
        if todo and (plan_only or any(undecided(o) for o in todo)):
            return plan         # 有一条要人拿主意, 整句都先不做, 免得做一半留一半
        doable = [_describe(o) for o in todo if o["selected"] != OPT_SKIP]
        if doable and confidence < threshold:
            answers = [o["speech"] for o in plan["operations"] if not o["pending"]]
            plan.update(stage="direct", plan_id=None, operations=[],
                        pending_action={"intent": plan["intent"], "operations": ops},
                        speech="; ".join([*answers, f"我不太确定, 是要{'、'.join(doable)}吗"]))
            return plan
        return _execute_plan(db, text, plan)
    if len(ops) > 1:            # 一次问好几样东西在哪
        rows = [_do_find(db, op) for op in ops]
        hits = [c["item_id"] for r in rows
                for c in (r["candidates"] if r["matched_by"] == "exact" else r["candidates"][:1])]
        base.update(intent="find", operations=rows, speech="; ".join(r["speech"] for r in rows),
                    candidates=_cand_dicts(_items_by_id(db, hits)))
        return base
    if ops:
        # 单条的查找也可能写在数组里, 折回顶层字段往下走。
        intent = base["intent"] = parsed["intent"] = ops[0]["intent"]
        for key in ("item_id", "item_name"):
            if ops[0].get(key) is not None:
                parsed[key] = ops[0][key]

    # Build candidate display.
    cand_ids = parsed.get("candidates") or []
    if parsed.get("item_id") and parsed["item_id"] not in cand_ids:
        cand_ids = [parsed["item_id"], *cand_ids]
    candidates_objs = (_find_targets(db, text, parsed, cand_ids) if intent == "find"
                       else _items_by_id(db, cand_ids))
    base["candidates"] = _cand_dicts(candidates_objs)

    if intent == "find":
        if candidates_objs:
            top = candidates_objs[0]
            # Group items that share the same display name with the top match — the user
            # likely wants to know all of them ("X 在 N 个地方").
            same_name = [c for c in candidates_objs if c.name == top.name]
            if len(same_name) >= 2:
                base["speech"] = _where(same_name)
                # Make sure the result's `candidates` includes ALL these same-name matches
                # so the frontend can highlight every one in 3D.
                base["candidates"] = _cand_dicts(same_name)
            else:
                loc = location_path(top.location) or "未登记位置"
                if not speech:
                    if confidence >= 0.85:
                        base["speech"] = f"找到啦,{top.name}在{loc},库存{top.quantity}个"
                    else:
                        base["speech"] = f"你可能想找的是{top.name},放在{loc},库存{top.quantity}个"
            # find 也补一条 operation。schemas.IntentOperationResult 的约定是
            # "单条语句也填, 让前端只有一套渲染逻辑" —— 以前只有批量 find 填了,
            # 单条 find 是空的, 前端那块区域就莫名其妙地空着。
            base["operations"] = [_single_op(
                "find", top, 1, executed=True,
                matched_by="exact" if parsed.get("item_id") or top in _same_name_items(
                    db, parsed.get("item_name") or "") else "fuzzy",
                candidates=base["candidates"] or None, speech=base["speech"],
            )]
        else:
            base["speech"] = speech or "暂未找到这种东西,可能还没登记进来"
            base["operations"] = [_single_op(
                "find", None, 1, matched_by="none", speech=base["speech"],
            )]
            base["operations"][0]["item_name"] = (
                parsed.get("item_name") or "").strip() or None
        return base

    if intent == "list":
        return base

    # unknown
    if not base["speech"]:
        base["speech"] = "没听懂呢,能换个说法吗"
    return base
