"""说处境 → 推荐物品的行为测试 —— 不联网, 模型的回答是写死的。

模型挑得准不准由评测台管 (eval/, need-* 用例); 这里管的是程序这一侧:
分流分得对不对、模型说错了会不会原样端给用户、第一条路走不通时有没有第二条。
"""
from __future__ import annotations

import unittest
from unittest.mock import patch

from _fixtures import make_session
from _household import seed_household

from app.config import AppConfig
from app.llm import intent as I
from app.llm import needs
from app.llm.client import LLMError
from app.services.botfmt import format_result


def pick(want, it=None, name=None, purpose=""):
    """模型写的一条推荐。it 省略表示它说家里没有。"""
    return {"want": want, "item_id": it.id if it else 0,
            "item_name": name if name is not None else (it.name if it else ""),
            "purpose": purpose}


class FakeLLM:
    """按工具名回放写死的回答, 并记下被问了几次。"""

    def __init__(self, **answers):
        self.answers = answers
        self.asked: list[str] = []

    def __call__(self, _cfg):
        return self

    async def chat(self, _messages, tools, force_tool, max_tokens=None):
        self.asked.append(force_tool)
        answer = self.answers[force_tool]
        if isinstance(answer, Exception):
            raise answer
        calls = answer if isinstance(answer, list) else [answer]
        return {"content": "", "tool_calls": [{"arguments": dict(a)} for a in calls]}

    async def chat_json(self, _messages, schema_hint=None, max_tokens=None):
        self.asked.append("json")
        return self.answers["json"]


class HouseholdTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = make_session()
        self.locs, self.items = seed_household(self.db)
        self.cfg = AppConfig()
        self.cfg.llm.supports_tools = True

    def tearDown(self):
        self.db.close()

    def llm(self, **answers):
        fake = FakeLLM(**answers)
        for target in (needs, I):
            p = patch.object(target, "LLMClient", fake)
            p.start()
            self.addCleanup(p.stop)
        return fake


class RouteTest(HouseholdTest):
    def way(self, text):
        return needs.route(text, list(self.items.values()), list(self.locs.values()))

    def check(self, expected, sentences):
        for text in sentences:
            with self.subTest(text):
                self.assertEqual(self.way(text)[0], expected)

    def test_situations_go_to_the_recommender(self):
        self.check("need", [
            "我摔倒了", "我要骑车了", "下雨了", "孩子发烧了", "头疼", "停电了",
            "水龙头漏水", "明天去露营", "有什么工具", "想挂一幅画",
            "放学路上淋雨了", "明天搬家", "我吃了坏东西肚子疼",
        ])

    def test_verbs_that_only_set_the_scene(self):
        """有"送、把、拿、放", 但说的是要去干什么、出了什么事。"""
        self.check("need", [
            "周末要送孩子去夏令营", "要去露营, 得把东西备好", "拿剪刀的时候划破手了", "把油洒地上了",
            "放风筝要带什么", "胳膊上起了好几个包", "手电筒没电了", "厨房都囤了些什么吃的",
        ])

    def test_bookkeeping_stays_a_command(self):
        self.check("command", [
            "拿了卷尺", "把护照放回书房", "布洛芬用完了", "买了两盒创可贴", "新增一个台灯",
            "删掉摔炮", "剪刀在哪", "药在哪", "还有几个电池", "创可贴", "有没有雨伞",
            "冲了一袋板蓝根", "手电筒换了两节电池", "抽纸没多少了", "雨伞是不是落书房了",
            "把药箱里的东西都扔了", "雨伞呢", "手电筒借我用用",
        ])

    def test_medicine_names_are_not_complaints(self):
        """"止痛药用完了"是记账。名字里带病症的药不能触发"他不舒服"。"""
        self.check("command", ["止痛药用完了", "退热贴吃完了", "把感冒灵颗粒拿走", "头疼的药在哪",
                               "买了治咳嗽的药", "把割草机放阳台"])

    def test_asking_what_is_in_a_place(self):
        way, places = self.way("药箱里有什么")
        self.assertEqual((way, [p.name for p in places]), ("contents", ["药箱"]))
        self.assertEqual(self.way("家里有什么东西"), ("contents", []))
        self.check("contents", ["看下药箱", "盘点一下厨房", "药箱里有啥药", "衣柜最上头那格都搁的什么, 够不着看"])

    def test_asking_for_a_use_is_not_asking_for_a_list(self):
        self.assertEqual(self.way("工具箱里有什么能拧螺丝的")[0], "need")


