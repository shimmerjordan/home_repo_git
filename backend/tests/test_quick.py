"""本地听懂的那些话 (llm/quick.py、llm/situations.py): 整份标注集, 加上模型连不上时怎么办。"""
import asyncio
import unittest
from unittest import mock

from _fixtures import make_session
from _household import seed_household

from app import models
from app.config import AppConfig
from app.llm import intent as I, situations
from app.llm.client import LLMClient, LLMError
from app.llm.lexicon import Lexicon
from eval import run_local
from eval.local_cases import CASES


class SituationSafetyTest(unittest.TestCase):
    """说处境时绝不能给的东西。家里什么药都有, 也不能因为字面沾边就推荐。"""

    @classmethod
    def setUpClass(cls):
        cls.db = make_session()
        seed_household(cls.db)
        cls.db.add_all([models.Item(name=n, category="药品", quantity=1) for n in ("健胃消食片", "胃药", "漱口水", "止痛药")])
        cls.db.commit()
        cls.lex = Lexicon(cls.db.query(models.Item).all(), cls.db.query(models.Location).all())
        cls.medicine = {it.id for it in cls.lex.items if it.category == "药品"}

    @classmethod
    def tearDownClass(cls):
        cls.db.close()

    def _names(self, text):
        found = situations.advise(text, self.lex)
        return found, {it.name for it in self.lex.items if found and it.id in {r["item_id"] for r in found["recommendations"]}}

    def test_no_human_medicine_for_pets(self):
        for text in ("猫吐了", "狗发烧了怎么办", "我家猫拉肚子了", "狗狗没精神", "猫咪咳嗽", "狗一直抽搐"):
            found, _ = self._names(text)
            self.assertIn("对猫狗有毒", found["speech"], text)
            self.assertNotIn("120", found["speech"], text)
            self.assertFalse({r["item_id"] for r in found["recommendations"]} & self.medicine, text)

    def test_hurt_by_a_pet_is_about_the_person(self):
        for text in ("狗咬了我一口", "被猫抓伤了", "被狗扑倒受伤了"):
            self.assertIn("酒精棉片", self._names(text)[1], text)

    def test_painkillers_do_not_go_with_bleeding_gums(self):
        self.assertEqual(self._names("牙龈出血")[1], {"漱口水"})
        self.assertIn("布洛芬", self._names("牙疼")[1])

    def test_going_out_only_counts_when_nothing_else_is_said(self):
        self.assertEqual(self._names("我要出门")[1], {"充电宝", "雨伞"})
        self.assertNotIn("充电宝", self._names("下雨了我要出门")[1])
        self.assertNotIn("雨伞", self._names("出门的时候摔倒了")[1])

    def test_urgent_words_are_never_lost(self):
        """"有股煤气味"整个含在"有股…味"里, 也得先让人开窗。"""
        for text in ("家里有股煤气味", "厨房有煤气味道"):
            self.assertIn("开窗", self._names(text)[0]["speech"], text)


class LabelledSetTest(unittest.TestCase):
    def test_every_sentence(self):
        """接错一句、误接一句都不行; 没接住的交给模型, 但不能突然多起来。"""
        rows = run_local.run(CASES)
        for r in rows:
            self.assertEqual(r["why"], "", r["case"].text)
            if r["case"].want == "模型":
                self.assertFalse(r["caught"], r["case"].text)
        due = [r for r in rows if r["case"].want != "模型"]
        self.assertGreater(sum(r["caught"] for r in due) / len(due), 0.97)


class WhoAnswersTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = make_session()
        seed_household(cls.db)
        cls.cfg = AppConfig()

    def ask(self, text: str, reply=None, **more):
        """reply: 模型的回答, 或者它抛的错; None = 不该去问它。"""
        chat = mock.AsyncMock(side_effect=reply if isinstance(reply, Exception) else None,
                              return_value=reply)
        with mock.patch.object(LLMClient, "chat", chat):
            out = asyncio.run(I.parse_intent(text, self.db, self.cfg, **more))
        result = I.execute_intent(self.db, text, out["parsed"], self.cfg, plan_only=True)
        return result, chat.await_count

    DOWN = LLMError("HTTP 401: bad key", unreachable="密钥不对或者过期了")

    def test_plain_sentences_never_reach_the_model(self):
        for text in ("剪刀在哪", "药箱里有什么", "我拿走了两节电池", "我摔倒了"):
            result, asked = self.ask(text)
            self.assertEqual((asked, result["source"]), (0, "local"), text)

    def test_the_user_can_ask_the_model_anyway(self):
        with self.assertRaises(LLMError):
            self.ask("剪刀在哪", self.DOWN, force_ai=True)

    def test_when_the_model_is_down(self):
        result, asked = self.ask("手套在哪", self.DOWN)          # 家里有三副手套, 该问模型的
        self.assertGreater(asked, 0)
        self.assertEqual({c["item_name"] for c in result["candidates"]}, {"烤箱手套", "毛线手套", "骑行手套"})
        self.assertIn("模型连不上", result["speech"])
        result, _ = self.ask("剪刀上满的", self.DOWN)              # "放哪了"听岔了: 名字还在, 至少说它在哪
        self.assertIn("剪刀在", result["speech"])
        with self.assertRaises(LLMError):
            self.ask("把剪刀和卷尺换个地方搁着", self.DOWN)        # 在吩咐做事: 不拿"在哪"糊弄
        with self.assertRaises(LLMError) as caught:
            self.ask("帮我想想周末怎么收拾比较好", self.DOWN)
        self.assertEqual(caught.exception.why, "连不上: 密钥不对或者过期了")

    def test_changes_still_wait_for_confirmation(self):
        result, _ = self.ask("我拿走了两节电池")
        self.assertEqual((result["stage"], result["executed"]), ("plan", False))


if __name__ == "__main__":
    unittest.main()
