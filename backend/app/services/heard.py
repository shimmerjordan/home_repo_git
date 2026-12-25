"""听错的字按库里的名字改回来: 卷池 → 卷尺, 洗树柜 → 洗漱柜, 吕雷他定片 → 氯雷他定片。
名字认对了, 旁边的小字也能跟着改: 药箱里又什么 → 药箱里有什么。

宁可不改, 不能改错。名字一处要同时过三关才改:
1. 读音: 跟某个名字读起来一样, 或者只差声调、平翘舌、前后鼻音、n/l、f/h。
2. 成词: 听到的字跟旁边的字本来就是个词 (words.txt), 说明没听错, 不改。
3. 位置: 三个字以内的名字只在该放名字的地方改 (把…、拿了…、…在哪、…用完了)。
"""
from __future__ import annotations

import os
import re
from collections import defaultdict
from functools import lru_cache
from itertools import groupby
from pathlib import Path
from typing import Iterable, Iterator

from sqlalchemy.orm import Session

from .. import knowledge, models

# 只用单字的读音: 词组表多占 40 MB 内存, 里面"卷尺"的读音还是错的。要赶在 import 之前设。
os.environ.setdefault("PYPINYIN_NO_PHRASES", "true")
try:
    from pypinyin import Style, pinyin
except ImportError:         # 没装就不纠正
    pinyin = None

# ---- 读音 ----------------------------------------------------------------------

_DIGIT = dict(zip("0123456789", "零一二三四五六七八九"))
_NUMBER = {*_DIGIT, *_DIGIT.values(), "十"}
# 常用的第二个读音。pypinyin 能列出全部读音, 但冷僻的 (柜 jǔ、期 jī) 会让不相干的字撞到一起。
_ALSO = dict(item.split(":") for item in (
    "长:chang2 削:xiao1 干:gan1 弹:tan2 茄:qie2 调:tiao2 匙:chi2 抹:ma1 载:zai3 钻:zuan4 钉:ding4 卷:juan4 "
    "数:shu3 夹:jia2 只:zhi3 重:chong2 行:hang2 炮:bao1 扇:shan1 发:fa4 薄:bo2 系:ji4 散:san3 冲:chong4 "
    "倒:dao3 缝:feng2 晕:yun4 粘:nian2 折:she2 压:ya4 种:zhong4 量:liang2 背:bei1 空:kong4 尽:jin3 还:huan2 "
    "露:lou4 血:xie3 差:cha4 降:xiang2 处:chu4 圈:juan4 舍:she3").split())
_SAME, _TONE, _BLUR, _BLUR_TONE, _AO_OU = 0, 1, 2, 2.5, 3    # 一样 / 只差声调 / 平翘舌之类 / 两样都差 / 号听成后


@lru_cache(maxsize=None)
def _sounds(c: str) -> tuple[tuple[str, str], ...]:
    """一个字的读音: (音节, 声调)。不是汉字的只和自己一样。"""
    c = _DIGIT.get(c, c)
    if not "\u4e00" <= c <= "\u9fff":
        return ((c.upper(), ""),)
    read = pinyin(c, style=Style.TONE3, neutral_tone_with_five=True)[0][0]
    return tuple((s[:-1], s[-1]) for s in (read, _ALSO.get(c)) if s)


def _blur(s: str) -> str:
    """平翘舌、n/l、f/h、前后鼻音不分。"""
    s = re.sub("^([zcs])h", r"\1", s)
    s = re.sub("^l(?=.)", "n", s)
    s = re.sub("^h(?=.)", "f", s)
    return re.sub("ng$", "n", s)


@lru_cache(maxsize=100_000)
def _gap(a: str, b: str) -> float | None:
    """两个字读音差多少, None = 不像。"""
    gaps = []
    for s, tone in _sounds(a):
        for t, tune in _sounds(b):
            if _blur(s) == _blur(t):
                gaps.append((_SAME if s == t else _BLUR) if tone == tune else (_TONE if s == t else _BLUR_TONE))
            elif s[:-2] == t[:-2] and {s[-2:], t[-2:]} == {"ao", "ou"}:
                gaps.append(_AO_OU)
    return min(gaps, default=None)


