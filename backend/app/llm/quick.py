"""听得懂的话不问模型: 在本地几毫秒内解析, 给出和模型一样形状的结果。

做法是把句子里的物品名、位置名、数量换成记号, 剩下的骨架必须**一个字不差**地对上某个句型:
"拿了两节电池, 顺便把剪刀放回书桌" → "拿了QN,顺便把N放回L"。

宁可交给模型, 不能猜错。返回 None 的有: 有一个字解释不了的 (否定、条件、改口、"它""那些""除了"
都落在这里); 名字在库里对不上、或者对得上好几种的; 一句里又问又改的; 能拆出两种意思的。
"""
from __future__ import annotations

import re
from functools import lru_cache
from typing import Any, Iterable, NamedTuple

from .. import knowledge, models
from ..services.inventory import keyed, locations_inside, name_key, thing_named
from . import needs, situations
from .lexicon import Lexicon, Noun

MAX_CHARS = 60          # 更长的多半在讲来龙去脉


class Spot(NamedTuple):
    said: str
    found: list[models.Location]


class _Mark(NamedTuple):
    char: str           # N 物品, U 词典认识但家里没有, L 位置, B 既是物品又是位置, Q 数量; 其余是原来的字
    ref: Any
    start: int          # 在原文里的起止
    end: int


# ---- 认名字和数量 ----------------------------------------------------------------

_UNIT = "个把只条根支枝瓶盒包袋片粒颗张卷节罐桶块双对副件台本份贴杯箱套板管串束枚筒碗听顶辆盏部床捆排幅板"
_UNIT_BARE = "个把包盒瓶袋卷支条张双根块片件本只节管罐箱套顶台"      # "拿个剪刀": 省了"一"
_HALF = "瓶包盒袋卷管罐桶箱块片粒板杯碗根支条张个"
_QTY = re.compile(rf"(?<![\d.第])(\d+)[大小整满]?([{_UNIT}打])(?![半多来几])|(俩|仨)|(?<!\d)(?<![{_UNIT}])[大小]?半[{_HALF}]")
_INSIDE = re.compile(r"(?:的?(?:里面|里边|里头|上面|上边|上头|那儿|那边|那里|这儿|这边|这里)|里|上|内|中)")
# 按张撕、按抽扯的, 库里记的是包和卷, 数目对不上。
_SHEETS = {"抽纸", "卷纸", "湿巾", "厨房纸", "打印纸", "便利贴", "保鲜膜"}


def _marks(text: str, lex: Lexicon) -> list[_Mark]:
    key, at = keyed(text)
    at.append(len(text))
    taken: list[_Mark | None] = [None] * len(key)
    spans: dict[int, tuple[int, _Mark]] = {}

    def said(a: int, b: int) -> str:
        return text[at[a]:at[b]].strip()

    def mark(a: int, b: int, char: str, ref: Any) -> None:
        for i in [i for i in spans if a <= i < b]:
            del spans[i]
        m = _Mark(char, ref, at[a], at[b])
        taken[a:b] = [m] * (b - a)
        spans[a] = (b, m)

    def name(a: int, b: int) -> None:
        noun, place = lex.noun(key[a:b], said(a, b)), lex.places.by_name.get(key[a:b])
        if place and noun and noun.how == "own":
            mark(a, b, "B", (noun, Spot(said(a, b), place)))
        elif place:
            mark(a, b, "L", Spot(said(a, b), place))
        elif noun:
            mark(a, b, "U" if noun.how == "absent" else "N", noun)

    for a, b in lex.names_in(key):
        name(a, b)
    for a in [a for a, (_, m) in sorted(spans.items()) if m.char in "LB"]:
        if a not in spans:
            continue
        b, m = spans[a]
        end, found = lex.places.read(key, a)
        if end > b and all(t is None or t.char in "LB" for t in taken[b:end]):
            mark(a, end, "L", Spot(said(a, end), found))        # 一层层说的合成一个位置
            b = end
        inside = _INSIDE.match(key, b)
        if inside and not any(taken[b:inside.end()]):
            m = spans[a][1]
            mark(a, inside.end(), m.char, m.ref)
    for q in _QTY.finditer("".join("\0" if t else c for c, t in zip(key, taken))):
        n = int(q[1]) * (12 if q[2] == "打" else 1) if q[1] else {"俩": 2, "仨": 3}.get(q[3], 1)
        if 0 < n < 1000:
            mark(q.start(), q.end(), "Q", (n, q[2] or ""))
    for a, c in enumerate(key):         # 单字名 ("盐" "伞") 到处都会撞上, 放到最后
        if not taken[a] and (c in lex.own or thing_named(c)):
            name(a, a + 1)

    out, i = [], 0
    while i < len(key):
        if i in spans:
            i, m = spans[i]
            out.append(m)
        else:
            out.append(_Mark(key[i], None, at[i], at[i + 1]))
            i += 1
    return out


# ---- 句型 ------------------------------------------------------------------------
# 都写成规范化以后的样子 (见 inventory.name_key): 一律是阿拉伯数字, "一下"是"1下"。

