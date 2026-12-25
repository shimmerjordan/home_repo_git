"""说处境 → 推荐物品, 以及"某处有什么"。

"我摔倒了" 和 "拿了卷尺" 是两种话:
  - 后者在指挥仓库, 只需要跟句子沾边的几条记录 (services/summary.py);
  - 前者一个物品名都没提, 关键词检索捞不到任何东西。必须把**全部**库存给模型看,
    而且规则相反 —— 不是"认准是哪一件", 是"挑得准、别凑数"。

以前两种话共用一段提示词, 还要先命中"需要/怎么/推荐"这类词才肯把清单给模型,
"我摔倒了"不在词表里, 模型只能对着空气编。所以单开一条路: 短提示词 + 按位置分组的
完整清单。

route() 用正则分流, 分错了有兜底: 这边的模型会说"这是条命令"把话交回通用解析,
通用解析说"没听懂"时也会转回来问一次 (见 intent.parse_intent)。
"""
from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from .. import models
from ..config import AppConfig
from ..services.inventory import alias_set, location_path, locations_inside
from .client import LLMClient

# 清单最多给模型看几件。家里很少超过这个数, 这只是防提示词失控的闸。
MAX_CATALOGUE = 1000
# 一次最多推荐几件 ("有哪些药"会整类列出, 所以不能太小)。
MAX_PICKS = 30
# "药箱里有什么"最多带回几条明细。
MAX_CONTENTS = 50


PROMPT = """你是家里的物品顾问。用户随口说一句话, 你对着"家里现有的东西", 挑出他这会儿真用得上的。

一、先判断这句话是哪一类 (kind):
- need: 在说处境、打算、身体状况, 或者在问有什么能用、有哪些、某一类东西在哪 ("药在哪")。没说"帮我找"也算: 人说"我摔倒了", 是想处理伤口、止痛; 说"我要骑车了", 是想把骑行装备带齐
- command: 在让仓库记一笔 (拿走、放回、用完、买回来、新增、删除), 或者问某一件具体的东西在哪、还剩几个
- chat: 跟家里的东西没关系的闲聊

二、kind=need 时填 needs, 分两步想:
第一步, 先别看清单。换成你去办这件事, 会特地去拿哪几样东西? 按用途分成 1~3 类 (need, 8 个字以内), 最要紧的排前面。每一样写一条 items, 东西的通用叫法写进 want, 比如 "碘伏" "扳手"。顺手带上也行的、可有可无的不写
第二步, 拿着每个 want 去清单里找:
- 找到了, 把那一件的编号和名称原样抄进 item_id、item_name。合适的有好几件就写好几条, 别只写一件
- 没有, item_id 写 0, item_name 留空, 他好知道要去准备。不许拿不相干的顶替, 名字里碰巧有同一个字的 (头疼和头绳) 更不算
- 药只写本来就治这个的, 拿不准的不写
- purpose 写它在这件事里怎么用, 10 个字以内
问"有哪些 X""X 在哪"这种整类东西: 只写 X 这一类, 把清单里属于 X 的列全。

三、speech: 对他说一句话, 60 字以内, 口语、温和。说先用哪几样、怎么用, 只提清单里找到的; 东西在哪儿不用说, 系统会接着报。家里没有合适的就直说, 再提一句该准备什么
- 大出血、意识不清、胸痛、喘不上气、着火、煤气味: 先让他打 120 或 119, 再说东西
- 涉及吃药只说家里有什么, 不报剂量

清单里有好几个家时, 默认他在平时住的那个家, 别的家里的东西只在这边没有时才提。
"""

SCHEMA_HINT = """{
  "kind": "need|command|chat",
  "needs": [
    {"need": "string (需要的一类东西)",
     "items": [{"want": "该有的东西, 通用叫法", "item_id": 12, "item_name": "清单里的原名",
                "purpose": "string (10 字以内)"}]}
  ],
  "speech": "string (中文, 对用户说的一句话)"
}"""

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "recommend_items",
            "description": "提交对这句话的判断, 以及从清单里挑出来的物品。",
            "parameters": {
                "type": "object",
                "properties": {
                    "kind": {"type": "string", "enum": ["need", "command", "chat"]},
                    "needs": {
                        "type": "array",
                        "description": "他需要的每一类东西一条; kind 不是 need 时留空",
                        "items": {
                            "type": "object",
                            "properties": {
                                "need": {"type": "string"},
                                "items": {
                                    "type": "array",
                                    "items": {
                                        "type": "object",
                                        "properties": {
                                            "want": {"type": "string",
                                                     "description": "办这件事该有的东西, 通用叫法"},
                                            "item_id": {"type": "integer",
                                                        "description": "清单里的编号, 没有写 0"},
                                            "item_name": {"type": "string",
                                                          "description": "清单里的原名, 没有留空"},
                                            "purpose": {"type": "string"},
                                        },
                                        "required": ["want", "item_id", "item_name", "purpose"],
                                    },
                                },
                            },
                            "required": ["need", "items"],
                        },
                    },
                    "speech": {"type": "string"},
                },
                "required": ["kind", "needs", "speech"],
            },
        },
    }
]


