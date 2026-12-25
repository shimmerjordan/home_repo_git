"""自动补全物品缺的信息: 分类、别名、标签。

只填空着的; 名字、数量、价格、位置、备注一概不碰。先查词典 (knowledge.py), 词典不认识的再分批
问模型。两边都拿不准就空着 —— 空着只是不方便, 填错了说"充电器"会找到充电宝, 说"我摔倒了"
会递过来退烧药。

新登记的物品 (网页、语音、群机器人、导入) 提交之后才排队, 由后台线程去补, 不占用那次请求;
以前登记的等人在物品页点一下。每次都写审计日志 (source=enrich, 同一批的 _batch 相同), 靠它撤销。
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime
from typing import Any, NamedTuple

from sqlalchemy import and_, event, func, or_, update
from sqlalchemy.orm import Session

from .. import models
from ..config import LLMConfig, store
from ..database import SessionLocal
from ..knowledge import THINGS, lookup
from ..llm.client import LLMClient, LLMError
from . import audit
from .inventory import alias_set, item_keys, location_path, name_key, thing_named

log = logging.getLogger("storage.enrich")

FIELDS = ("category", "aliases", "tags")
MAX_ALIASES = 4
MAX_TAGS = 3
# 一次问模型几件。本机小模型的窗口只有 4096, 还要留出思考的地方。
BATCH = 10

CATEGORIES = list(dict.fromkeys(t.category for t in THINGS))
# 用途词 → 哪些分类的东西会有这个用途
_USES: dict[str, set[str]] = defaultdict(set)
for _t in THINGS:
    for _u in _t.uses:
        _USES[_u].add(_t.category)


class Fill(NamedTuple):
    """该填什么。category 是词典里的叫法, 或者这个家自己的叫法。"""
    category: str = ""
    aliases: tuple[str, ...] = ()
    tags: tuple[str, ...] = ()


# ---- 查词典 ------------------------------------------------------------------

# 词典为了认得更多东西, 有些"别名"其实是它的一种 (相机: 单反)、换了个样子 (鼠标: 无线鼠标),
# 或者只是相近 (蒸锅: 蒸笼)。拿来认分类和用途够用, 写进库里当别名就错了, 两个方向都不写。
_NOT_SAME = set("""
    美林 额温枪 耳温枪 感冒冲剂 止咳药 咳嗽药 金嗓子 蚊香液 蚊香片 乘晕宁 复合维生素 人工泪液 n95口罩 医用口罩
    蓝牙音箱 硬盘 sd卡 tf卡 无线鼠标 无线键盘 ipad 单反 微单 集线器 kindle switch
    冲击钻 502胶 502 膨胀管 粘钩 无痕挂钩 人字梯 折叠梯 wd40 除锈剂 通下水道 通马桶 备用钥匙
    84消毒液 刷子 电动牙刷 肥皂 电动剃须刀 防晒喷雾 卸妆油 不粘锅 蒸笼 玻璃杯 饭盒 便当盒 一次性碗 红酒杯 高脚杯
    小太阳 暖风机 体脂秤 led灯泡 时钟 花生油 菜籽油 玉米油 老干妈 味精 烧烤料 糖 速溶咖啡 夹子 胶带 通行证
    秋衣 秋裤 渔夫帽 一次性拖鞋 跑鞋 暖脚贴 泳裤 羽绒被 一次性雨衣 书包 露营椅 露营桌 运动水壶 渔具 骑行头盔 自行车头盔
    风镜 自行车灯 骑行灯 尾灯 自行车锁 儿童滑板车 应急蜡烛 安抚奶嘴 乐高 乐高积木 彩笔 水彩笔 水彩颜料 打气球 营养液
    环保袋 香薰蜡烛