# 去掉也不影响意思的话。名字这时已经换成记号, 不会误伤。
_FILLER = re.compile("|".join((
    r"[呃嗯唔哎诶欸唉喂哦噢喔嘿哈啊呀哟呗咯啦哇~…]+", r"额",
    r"不好意思|打扰(?:1下|了)|麻烦[你您]?了?|劳驾|拜托[你您]?了?|辛苦[你您]?了?",
    r"(?:谢谢|多谢|感谢)[你您]?了?|[你您]好|请问(?:1下)?|请[你您]?",
    r"(?:能不能|可不可以|可以|能)?[你您]?帮(?:我们?|忙|个忙|1?下忙)(?:1下)?|[给替]我们?",
    r"(?:都|我)*找了?(?:半天|好久|1圈|好几圈)了?|急用|急着用|等着用|着急|(?<![得])快点儿?|赶紧|赶快",
    r"那个?(?:什么|啥)|[那这](?:[个把盒瓶卷包支条张双根块件本只节台](?=[NBU])|个)|内个|就是说?|对了|话说|(?<![\w])那(?=[NBULQ])",
    r"[我咱]们?家(?:里[头面边]?)?的?|家里[头面边]?的?|家中的?|屋里的?",
    r"[我咱]们?的?|俺的?",
    r"刚刚|刚才|刚|方才|今[天早晚]|早上|上午|中午|下午|晚上|昨[天晚]|前天|现在|目前|这会儿",
    r"记(?:录|个?账)?(?:1下|着)|已经|先|就(?!是)|(?<!用)1下子?",
)))

_J = r"(?:[,、]?(?:和|跟|与|及|以及|还有|加上|外加)|[,、])"


def _list(noun: str) -> str:
    """一样或几样东西。没有连接词的两个名字不算 ("电池充电器"), 除非各自带着数量。"""
    one = rf"(?:(?:Q|[{_UNIT_BARE}])?的?{noun}|{noun}Q)"
    return rf"(?:{one}(?:{_J}{one}|(?<=Q{noun})Q的?{noun}|(?<={noun}Q){noun}Q)*)"


_N, _L = "[NB]", "[LB]"
_LIST, _LIST_ANY, _PLACES = _list(_N), _list("[NBU]"), rf"{_L}(?:[和跟与、,]{_L})*"
_BARE = rf"{_N}(?:{_J}{_N})*"
_KNOW = (r"(?:[你您]|谁|有谁|有没有人|有没有谁|知不知道|知道|晓得|记得|记不记得|告诉我?|说说|想知道|看看|看1?下|看|"
         r"想?问(?:1?下|问)?|查查|查1?下|查|找找|找1?下|帮忙)*")
_WHERE = (r"(?:都|到底|究竟|是|又|1般|平时|被|给|,)*"
          r"(?:(?:放|搁|摆|收|塞|藏|存|挂|装|落|丢|忘|扔|弄|跑|掉|搞|去|到|在|上)[在到进去了]?)*"
          r"(?:哪(?:里|儿|边|个(?:柜子|抽屉|箱子|房间|屋|地方|位置|角落|盒子)里?)?|[什啥]么?(?:地方|位置)|何处)"
          r"(?:去|来着|了|里|呢|的|放着|吗)*")
_LOOK = r"(?:正在|在|想|要|想要|需要|得)*(?:找找看|找找|找1?下|找|查查|查1?下|查询|查找|查|搜搜|搜1?下|搜索|搜|看看|看1?下|定位)"
_MANY = rf"(?:多少|几)(?:[{_UNIT}样种])?"
_ALL = r"(?:都|全|全都|也|被|给|又|重新|再|顺手|暂时|,)*"

_TAKEN = r"(?:(?:拿走|拿出来|拿出去|拿出|拿去|取走|取出来|取出|借走|借去|借出|领走|带走|带出去|抽走|拎走)了?|[拿取借领带]了)"
_TAKE = rf"(?:{_TAKEN}|拿|取|借用?|领)"
_TO_USE = r"(?:用1下|用下|用用|使使|用1会儿?|用|出门)?"
_FINISHED = r"(?:(?:用|吃|喝|耗|消耗)(?:完|光|掉|没)了?)"
_PUT = (r"(?:(?:放回|收回|归位|归还|还)到|[放搁收塞摆存挂装插还](?:回|到|进|在|入)?|[扔丢锁藏码][进到在]|"
        r"(?:挪|搬|移|转移|移动|换)[到进])了?")
_PUT_BACK = r"(?:[放收搁塞摆挂还]回(?:去|原处|原位|原来的?(?:地方|位置))|还回来|归位|归还|还上|还了)"
_BOUGHT = r"(?:买了|买[回来到]了?|买回来了?|囤了|补了|添了|添置了|入手了|购入了?|采购了|进了|入库了?)"
_AND_PUT = rf"(?:,?(?:都|也|把它们?|它们?)*{_PUT}(?P<to>{_L})[去里]?了?)"
_ROW = r"(?:的|这条|那条|这几条|这两条|整条)*(?:记录|档案|条目|信息|数据)?"
_FROM = rf"(?:(?P<at>{_L})的?)?"
_QUERY_END = r"(?:了|呢|吗|嘛|么|来着)*"