class ContentsTest(HouseholdTest):
    async def test_lists_everything_inside_without_asking_the_model(self):
        fake = self.llm()
        parsed = (await I.parse_intent("药箱里有什么", self.db, self.cfg))["parsed"]
        names = {it.name for it in self.items.values() if it.id in parsed["candidates"]}
        self.assertIn("创可贴", names)
        self.assertNotIn("碘伏", names, "用完的不算")
        self.assertNotIn("骑行头盔", names)
        self.assertEqual(fake.asked, [])

    async def test_a_room_includes_what_is_in_its_furniture(self):
        self.llm()
        parsed = (await I.parse_intent("客厅有什么", self.db, self.cfg))["parsed"]
        self.assertIn(self.items["创可贴"].id, parsed["candidates"])

    async def test_two_places_at_once(self):
        self.llm()
        parsed = (await I.parse_intent("药箱和鞋柜里有什么", self.db, self.cfg))["parsed"]
        self.assertRegex(parsed["speech"], "^(药箱和鞋柜|鞋柜和药箱)有")


class VerifyPicksTest(HouseholdTest):
    def verify(self, *picks):
        return needs._verify_picks([{"need": "处理伤口", "items": list(picks)}],
                                   list(self.items.values()))

    def test_name_wins_over_a_wrong_id(self):
        """编号抄串行了: 话术里说的是名称, 就按名称来。"""
        picks, _, _ = self.verify(pick("创可贴", self.items["拖把"], name="创可贴"))
        self.assertEqual(list(picks), [self.items["创可贴"].id])

    def test_invented_items_are_dropped_and_reported(self):
        picks, missing, made_up = self.verify(pick("绷带", self.items["拖把"], name="弹性绷带"))
        self.assertEqual(picks, {})
        self.assertEqual([m["name"] for m in missing], ["绷带"])
        self.assertEqual(made_up, ["弹性绷带"])

    def test_used_up_items_count_as_missing(self):
        picks, missing, _ = self.verify(pick("碘伏", self.items["碘伏"]))
        self.assertEqual(picks, {})
        self.assertEqual(missing, [{"need": "处理伤口", "name": "碘伏"}])

    def test_overlooked_items_are_found_by_name(self):
        """模型说家里没有, 其实有一件叫这个名字, 或者唯一一件以它结尾。"""
        picks, missing, _ = self.verify(pick("布洛芬"), pick("雨衣"))
        self.assertEqual(set(picks), {self.items["布洛芬"].id, self.items["一次性雨衣"].id})
        self.assertEqual(missing, [])

    def test_ambiguous_endings_are_not_guessed(self):
        """"手套"有骑行的、毛线的、烤箱的, 猜哪个都可能错。"""
        picks, missing, _ = self.verify(pick("手套"))
        self.assertEqual(picks, {})
        self.assertEqual([m["name"] for m in missing], ["手套"])

    def test_found_once_is_enough(self):
        _, missing, _ = self.verify(pick("消毒", self.items["酒精棉片"]), pick("消毒"))
        self.assertEqual(missing, [])

    def test_malformed_entries_are_skipped(self):
        picks, _, _ = self.verify("创可贴", {"item_id": None}, pick("创可贴", self.items["创可贴"]))
        self.assertEqual(list(picks), [self.items["创可贴"].id])