""".split())

# 说法太宽: 就叫这个名字时只信分类; 前面带了修饰词 (劳保手套、棒球帽子) 就谁也说不准, 不信。
_LOOSE = {"手套", "帽子", "刷子", "海绵", "喷壶", "通行证", "收纳包", "车灯", "肥皂", "水桶", "桶"}
# 光看名字分不清是哪样东西: 笔记本是本子还是电脑, 夹子夹的是纸、衣服还是菜。
_UNCLEAR = {"笔记本", "夹子", "水壶", "营养液"}
# 这些字眼把东西带到别的门类里去: 宠物梳子不是洗漱用品, 厨房剪刀不是文具。中心词本来就属于后面那一类才信。
_ELSEWHERE = (
    (re.compile("宠物|猫|狗|犬|仓鼠"), "宠物"), (re.compile("宝宝|婴儿|新生儿"), "母婴"),
    (re.compile("玩具|仿真|模型"), "玩具"), (re.compile("厨房|烘焙"), "厨具"), (re.compile("汽车|车载|车用|摩托"), "出行"),
    (re.compile("医用|手术|急救"), "药品"), (re.compile("园艺|浇花|花园"), "园艺"),
    (re.compile("理发|化妆|美容|美甲"), "洗漱"), (re.compile("生日|圣诞|固体|工业"), ""),
)

# 名字后面常带着规格和包装: "口罩（50只）" "牛奶 250ml*12盒"。药还带着剂型: "布洛芬缓释胶囊"。
_BRACKETS = re.compile(r"[(\[【{<].*?[)\]】}>]")
_SPEC = re.compile(
    r"(?:[*x×/+~\-]?[a-z]?\d+(?:\.\d+)?(?:%|mah|mg|ml|kg|cm|mm|[glmwv]|毫克|千克|公斤|毫升|厘米|毫米|克|斤|升|米|寸|瓦)?"
    r"(?:片|粒|包|支|瓶|盒|袋|只|个|卷|抽|层|节|双|条|根|枚|贴|张|套|块|罐|件)?装?)+$")
_DOSE = re.compile(r"(?:缓释|控释|肠溶|分散|咀嚼|泡腾|口服|混悬|软)*(?:胶囊|片|颗粒|溶液|液|冲剂|丸|凝胶|乳膏|软膏)$")
# 名字里根本没说是什么: 谁给的、新的旧的、什么颜色的, 顶多再跟个"东西"。这种不能问模型: 小模型会照着
# 同一批里的别的东西猜, "旧的"猜成旧衣服, "一包东西"猜成零食。
_SAYS_NOTHING = re.compile(r"""(?:
    [那这](?:个|些|堆|包|盒|袋|箱|件|批|套|样|种)? | (?:[一二两三四五六七八九十几]|\d+)(?:个|些|堆|包|盒|袋|箱|件|批|套|样|种)
  | [大小新旧老破坏] | [黑白红蓝绿黄灰粉紫]色?
  | 妈妈|爸爸|爷爷|奶奶|外公|外婆|姥姥|姥爷|老公|老婆|孩子|朋友|同事|邻居|公司|别人|我们?
  | [给送买借捡寄放留剩带拿发来下要用过不没] | 备用|临时|暂时|多余|待处理|待整理
  | .{1,6}里的(?=东西|杂物|物品)
  | 东西|物品|物件|杂物|杂项|零碎|零件|配件|附件|赠品|礼物|礼品|样品|快递|包裹|其[他它]|线|的
)+""", re.X)


def known(name: str) -> Fill | None:
    """词典怎么说。None = 不认识, 或者认得没把握, 该去问模型; 空的 Fill = 名字没说是什么, 问了也是瞎猜。"""
    flat = re.sub(r"[\s\-_·]", "", unicodedata.normalize("NFKC", name).lower())
    core = _SPEC.sub("", _BRACKETS.sub("", flat)) or flat
    key = flat if lookup(flat)[1] == "exact" else core
    thing, how = lookup(key)
    if not thing:
        thing, how = lookup(_DOSE.sub("", key))
        if how != "exact" or thing.category != "药品":
            return Fill() if len(key) <= 12 and _SAYS_NOTHING.fullmatch(key) else None
        return Fill(thing.category, (), thing.uses[:MAX_TAGS])
    word = max((n.lower() for n in (thing.name, *thing.aliases) if key.endswith(n.lower())), key=len)
    if word in _UNCLEAR:
        return None
    if how == "head":
        before = key[: -len(word)]
        if word in _LOOSE or any(p.search(before) and thing.category != home for p, home in _ELSEWHERE):
            return None
        return Fill(thing.category, (), thing.uses[:MAX_TAGS])
    if word in _LOOSE:
        return Fill(thing.category)
    same = [n for n in (thing.name, *thing.aliases) if n.lower() not in _NOT_SAME]
    aliases = tuple(n for n in same if n.lower() != word) if word not in _NOT_SAME else ()
    return Fill(thing.category, aliases, thing.uses[:MAX_TAGS])


# ---- 这个家的叫法 -------------------------------------------------------------

# 分类的另一种写法。只收真的是同一类的: "骑行"是"户外"的一部分, 认成一样就把帐篷也归进骑行了。
_CALLED = {
    "药品": "药 药物 医药 医疗 常备药", "数码": "电子 电子数码 数码电子 3c", "工具": "五金 五金工具", "清洁": "清洁卫生",
    "洗漱": "洗护 个护 个人护理", "厨具": "厨房 炊具 餐厨", "家电": "电器 家用电器", "调料": "调味 调味料", "食品": "食物 吃的",
    "文具": "办公 办公文具", "证件": "重要文件", "衣物": "衣服 服装 服饰", "床品": "床上 寝具", "出行": "旅行 旅行出行",
    "运动": "体育", "母婴": "宝宝 婴儿", "园艺": "花草 绿植", "装饰": "摆件",
}
_SUFFIX = re.compile("(?:用品|产品|用具|物品|品|类)$")


def _means(category: str) -> str:
    """这个分类相当于词典里的哪一类, 对不上就是空的。"""
    for c in (category.lower(), _SUFFIX.sub("", category.lower())):
        for d in CATEGORIES:
            if c == d or c in _CALLED.get(d, "").split():
                return d
    return ""


class Home:
    """这个家怎么分类, 哪些叫法已经有主了。"""

    def __init__(self, db: Session):
        self.items = {i.id: i for i in db.query(models.Item)}
        self.places = {name_key(n) for (n,) in db.query(models.Location.name)}
        self.used: Counter[str] = Counter()
        self.owners: dict[str, set[str]] = defaultdict(set)     # 叫法 → 叫这个的是哪些东西
        self._votes: dict[str, Counter[str]] = defaultdict(Counter)
        for i in self.items.values():
            for key in item_keys(i):
                self.owners[key].add(name_key(i.name))
            category = (i.category or "").strip()
            if category:
                self.used[category] += 1
                thing, _ = lookup(i.name)
                if thing:
                    self._votes[thing.category][category] += 1
        self._called = {d: self._call(d) for d in CATEGORIES}

    def _call(self, category: str) -> str:
        """词典里的这一类在家里叫什么: 看同类的东西多半归在哪, 其次找意思一样的叫法, 都没有才用词典的。"""
        votes = self._votes[category].most_common(1)
        if votes and votes[0][1] >= 2 and votes[0][1] * 2 > self._votes[category].total():
            return votes[0][0]
        return max((c for c in self.used if _means(c) == category), key=self.used.get, default=category)

    def called(self, category: str) -> str:
        return self._called.get(category, category)

    def categories(self) -> dict[str, set[str]]:
        """能选的分类 → 相当于词典里的哪几类 (家里自己起的可能一类都对不上)。"""
        out: dict[str, set[str]] = defaultdict(set)
        for d, c in self._called.items():
            out[c].add(d)
        for c in self.used:
            out[c] |= {_means(c)} - {""}
        return dict(out)

    def free(self, alias: str, name: str) -> bool:
        """这个叫法还没有主。同名的东西 (两处都有电池) 用同一套别名, 不算撞。"""
        key = name_key(alias)
        return key != name_key(name) and key not in self.places and not self.owners.get(key, set()) - {name_key(name)}

    def fit(self, item: Any, fill: Fill) -> dict[str, str]:
        """真正要写进这件东西的: 只有空着的栏目, 分类换成家里的叫法, 有主的别名去掉。"""
        new = {
            "category": self.called(fill.category),
            "aliases": "、".join([a for a in fill.aliases if self.free(a, item.name)][:MAX_ALIASES]),
            "tags": "、".join(fill.tags[:MAX_TAGS]),
        }
        return {f: v for f, v in new.items() if v and not (getattr(item, f) or "").strip()}

    def trusts(self, item: Any, fill: Fill) -> bool:
        """已经归好的分类跟词典说的不是一类, 那多半不是同一样东西 (归在数码里的"苹果")。
        名字没说是什么, 但写了备注或别名的, 模型还看得出来。"""
        if not fill.category:
            return not ((item.note or "").strip() or (item.aliases or "").strip())
        own = _means(item.category or "")
        return not own or own == fill.category or self.called(fill.category) == (item.category or "").strip()


# ---- 问模型 ------------------------------------------------------------------

# 每一类收什么。例子不如说明管用: 只给例子时, 小模型把苍蝇拍、痒痒挠都归进"工具"。
_ABOUT = {
    "药品": "药、医疗护理、驱蚊", "数码": "电子产品和配件、电池", "工具": "只收修理、五金、量尺寸用的; 打扫、洗漱、下厨用的归到那几类", "清洁": "打扫、洗衣、洗碗用的, 纸巾",
    "洗漱": "洗澡、护肤、理发、化妆, 用在人身上的", "厨具": "做饭和餐桌上用的", "家电": "插电的家用电器", "调料": "做菜放的",
    "食品": "吃的喝的", "文具": "写字、办公用的", "证件": "证件、票据、合同、说明书", "衣物": "穿戴的, 鞋和鞋的护理, 缝补",
    "床品": "床上用的", "出行": "雨具、箱包、旅行和汽车用品", "户外": "露营、爬山、钓鱼、骑车用的", "运动": "健身、打球、游泳用的",
    "应急": "停电、着火时用的", "母婴": "婴儿用的", "宠物": "宠物用的", "玩具": "玩的、桌游、画画", "园艺": "养花用的",
    "收纳": "装东西的盒子、箱子、袋子", "装饰": "摆设、节日布置",
}

PROMPT = """你在帮一家人整理家里的物品登记表。下面每行是一件东西, 行首是编号, 括号里是已经知道的情况。逐件想清楚它是什么, 把缺的信息补上:

- what: 它是什么东西, 写通用叫法, 10 个字以内。牌子、型号、英文名、药名都要写出是哪一种东西, 比如 "苹果 20W" 写 "手机充电器"。名字里根本没说是什么的 (比如 "小的那个" "零碎") 才留空, 下面几项也都留空
- use: 它是干什么用的, 一句话。药写治什么病
- category: 从下面这些里挑一个照抄, 都不合适就留空
{categories}
- tags: 办什么事、遇到什么状况会特地去拿它, 最多 3 个, 只能从这些词里挑, 都不沾边就留空:
{uses}
- aliases: 同一样东西换个说法 (学名、俗称、中文名), 最多 3 个。同类的别的东西、更大的类、只是加减几个字的都不算, 想不出就留空

宁可留空, 不要猜: 填错了他会找错东西。每一行都要回答, no 和 name 照抄。"""

SCHEMA_HINT = """{"items": [{"no": 1, "name": "照抄", "what": "", "use": "", "category": "", "tags": [], "aliases": []}]}"""

# 顺手写出来的别名和用途错得多 (鞋拔子也叫鞋撑、二甲双胍治肠胃), 单拿出来一条条问, 大多能自己认出来。
CHECK = """下面是准备写进家里物品登记表的话, 逐条核对。每条先在 why 里用十来个字说出事实, 再写 ok 是 true 还是 false。

