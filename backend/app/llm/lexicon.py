"""家里的叫法: 句子里的一个词, 说的是库里哪几件东西、哪个位置。

本地快速通道 (quick.py) 和处境表 (situations.py) 共用。一次请求建一份, 几百件物品十来毫秒。
"""
from __future__ import annotations

import re
from collections import defaultdict
from typing import NamedTuple

from .. import knowledge, models
from ..services.inventory import Places, item_keys, key_at, name_key, synonyms, thing_named


class Noun(NamedTuple):
    """句子里提到的一样东西。"""
    said: str
    items: list[models.Item]
    how: str            # own 名称或别名一致 / syn 是同义词 / broad 说得笼统但只有一件 / vague 有好几种 / absent 家里没有
    thing: knowledge.Thing | None = None


class Lexicon:
    def __init__(self, items: list[models.Item], locations: list[models.Location]):
        self.items, self.locations = items, locations
        self.own: dict[str, list[models.Item]] = defaultdict(list)
        self.broad: dict[str, list[models.Item]] = defaultdict(list)    # "雨衣" → 一次性雨衣, "酱油" → 生抽
        self.uses: dict[str, list[models.Item]] = defaultdict(list)     # "骑行" → 头盔、车灯; 标签和词典里写的用途
        for it in items:
            for key in item_keys(it):
                self.own[key].append(it)
            name = name_key(it.name)
            thing = thing_named(name) or knowledge.lookup(it.name)[0]
            uses = {name_key(u) for u in (*(thing.uses if thing else ()), *re.split(r"[,，、;；\s]+", it.tags or "")) if u}
            for use in uses:
                self.uses[use].append(it)
            for key in {name[i:] for i in range(1, len(name))} | {u for u in uses if thing_named(u)}:
                self.broad[key].append(it)
        self.places = Places(locations)
        self.longest = max(map(len, (*self.own, *self.places.by_name, "词典里的叫法都不超过这么长")))

    def alike(self, word: str) -> tuple[list[models.Item], list[models.Item]]:
        """(就叫这个名字或是同义词的, 说得笼统时也算的)。后者包含前者。"""
        thing = thing_named(word)
        named = {name_key(n) for n in (thing.name, *thing.aliases)} if thing else set()
        if thing and word != name_key(thing.name):      # 两个别名之间不互相顶替
            named = {name_key(thing.name)}
        same = {it.id: it for n in (word, *synonyms(word)) for it in self.own.get(n, [])}
        every = same | {it.id: it for n in named for it in self.own.get(n, [])} | {
            it.id: it for n in {word, *named} if n == word or len(n) > 1 for it in self.broad.get(n, [])}
        return list(same.values()), list(every.values())

    def noun(self, word: str, said: str) -> Noun | None:
        thing = thing_named(word)
        if own := self.own.get(word):
            return Noun(said, own, "own", thing)
        same, every = self.alike(word)
        if not thing and (len(word) < 3 or not every):
            return None
        if not every:
            return Noun(said, [], "absent", thing)
        if len(every) == len(same) and len({name_key(it.name) for it in every}) == 1:
            return Noun(said, every, "syn", thing)
        # "盐"只有一个字, 到处都会撞上 (海盐、盐水), 得真是同一样东西才算。
        one = len(every) == 1 and (len(word) > 1 or thing_named(name_key(every[0].name)) is thing)
        return Noun(said, every, "broad" if one else "vague", thing)

    def names_in(self, key: str) -> list[tuple[int, int]]:
        """句子 (换过写法的) 里哪几段是名字, 两个字以上的。长的优先: "螺丝刀"不拆成"螺丝"。"""
        taken, out = [False] * len(key), []
        for size in range(min(len(key), self.longest), 1, -1):
            for a in range(len(key) - size + 1):
                word = key[a:a + size]
                if (not any(taken[a:a + size]) and key_at(key, word, a)
                        and (word in self.own or thing_named(word) or word in self.places.by_name
                             or (size > 2 and word in self.broad))):
                    taken[a:a + size] = [True] * size
                    out.append((a, a + size))
        return sorted(out)