def _sound_gap(said: str, name: str, mine: bool) -> float | None:
    """听到的字和名字差多少, None = 差太多, 不会是听错。"""
    gaps = [_gap(a, b) for a, b in zip(said, name)]
    if None in gaps:
        return None
    size, total = len(name), sum(gaps)
    if size == 2 or (size == 3 and not mine):
        return total if total <= (_TONE if size == 2 and mine else _SAME) else None
    if gaps[-1] not in (_SAME, _BLUR):          # 末字声调不同的多半是另一样东西: 文件架/文件夹, 干燥机/干燥剂
        return None
    half = gaps.count(_AO_OU)
    if half > (size > 3) or half + sum(g > 0 for g in gaps) > (size + 1) // 2:
        return None
    return total if sum(g >= _BLUR for g in gaps) <= (2 if size > 4 else 1) else None


# ---- 成词 ----------------------------------------------------------------------

# 虚词和说得最多的几个动词, 从不当成听错: "我要想一下"不是"我药箱一下"。
_LITTLE = set("我你您他她它们的地得了着过是在有没不也都就才又再还和跟与或但而且把被给让向从到往对为以于之其所这那哪谁"
              "么什怎几多少很太更最真会能可要想应该去来吗呢吧啊呀哦嗯啦嘛哈哎诶喂快刚已仍仅曾越各均及帮将放拿找用吃喝")
# 能单独当动词、形容词、副词用的字。名字的头尾听成这些字时, 很可能本来就是动词: 灯管/"把灯关了", 鞋柜/"鞋贵吗"。
_FREE = set(
    "爱按熬拔扒掰摆搬办拌扮绑包抱饱报爆背备比变编拨播补剥擦裁采踩藏操测插查拆掺缠尝唱抄吵炒扯撤沉称撑成盛乘迟冲充抽臭出除穿传喘串吹捶戳凑"
    "粗催脆存搓错搭打戴带待逮担淡挡当倒蹬等滴递点垫叼吊掉钓跌叠盯顶钉订定丢冻动逗堵炖断堆兑蹲躲剁饿发罚翻费分封缝扶服付改盖干赶擀感高搞搁"
    "割隔够勾鼓刮挂怪关惯灌逛贵滚裹喊焊好合黑烘哄厚糊划画滑化坏换慌挥回毁混活急挤寄记系加夹嫁煎剪捡减拣见建讲降交浇嚼搅叫教接揭结解借紧进"
    "近浸净揪旧救举锯开砍看扛考烤靠磕咳啃抠扣哭苦捆困拉辣懒烂捞老累冷离理立练凉晾亮量淋拎领流留搂漏露乱轮落抹埋买卖满忙冒眯灭磨摸闹嫩黏粘"
    "念捏拧弄暖挪爬怕拍排派抛跑泡刨赔配喷捧碰披劈骗飘漂拼泼破扑铺沏起砌掐牵签欠抢敲翘切亲轻清请求取全缺染绕惹热认扔揉软撒洒塞散扫杀傻筛晒"
    "删伤上烧深伸升生剩湿拾试收守受瘦熟输梳数刷摔甩拴睡顺说撕死送搜算碎缩锁踏抬摊弹谈淌躺烫掏逃淘讨套疼剔提替剃添填甜舔挑调跳贴听停挺通捅"
    "偷投涂吐推退褪吞拖脱挖歪弯完玩忘围闻稳问捂误吸洗细瞎下吓鲜闲嫌咸香响像削小笑歇斜写卸新醒修绣旋选学熏压轧腌淹验养痒仰咬舀摇移印硬游晕"
    "匀熨砸栽攒脏凿早造炸扎摘沾站占蘸涨长胀招照罩折遮镇蒸整正挣争织支直指治制种肿重煮住抓转赚装撞追准捉坐做作先只别常另共特既必互光单差白"
    "走低红黄绿宽窄短松圆远晚平护省显掀陷爽极集偏尽禁谢静惊竖购浅聚焦半稀连赛透保薄严咽迷猜登呆归跪假弃骑齐捣防仿使适失尖闯踢录闪置闭裂塌"
    "锈载拽垒摞铲焖煲涮焐矮胖敢")