- "A 也叫 B": B 说的就是 A 这样东西才对。B 是同类的另一样、它的零件或包装, 都不对; 要是只能说 "A 是一种 B", 那 B 是更大的一类, 也不对
- "说到 B, 该拿 A": 碰上这件事确实会特地去拿 A 才对, 只是沾边的不对

拿不准就写 false: 写错了他会找错东西。"""

CHECK_HINT = """{"checks": [{"no": 1, "why": "", "ok": false}]}"""


class Ask(NamedTuple):
    name: str
    about: str = ""       # 已经知道的: 分类、备注、放在哪


def _ask_about(item: Any, location: models.Location | None) -> Ask:
    known_so_far = (("分类", item.category), ("别名", item.aliases),
                    ("备注", " ".join((item.note or "").split())[:40]), ("放在", location_path(location)))
    return Ask(item.name, "; ".join(f"{k}: {v}" for k, v in known_so_far if v))


def _choices(home: Home) -> str:
    lines = []
    for category, same in home.categories().items():
        eg = [i.name for i in home.items.values() if i.category == category][:3]
        lines.append(f"  {category}: {'; '.join(_ABOUT[d] for d in same) or '、'.join(eg)}")
    return "\n".join(lines)


def _words(value: Any) -> list[str]:
    """模型该给数组, 有时给一段用顿号隔开的文字。"""
    if isinstance(value, str):
        value = re.split(r"[,，、/;；]", value)
    return [v.strip() for v in value if isinstance(v, str) and v.strip()] if isinstance(value, list) else []


def _read(raw: dict[str, Any], name: str, home: Home) -> Fill:
    """模型对一件东西的回答, 先去掉一眼就不对的。"""
    what = str(raw.get("what") or "").strip()
    category = str(raw.get("category") or "").strip()
    thing = known(what) if what else Fill()
    if thing == Fill():                 # 它也说不出是什么 ("备用物品" "旧物")
        return Fill()
    choices = home.categories()
    if category not in choices:
        category = home.called(_means(category))

    domains = choices.get(category, set())

    # 认成了词典里有的东西, 分类也对得上, 用途就照词典。
    if thing and thing.category in domains:
        tags = thing.tags
    else:
        tags = tuple(dict.fromkeys(t for t in _words(raw.get("tags")) if _USES.get(t, set()) & domains))
    # 药只信词典: 小模型会说二甲双胍治肠胃、蛇药片止血。大模型真懂的药, 推荐时光看名字也认得, 不缺这几个字。
    if "药品" in domains:
        return Fill(category, (), thing.tags if thing and thing.category == "药品" else ())

    own, generic = name_key(name), {name_key(w) for w in (*CATEGORIES, *home.used, *_USES)}
    aliases = dict.fromkeys(
        a for a in _words(raw.get("aliases"))
        if 2 <= len(a) <= 16 and not re.search(r"[()（）\n]", a)
        # 只加减了几个字的, 按名字搜本来就搜得到
        and name_key(a) not in own and own not in name_key(a)
        # 词典里另有其物的不收: 充电宝的别名不能是充电器
        and name_key(a) not in generic and not thing_named(name_key(a)))
    return Fill(category, tuple(aliases), tags)


async def _chat(cfg: LLMConfig, system: str, lines: list[str], hint: str, field: str) -> list[dict[str, Any]]:
    """问一次, 拿回 field 里的那个列表。没答完整 (截断、不是 JSON) 返回空的, 连不上抛 LLMError。"""
    try:
        answer = await LLMClient(cfg).chat_json(
            [{"role": "system", "content": system}, {"role": "user", "content": "\n".join(lines)}], schema_hint=hint)
    except LLMError as exc:
        if exc.unreachable:
            raise
        return []
    rows = answer.get(field) if isinstance(answer, dict) else None
    return [r for r in rows if isinstance(r, dict)] if isinstance(rows, list) else []


async def _identify(rows: list[Ask], home: Home, cfg: LLMConfig) -> dict[str, Fill]:
    named = {name_key(r.name): r.name for r in rows}
    out: dict[str, Fill] = {}
    for raw in await _chat(cfg, PROMPT.format(categories=_choices(home), uses=" ".join(_USES)),
                           [f"{i}. {r.name}{f' ({r.about})' if r.about else ''}" for i, r in enumerate(rows, 1)],
                           SCHEMA_HINT, "items"):
        # 小模型会串行, 把甲的回答写到乙的编号上: 以它抄的名字为准
        name = named.get(name_key(str(raw.get("name") or "")))
        if name:
            out.setdefault(name, _read(raw, name, home))
    return out


async def _checked(fills: dict[str, Fill], cfg: LLMConfig) -> dict[str, Fill]:
    """别名和用途逐条核对, 没有明确说对的都去掉。分类不核: 归错一类顶多不好看。"""
    claims = [(n, f, v) for n, fill in fills.items() for f in ("aliases", "tags") for v in getattr(fill, f)]
    if not claims:
        return fills
    said = await _chat(cfg, CHECK, [f"{i}. " + (f"{n} 也叫 {v}" if f == "aliases" else f"说到 {v}, 该拿 {n}")
                                    for i, (n, f, v) in enumerate(claims, 1)], CHECK_HINT, "checks")
    right = {claims[r["no"] - 1] for r in said if r.get("ok") is True and isinstance(r.get("no"), int) and 0 < r["no"] <= len(claims)}
    return {n: Fill(fill.category, *(tuple(v for v in getattr(fill, f) if (n, f, v) in right) for f in ("aliases", "tags")))
            for n, fill in fills.items()}


async def ask(rows: list[Ask], home: Home, cfg: LLMConfig) -> dict[str, Fill]:
    """问模型这几件是什么, {名字: 该填什么}。漏答的拆成两半再问一次, 还没有就当不认识。"""
    got = await _identify(rows, home, cfg)
    left = [r for r in rows if r.name not in got]
    half = (len(left) + 1) // 2
    for part in (left[:half], left[half:]):
        if part:
            got.update(await _identify(part, home, cfg))
    if not got:
        raise LLMError("模型的回答读不懂")
    got = await _checked(got, cfg)
    return {r.name: got.get(r.name, Fill()) for r in rows}


# ---- 写库 --------------------------------------------------------------------

def _empty(field: str):
    return func.trim(func.coalesce(getattr(models.Item, field), "")) == ""


def _untried():
    """还缺信息, 也没按现在的名字补过的。补过的不再反复补, 不然撤销掉的又会自己回来。"""
    return and_(or_(*map(_empty, FIELDS)), func.coalesce(models.Item.enriched_for, "") != models.Item.name)


def _save(batch: str, found: dict[int, tuple[str, Fill]]) -> int:
    """写进库里, 返回真正补上了几件。问模型的这会儿工夫, 东西可能改了名、删掉、或者自己填上了, 所以重新看过再写。"""
    filled = 0
    with SessionLocal() as db:
        home = Home(db)
        for item_id, (name, fill) in found.items():
            item = home.items.get(item_id)
            if item is None or item.name != name:
                continue
            new = home.fit(item, fill)
            # updated_at 照旧: 它管"最近动过"的排序, 自动补全不算动过。
            wrote = db.execute(
                update(models.Item)
                .where(models.Item.id == item_id, models.Item.name == name, *map(_empty, new))
                .values(**new, enriched_for=name, updated_at=models.Item.updated_at)
                .execution_options(synchronize_session=False)).rowcount
            if wrote and new:
                audit.log(db, "item", item_id, "update", name=name, source="enrich", batch=batch,
                          before={f: getattr(item, f) or "" for f in new}, after=new)
                for alias in alias_set(new.get("aliases")):
                    home.owners[name_key(alias)].add(name_key(name))
                filled += 1
        db.commit()
    return filled


def _in_batch(db: Session, batch: str):
    return db.query(models.AuditLog).filter(
        models.AuditLog.source == "enrich", models.AuditLog.action == "update",
        models.AuditLog.changes.contains(f'"_batch": "{batch}"'))


def _standing(db: Session, entry: models.AuditLog) -> tuple[models.Item | None, dict[str, str], str]:
    """这一笔现在还能撤什么: (物品, {栏目: 撤回到的值}, 状态)。状态见 history()。

    后来又被人动过的栏目不算 —— 哪怕改来改去又改回了同一个值, 那也是他自己定的。
    """
    item = db.get(models.Item, entry.entity_id)
    if item is None or (item.created_at and entry.ts and item.created_at > entry.ts):
        return None, {}, "gone"             # 删掉了; SQLite 会把编号发给后来的东西
    later = db.query(models.AuditLog.source, models.AuditLog.action, models.AuditLog.changes).filter(
        models.AuditLog.entity_type == "item", models.AuditLog.entity_id == item.id, models.AuditLog.id > entry.id).all()
    touched = {f for _, _, changes in later for f in json.loads(changes or "{}")}
    back = {f: change[0] for f, change in json.loads(entry.changes).items()
            if f in FIELDS and f not in touched and getattr(item, f) == change[1]}
    if back:
        return item, back, "on"
    return item, {}, "undone" if ("enrich", "restore") in {(s, a) for s, a, _ in later} else "changed"


def undo(db: Session, batch: str, item_id: int | None = None) -> dict[str, Any]:
    """撤销一批, 或者其中一件。撤掉的记着, 不会又自动补回来。kept: 后来改过、所以没动 (或没全动) 的那些。"""
    entries = _in_batch(db, batch)
    if item_id is not None:
        entries = entries.filter(models.AuditLog.entity_id == item_id)
    undone, kept = 0, []
    for entry in entries.all():
        item, back, state = _standing(db, entry)
        if state == "changed" or (back and len(back) < sum(f in FIELDS for f in json.loads(entry.changes))):
            kept.append(item.name)
        if not back:
            continue
        audit.log(db, "item", item.id, "restore", name=item.name, source="enrich", batch=batch,
                  before={f: getattr(item, f) for f in back}, after=back)
        db.execute(update(models.Item).where(models.Item.id == item.id)
                   .values(**back, enriched_for=item.name, updated_at=models.Item.updated_at)
                   .execution_options(synchronize_session=False))
        undone += 1
    db.commit()
    return {"undone": undone, "kept": kept}


def history(db: Session, limit: int = 200) -> list[dict[str, Any]]:
    """最近补过什么, 新的在前。state: on 还在 / undone 撤销了 / changed 后来改过 / gone 东西没了。"""
    rows = db.query(models.AuditLog).filter(
        models.AuditLog.source == "enrich", models.AuditLog.action == "update",
    ).order_by(models.AuditLog.id.desc()).limit(limit)
    out = []
    for entry in rows:
        changes = json.loads(entry.changes)
        item, _, state = _standing(db, entry)
        out.append({"batch": changes.get("_batch", ""), "at": entry.ts, "item_id": entry.entity_id,
                    "name": item.name if item else entry.entity_name, "state": state,
                    "filled": {f: changes[f][1] for f in FIELDS if f in changes}})
    return out


# ---- 排队 --------------------------------------------------------------------

_lock = threading.Lock()
_queue: dict[int, str] = {}         # 等着补的 {编号: 当时的名字}
_later: dict[int, str] = {}         # 模型没连上没补成的, 下次有东西要补时一起再试
_state: dict[str, Any] = {"running": False, "done": 0, "total": 0, "filled": 0, "batch": "", "error": ""}


def status(db: Session) -> dict[str, Any]:
    with _lock:
        now = dict(_state)
    return {**now, "auto": store.get().enrich.auto, "missing": db.query(models.Item).filter(_untried()).count()}


def enqueue(wanted: dict[int, str]) -> None:
    """排上队就返回。没有线程在干活才起一个, 干完就退, 平时不占着。"""
    with _lock:
        _queue.update({**_later, **wanted})
        _later.clear()
        if _queue and not _state["running"]:
            _state.update(running=True, done=0, total=0, filled=0, batch="", error="")
            threading.Thread(target=_work, name="enrich", daemon=True).start()


def enqueue_all(db: Session) -> None:
    enqueue(dict(db.query(models.Item.id, models.Item.name).filter(_untried()).all()))


def _work() -> None:
    time.sleep(1)                   # 一口气登记好几件时攒成一批, 少问几次模型
    while True:
        with _lock:
            if not _queue:
                _state["running"] = False
                return
            wanted = dict(_queue)
            _queue.clear()
        try:
            run(wanted)
        except Exception:
            log.exception("自动补全中断")
            with _lock:
                _state["error"] = "补到一半出错了, 没补上的留着下次"


def run(wanted: dict[int, str]) -> None:
    """补这几件。词典认得的马上写; 剩下的一批一批问模型, 问的时候不占着数据库。"""
    batch = datetime.now().strftime("%Y%m%d%H%M%S%f")
    found: dict[int, tuple[str, Fill]] = {}
    unknown: dict[str, tuple[Ask, list[int]]] = {}
    with SessionLocal() as db:
        home = Home(db)
        for item in db.query(models.Item).filter(_untried()):
            if wanted.get(item.id) != item.name:
                continue
            fill = known(item.name)
            if fill and home.trusts(item, fill):
                found[item.id] = (item.name, fill)
            else:
                unknown.setdefault(item.name, (_ask_about(item, item.location), []))[1].append(item.id)
    with _lock:
        _state.update(batch=batch, total=_state["total"] + len(found) + sum(len(ids) for _, ids in unknown.values()))
    _advance(batch, found)

    names = list(unknown)
    # 后台慢慢问, 不像说话时那样急着要回答
    cfg = store.get().llm
    cfg = cfg.model_copy(update={"timeout": max(cfg.timeout, 180)})
    for start in range(0, len(names), BATCH):
        part = names[start: start + BATCH]
        try:
            fills = asyncio.run(ask([unknown[n][0] for n in part], home, cfg))
        except LLMError as exc:
            log.info("模型%s, 还剩 %d 样留着下次补", exc.why, len(names) - start)
            with _lock:
                _state["error"] = f"模型{exc.why}"
                _later.update({i: n for n in names[start:] for i in unknown[n][1]})
            return
        _advance(batch, {i: (n, fills[n]) for n in part for i in unknown[n][1]})


def _advance(batch: str, found: dict[int, tuple[str, Fill]]) -> None:
    filled = _save(batch, found) if found else 0
    with _lock:
        _state["done"] += len(found)
        _state["filled"] += filled


# ---- 接住新登记的物品 ---------------------------------------------------------
# 新建物品的地方有好几处 (网页、导入、语音解析、改判), 挨个去加调用迟早漏一处, 所以在会话上听。

_KEY = "enrich_new"


def _on_flush(session: Session, _context: Any) -> None:
    new = {o.id: o.name for o in session.new if isinstance(o, models.Item)}
    if new:
        session.info.setdefault(_KEY, {}).update(new)


def _on_commit(session: Session) -> None:
    new = session.info.pop(_KEY, None)
    if new and store.get().enrich.auto:
        enqueue(new)


def _on_rollback(session: Session) -> None:
    session.info.pop(_KEY, None)


def start() -> None:
    """应用启动时调用。只听 SessionLocal 开出来的会话, 单元测试自己的内存库不会惊动后台线程。"""
    for name, fn in (("after_flush", _on_flush), ("after_commit", _on_commit), ("after_rollback", _on_rollback)):
        if not event.contains(SessionLocal, name, fn):
            event.listen(SessionLocal, name, fn)


# ---- 给编辑页的建议 -----------------------------------------------------------

async def suggest(db: Session, item: Any, location: models.Location | None = None) -> dict[str, str]:
    """这件东西空着的栏目可以填什么, 不写库。词典不认识才问模型 (连不上会抛 LLMError)。

    item 是表单里正填着的样子 (名字、分类、别名、标签、备注), 不一定登记过。"""
    home = Home(db)
    fill = known(item.name)
    if not fill or not home.trusts(item, fill):
        fill = (await ask([_ask_about(item, location)], home, store.get().llm))[item.name]
    return home.fit(item, fill)