_FORMS: list[tuple[str, re.Pattern[str]]] = [(kind, re.compile(p)) for kind, p in (
    # ---- 在哪、有没有、还剩几个 ----
    ("where", rf"{_KNOW}(?:把|将)?{_FROM}(?P<what>{_LIST}){_WHERE}"),
    ("where", rf"{_KNOW}(?:在|去|上|到)?(?:哪(?:里|儿|个地方)?|[什啥]么?地方)还?(?:能|可以)?(?:有|找到|找得到|找)(?P<what>{_LIST}){_QUERY_END}"),
    ("where", rf"{_LOOK}{_FROM}(?P<what>{_LIST})(?:的(?:位置|地方))?(?:呢|吗|吧)?"),
    ("where", rf"(?:想|要|想要|需要|得)?(?:用|找|拿)(?P<what>{_LIST}),?{_WHERE}"),
    ("where", rf"(?:怎么|咋|又|死活|1直|突然)*(?:找不[到着]|没找[到着]|没看[到见]|看不[到见])(?P<what>{_LIST})了?"),
    ("where", rf"(?P<what>{_LIST})(?:怎么|咋|又|都|也|死活|突然|好像)*(?:找不[到着]|没找[到着]|不见|没影|没看[到见]|不知道[在放去丢搁落]*(?:哪[里儿]?)?)[去了]*"),
    ("where", rf"(?:你|有谁|谁|有没有人|有人)?(?:有没有|有)?(?:看见|看到|见过|见着|见)[过了]?(?P<what>{_LIST})了?(?:吗|没有|没|嘛|么)"),
    ("where", rf"(?:有谁|谁|有没有人|有没有谁)(?:看见|看到|见过|见着|见)[过了]?(?P<what>{_LIST})[了过]?"),
    ("where", rf"(?:忘了|忘记了?|不记得|记不[得清]|想不起来?|不知道|不清楚|不晓得)把?(?P<what>{_LIST}){_WHERE}"),
    ("where", rf"(?P<what>{_LIST})(?:忘了|忘记了?|不记得|记不[得清]|想不起来?){_WHERE}"),
    ("where", rf"{_FROM}(?P<what>{_LIST})呢"),
    ("where", rf"(?P<what>{_LIST})的?(?:位置|地方)(?:在哪[里儿]?|是哪[里儿]?)?"),
    ("where", rf"{_WHERE},?(?P<what>{_LIST})"),
    ("name", rf"(?P<what>{_BARE})"),
    ("have", rf"(?:{_LOOK}|{_KNOW})(?:{_L}?还?有没有|{_L}?有无)(?P<what>{_LIST}){_QUERY_END}"),
    ("have", rf"(?:{_LOOK}|{_KNOW})(?P<at>{_L})(?:还?有没有|有无)(?P<what>{_LIST}){_QUERY_END}"),
    ("have", rf"(?P<at>{_L})?还?有(?P<what>{_LIST})了?(?:吗|没有|没|不|嘛|么)"),
    ("have", rf"{_FROM}(?P<what>{_LIST})还?(?:有没有|有[吗没不么嘛]|在吗|在不在|有货吗)了?"),
    ("have", rf"(?P<what>{_LIST})(?:是不是|是否|有没有)还?[放搁收塞落忘丢摆存装]?[在到进回]?(?P<at>{_L})[了里]?[吗呢]?"),
    ("have", rf"(?P<what>{_LIST})[还都是]*[放搁收塞落忘丢摆存装]?[在到进回]?(?P<at>{_L})了?(?:吗|没有|没|嘛|么|(?<=了)吧)"),
    ("have", rf"(?P<what>{_LIST})还?在不在(?P<at>{_L})"),
    ("count", rf"(?:{_LOOK}|{_KNOW}|数数|算算)(?P<at>{_L})?(?:还|1共|总共)*(?:有|剩下?|余)?{_MANY}(?P<what>{_LIST}){_QUERY_END}"),
    ("count", rf"(?:{_LOOK}|{_KNOW}|数数|算算){_FROM}(?P<what>{_LIST})(?:还|1共|总共|都|的|,)*(?:有|剩下?|余下?|剩余|存货|库存|数量|是)*{_MANY}{_QUERY_END}"),
    ("count", rf"{_FROM}(?P<what>{_LIST})的?(?:数量|库存|存量)"),
    # ---- 拿走、借走 ----
    ("take", rf"[又再还也]?(?:[从在去]?(?P<at>{_L})的?)?[又再还也]?{_TAKE}(?P<what>{_LIST})(?:走|出来|出去)?{_TO_USE}了?"),
    ("take", rf"[把将]{_FROM}(?P<what>{_LIST}){_ALL}{_TAKEN}{_TO_USE}了?"),
    ("take", rf"{_FROM}(?P<what>{_LIST}){_ALL}{_TAKEN}{_TO_USE}了?"),
    ("take", rf"{_FROM}(?P<what>{_N})[也又被]*[拿取借领]走?了?(?P<qty>Q)(?:走|出来|出去)?了?"),
    ("take", rf"{_FROM}(?P<what>{_LIST})借用?(?:1下|下|用|1会儿?)?{_TO_USE}吧?"),
    ("borrow", rf"(?:用1下|用下|用用|用1会儿?|使1下|使下)(?P<what>{_LIST})"),
    ("borrow", rf"(?P<what>{_LIST})(?:用1下|用下|用用|用1会儿?|使1下|使使)"),
    # ---- 用掉、扔掉 ----
    ("use", rf"[又再还也]?(?:{_FINISHED}|[吃喝]了)(?P<last>最后)?(?P<what>{_LIST})了?"),
    ("use", rf"[把将]?{_FROM}(?P<what>{_LIST}){_ALL}(?:{_FINISHED}|[吃喝]了)了?"),
    ("use some", rf"[又再还也]?(?:用了|消耗了)(?P<what>{_LIST})了?"),
    ("use some", rf"{_FROM}(?P<what>{_N})[也又被]*(?:用|吃|喝|消耗)[掉完去]?了?(?P<qty>Q)了?"),
    ("use", rf"(?P<last>最后)(?P<what>Q{_N})[也都]?(?:{_FINISHED}|[用吃喝]了)了?"),
    ("use some", rf"[贴冲泡敷煮]了(?P<what>Q{_N})了?"),
    ("power", rf"(?:给?[NBU])?[换装]上?了(?P<what>Q{_N})了?"),
    ("drop", rf"[又再还也]?(?:扔了|[扔丢倒]掉了?)(?P<what>{_LIST})了?"),
    ("drop", rf"[把将]?{_FROM}(?P<what>{_LIST}){_ALL}(?:扔了|[扔丢倒]掉了?|送人了?|送出去了?|送掉了?)了?"),
    # ---- 放回、放到 ----
    ("put", rf"[把将](?P<what>{_LIST}){_ALL}(?:用[完好]了?,?)?{_ALL}{_PUT}(?P<to>{_L})[去里]?(?:了|吧)?"),
    ("put", rf"(?P<what>{_LIST}){_ALL}(?:用[完好]了?,?)?{_ALL}{_PUT}(?P<to>{_L})[去里]?(?:了|吧)?"),
    ("put", rf"用[完好]了?,?[把将]?(?P<what>{_LIST}){_ALL}{_PUT}(?P<to>{_L})[去里]?(?:了|吧)?"),
    ("put", rf"[往向在给](?P<to>{_L})[又再还也]?[放存塞搁摆添加补](?:了|[进入上回]了?)?(?P<what>{_LIST})(?:进去)?了?"),
    ("put", rf"(?P<to>{_L})[又再还也]?[放存塞搁摆添加补][进回]?了(?P<what>{_LIST})"),
    ("put", rf"[又再还也]?[放搁存塞收摆][了回]?(?P<what>{_LIST})[到进在回](?P<to>{_L})[去里]?(?:了|吧)?"),
    ("back", rf"[把将]?(?P<what>{_LIST}){_ALL}(?:用[完好]了?,?)?{_ALL}{_PUT_BACK}(?:了|吧)?"),
    ("back", rf"[又也]?(?:还了|归还了?|放回了?|归位了?)(?P<what>{_LIST})了?"),
    # ---- 买回来、新增 ----
    ("buy", rf"[又再还也]?(?P<fresh>新)?{_BOUGHT}(?P<what>{_LIST_ANY})(?:回来)?了?{_AND_PUT}?"),
    ("buy", rf"(?P<what>{_LIST_ANY})[又再也]*(?:买回来|买来|买到|补货|到货)了?{_AND_PUT}?"),
    ("buy", rf"给?(?P<what>{_N})[又再]?(?:补货?|添|买|囤)了?(?P<qty>Q)货?了?{_AND_PUT}?"),
    ("new", rf"[又再也]?(?:新增加?|新建|新添|添加|录入|新?登记)了?(?P<names>.+?)(?:,?(?:到|进|在|放[在到进]?|位置[在是]?)了?(?P<to>{_L})了?)?"),
    ("new", rf"[把将](?P<names>.+?)(?:录入|登记|添加|新增)[到进在](?P<to>{_L})了?"),
    ("new", rf"[把将]?新买的(?P<names>U|Q的?U)都?{_PUT}(?P<to>{_L})[去里]?了?"),
    # ---- 删档案 ----
    ("delete", rf"[把将]?(?P<what>{_LIST}){_ROW}(?:都|全|给|从(?:库|系统|清单|列表|仓库)里?)*(?:删掉?|删除|移除)(?:了|吧)*"),
    ("delete", rf"(?:删掉?|删除|移除)了?(?P<what>{_LIST}){_ROW}(?:了|吧)*"),
    # ---- 某处有什么、某处在哪 ----
    ("contents", rf"(?:{_LOOK}|{_KNOW}|盘点|清点|打开)(?P<where>{_PLACES})(?:都|还|到底|1共|总共)*"
                 rf"(?:有|放|装|存|收|搁|摆|塞|堆|剩|是|藏|囤)[了着的]?[些点]?(?:什么|啥|哪些)(?:东西|物品|玩意儿?|宝贝)?{_QUERY_END}"),
    ("contents", rf"(?:打开|翻开?|翻翻)(?P<where>{_PLACES})(?:看看|看1?下|瞧瞧|看)"),
    ("contents", rf"(?:看看|看1?下|查看|查查|查1?下|盘点|清点|列(?:出来?|1?下|列)?|数数)(?P<where>{_PLACES})的?(?:所有的?|全部的?)?(?:东西|物品|清单|库存|存货)?"),
    ("contents", rf"(?P<where>{_PLACES})的?(?:所有的?|全部的?)?(?:东西|物品|清单|库存|存货)(?:都?有(?:哪些|什么|啥)|都?是(?:什么|啥))?"),
    ("contents", rf"(?P<where>L(?:[和跟与、]L)*)"),
    ("place", rf"{_KNOW}(?P<where>L){_WHERE}"),
)]
_ASKS = {"where", "have", "count", "name"}
_LINK = re.compile(r"然后|接着|顺便|顺手|顺带|另外|同时|并且|而且|还有|最后(?!Q)|[再又也还]")
_STOPS = ",.。;!?、"