@lru_cache(maxsize=1)
def _words() -> dict[str, str]:
    """首字 → 能跟它成词的字。"""
    lines = Path(__file__).with_name("words.txt").read_text(encoding="utf-8").splitlines()
    return {line[0]: line[1:] for line in lines if line[0] != "#"}


# ---- 位置 ----------------------------------------------------------------------

_PUNCT = "，。？！、；：,.?!;: 　…—～~“”\"'（）()"
_P = f"[{re.escape(_PUNCT)}]"
_COUNT = "[0-9一二两三四五六七八九十几半多某每这那哪][个把包盒瓶支枝片颗粒袋卷张件双条台箱块根本只套桶罐节副对捆串提份管瓣架部辆床顶盏面朵滴]"
_BEFORE = re.compile(
    rf"(?:^|{_P}|[和跟与及或]|还有|以及"
    r"|[找拿取借用吃喝买存添补删扔丢带装搬挪换开有没剩归录](?:了|过|到|走|掉|完|光|出|回|上|来|下|一下|点|点儿)?"
    r"|看看|[看查数]一?下|[放塞搁](?:了|过|回|进|到|在|入|倒)"
    r"|[把将的新旧大小红黑白蓝绿黄]|新增|增加|添加|登记|录入|删除|没有"
    rf"|{_COUNT})$")
_AFTER = re.compile(
    rf"$|{_P}|在|[放存摆收搁塞装丢落](?:在|到|哪|回|进|入|了|好|着)|还[有剩在没]|没[有了]|有[没吗几多]|不见|找[不出到]"
    r"|用[完光了掉]|吃完|喝完|快[用没过]|坏了|过期|到|拿[走给来]|借|给我|呢|吗|吧|了|[和跟与及或]|以及"
    r"|[里上下旁边中内外]|几|多少|剩|是不是|删|的")
_BEFORE_PLACE = re.compile("[在到从去回进]$")
_STORED = re.compile("[放塞搁存收摆装挂藏搬挪](?:回|到|进|在|入)$")
# 前面说到这儿, 接下来只能是样东西; 后面这么说, 前面只能是样东西。
_THING_NEXT = re.compile(rf"(?:[把将新旧]|[找拿取借买存添补删扔丢带装搬挪换](?:了|过|到|走|掉|完|出|回|来|一?下)|{_COUNT})$")
_THING_DONE = re.compile("在(?:哪|什么|不在|没在)|放[在到哪回进]|还[有剩在]|没有?了|有没有|有多少|不见|找不|用[完光]|快用完|过期|坏了"
                         "|[和跟与及]|以及|里[有还]")
_ENDS_WITH_COUNT = re.compile(f"{_COUNT}$")
_NO_VERB = re.compile("$|[了在到吗吧呢。？！]|[上下](?![的面])")     # "把…"后面没有动词: 动词就是听到的末字, "把花浇了"
_PUT = "放存摆收搁塞装挂藏"      # 后面跟着一个认对的名字才算: "润唇高|放工具箱"


# ---- 名字 ----------------------------------------------------------------------

class _Names:
    """一套名字, 能按读音查。"""

    def __init__(self, things: Iterable[str], places: Iterable[str], common: Iterable[str] = ()):
        # 带"我"的位置名 (我家) 不纠正: "我加"到处都是。
        self.places = {n for n in places if len(n) > 1 and "我" not in n}
        self.mine = self.places | {n for n in things if len(n) > 1}
        self.all = sorted(self.mine.union(common), key=len, reverse=True)
        self.by_sound: dict[str, list[tuple[str, int]]] = defaultdict(list)
        for name in self.all:
            for k in range(1 if len(name) < 4 else 2):      # 长名字头一个字听错了, 从第二个字也能找到
                for s in {_blur(s) for s, _ in _sounds(name[k])}:
                    self.by_sound[s].append((name, k))


