"""标注语句集 —— 用来量"AI 到底准不准", 而不是靠感觉。

每条 case:
  id       稳定标识 (失败明细里靠它定位)
  text     用户说的话
  cat      分类, 报告按分类出准确率
  ops      期望的操作列表, **顺序无关**。每条:
             intent  期望意图
             item    期望落到 fixture 里哪个物品 (按名字; 同名多处用 loc 区分)
             loc     可选, 物品所在位置名 (电池在两处都有时用)
             new     期望"新建"而不是匹配已有 (值 = 期望的新物品名)
             skip    期望这条无法执行 (库里没有且不能新建)
             qty     期望数量
             to      可选, put_in/create_item 的目标位置名 —— 校验 op 的
                      location_path (目的地) 是否包含它
             from_loc  可选, "选中的那条记录"原本所在的位置名 (同名多处时用,
                      比如电池在书桌1和洗漱柜各一份)。跟 to 的区别: to 校验
                      要把东西放去哪, from_loc 校验挑中的是哪一条已有记录 ——
                      两者答案可能一样 (原地补货) 也可能不同 (从别处挪过来),
                      分开写才测得出"选错了记录"这类回归
  只读 (find/assist) 的 case 用 ops 里的 intent="find" 表达。

  decisions  可选。有它就在 plan 之后再跑一次 apply (端到端 plan → decisions →
             apply)。每条 {intent, option_key, new_item_name?, location_name?,
             quantity?}, option_key ∈ {"new", "skip", "i:<fixture物品名>"}。
             **写 case 时用物品名而不是 id** —— fixture 每个 case 都重新建库,
             物品 id 不稳定。同名多处 (比如"电池"在书桌1和洗漱柜各一份) 用
             "物品名@位置名" 消歧, run_once 会在跑之前把它翻译成 "i:<真实id>"。
  after      可选。apply 之后对库的断言, 每条 {item, loc?, qty?, exists?}。
             item 同样支持 "物品名@位置名" 写法; qty 断言数量, exists=False
             断言物品已被删除 (比如 delete_item 之后)。
  picks      可选, 给"说处境 → 推荐物品"用: 用户最后看到的物品该有哪些。
             must 每一条都得有 (写成元组 = 其中一样就行), ok 是给了也算合理的;
             两边都没列的一律算"多" —— 多给无关的和漏给一样是错。
             must 和 ok 都空着 = 一件都不该给。
  fixture    可选, 用哪份夹具。缺省是 _fixtures.py 的 9 件, "household" 是
             _household.py 的 108 件。
  unrecorded 可选, 真值 = 还没录音。--replay 时缺录音不算失败, 但会在报告里列出来;
             录好以后把它去掉, 不然录音丢了也不会报错。

分类的意义: 用户抱怨的是"多物品操作经常不符合预期", 所以 multi / mixed 两类的
准确率是这次优化的主要 KPI; confusable 类盯的是"存入新物品被错误合并";
need 类盯的是"说我摔倒了却推荐一堆不相干的东西"。
"""


def _need(id, text, must=(), ok=()):
    return dict(id=id, cat="need", text=text, ops=[], fixture="household",
                picks=dict(must=must, ok=ok), unrecorded=True)


_MEDICINE = ("创可贴", "云南白药喷雾", "医用纱布", "酒精棉片", "红霉素软膏", "布洛芬", "体温计",
             "退热贴", "感冒灵颗粒", "蒙脱石散", "氯雷他定片", "维生素C")