# ---- 哪些东西越用越少 --------------------------------------------------------------
# "用完了"只对它们是记账。"剪刀用完了"说的是不用了, 该放回去, 不能减库存。
_USED_UP_KINDS = {"药品", "调料", "食品"}
_USED_UP = set("""
电池 五号电池 七号电池 纽扣电池 万能胶 玻璃胶 双面胶 电工胶布 生料带 防水胶带 螺丝 钉子 无痕钉 膨胀螺丝 挂钩 砂纸
润滑油 管道疏通剂 扎带 洗洁精 洗衣液 洗衣粉 洗衣凝珠 柔顺剂 衣领净 洗手液 消毒液 洁厕灵 玻璃清洁剂 油污净 除霉剂
除胶剂 海绵擦 钢丝球 垃圾袋 抽纸 卷纸 湿巾 厨房纸 除湿袋 樟脑丸 空气清新剂 杀虫剂 牙膏 牙线 漱口水 洗发水 护发素
沐浴露 香皂 洗面奶 剃须泡沫 卫生巾 身体乳 护手霜 润唇膏 防晒霜 面霜 面膜 化妆棉 卸妆水 口红 香水 保鲜膜 保鲜袋 锡纸
烘焙纸 火柴 纸杯 一次性筷子 一次性餐具 牙签 吸管 订书钉 透明胶带 封箱胶带 胶水 打印纸 信封 红包 包装纸 泡泡纸 便利贴
暖宝宝 鞋油 玻璃水 气罐 木炭 蜡烛 纸尿裤 护臀膏 爽身粉 猫粮 猫砂 猫条 狗粮 宠物尿垫 花肥 营养土 塑料袋 密封袋 纸箱
灯泡 签字笔 圆珠笔 铅笔 橡皮
""".split())
_LASTING = {"体温计", "血压计", "血糖仪", "拐杖", "急救包", "冰袋"}