class _Line:
    """一句话, 和里面本来就认对的名字。"""

    def __init__(self, text: str, names: _Names):
        self.text, self.names = text, names
        self.owner = [0] * len(text)        # 每个字属于第几个认对的名字, 0 = 都不属于
        self.shape = list(text)             # 认对的名字换成字母, 位置是 P, 东西是 N: "PP里又什么"
        upper, count = text.upper(), 0
        for name in names.all:
            at = upper.find(name.upper())
            while at >= 0:
                if not any(self.owner[at:at + len(name)]):
                    count += 1
                    self.owner[at:at + len(name)] = [count] * len(name)
                    self.shape[at:at + len(name)] = ("P" if name in names.places else "N") * len(name)
                at = upper.find(name.upper(), at + 1)

    def alike(self) -> Iterator[tuple[str, list[int]]]:
        """头一两个字读音对得上的名字, 和它对应的那几个字的下标 (跳过标点)。"""
        spots = [i for i, c in enumerate(self.text) if c not in _PUNCT]
        seen = set()
        for n, i in enumerate(spots):
            for s in {_blur(s) for s, _ in _sounds(self.text[i])}:
                for name, k in self.names.by_sound.get(s, ()):
                    first = n - k
                    if 0 <= first <= len(spots) - len(name) and (first, name) not in seen:
                        seen.add((first, name))
                        yield name, spots[first:first + len(name)]

    def gap(self, name: str, at: list[int]) -> float | None:
        """这几个字该改成 name 时, 返回读音差多少; None = 不该改。"""
        text, owner, size = self.text, self.owner, len(name)
        start, end = at[0], at[-1] + 1
        said = "".join(text[i] for i in at)
        gap = _sound_gap(said, name, name in self.names.mine)
        if gap is None:
            return None
        wrong = [i for i, a, b in zip(at, said, name) if _plain(a) != _plain(b)]
        # 本来就认对的名字: 不改它的字, 也不从中间切开。
        if any(owner[i] for i in wrong) or all(owner[i] for i in at) or self._cuts(start) or self._cuts(end):
            return None
        if not (self._joins(at, wrong) if end - start > size else wrong):
            return None

        one_slip = size > 4 and len(wrong) == 1
        if any(text[i] in _LITTLE for i in wrong) and not one_slip:
            return None
        if any(text[i] in _NUMBER for i in wrong) and not (one_slip and gap == _SAME):
            return None

        is_place = name in self.names.places
        placed = self._placed(start, end, is_place)
        if size < 4 and not placed or size == 2 and self._crosses(start, end):
            return None
        done = _THING_DONE.match(text, end) or self._named(end + 1) and text[end] in _PUT
        listed = self._named(start - 1) and self._named(end)
        within = any(self._word(k) for i in wrong for k in (i - 1, i) if start <= k < end - 1)
        if text[end - 1] in _FREE and (end - 1 in wrong or within) and not done and not listed:
            return None
        if (text[start] in _FREE and (start in wrong or size == 2)
                and not done and not listed and not _THING_NEXT.search(text[:start])):
            return None
        # 跟外面的字成词, 就没听错: "数据|现在"。
        if (end - 1 in wrong and self._word(end - 1) and not (done and self._word(end))
                or start in wrong and self._word(start - 1) and text[start - 1] != "把"):
            return None
        # 名字里头碰巧成词, 要么读音一字不差 (部落芬), 要么在"放回…"后面 (洗书柜), 才算听错。
        if within and not (size > 2 and placed and (gap == _SAME or is_place and _STORED.search(text[:start]))):
            return None
        return gap

    def _named(self, i: int) -> bool:
        return 0 <= i < len(self.text) and self.owner[i] != 0

    def _word(self, i: int) -> bool:
        """第 i 个字和下一个字成不成词。"""
        return 0 <= i < len(self.text) - 1 and self.text[i + 1] in _words().get(self.text[i], "")

    def _cuts(self, i: int) -> bool:
        """在第 i 个字前面断开, 会不会切开一个认对的名字。"""
        return 0 < i < len(self.text) and self.owner[i] != 0 and self.owner[i] == self.owner[i - 1]

    def _joins(self, at: list[int], wrong: list[int]) -> bool:
        """名字中间被断开了一处: "吕雷, 他定片"。两边各说各的就不算。"""
        size = len(at)
        if at[-1] - at[0] != size or size < 3 or size == 3 and wrong:
            return False
        k = next(k for k in range(1, size) if at[k] != at[k - 1] + 1)
        said_enough = k > 1 and self._word(at[k - 2]) and not _ENDS_WITH_COUNT.search(self.text[:at[0]])
        return not said_enough and not self._word(at[k])

    def _placed(self, start: int, end: int, is_place: bool) -> bool:
        """前后是不是该放名字的地方。挨着另一个认对的名字也算。"""
        text = self.text
        if text[:start].endswith(("把", "将")) and _NO_VERB.match(text, end):
            return False
        before = (self._named(start - 1) or _BEFORE.search(text[:start])
                  or is_place and _BEFORE_PLACE.search(text[:start]))
        after = self._named(end) or _AFTER.match(text, end) or self._named(end + 1) and text[end] in _PUT + "到道倒"
        return bool(before and after)

    def _crosses(self, start: int, end: int) -> bool:
        """两头的字是不是跟外面的字才成词。外面是"把", 或者已经和更外面的成词了就不算: "把|手淘", "一下|卷池"。"""
        return (self._word(start - 1) and self.text[start - 1] != "把" and not self._word(start - 2)
                or self._word(end - 1) and not self._word(end))


