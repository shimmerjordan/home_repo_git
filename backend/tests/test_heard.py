"""听错的名字改回来。宁可不改, 不能改错 —— 后面那张"不该动"的表比前面那张重要。"""
import unittest

from _fixtures import make_session
from _household import seed_household

from app import models
from app.services import heard

FIXED = """
卷池在哪 -> 卷尺在哪
剑刀放哪儿了？ -> 剪刀放哪儿了？
把洗发水放回洗树柜 -> 把洗发水放回洗漱柜
把生料袋放回工具箱 -> 把生料带放回工具箱
登山丈在哪里？ -> 登山杖在哪里？
又买了三包抽值。 -> 又买了三包抽纸。
家里还有吕雷他定片吗 -> 家里还有氯雷他定片吗
家里还有吕雷，他定片吗？ -> 家里还有氯雷他定片吗？
药箱里又什么？ -> 药箱里有什么？
又没有充电宝 -> 有没有充电宝
洗发水放再洗漱柜了。 -> 洗发水放在洗漱柜了。
大充电宝放回书桌。 -> 把充电宝放回书桌。
充电宝在呢？ -> 充电宝在哪？
喝的三包速溶咖啡 -> 喝了三包速溶咖啡
"""

UNTOUCHED = """
剪刀在哪
你怎么又什么都不说
又没有充电宝了
再去药箱看看
这是我给你买的那个充电宝
我买的两个充电宝在哪
你又卖了一个充电宝
大充电宝在哪
我要想一下
我要想想把它放哪
给花浇水
花浇水了没
你先浇水吧
把花浇了
手淘一下看看有没有
把灯关了
把门关上
鞋贵吗
这双鞋贵不贵
数据现在在哪看
我的数据显示不出来
文件夹在哪
这个文件加密了
干燥机坏了
今天要向他问好
你要向左走
他在厨房里洗碗
我去洗书包
洗一下书柜
把桌子擦一擦
电池快没电了
这次见到他了
你见到我妈了吗
见到了
我加了点盐
我加班到十点
今天加了件衣服
帮我把窗户关一下
多少钱一斤
这个多少钱
现在几点了
明天天气怎么样
放一首轻音乐
声音小一点
打开客厅的灯
把空调调到二十六度
提醒我八点吃药
提醒我明天交电费
我刚才说错了
不对，是上面那个
没有啊
不用了谢谢
我想睡觉了
我们什么时候出发
路上小心
这个牌子的东西不错
他说他不来了
你把它放在这里就行
把那个递给我
上次买的那个怎么样了
给我讲个笑话
帮我查一下快递到哪了
晚上吃什么
冰箱里还有菜吗
菜都凉了
水开了
饭好了没有
作业写完了吗
孩子睡着了
外面在下雨
下雨了收衣服
地上有水小心滑
楼下有人找你
门口有个快递
车停在哪了
钥匙给你放桌上了
我出去一趟
等我一会儿
你在哪呢
我在家
我到家了
先这样吧
"""


@unittest.skipIf(heard.pinyin is None, "没装 pypinyin")
class HeardTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.db = make_session()
        seed_household(cls.db)

    def test_wrong_characters_become_the_name(self):
        for line in FIXED.strip().splitlines():
            said, want = line.split(" -> ")
            with self.subTest(said):
                self.assertEqual(heard.fix(said, self.db), want)

    def test_everything_else_is_left_alone(self):
        for said in UNTOUCHED.strip().splitlines():
            with self.subTest(said):
                self.assertEqual(heard.fix(said, self.db), said)

    def test_follows_the_library(self):
        """名字是用户自己起的, 词典里没有: 登记之后马上认得。"""
        self.assertEqual(heard.fix("奥司他维在哪", self.db), "奥司他维在哪")
        item = models.Item(name="奥司他韦", quantity=1)
        self.db.add(item)
        self.db.commit()
        self.assertEqual(heard.fix("奥司他维在哪", self.db), "奥司他韦在哪")
        self.db.delete(item)
        self.db.commit()
        self.assertEqual(heard.fix("奥司他维在哪", self.db), "奥司他维在哪")


if __name__ == "__main__":
    unittest.main()