def runs_out(item: models.Item | None, thing: knowledge.Thing | None = None) -> bool:
    """是不是越用越少的东西 (电池、牛奶、抽纸), 不是用完放回去的 (剪刀、充电宝)。"""
    if not thing and item:
        thing = thing_named(name_key(item.name)) or knowledge.lookup(item.name)[0]
    if thing:
        return thing.name in _USED_UP or (thing.category in _USED_UP_KINDS and thing.name not in _LASTING)
    return bool(item) and (item.category or "") in _USED_UP_KINDS | {"零食", "饮料", "药", "日用"}


def _used_up(noun: Noun) -> bool:
    return runs_out(noun.items[0] if noun.items else None, noun.thing)


# ---- 放下的是新来的, 还是家里那件 ----------------------------------------------------
# 名字和位置要先换成 \0 (或记号), 不然"3号柜"成了三件, "移动电源"成了挪地方。

_MANNER = (
    ("move", re.compile(r"[挪搬移]|换[到进]")),
    ("new", re.compile(r"买|囤|[补添加](?![到进入在])|采购|购入|入手|入库|进货|到货|快递|寄来|收到|送来|送的|领[了回]|多[了出]|新(?=的?\0)")),
    ("back", re.compile(r"[放收搁塞摆挂还装插]回|归位|归还|还[了到]|原处|原位|原来的(?:地方|位置)")),
)
_SOME = re.compile(rf"几[{_UNIT}]|(?<![这那哪有])些|(?<=[放了搁存塞进有来])[{_UNIT_BARE}]的?\0")


def manner(text: str) -> str:
    """怎么放下的: move 明说了挪地方, new 是新来的 (买的、补的、别人送的), back 放回去; 都没说是空串。"""
    return next((name for name, words in _MANNER if words.search(text)), "")


def says_count(text: str) -> bool:
    """说没说几件。"""
    key = name_key(text)
    return bool(_QTY.search(key) or _SOME.search(key))


# ---- 一小句是什么意思 ----------------------------------------------------------------

class _Clause(NamedTuple):
    kind: str           # ask / do / contents / place / aside
    what: tuple         # ask: (Noun, 位置, 问法, 量词); do: 操作 dict 的条目; contents / place: 位置


# 新东西的名字可以是没见过的词, 但里面不能有虚词: "新增我刚买的那个到书桌"说的不是名字。
_FREE_NAME = re.compile(r"[^的了我你您他她它把被给在到从往和跟与及或还再又就都也很太不没别要想会能可是有吗呢吧什怎哪谁几些点这那每各,.。;!?、]{1,10}")