# ---- 分流 -------------------------------------------------------------------

# 问某一件东西在哪。
_WHERE = re.compile(
    r"在哪|(?<!是不是)哪[里儿]|放哪|搁哪|在不在|去哪了|哪去了|(?:什么|啥)地方|不见了|找不[到着]|没找[到着]"
    r"|谁(?:看|见)|(?:看[见到]|见过).+(?:吗|没)|是不是(?!该)[^,，。]{0,6}(?:塞|落|搁|放|收|忘)")

# 在让仓库记一笔。括号里的 (?!…) 挡掉同一个字的日常用法: 放学、搬家、扔垃圾。
_COMMAND = re.compile(
    r"拿(?!快递|外卖|不动|不住|不稳|什么|啥|哪)|取(?:出|走|了|下|回)|借(?!口|此|鉴|题)|用一?下"
    r"|归位|归还|还(?:给|回|了)|放(?!学|假|寒假|暑假|长假|松|风筝|烟花|鞭炮|电影|音乐|首歌|屁|心|晴|大|疗|弃)"
    r"|存(?:入|进|放|到)|收(?:好|进|到(?!快递)|回|起来)|用(?:完|了(?![^,，。]{0,3}[年月天周])|掉|光)|吃(?:完|了|掉|光)|喝(?:完|了|掉|光)"
    r"|没了|没有了|扔(?!垃圾)|丢(?:了|掉)|送(?:人了|给)|消耗"
    r"|新增|新建|新添|添加|录入|登记|记一|买(?:了|回|来)|又买|再买"
    r"|补(?:货|库存|上)|补充(?!维|营养|水分|能量|体力)|删|退货"
    r"|搬(?!(?:到)?新?家)|挪|移到|移动到|[挂塞插摆搁装]回|[翻掏拎抱]出|(?:塞|装)(?:进|到|[我你他她]?的?包)"
    r"|(?:囤|添|补)(?:了|点|[一二两三几\d]+[瓶盒包袋支个])"
    r"|(?<![一二两三四五六七八九十几这那每门车\d])把(?!手(?!套|电|机|表|链|镯|提|环|册|帕|办|工|柄|纸|推))"
    r"|还有几|有几个|剩几|(?:还有|有|剩|还剩)多少|一共|总共|盘点|统计")

# 带数量的记账话, 不用认得那个动词: "冲了一袋板蓝根"。"来了两个客人" 说的不是东西。
_COUNTER = r"好?[一二两三四五六七八九十百半几\d]+\s*[个只条根把支枝瓶盒包袋片粒颗张卷节罐桶块双件台本份贴杯箱套副板管串束斤枚提筒碗听]"
_AMOUNT = re.compile(_COUNTER)
_USED = re.compile(rf"(?<![来去生养坐走睡跑坏碎破裂])[了到]{_COUNTER}")

# 点了某件东西的名字时, 这些字眼说的是它的数目或下落。
_STOCK = re.compile(r"够|多少|剩|见底|数(?:一?下|数)|是不是在|有没有")
# 名字后面跟着"了", 但说的是它出了毛病, 或者正打算用: "手电筒没电了""该换电池了"。
_TROUBLE = re.compile(r"没电|没气|没油|没反应|坏|断|漏|堵|脏|湿|破|皱|松|锈|霉|过期|不[亮转响动]|打不开|卡住"
                      r"|[渗进漏]水|想|要|准备|打算|该")