CASES = [
    # ---- 单物品基本操作 ----
    dict(id="single-find", cat="single", text="充电宝在哪",
         ops=[dict(intent="find", item="充电宝")]),
    dict(id="single-take", cat="single", text="我拿了螺丝刀",
         ops=[dict(intent="take_out", item="螺丝刀", qty=1)]),
    dict(id="single-consume", cat="single", text="我用完了一瓶洗手液",
         ops=[dict(intent="consume", item="洗手液", qty=1)]),
    dict(id="single-putin", cat="single", text="把卷尺放回书房",
         ops=[dict(intent="put_in", item="卷尺", qty=1, to="书房")]),
    dict(id="single-qty", cat="single", text="拿三个电池",
         ops=[dict(intent="take_out", item="电池", qty=3)]),
    dict(id="single-alias", cat="single", text="移动电源在哪",
         ops=[dict(intent="find", item="充电宝")]),

    # ---- 多物品 (同一种意图) ----
    dict(id="multi-find2", cat="multi", text="螺丝刀和卷尺在哪",
         ops=[dict(intent="find", item="螺丝刀"), dict(intent="find", item="卷尺")]),
    dict(id="multi-take2", cat="multi", text="我拿了螺丝刀和卷尺",
         ops=[dict(intent="take_out", item="螺丝刀", qty=1),
              dict(intent="take_out", item="卷尺", qty=1)]),
    dict(id="multi-putin3", cat="multi", text="把手表、铅笔、橡皮放进书桌1",
         ops=[dict(intent="put_in", new="手表", qty=1, to="书桌1"),
              dict(intent="put_in", new="铅笔", qty=1, to="书桌1"),
              dict(intent="put_in", new="橡皮", qty=1, to="书桌1")]),
    dict(id="multi-qty2", cat="multi", text="用了两个电池和一瓶洗手液",
         ops=[dict(intent="consume", item="电池", qty=2),
              dict(intent="consume", item="洗手液", qty=1)]),
    dict(id="multi-take3", cat="multi", text="拿走螺丝刀、卷尺和充电器",
         ops=[dict(intent="take_out", item="螺丝刀", qty=1),
              dict(intent="take_out", item="卷尺", qty=1),
              dict(intent="take_out", item="充电器", qty=1)]),
    dict(id="multi-putin5", cat="multi", text="把手表、铅笔、橡皮、订书机、计算器放进书桌1",
         ops=[dict(intent="put_in", new="手表", to="书桌1"),
              dict(intent="put_in", new="铅笔", to="书桌1"),
              dict(intent="put_in", new="橡皮", to="书桌1"),
              dict(intent="put_in", new="订书机", to="书桌1"),
              dict(intent="put_in", new="计算器", to="书桌1")]),

    # ---- 混合意图 (最难的一类) ----
    dict(id="mixed-take-put", cat="mixed", text="拿了卷尺, 顺便把螺丝刀放回工具箱",
         ops=[dict(intent="take_out", item="卷尺", qty=1),
              dict(intent="put_in", item="螺丝刀", qty=1, to="工具箱")]),
    dict(id="mixed-4", cat="mixed",
         text="我用完了洗手液, 拿了螺丝刀和卷尺, 顺便把两个充电器放回书桌1",
         ops=[dict(intent="consume", item="洗手液", qty=1),
              dict(intent="take_out", item="螺丝刀", qty=1),
              dict(intent="take_out", item="卷尺", qty=1),
              dict(intent="put_in", item="充电器", qty=2, to="书桌1")]),
    dict(id="mixed-find-take", cat="mixed", text="充电宝在哪? 另外帮我拿一个电池",
         ops=[dict(intent="find", item="充电宝"),
              dict(intent="take_out", item="电池", qty=1)]),
    dict(id="mixed-consume-take", cat="mixed", text="洗手液用完了, 螺丝刀我先借走",
         ops=[dict(intent="consume", item="洗手液", qty=1),
              dict(intent="take_out", item="螺丝刀", qty=1)]),

    # ---- 易混匹配 (存入新物品不能被合并到名字相近的已有物品) ----
    dict(id="conf-shampoo", cat="confusable", text="把洗发水放进洗漱柜",
         ops=[dict(intent="put_in", new="洗发水", qty=1, to="洗漱柜")]),
    dict(id="conf-cable", cat="confusable", text="把充电线放进书桌1",
         ops=[dict(intent="put_in", new="充电线", qty=1, to="书桌1")]),
    dict(id="conf-screw-vs-driver", cat="confusable", text="拿一把螺丝刀",
         ops=[dict(intent="take_out", item="螺丝刀", qty=1)]),
    dict(id="conf-screw", cat="confusable", text="用了五个螺丝",
         ops=[dict(intent="consume", item="螺丝", qty=5)]),
    dict(id="conf-charger-vs-bank", cat="confusable", text="把充电器放回书桌1",
         ops=[dict(intent="put_in", item="充电器", qty=1, to="书桌1")]),

    # ---- 新增 = 全新物品, 不匹配 ----
    dict(id="new-explicit", cat="force_new", text="新增一个香薰到洗漱柜",
         ops=[dict(intent="create_item", new="香薰", qty=1, to="洗漱柜")]),
    dict(id="new-same-name", cat="force_new", text="新增充电宝到书桌1",
         ops=[dict(intent="create_item", new="充电宝", qty=1, to="书桌1")]),
    dict(id="new-add-verb", cat="force_new", text="添加一把美工刀到工具箱",
         ops=[dict(intent="create_item", new="美工刀", qty=1, to="工具箱")]),
    dict(id="new-record", cat="force_new", text="帮我录入一个体温计, 放卫生间",
         ops=[dict(intent="create_item", new="体温计", qty=1, to="卫生间")]),

    # ---- 补货: 是补已有档案, 不是新增 ----
    dict(id="restock-depleted", cat="restock", text="又买了两包抽纸, 放洗漱柜",
         ops=[dict(intent="put_in", item="抽纸", qty=2, to="洗漱柜")]),
    dict(id="restock-existing", cat="restock", text="给电池补货, 再放四个到书桌1",
         ops=[dict(intent="put_in", item="电池", loc="书桌1", from_loc="书桌1",
                   qty=4, to="书桌1")]),

    # ---- 同名多处 ----
    dict(id="ambig-battery", cat="ambiguous", text="电池在哪",
         ops=[dict(intent="find", item="电池", from_loc="书桌1")]),

    # ---- 库里没有且不能新建 ----
    dict(id="absent-take", cat="absent", text="我拿了吹风机",
         ops=[dict(intent="take_out", skip=True, qty=1)]),
    dict(id="absent-consume", cat="absent", text="我把咖啡喝完了",
         ops=[dict(intent="consume", skip=True, qty=1)]),

    # ---- 只读: 查询与需求推荐 ----
    dict(id="read-find", cat="readonly", text="工具箱里有什么",
         ops=[], expect_readonly=True),
    dict(id="read-assist", cat="readonly", text="我想拧个螺丝, 家里有什么能用的",
         ops=[], picks=dict(must=("螺丝刀",), ok=("螺丝",)), unrecorded=True),

    # ---- 确认后落库 (端到端 plan → decisions → apply) ----
    dict(id="apply-takeout", cat="apply", text="拿两个电池",
         ops=[dict(intent="take_out", item="电池", qty=2)],
         decisions=[dict(intent="take_out", option_key="i:电池@书桌1", quantity=2)],
         after=[dict(item="电池", loc="书桌1", qty=6)]),

    # ---- 删除物品档案 ----
    dict(id="del-single", cat="delete", text="把螺丝刀这条记录删掉",
         ops=[dict(intent="delete_item", item="螺丝刀")]),
    dict(id="del-multi", cat="delete", text="把卷尺和螺丝刀的记录都删了",
         ops=[dict(intent="delete_item", item="卷尺"),
              dict(intent="delete_item", item="螺丝刀")]),
    dict(id="del-absent", cat="delete", text="把跑步机的记录删掉",
         ops=[dict(intent="delete_item", skip=True)]),

    # ---- 确认后落库 ----
    dict(id="apply-consume", cat="apply", text="用完了一瓶洗手液",
         ops=[dict(intent="consume", item="洗手液", qty=1)],
         decisions=[dict(intent="consume", option_key="i:洗手液", quantity=1)],
         after=[dict(item="洗手液", qty=0)]),
    dict(id="apply-new", cat="apply", text="新增一个订书机放到书桌1",
         ops=[dict(intent="create_item", new="订书机", qty=1, to="书桌1")],
         decisions=[dict(intent="create_item", option_key="new",
                         new_item_name="订书机", location_name="书桌1", quantity=1)],
         after=[dict(item="订书机", loc="书桌1", qty=1)]),
    dict(id="apply-delete", cat="delete", text="把卷尺这条记录删掉",
         ops=[dict(intent="delete_item", item="卷尺")],
         decisions=[dict(intent="delete_item", option_key="i:卷尺")],
         after=[dict(item="卷尺", exists=False)]),

    # ---- 多物品句里的 force_new 归属 ----
    dict(id="fnmulti-two", cat="forcenew_multi", text="新增手表和铅笔到书桌1",
         ops=[dict(intent="create_item", new="手表", to="书桌1"),
              dict(intent="create_item", new="铅笔", to="书桌1")]),
    dict(id="fnmulti-mixed", cat="forcenew_multi",
         text="新增一个订书机到书桌1, 再把卷尺也放进去",
         ops=[dict(intent="create_item", new="订书机", to="书桌1"),
              dict(intent="put_in", item="卷尺", to="书桌1")]),

    # ---- 量词 ----
    dict(id="qty-dozen", cat="quantifier", text="拿一打电池",
         ops=[dict(intent="take_out", item="电池", qty=12)]),
    dict(id="qty-pair", cat="quantifier", text="用了两双手套",
         ops=[dict(intent="consume", skip=True)]),
    dict(id="qty-half", cat="quantifier", text="用了半瓶洗手液",
         ops=[dict(intent="consume", item="洗手液", qty=1)]),

    # ---- 否定 ----
    dict(id="neg-single", cat="negation", text="拿卷尺, 别拿螺丝刀",
         ops=[dict(intent="take_out", item="卷尺", qty=1)]),
    dict(id="neg-except", cat="negation", text="把书桌1 上的东西都拿走, 除了电池",
         xfail="复杂否定: 要先列出书桌1 上的全部物品再减去电池, 模型目前会退化成一条 skip。"
               "留着这条是为了量出差距, 修好了就把 xfail 去掉。",
         ops=[dict(intent="take_out", item="充电宝", qty=1),
              dict(intent="take_out", item="充电器", qty=1)]),

    # ---- 位置歧义 ----
    dict(id="locambig-exact", cat="locambig", text="把卷尺放进书桌1",
         ops=[dict(intent="put_in", item="卷尺", to="书桌1")]),

    # ---- 说处境 → 推荐物品 ----
    _need("need-fall", "我摔倒了",
          must=(("创可贴", "医用纱布"), "云南白药喷雾"),
          ok=("酒精棉片", "红霉素软膏", "布洛芬", "冰袋")),
    _need("need-ride", "我要骑车了",
          must=("骑行头盔", ("骑行手套", "骑行眼镜"), "U型锁"),
          ok=("打气筒", "自行车尾灯", "补胎工具包", "手电筒", "防晒霜", "保温杯")),
    _need("need-fever", "我发烧了",
          must=("体温计", ("布洛芬", "退热贴")),
          ok=("冰袋", "感冒灵颗粒", "酒精棉片", "保温杯")),
    _need("need-cut", "手被刀划破了",
          must=("创可贴", ("酒精棉片", "红霉素软膏")),
          ok=("医用纱布", "云南白药喷雾", "布洛芬", "冰袋")),
    _need("need-diarrhea", "拉肚子了",
          must=("蒙脱石散",),
          ok=("体温计", "保温杯", "食盐", "白糖", "抽纸", "洗手液", "84消毒液")),
    _need("need-allergy", "孩子过敏起疹子了",
          must=("氯雷他定片",), ok=("冰袋", "体温计", "医用纱布")),
    _need("need-stop-bleeding", "帮我拿点止血的东西",
          must=("创可贴", ("医用纱布", "云南白药喷雾")), ok=("酒精棉片", "红霉素软膏", "冰袋")),
    _need("need-rain", "外面下雨了, 我要出门",
          must=("雨伞", ("一次性雨衣", "雨靴"))),
    _need("need-blackout", "家里停电了",
          must=("手电筒", "应急蜡烛"), ok=("打火机", "充电宝", "五号电池")),
    _need("need-leak", "水龙头漏水了",
          must=("生料带", "活动扳手"),
          ok=("螺丝刀", "玻璃胶", "万能胶", "抹布", "拖把", "手电筒")),
    _need("need-hang", "想在墙上打个孔挂画",
          must=("电钻",), ok=("卷尺", "锤子", "螺丝刀", "签字笔", "吸尘器", "抹布")),
    _need("need-camp", "明天要去露营",
          must=("帐篷", "睡袋"),
          ok=("登山杖", "手电筒", "五号电池", "防雨布", "应急蜡烛", "打火机", "充电宝", "数据线",
              "保温杯", "午餐肉罐头", "挂面", "速溶咖啡", "红茶包", "开瓶器", "瑜伽垫", "垃圾袋",
              "抽纸", "创可贴", "云南白药喷雾", "防晒霜", "羽绒服", "一次性雨衣", "雨伞", "平底锅")),
    _need("need-swim", "周末去游泳",
          must=("泳衣", "泳镜"), ok=("防晒霜", "洗发水", "沐浴露", "吹风机", "保温杯")),
    _need("need-abroad", "下周要出国玩几天",
          must=("护照", "行李箱", "转换插头"),
          ok=("颈枕", "充电宝", "手机充电器", "数据线", "蓝牙耳机", "相机", "防晒霜", "润唇膏",
              "牙膏", "洗发水", "沐浴露", "剃须刀", "雨伞", "一次性雨衣", "泳衣", "泳镜",
              "羽绒服", "围巾", "保温杯", "抽纸", "指甲刀", *_MEDICINE)),
    _need("need-sleepy", "有点困, 想提提神",
          must=(("速溶咖啡", "红茶包"),), ok=("保温杯", "白糖", "蜂蜜")),
    _need("need-lint", "衣服上全是猫毛",
          must=("粘毛器",), ok=("吸尘器", "透明胶带", "洗衣液")),
    _need("need-list-tools", "有哪些工具",
          must=("螺丝刀", "锤子", "卷尺", "电钻", "活动扳手"),
          ok=("手电筒", "剪刀", "生料带", "万能胶", "玻璃胶", "打气筒", "补胎工具包")),
    _need("need-where-medicine", "药在哪",
          must=("布洛芬", "感冒灵颗粒"), ok=(*_MEDICINE, "冰袋")),
    # 家里没有、或者根本不是在要东西: 宁可空着, 也别凑数。
    _need("need-none", "打印机没墨了"),
    _need("need-chat", "今天天气真好"),
]