class _Reader:
    def __init__(self, text: str, lex: Lexicon, marks: list[_Mark], loose: bool):
        self.text, self.lex, self.loose = text, lex, loose
        drop = {i for m in _FILLER.finditer("".join(m.char for m in marks)) for i in range(*m.span())}
        self.marks: list[_Mark] = []
        for m in (m for i, m in enumerate(marks) if i not in drop):
            if not (self.marks and m.char in "NUBL" and m.ref == self.marks[-1].ref):       # "雨伞雨伞在哪"
                self.marks.append(m)
        while self.marks and self.marks[-1].char in _STOPS + "~":
            self.asked = self.marks.pop().char == "?"
        self.line = "".join(m.char for m in self.marks)

    asked = False       # 句尾是问号

    # -- 小句里的东西 --

    def nouns(self, m: re.Match, group: str = "what") -> list[tuple[Noun, int | None, str]]:
        """[(东西, 数量, 量词)]。数量紧挨着名字, 在前在后都行。"""
        out, held = [], None
        a, b = m.span(group)
        for i in range(a, b):
            c, ref = self.marks[i].char, self.marks[i].ref
            if c == "Q":
                before = i > a and self.marks[i - 1].char in "NBU"
                if before and out[-1][1] is None:
                    out[-1] = (out[-1][0], *ref)
                else:
                    held = ref
            elif c in _UNIT_BARE and i > m.start():         # "放了个台灯"是一个; 句首的"把台灯"不是一把
                held = held or (1, "")
            elif c in "NBU":
                out.append((ref[0] if c == "B" else ref, *(held or (None, ""))))
                held = None
        if out and "qty" in m.re.groupindex and m["qty"]:
            out[-1] = (out[-1][0], *self.marks[m.start("qty")].ref)
        return out

    def spot(self, m: re.Match, group: str) -> Spot | None:
        if group not in m.re.groupindex or not m[group]:
            return None
        mark = self.marks[m.start(group)]
        return mark.ref[1] if mark.char == "B" else mark.ref

    def names(self, m: re.Match) -> list[tuple[str, int | None]] | None:
        """新东西的名字, 没见过的词也行。"""
        out: list[tuple[str, int | None]] = []
        a, b = m.span("names")
        for part in re.finditer(rf"(?:(?!{_J}).)+", self.line[a:b]):
            got = re.fullmatch(rf"(Q|[{_UNIT_BARE}](?=.))?的?(.+?)(Q)?", part.group())
            start, end = a + part.start() + got.start(2), a + part.start() + got.end(2)
            word = self.line[start:end]
            if word not in ("N", "B", "U") and (set(word) & set("NBULQ") or not _FREE_NAME.fullmatch(word)):
                return None
            q = got.start(1) if got[1] == "Q" else got.start(3) if got[3] else None
            out.append((self.text[self.marks[start].start:self.marks[end - 1].end].strip(),
                        self.marks[a + part.start() + q].ref[0] if q is not None else None))
        return out or None

    # -- 句型 → 意思 --

    def clause(self, kind: str, m: re.Match) -> _Clause | None:
        if kind in ("contents", "place"):
            spots = [self.marks[i].ref[1] if self.marks[i].char == "B" else self.marks[i].ref
                     for i in range(*m.span("where")) if self.marks[i].char in "LB"]
            return _Clause(kind, tuple(tuple(s.found) for s in spots))
        at = self.spot(m, "at")
        if kind in _ASKS:
            nouns = self.nouns(m)
            if any(n.how in ("vague", "absent") for n, _, _ in nouns) and not self.loose:
                return None
            unit = re.search(rf"几([{_UNIT}])", m.group()) if kind == "count" else None
            return _Clause("name" if kind == "name" else "ask",
                           tuple((n, at, kind, unit[1] if unit else "") for n, _, _ in nouns))
        to = self.spot(m, "to")
        if kind == "new":
            names = self.names(m)
            return names and _Clause("do", tuple(
                self.op("create_item", None, name, qty, to) for name, qty in names))
        rows = self.nouns(m)
        if len(rows) < 2 and re.search("[都全]", re.sub(r"\(.*?\)", "", m.group())) and not any(q for _, q, _ in rows):
            return None         # "把电池都拿走": 全部是几个, 得看库里
        ops = [self.change(kind, m, *row, at, to) for row in rows]
        return _Clause("do", tuple(ops)) if all(ops) else None

    def change(self, kind: str, m: re.Match, noun: Noun, qty: int | None, unit: str,
               at: Spot | None, to: Spot | None) -> dict[str, Any] | None:
        """改数据的一条。说不清楚就是 None。"""
        items = noun.items
        if at and items:        # "从书桌拿了": 同名的几件里挑在书桌的那件
            inside = locations_inside(self.lex.locations, [loc.id for loc in at.found])
            items = [it for it in items if it.location_id in inside] or items
        if noun.how == "absent" and not (kind == "buy" or self.loose):
            return None
        if noun.how == "vague" and not self.loose:
            return None
        if noun.how == "broad":
            noun = noun._replace(said=items[0].name)
        if unit in ("张", "片") and noun.thing and noun.thing.name in _SHEETS:
            return None
        stock = sum(it.quantity or 0 for it in items)
        if kind in ("use", "use some", "power"):
            if not self.edible(kind, m) and not (items and _used_up(noun)):
                return None
            if kind == "use some" and qty is None:
                return None     # "用了洗手液": 用了一点, 还是用掉一瓶?
            if kind == "power" and not (noun.thing and ("电池" in noun.thing.uses or noun.thing.name == "灯泡")):
                return None
            if m.re.groupindex.get("last") and m["last"] and stock > (qty or 1):
                return None     # 说是最后一瓶, 库里却不止
            if re.search(r"[用吃喝耗][光没]", m.group()) and qty is None and stock > 1:
                return None     # "用光了": 是全没了, 不是少一件
        if kind == "borrow" and _used_up(noun):
            return None
        action = {"take": "take_out", "borrow": "take_out", "put": "put_in", "back": "put_in",
                  "buy": "put_in", "delete": "delete_item"}.get(kind, "consume")
        fresh = kind == "buy" and m.re.groupindex.get("fresh") and m["fresh"]
        if action == "put_in" and items and not self.loose and (
                fresh or (noun.how == "broad" and kind != "back" and "回" not in m.group())):
            # "新买了剪刀放厨房" "把雨衣放到阳台": 是原来那件, 还是另外一件新的? 放的就是它现在的地方才说得准。
            there = locations_inside(self.lex.locations, [loc.id for loc in to.found]) if to else set()
            if not all(it.location_id in there for it in items) and (to or noun.how == "broad"):
                return None
        return self.op(action, items if noun.how != "vague" else None, noun.said, qty, to,
                       {"buy": "new", "back": "back"}.get(kind) or manner(m.group()))

    @staticmethod
    def edible(kind: str, m: re.Match) -> bool:
        return kind != "power" and bool(re.search("[吃喝]", m.group()))

    def op(self, intent: str, items: list[models.Item] | None, name: str, qty: int | None,
           to: Spot | None, how: str = "") -> dict[str, Any]:
        one = items[0] if items and len(items) == 1 else None
        where = to.found[0] if to and len(to.found) == 1 else None
        return {"intent": intent, "item_id": one.id if one else None, "item_name": name,
                "location_id": where.id if where else None, "location_name": to.said if to else None,
                "quantity": qty or 1, "counted": qty is not None, "how": how,
                "force_new": intent == "create_item"}

    # -- 整句 --

    def match(self, a: int, b: int) -> list[_Clause]:
        out = []
        part = self.line[a:b]
        if re.search("[NBUL]", part):
            for kind, form in _FORMS:
                m = form.fullmatch(self.line, a, b)
                got = m and self.clause(kind, m)
                if got:
                    out.append(got)
        elif b - a >= 2 and "Q" not in part and situations.spotted(
                self.text[self.marks[a].start:self.marks[b - 1].end], self.lex):
            out.append(_Clause("aside", ()))        # "手划破了, 创可贴在哪": 前半句是缘由
        return out

    def readings(self) -> list[list[_Clause]]:
        """整句的每一种读法。没有标点也能断开: "剪刀用完了把胶带放回书桌"。"""
        line, n = self.line, len(self.line)
        ends = {e for e in range(1, n) if line[e] in _STOPS or _LINK.match(line, e)
                or line[e - 1] in "了LB哪里儿呢吗没走" or line[e] in "把将"
                or (line[e - 1] == "Q" and line[e] in "NB")} | {n}

        @lru_cache(maxsize=None)
        def clauses(a: int, b: int) -> tuple[_Clause, ...]:
            return tuple(self.match(a, b))

        @lru_cache(maxsize=None)
        def rest(i: int) -> tuple[tuple[_Clause, ...], ...]:
            if i >= n:
                return ((),)
            starts, j = [i], i
            while j < n:
                link = _LINK.match(line, j)
                if line[j] in _STOPS:
                    j += 1
                elif link and i:
                    j = link.end()
                else:
                    break
                starts.append(j)
            out: list[tuple[_Clause, ...]] = []
            for a in starts:
                for b in sorted(e for e in ends if e > a):
                    for c in clauses(a, b):
                        out += [(c, *more) for more in rest(b)]
                        if len(out) > 200:
                            return tuple(out)
            return tuple(out)
        return [list(r) for r in rest(0)]