# 身上不舒服。前后的断言挡掉药名和别的词: "头疼药用完了"是记账, "把割草机放阳台"跟受伤无关。
_COMPLAINT = re.compile(
    r"(?<![止退治抗防解])"
    r"(?:疼痛|疼(?!痛)|痛|难受|不舒服|受伤|流血|出血|鼻血|头晕|晕倒|恶心|呕吐|吐了|发烧|发热(?!鞋|垫|衣|服|护|线|丝)"
    r"|咳嗽|咳(?!嗽)|鼻塞|鼻涕|感冒|过敏|起(?:了)?[^,，。]{0,3}[疹泡包](?!装)|[叮咬蜇]了|痒(?!痒?挠)|肿|扭[到伤了着得]|崴|摔(?!坏|碎|炮)|跌打|跌(?!打)|磕"
    r"|烫伤|烫(?!伤|衣|金|头|发)|烧伤|割(?!草)|扎(?:[到伤破]|了?[手脚])|中暑|抽筋|拉肚子|腹泻|便秘|失眠"
    r"|[切划砸夹撞戳刮蹭擦碰][到伤破着了]{1,2}(?:手|脚|腿|头|脸|膝|胳膊|指|眼|皮)|[切划砸夹撞戳刮蹭擦][伤破](?!口))"
    r"(?!的?药|灵|清|贴|膏|粉|片|颗粒|糖浆|喷雾|胶囊|冲剂|丸|霜|仪|袋)")
# 出了岔子要收拾, 也是在说处境: "把油洒地上了"。
_MISHAP = re.compile(r"弄[脏湿坏破]|洒|打翻|打碎|摔碎|泼")
# 要去做一件事。后半句常带着"把行李收拾好", 那不是在记账。
_GOING = re.compile(r"(?:要|想|准备|打算|计划|约|组织)[^,，。]{0,8}(?:(?<![拿带送搬寄])去(?!掉|污)|出门|出差|出发|参加)")
# 点了名字、也有"拿", 可拿东西只是背景: "拿剪刀的时候划破手了"。
_MEANWHILE = re.compile(r"的时候|不小心")

# 问的是"这地方有什么"。
_ASKS_CONTENTS = re.compile(
    r"(?:有|是|[放装存剩搁堆塞摆囤收备藏])(?:了|着|的)?(?:点|一?些)?(?:什么|啥|哪些)|里面?的东西|清单|清点|盘点")
# 这么问的时候捎带说的字: "衣柜最上头那格都搁的什么玩意儿"。
_ASIDE = re.compile(r"到底|打开|瞅瞅|瞧瞧|翻翻|去|那|几|层|格|抽屉|柜子|边|头|最|小|别的|家伙|玩意儿?|瓶瓶罐罐|杂七杂八|零碎")

# 去掉之后不影响意思的字。剩下的才是"除了物品名还说了什么"。
_FILLER = re.compile(
    r"\W+|帮我|帮忙|给我|麻烦|请问|请|我们|咱们|咱|我|你|家里|家中|家"
    r"|有没有|还有|有|找|查|看|来|想|需要|要|现在|目前"
    r"|什么|哪些|啥|东西|那个|这个|一下|一个|个|件|些|点|和|跟"
    r"|里面|里头|里边|上面|上边|下面|下边|底下|里|上|下|在|还|都|是|的|了|吗|呢|吧|啊|呀|嘛|哦|嗯|呃|么")


def _meaning_left(text: str) -> str:
    return _FILLER.sub("", text)


def _spot_items(text: str, items: list[models.Item]) -> tuple[list[models.Item], str]:
    """句子里点到了哪几件东西, 以及去掉这些名字后还剩什么话。

    长名优先: "云南白药喷雾"不会再被拆出一个"喷雾"。单字名 ("水" "盐") 到处都会撞上, 不算。
    """
    owners: dict[str, list[models.Item]] = defaultdict(list)
    for it in items:
        for name in {(it.name or "").strip().lower(), *alias_set(it.aliases)}:
            if len(name) >= 2:
                owners[name].append(it)
    left, spotted = text.lower(), []
    for name in sorted(owners, key=len, reverse=True):
        if name in left:
            left = left.replace(name, " ")
            spotted.extend(owners[name])
    return spotted, left


def _name_places(text: str, locations: list[models.Location]) -> tuple[list[models.Location], str]:
    """句子里点到了哪几个位置, 以及去掉这些名字后还剩什么话。

    重名的位置按"路径里提到了几个"挑: "老家厨房"不该把这边的厨房也算进来。
    """
    left, said = text, []
    for name in sorted({loc.name for loc in locations if loc.name}, key=len, reverse=True):
        if name in left:
            left = left.replace(name, " ")
            said.append(name)
    scored = [(sum(part in said for part in location_path(loc).split(" / ")), loc)
              for loc in locations if loc.name in said]
    best = max((score for score, _ in scored), default=0)
    return [loc for score, loc in scored if score == best], left