def _plain(c: str) -> str:
    return _DIGIT.get(c, c).upper()


def _correct(text: str, names: _Names) -> str:
    line = _Line(text, names)
    found = sorted((-len(name), gap, name not in names.mine, at[0], at[-1] + 1, name)
                   for name, at in line.alike() if (gap := line.gap(name, at)) is not None)
    done: set[int] = set()
    fixes = []
    for (*_, start, end), same in groupby(found, key=lambda f: f[:5]):
        if done.isdisjoint(range(start, end)):
            done.update(range(start, end))
            fixes.append((start, end, [f[-1] for f in same]))
    for start, end, choices in sorted(fixes, reverse=True):
        if len(choices) == 1:       # 两个名字一样像, 说不准是哪个
            text = text[:start] + choices[0] + text[end:]
    return text


# ---- 小字 ----------------------------------------------------------------------

# 都是一个字换一个字, 而且原样说不通的才换。N 是认对的东西, P 是认对的位置。
_SMALL = [(re.compile(pattern), right) for pattern, right in (
    (r"(?<=[P里上下面中家])又(?=什么|哪些|啥|多少)", "有"),
    (r"^又(?=没有[^了]*$)", "有"),
    (r"再(?=P)|(?<=在不)再", "在"),
    (r"(?<=[NP])[道盗](?=P)|(?<=放)[道盗倒](?=P)", "到"),
    (r"^大(?=[NP]+[放拿搬挪收塞移扔丢])", "把"),
    (r"^[其接](?=买了)|^[金心今](?=增)", "新"),
    (r"卖(?=了.*放P)", "买"),
    (rf"(?<=[拿喝吃用买])的(?=[0-9一两二三四五六七八九十几半]+[^在哪吗]*$)|(?<=放哪)的(?=$|{_P})", "了"),
    (rf"(?<=[NP]在)[拿那纳娜呢](?=$|{_P}+$)", "哪"),
)]


def _small_words(text: str, names: _Names) -> str:
    shape = "".join(_Line(text, names).shape)
    if "N" not in shape and "P" not in shape:
        return text
    for pattern, right in _SMALL:
        for m in pattern.finditer(shape):
            text = text[:m.start()] + right + text[m.end():]
    return text


# ---- 入口 ----------------------------------------------------------------------

_cached: tuple[list, _Names] | None = None


def _names(db: Session) -> _Names:
    """库里的名字变了才重建 (十几毫秒); 没变只有一次查询。"""
    global _cached
    things = db.query(models.Item.name, models.Item.aliases).all()
    places = db.query(models.Location.name).all()
    if _cached is None or _cached[0] != [things, places]:
        _cached = [things, places], _Names(
            [n.strip() for name, aliases in things for n in (name, *re.split("[,/，、;；]", aliases or ""))],
            [name.strip() for name, in places], knowledge.vocabulary())
    return _cached[1]


def fix(text: str, db: Session) -> str:
    """把听错的名字改对, 没把握就原样返回。"""
    if pinyin is None or not text.strip():
        return text
    names = _names(db)
    return _small_words(_correct(text, names), names)