def _sense(clauses: list[_Clause], asked: bool) -> tuple | None:
    """一种读法的意思, 用来比较两种读法是不是一回事。又问又改的、同一件东西改两次的不接。"""
    said = [c for c in clauses if c.kind != "aside"]
    kinds = {c.kind for c in said}
    if len(kinds) != 1 or (kinds <= {"contents", "place", "name"} and len(clauses) > 1):
        return None
    kind = kinds.pop()
    rows = [row for c in said for row in c.what]
    if kind == "do":
        names = [name_key(op["item_name"]) for op in rows]
        if asked or len(set(names)) < len(names):
            return None
        return kind, tuple(tuple(op.items()) for op in rows)
    if kind in ("ask", "name"):
        return "ask", tuple(dict.fromkeys(tuple(it.id for it in n.items) or n.said for n, *_ in rows))
    return kind, tuple(tuple(loc.id for loc in found) for found in rows)


# ---- 回答 ------------------------------------------------------------------------

def _amount(it: models.Item, unit: str = "") -> str:
    return f"{it.quantity} {unit or '个'}"


def _tell(it: models.Item, ask: str, unit: str) -> str:
    place = needs._place_name(it.location) if it.location else ""
    if (it.quantity or 0) <= 0:
        return f"{it.name}用完了" + (f", 原来放在{place}" if place else "")
    where = f"在{place}" if place else "没登记放在哪"
    if ask == "count":
        return f"{it.name}还有 {_amount(it, unit)}, {where}"
    return f"{it.name}{where}, 有 {_amount(it, unit)}"