# "书桌下面有什么" 问的不是书桌里的东西。
_BESIDE = re.compile(r" (?:的|正)?(?:下面|下边|底下|旁边|边上|后面|后边|背后|前面|附近|周围)")


def _asks_contents(text: str, places: list[models.Location], beyond: str) -> bool:
    """问的是不是"这儿都有什么"。

    只看带问句的那一小句, 前后的铺垫 ("好久没翻了" "看着挺满的") 不算数。还带着条件的不是:
    "工具箱里有什么能拧螺丝的" 问的是用途。"药箱里有什么药" 倒是, 药箱里本来就是药。
    """
    if places and _BESIDE.search(beyond):
        return False
    if places and not _meaning_left(beyond):
        return True         # 除了位置名什么都没说: "药箱" "看下药箱"
    for clause in re.split(r"[,，。.;；!！?？]", beyond):
        asked = _ASKS_CONTENTS.search(clause)
        if not asked or not (places or (asked.group()[0] != "是" and re.search(r"家|屋", text))
                             or not _meaning_left(_ASKS_CONTENTS.sub("", beyond))):
            continue
        kind = _meaning_left(_ASIDE.sub("", _ASKS_CONTENTS.sub("", clause)))
        if not kind or (len(kind) <= 2 and any(set(kind) & set(loc.name) for loc in places)):
            return True
    return False


def route(text: str, items: list[models.Item],
          locations: list[models.Location]) -> tuple[str, list[models.Location]]:
    """这句话走哪条路: command (通用解析) / need (推荐) / contents (查某处有什么)。

    contents 会带上问的是哪几个位置, 空列表表示整个家。
    拿不准时偏向 need: 推荐那边认出是在记账会退回来 (见 intent.parse_intent), 只多问一次模型;
    反过来把处境话交给通用解析, 它会拿字面去凑, 找出一堆不相干的东西。
    """
    text = (text or "").strip()
    named, left = _spot_items(text, items)
    places, beyond = _name_places(left, locations)      # beyond: 物品名和位置名以外的话
    if not named and _asks_contents(text, places, beyond):
        return "contents", places

    if not text or _WHERE.search(text):
        return "command", []
    if not named and re.search(r"(?:什么|啥|哪些)$", (_ASKS_CONTENTS.search(beyond) or [""])[0]):
        return "need", []           # "厨房都囤了些什么吃的": 有"囤了", 但是在问
    unwell = _COMPLAINT.search(beyond) or _MISHAP.search(beyond)
    if _COMMAND.search(text) or _USED.search(text):
        # "我吃了坏东西肚子疼" "要去露营得把东西备好" 不是在记账。点了库里某件东西的名字才是。
        aside = (unwell or _GOING.search(text)) and (not named or _MEANWHILE.search(text))
        return ("need" if aside else "command"), []
    if named and _STOCK.search(beyond):
        return "command", []
    if unwell:
        return "need", []
    rest = _meaning_left(beyond)
    if named:
        # 动词说不全 (煮了、敷了、贴了), 所以反过来认: 点了名字, 又有数量或"了"。
        if "了" in beyond and not _TROUBLE.search(beyond):
            return "command", []
        if len(_AMOUNT.sub("", rest)) <= 3 and _AMOUNT.search(beyond):
            return "command", []
    # 除了物品名什么都没多说 ("创可贴" "水有吗") → 就是在找它。
    if not rest or any(rest == (it.name or "").strip().lower() for it in items):
        return "command", []
    return "need", []


# ---- 某处有什么 ---------------------------------------------------------------

def _parsed(intent: str, speech: str, **extra: Any) -> dict[str, Any]:
    """和通用解析器产出同形的结果, 下游 (execute_intent / 前端) 不必分辨来自哪条路。"""
    return {"intent": intent, "confidence": 0.9, "speech": speech,
            "item_id": None, "item_name": None, "location_id": None, "location_name": None,
            "quantity": 1, "candidates": [], "recommendations": [], "operations": [],
            "force_new": False, **extra}