class RecommendTest(HouseholdTest):
    async def ask(self, text, **answer):
        self.llm(recommend_items={"kind": "need", "needs": [], "speech": "", **answer})
        return await needs.recommend(text, list(self.items.values()), self.cfg)

    async def test_speech_ends_with_where_things_are(self):
        r = await self.ask("我摔倒了", speech="先贴创可贴", needs=[
            {"need": "处理伤口", "items": [pick("创可贴", self.items["创可贴"])]}])
        self.assertEqual(r["speech"], "先贴创可贴。在客厅药箱。")

    async def test_what_is_said_is_also_listed(self):
        """嘴上说了"用冰袋敷", 清单里却没有冰袋 —— 补上。"""
        r = await self.ask("我摔倒了", speech="贴创可贴, 肿了用冰袋敷", needs=[
            {"need": "处理伤口", "items": [pick("创可贴", self.items["创可贴"])]}])
        self.assertIn(self.items["冰袋"].id, r["candidates"])

    async def test_what_it_warns_against_is_not_listed(self):
        r = await self.ask("我摔倒了", speech="先贴创可贴, 布洛芬别急着吃", needs=[
            {"need": "处理伤口", "items": [pick("创可贴", self.items["创可贴"])]}])
        self.assertEqual(r["candidates"], [self.items["创可贴"].id])

    async def test_an_empty_tool_call_is_asked_again_as_json(self):
        """工具是调了, 参数是空的: 那不是答案, 不能当成"家里没有合适的"。"""
        fake = self.llm(recommend_items={}, json={"kind": "need", "speech": "", "needs": [
            {"need": "处理伤口", "items": [pick("创可贴", self.items["创可贴"])]}]})
        r = await needs.recommend("我摔倒了", list(self.items.values()), self.cfg)
        self.assertEqual(r["candidates"], [self.items["创可贴"].id])
        self.assertEqual(fake.asked, ["recommend_items", "json"])

    async def test_speech_naming_invented_items_is_replaced(self):
        r = await self.ask("我摔倒了", speech="用弹性绷带包好", needs=[{"need": "处理伤口", "items": [
            pick("绷带", self.items["拖把"], name="弹性绷带"), pick("创可贴", self.items["创可贴"])]}])
        self.assertNotIn("绷带", r["speech"])
        self.assertIn("创可贴", r["speech"])

    async def test_one_tool_call_per_need(self):
        """有的模型一类需要调一次工具, 只收第一次就会丢掉后面几类。"""
        calls = [{"kind": "need", "speech": "", "needs": [{"need": n, "items": [pick(n, self.items[n])]}]}
                 for n in ("创可贴", "布洛芬")]
        self.llm(recommend_items=calls)
        r = await needs.recommend("我摔倒了", list(self.items.values()), self.cfg)
        self.assertEqual([x["need"] for x in r["recommendations"]], ["创可贴", "布洛芬"])

    async def test_a_single_object_instead_of_a_list(self):
        """只有一类、只有一件时, qwen3:8b 有四分之一的回答不套数组。"""
        bandage = pick("创可贴", self.items["创可贴"])
        for need in ({"need": "处理伤口", "items": [bandage]}, {"need": "处理伤口", "items": bandage}):
            r = await self.ask("手划破了", needs=need)
            self.assertEqual(r["candidates"], [self.items["创可贴"].id])

    async def test_nothing_suitable_still_says_what_to_prepare(self):
        r = await self.ask("我想钓鱼", needs=[{"need": "钓鱼", "items": [pick("鱼竿")]}])
        self.assertEqual(r["intent"], "assist")
        self.assertEqual(r["missing"], [{"need": "钓鱼", "name": "鱼竿"}])
        self.assertTrue(r["speech"])