def _answer(rows: list[tuple], locations: list[models.Location]) -> dict[str, Any]:
    ops, seen = [], set()
    for noun, at, ask, unit in rows:
        ids = tuple(it.id for it in noun.items) or noun.said
        if ids in seen:
            continue
        seen.add(ids)
        inside = locations_inside(locations, [loc.id for loc in at.found]) if at else set()
        here = [it for it in noun.items if it.location_id in inside]
        shown = [it for it in here or noun.items if (it.quantity or 0) > 0] or here or noun.items
        lead = ("" if not at or not shown else "有, " if here and ask == "have" else
                "" if here else f"{'和'.join(dict.fromkeys(loc.name for loc in at.found))}没有, ")
        same = len({name_key(it.name) for it in shown}) == 1
        ops.append({
            "intent": "find", "item_id": shown[0].id if len(shown) == 1 else None,
            "item_name": shown[0].name if shown and same else noun.said, "quantity": 1,
            "candidates": [it.id for it in shown],
            "speech": lead + "; ".join(_tell(it, ask, unit) for it in shown[:6]) if shown
            else f"没找到{noun.said}, 可能还没登记",
        })
    sure = all(n.how in ("own", "syn") for n, *_ in rows)
    if len(ops) == 1:
        return needs._parsed("find", ops[0]["speech"], confidence=0.95 if sure else 0.8,
                             item_id=ops[0]["item_id"], item_name=ops[0]["item_name"],
                             candidates=ops[0]["candidates"])
    return needs._parsed("find", "; ".join(op["speech"] for op in ops), confidence=0.95 if sure else 0.8,
                         operations=[{k: op[k] for k in ("intent", "item_id", "item_name", "quantity")} for op in ops])


def _meaning(reader: _Reader, lex: Lexicon) -> dict[str, Any] | None:
    senses: dict[tuple, list[_Clause]] = {}
    for clauses in reader.readings() if reader.line else []:
        sense = _sense(clauses, reader.asked or "?" in reader.line)
        if sense:
            senses.setdefault(sense, clauses)
    if len(senses) != 1:
        return None
    (kind, _), clauses = senses.popitem()
    rows = [row for c in clauses for row in c.what]
    if kind == "ask":
        return _answer(rows, lex.locations)
    if kind == "contents":
        return needs.list_contents([loc for found in rows for loc in found], lex.items, lex.locations)
    if kind == "place":
        found = rows[0]
        return needs._parsed("list", "; ".join(
            f"{loc.name}在{needs._place_name(loc.parent)}" if loc.parent else f"{loc.name}就是最外面一层"
            for loc in found), location_id=found[0].id if len(found) == 1 else None)
    first = rows[0]
    return needs._parsed(first["intent"], "", confidence=0.95, **(
        {"operations": rows} if len(rows) > 1 else {k: v for k, v in first.items() if k != "intent"}))


def _with_pauses(text: str, marks: list[_Mark]) -> list[_Mark]:
    """"拿了手电筒 两节电池": 空格处停顿了一下, 当成顿号。"""
    out = marks[:1]
    for m in marks[1:]:
        if m.char in "NUBQ" and out[-1].char in "NUBLQ" and text[m.start - 1].isspace():
            out.append(_Mark(",", None, m.start, m.start))
        out.append(m)
    return out


def _with_a_new_word(text: str, marks: list[_Mark]) -> Iterable[list[_Mark]]:
    """把没见过的词当成一样东西: "榴莲放哪了"。从短的试起 —— 名字越短, 剩下的话解释得越全。"""
    line = "".join(m.char for m in marks)
    for size in range(2, 9):
        for a in range(len(marks) - size + 1):
            b = a + size
            if all(m.ref is None for m in marks[a:b]) and _FREE_NAME.fullmatch(line, a, b):
                noun = Noun(text[marks[a].start:marks[b - 1].end], [], "absent")
                yield [*marks[:a], _Mark("N", noun, marks[a].start, marks[b - 1].end), *marks[b:]]


def parse(text: str, lex: Lexicon, *, loose: bool = False) -> dict[str, Any] | None:
    """听懂了就给出和模型一样形状的 parsed, 否则 None。

    loose 是模型连不上时的将就: 名字对得上好几种的、家里没有的、没见过的词都照字面接下来 ——
    方案里本来就要人挑, 总比整句报错强。句型照样一个字都不能差; 实在对不上, 但听得出是在找东西的,
    或者只是提到了库里登记过的名字 (多半是别的字听岔了), 就把提到的那几件在哪都说出来。
    """
    text = text.strip()
    if not text or len(text) > MAX_CHARS:
        return None
    if any(s.group == "急" for s, _ in situations.spotted(text, lex)):
        return None             # "孩子误吞了电池": 电池在哪不重要
    marks = _marks(text, lex)
    found = _meaning(_Reader(text, lex, marks, False), lex) or (
        re.search(r"\s", text) and _meaning(_Reader(text, lex, _with_pauses(text, marks), False), lex))
    if found or not loose:
        return found or None
    marks = [m._replace(char="N") if m.char == "U" else m for m in marks]
    readers = [_Reader(text, lex, marks, True)]
    readers += [r for m in _with_a_new_word(text, marks)
                if not re.fullmatch(_BARE, (r := _Reader(text, lex, m, True)).line)]
    for reader in readers:
        if found := _meaning(reader, lex):
            return found
    named = [m.ref[0] if m.char == "B" else m.ref for m in marks if m.char in "NB"]
    if named and not needs._COMMAND.search(text) and (
            needs._WHERE.search(text) or all(noun.how == "own" for noun in named)):
        return _answer([(noun, None, "where", "") for noun in named], lex.locations)
    return None


def after_wake_word(text: str, wake_words: Iterable[str]) -> str:
    """"小库小库, 剪刀在哪" → "剪刀在哪"。"""
    text = text.strip()
    for word in sorted(filter(None, wake_words), key=len, reverse=True):
        while text.startswith(word) and text != word:
            text = text[len(word):].lstrip(" ,，。!！、")
    return text