def list_contents(places: list[models.Location], items: list[models.Item],
                  locations: list[models.Location]) -> dict[str, Any]:
    """直接查库回答, 不问模型: 又快又不会漏。places 为空表示整个家。"""
    inside = locations_inside(locations, [p.id for p in places])
    found = [it for it in items if (it.quantity or 0) > 0
             and (not places or it.location_id in inside)]
    where = "和".join(dict.fromkeys(p.name for p in places)) or "家里"
    if found:
        names = "、".join(it.name for it in found[:8])
        speech = f"{where}有 {len(found)} 样东西: {names}{'等' if len(found) > 8 else ''}"
    else:
        speech = f"{where}还没登记东西"
    return _parsed("list", speech, confidence=1.0,
                   location_id=places[0].id if len(places) == 1 else None,
                   candidates=[it.id for it in found[:MAX_CONTENTS]])


# ---- 推荐 --------------------------------------------------------------------

def _catalogue_entry(it: models.Item) -> str:
    extra = ", ".join(" ".join(x.split()) for x in
                      (it.aliases or "", it.category or "", it.tags or "", (it.note or "")[:24])
                      if x.strip())
    return f"{it.id} {it.name}" + (f"({extra})" if extra else "")


def catalogue(items: list[models.Item]) -> str:
    """在库物品清单, 一个位置一行。

    按位置分组是为了省字: 每件都带一遍完整路径的话, 一百件就要五千多 token,
    本机小模型默认的窗口装不下。用完的 (数量 0) 不列 —— 推荐它等于没推荐。
    """
    stock = [it for it in items if (it.quantity or 0) > 0]
    hidden = len(stock) - MAX_CATALOGUE
    if hidden > 0:
        stock = sorted(stock, key=lambda it: it.updated_at, reverse=True)[:MAX_CATALOGUE]
    by_place: dict[str, list[str]] = {}
    for it in stock:
        by_place.setdefault(location_path(it.location) or "没登记位置", []).append(
            _catalogue_entry(it))
    lines = [f"{place}: {'; '.join(entries)}" for place, entries in by_place.items()]
    if hidden > 0:
        lines.append(f"(还有 {hidden} 件很久没动过的没列出来)")
    return "\n".join(lines) or "(还没登记任何东西)"


def _verify_picks(
    needs: list[dict[str, Any]], items: list[models.Item],
) -> tuple[dict[int, dict[str, Any]], list[dict[str, str]], list[str]]:
    """拿模型挑的东西跟库里对账。

    返回 ({item_id: 推荐条目}, 该有但没找到的 [{need, name}], 清单里没有却写成有的名字)。

    小模型会把甲的编号安到乙的名字上, 也会写清单里没有的东西。编号和名称对得上才信编号,
    对不上以名称为准 —— 用户看到的话术里写的是名称。
    """
    stock = {it.id: it for it in items if (it.quantity or 0) > 0}
    by_name: dict[str, models.Item] = {}
    for it in stock.values():
        for n in (it.name.strip().lower(), *alias_set(it.aliases)):
            by_name.setdefault(n, it)

    def overlooked(want: str) -> models.Item | None:
        """模型说没有, 其实有: 就叫这个名字, 或者只有一件以它结尾 (雨衣 → 一次性雨衣)。"""
        if want in by_name or len(want) < 2:
            return by_name.get(want)
        kinds = {it.id: it for n, it in by_name.items() if n.endswith(want)}
        return next(iter(kinds.values())) if len(kinds) == 1 else None

    picks: dict[int, dict[str, Any]] = {}
    wanted: dict[str, tuple[str, bool]] = {}      # 该有的东西 → (哪一类需要, 找到没有)
    made_up: list[str] = []
    for need in needs:
        for raw in need["items"]:
            if not isinstance(raw, dict):
                continue
            try:
                it = stock.get(int(raw.get("item_id")))
            except (TypeError, ValueError):
                it = None
            want = str(raw.get("want") or "").strip()
            said = str(raw.get("item_name") or "").strip()
            name = said.lower()
            if name and not (it and (name == it.name.strip().lower() or name in alias_set(it.aliases))):
                close = it is not None and (name in it.name.lower() or it.name.lower() in name)
                it = by_name.get(name) or (it if close else None)
            if it is None and said:
                made_up.append(said)
            it = it or overlooked(want.lower())
            if it is not None and len(picks) < MAX_PICKS:
                picks.setdefault(it.id, {"item_id": it.id, "need": need["need"],
                                         "purpose": str(raw.get("purpose") or "").strip()})
            if want:
                wanted[want] = (need["need"], it is not None or wanted.get(want, ("", False))[1])
    missing = [{"need": need, "name": want} for want, (need, found) in wanted.items() if not found]
    return picks, missing, made_up