class ParseIntentTest(HouseholdTest):
    def tool(self, intent, **extra):
        return {"intent": intent, "confidence": 0.9, "speech": "", "operations": [], **extra}

    def advice(self, *names, kind="need"):
        return {"kind": kind, "speech": "", "needs": [
            {"need": "用", "items": [pick(n, self.items[n]) for n in names]}]}

    async def parse(self, text, **answers):
        """这里测的是模型那条路。本地能直接答的 (test_quick.py) 用 force_ai 绕开。"""
        fake = self.llm(**answers)
        return (await I.parse_intent(text, self.db, self.cfg, force_ai=True))["parsed"], fake

    async def test_a_situation_asks_only_the_recommender(self):
        parsed, fake = await self.parse("我摔倒了", recommend_items=self.advice("创可贴"))
        self.assertEqual(parsed["intent"], "assist")
        self.assertEqual(fake.asked, ["recommend_items"])

    async def test_a_command_asks_only_the_parser(self):
        parsed, fake = await self.parse("拿了卷尺", submit_intent=self.tool(
            "take_out", item_id=self.items["卷尺"].id, item_name="卷尺"))
        self.assertEqual(parsed["intent"], "take_out")
        self.assertEqual(fake.asked, ["submit_intent"])

    async def test_a_misrouted_command_goes_back_to_the_parser(self):
        """分流的词表漏了的命令, 推荐那边的模型会认出来。"""
        parsed, fake = await self.parse(
            "喷了云南白药", recommend_items=self.advice(kind="command"),
            submit_intent=self.tool("take_out", item_id=self.items["云南白药喷雾"].id, item_name="云南白药喷雾"))
        self.assertEqual(parsed["intent"], "take_out")
        self.assertEqual(fake.asked, ["recommend_items", "submit_intent"])

    async def test_chat_is_answered_with_what_the_recommender_said(self):
        parsed, fake = await self.parse(
            "你好", recommend_items={"kind": "chat", "needs": [], "speech": "你好, 要找什么?"},
            submit_intent=self.tool("unknown"))
        self.assertEqual(parsed["speech"], "你好, 要找什么?")
        self.assertEqual(fake.asked, ["recommend_items", "submit_intent"])

    async def test_an_empty_parser_call_is_asked_again_as_json(self):
        parsed, fake = await self.parse("拿了卷尺", submit_intent={}, json=self.tool(
            "take_out", item_id=self.items["卷尺"].id, item_name="卷尺"))
        self.assertEqual(parsed["intent"], "take_out")
        self.assertEqual(fake.asked, ["submit_intent", "json"])

    async def test_looking_for_a_kind_of_thing_falls_back_to_recommending(self):
        """"药在哪": 库里没有一件叫"药", 通用解析只会落空或乱指。"""
        parsed, fake = await self.parse(
            "药在哪", submit_intent=self.tool("find", item_id=self.items["保鲜膜"].id, item_name="药"),
            recommend_items=self.advice("布洛芬", "感冒灵颗粒"))
        self.assertEqual(parsed["candidates"], [self.items["布洛芬"].id, self.items["感冒灵颗粒"].id])
        self.assertEqual(fake.asked, ["submit_intent", "recommend_items"])

    async def test_taking_something_unknown_is_never_turned_into_advice(self):
        """"我拿了吹风筒"是在记账: 宁可说没找到, 也不能改口推荐。"""
        parsed, fake = await self.parse("我拿了吸管", submit_intent=self.tool("take_out", item_name="吸管"))
        self.assertEqual(parsed["intent"], "take_out")
        self.assertEqual(fake.asked, ["submit_intent"])

    async def test_a_failing_recommender_does_not_lose_the_first_answer(self):
        parsed, _ = await self.parse("药在哪", submit_intent=self.tool("find", item_name="药"),
                                     recommend_items=LLMError("超时"))
        self.assertEqual(parsed["intent"], "find")

    async def test_result_carries_needs_and_missing(self):
        parsed, _ = await self.parse("我摔倒了", recommend_items={
            "kind": "need", "speech": "先贴创可贴", "needs": [{"need": "处理伤口", "items": [
                pick("创可贴", self.items["创可贴"], purpose="盖住伤口"), pick("碘伏")]}]})
        r = I.execute_intent(self.db, "我摔倒了", parsed, self.cfg)
        self.assertEqual(r["recommendations"], [
            {"item_id": self.items["创可贴"].id, "need": "处理伤口", "purpose": "盖住伤口"}])
        self.assertEqual(r["missing"], [{"need": "处理伤口", "name": "碘伏"}])
        self.assertFalse(r["executed"])
        text = format_result(r)
        self.assertIn("创可贴 — 盖住伤口", text)
        self.assertIn("没找到: 碘伏", text)


if __name__ == "__main__":
    unittest.main()