def _place_name(loc: models.Location | None) -> str:
    """说给人听的位置: "客厅药箱"。家的名字省掉, 层级深的只留最后两级。"""
    names: list[str] = []
    while loc and loc.kind != "home" and len(names) < 2:
        names.append(loc.name)
        loc = loc.parent
    return "".join(reversed(names)) or "没登记位置的地方"


def _where(picked: list[models.Item]) -> str:
    """接在话术后面的位置。由程序来说: 模型常把这一处的东西说到那一处去。"""
    places = list(dict.fromkeys(_place_name(it.location) for it in picked))
    if len(places) == 1:
        return f"{'都' if len(picked) > 1 else ''}在{places[0]}。"
    return f"东西在{'、'.join(places[:3])}{'等处' if len(places) > 3 else ''}。"


_WARNS = re.compile(r"别(?!的)|不要|不能|不宜|不可|不建议|避免|没有|慎用|停用")


def _as_list(value: Any) -> list[Any]:
    """只有一条时, 小模型常常忘了套数组, 直接给个对象。"""
    if isinstance(value, dict):
        return [value]
    return value if isinstance(value, list) else []


async def recommend(text: str, items: list[models.Item], cfg: AppConfig,
                    *, max_tokens: int | None = None) -> dict[str, Any]:
    """问模型这句话需要什么。结果里的 kind 说明它把这句话当成了哪一类。"""
    use_tools = cfg.llm.supports_tools
    messages = [
        {"role": "system", "content":
            f"{PROMPT}\n家里现有的东西 (一行一个位置, 每件是「编号 名称」):\n{catalogue(items)}"},
        {"role": "user", "content":
            f"用户说: {text}\n\n" + ("请调用 recommend_items 工具返回结果。" if use_tools
                                  else f"请按以下 JSON schema 返回:\n{SCHEMA_HINT}")},
    ]
    client = LLMClient(cfg.llm)
    answers: list[dict[str, Any]] = []
    if use_tools:
        result = await client.chat(messages, tools=TOOLS, force_tool="recommend_items",
                                   max_tokens=max_tokens)
        answers = [tc["arguments"] for tc in result["tool_calls"]
                   if tc.get("arguments") and isinstance(tc["arguments"], dict)]
    if not answers:
        answer = await client.chat_json(messages, schema_hint=SCHEMA_HINT, max_tokens=max_tokens)
        answers = [answer if isinstance(answer, dict) else {}]

    # 有的模型一类需要调一次工具, 所以每次调用的 needs 都要收。
    needs = [{"need": str(n.get("need") or "").strip(), "items": _as_list(n.get("items"))}
             for a in answers for n in _as_list(a.get("needs")) if isinstance(n, dict)]
    picks, missing, made_up = _verify_picks(needs, items)
    kind = answers[0].get("kind")
    if kind not in ("need", "command", "chat") or (picks and kind == "chat"):
        kind = "need"

    speech = str(answers[0].get("speech") or "").strip()
    if picks:
        by_id = {it.id: it for it in items}
        if not speech or any(name in speech for name in made_up):
            speech = f"可以用{'、'.join(by_id[i].name for i in list(picks)[:6])}"
        # 嘴上说了"用冰袋敷一下", 清单里就得有冰袋。"布洛芬先别吃"那半句除外。
        for clause in re.split(r"[,，。;；!！?？]", speech):
            for it in [] if _WARNS.search(clause) else _spot_items(clause, items)[0]:
                if (it.quantity or 0) > 0:
                    picks.setdefault(it.id, {"item_id": it.id, "need": "", "purpose": ""})
        speech = speech.rstrip("。. ")
        speech += ("" if speech[-1:] in "!！?？~～" else "。") + _where([by_id[i] for i in picks])
    elif not speech and kind == "need":
        speech = "家里暂时没有合适的东西"
    return _parsed(
        "assist" if picks or kind == "need" else "unknown", speech,
        confidence=0.9 if picks else 0.5, kind=kind,
        candidates=list(picks), recommendations=list(picks.values()),
        missing=missing if kind == "need" else [])
