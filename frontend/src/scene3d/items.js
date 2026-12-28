// 一件物品画成什么样子, 以及怎么摆进格子里。
//
// 样子靠名字猜: 先看名称, 再看别名, 再看分类, 都认不出就是一只贴着名字的牛皮纸盒。
// 规则从上往下取第一条命中的, 所以越具体的写得越靠前 ("充电宝"在"充电器"前, "茶包"在"茶"前)。
import { hash } from './geom.js'
import { GOODS } from './goods.js'

const RULES = [
  // 证件与数码
  [/说明书|户口|护照|证件|身份证|房产证|结婚证|毕业证|合同|发票|存折|驾照|行驶证|病历|保单|笔记本(?!电脑)/, 'booklet'],
  [/相册|影集|画册/, 'book', { w: 0.05, h: 0.26, d: 0.24, c: '#8a5f52' }],
  [/笔记本电脑|laptop|macbook/i, 'laptop'],
  [/平板|ipad|kindle|电子书/i, 'tablet'],
  [/手机(?!充电|壳|支架|膜)/, 'phone'],
  [/充电宝|移动电源/, 'slab'],
  [/硬盘|U盘|优盘/i, 'slab', { w: 0.08, d: 0.115, c: '#5b6066' }],
  [/充电器|适配器|充电头/, 'charger'],
  [/转换插头|转接头|插头/, 'plug'],
  [/插线板|排插|插座|接线板/, 'strip'],
  [/数据线|充电线|网线|电线|延长线|耳机线/, 'coil'],
  [/跳绳/, 'coil', { w: 0.17, d: 0.17, h: 0.045, thick: 0.0042, c: '#c8553d', grip: '#33363b' }],
  [/绳|水管/, 'coil', { w: 0.2, d: 0.2, h: 0.05, thick: 0.005, c: '#c9b58a' }],
  [/路由|光猫|机顶盒/, 'router'],
  [/手柄/, 'gamepad'],
  [/相机|单反|镜头|摄像/, 'camera'],
  [/头戴|耳麦/, 'headset'],
  [/耳机|airpods/i, 'buds'],
  [/遥控/, 'remote'],
  [/音箱|音响/, 'speaker'],

  // 零食 (要排在药前面, 不然"薯片"会被当成药片)
  [/薯片|饼干|零食|坚果|瓜子|糖果|巧克力|方便面|泡面|面包/, 'pouch'],

  // 药品
  [/碘伏|碘酒|双氧水/, 'pills', { c: '#8a5a2b' }],
  [/维生素|钙片|鱼油|褪黑素|蛋白粉|益生菌|酒精(?!棉)/, 'pills'],
  [/白药|气雾剂|驱蚊|花露水/, 'aerosol'],
  [/软膏|药膏|乳膏|凝胶/, 'tube', { w: 0.115, h: 0.026, d: 0.034 }],
  [/冰袋|热水袋|暖水袋/, 'icebag'],
  [/体温计|温度计/, 'packet', { w: 0.13, h: 0.028, d: 0.034, c: '#5b8e7d' }],
  [/创可贴|退热贴|膏药|暖宝宝|血压|血糖|试纸|纱布|绷带|棉片|棉签|棉球/, 'packet', { h: 0.075, d: 0.036 }],
  [/口罩/, 'packet', { w: 0.19, h: 0.085, d: 0.1, c: '#3f7cac' }],
  [/片$|胶囊|颗粒|散$|冲剂|丸|口服液|糖浆|布洛芬|阿莫西林|头孢|感冒|退烧|止痛|消炎|药(?!箱)/, 'packet'],

  // 清洁与洗护
  [/洗衣液|柔顺剂|食用油|花生油|橄榄油|机油|玻璃水|洗车/, 'jug'],
  [/消毒液|84|洁厕|漂白|疏通/, 'jug', { w: 0.115, h: 0.235, d: 0.072 }],
  [/喷雾|清洁剂|除胶|去污|杀虫|除螨|清新/, 'spray'],
  [/沐浴露|洗发|护发|洗手液|洗洁精|身体乳|洗面奶|卸妆/, 'pump'],
  [/玻璃胶|密封胶|结构胶|发泡胶/, 'cartridge'],
  [/润唇膏|口红|唇膏|固体胶/, 'stick'],
  [/万能胶|胶水|502|鞋油/, 'tube', { w: 0.11, h: 0.024, d: 0.03 }],
  [/牙膏|防晒|护手霜|面霜|眼霜/, 'tube'],

  // 吃的喝的
  [/红酒|葡萄酒/, 'bottle', { h: 0.3, c: '#2c3a2a', cap: '#6b1f2a' }],
  [/醋/, 'bottle', { c: '#40221a' }],
  [/香油|花椒油/, 'bottle', { h: 0.2, w: 0.052, d: 0.052, c: '#b98a35' }],
  [/酱油|生抽|老抽|料酒|蚝油|白酒|啤酒|黄酒|酒(?!精)/, 'bottle'],
  [/番茄酱|辣酱|豆瓣/, 'jar', { c: '#a8321f' }],
  [/蜂蜜|果酱|花生酱|酱|腐乳/, 'jar'],
  [/茶包|茶叶|茶$|速溶咖啡/, 'packet', { w: 0.15, h: 0.095, d: 0.075 }],
  [/咖啡|奶粉|可可|麦片|燕麦/, 'tin'],
  [/牛奶|酸奶|豆浆|果汁|椰汁|椰奶/, 'milk'],
  [/可乐/, 'can', { c: '#b8281f' }],
  [/雪碧|汽水|苏打|红牛|饮料|气泡水/, 'can'],
  [/罐头|午餐肉/, 'tin', { w: 0.09, h: 0.075, d: 0.09 }],
  [/鸡蛋|鸭蛋|鹌鹑蛋/, 'eggs'],
  [/挂面|面条|意面|粉丝|米粉/, 'noodles'],
  [/大米|小米|面粉|猫粮|狗粮|猫砂/, 'pouch', { w: 0.27, h: 0.38, d: 0.11, c: '#e6dcc4' }],
  [/盐|糖|淀粉|味精|鸡精|花椒|胡椒|孜然|干货|木耳|香菇/, 'pouch', { w: 0.12, h: 0.17, d: 0.042 }],
  [/矿泉水|纯净水/, 'water'],

  // 厨具
  [/热水壶|烧水壶|茶壶/, 'kettle'],
  [/保温杯|水壶|水杯|随行杯/, 'thermos'],
  [/玻璃杯|酒杯/, 'glass'],
  [/杯/, 'mug'],
  [/碗/, 'bowl'],
  [/盘|碟/, 'plates'],
  [/筷|勺|叉|铲|打蛋/, 'utensils'],
  [/电饭|压力锅|空气炸锅|电炖/, 'cooker'],
  [/炒锅|铁锅/, 'wok'],
  [/平底锅|煎锅|不粘锅/, 'pan'],
  [/锅/, 'pot'],
  [/砧板|菜板|案板/, 'board'],
  [/菜刀|水果刀/, 'knife'],
  [/开瓶器|开罐器|削皮/, 'opener'],
  [/保鲜膜|锡纸|铝箔|油纸|保鲜袋|密封袋/, 'longbox'],

  // 纸品与五金
  [/抽纸|纸巾|湿巾|面巾|餐巾/, 'tissue'],
  [/卷纸|厕纸|卫生纸/, 'paperroll'],
  [/垃圾袋|塑料袋/, 'bagroll'],
  [/生料带/, 'ring', { w: 0.055, h: 0.02, d: 0.055, c: '#f1efe8' }],
  [/胶带|双面胶|胶布/, 'ring'],
  [/工具包|工具套装|补胎/, 'toolbag'],
  [/螺丝刀|改锥|起子|电笔/, 'screwdriver'],
  [/锤/, 'hammer'],
  [/扳手/, 'wrench'],
  [/钳/, 'pliers'],
  [/卷尺/, 'tape'],
  [/电钻|冲击钻|热熔/, 'drill'],
  [/剪刀|美工刀/, 'scissors'],
  [/订书机|打孔/, 'stapler'],
  [/电池/, 'batteries'],
  [/手电|头灯/, 'torch'],
  [/打气筒|气泵/, 'bikepump'],
  [/U型锁|车锁/i, 'ulock'],
  [/锁/, 'padlock'],
  [/尾灯|车灯|前灯/, 'taillight'],

  // 穿戴与出行
  [/手套|围巾|毛巾|浴巾|抹布|袜|内衣|泳衣|T恤|裤|毛衣|防雨布|桌布|护膝/i, 'cloth'],
  [/头盔/, 'helmet'],
  [/泳镜|护目镜/, 'goggles'],
  [/眼镜|墨镜|太阳镜/, 'glasses'],
  [/伞/, 'umbrella'],
  [/行李箱|拉杆箱|旅行箱/, 'suitcase'],
  [/背包|书包|登山包/, 'backpack'],
  [/睡袋|帐篷|天幕/, 'bedroll'],
  [/瑜伽垫|野餐垫|防潮垫/, 'mat'],
  [/颈枕/, 'neck'],
  [/雨靴|雨鞋|靴/, 'boots'],
  [/拖鞋|凉鞋/, 'slippers'],
  [/鞋垫/, 'packet', { w: 0.12, h: 0.03, d: 0.26 }],
  [/鞋/, 'shoes'],
  [/羽绒|棉服|棉衣/, 'hang', { puffy: true, w: 0.13 }],
  [/大衣|外套|风衣|西装|衬衫|裙|卫衣|夹克|冲锋衣/, 'hang'],
  [/被|枕|床单|四件套|褥|毯/, 'bedding'],
  [/雨衣/, 'cloth', { c: '#cfd9dc' }],
  [/帽/, 'hat'],
  [/衣/, 'cloth'],
  [/手提包|挎包|包$|购物袋|帆布袋/, 'bag'],

  // 运动、玩具与杂物
  [/球拍/, 'racket'],
  [/篮球|足球|排球|皮球/, 'ball'],
  [/登山杖|手杖|拐杖/, 'poles'],
  [/滑板车/, 'scooter'],
  [/哑铃/, 'dumbbell'],
  [/炮|烟花|仙女棒/, 'packet', { w: 0.1, h: 0.06, d: 0.045, c: '#b8382c' }],
  [/乐高|积木/, 'bricks'],
  [/拖把|扫把|扫帚/, 'mop'],
  [/马桶刷/, 'brush'],
  [/吸尘器/, 'vacuum'],
  [/粘毛/, 'lintroller'],
  [/吹风机/, 'hairdryer'],
  [/剃须刀|刮胡刀|电动牙刷/, 'shaver'],
  [/蜡烛/, 'candles'],
  [/打火机|火柴/, 'lighter'],
  [/指甲/, 'clipper'],
  [/钥匙/, 'keys'],
  [/笔/, 'pens'],
  [/书|手册|指南|小说|杂志|编程|简史|孤独|三体|字典|词典|教程|漫画/, 'book'],
]

const BY_CATEGORY = [
  [/书/, 'book'], [/调料/, 'jar'], [/饮/, 'can'], [/食/, 'pouch'], [/证/, 'booklet'], [/清洁/, 'spray'],
  [/厨/, 'bowl'], [/衣/, 'cloth'], [/数码|电子/, 'slab'], [/药/, 'packet'], [/玩/, 'bricks'],
]

const match = (rules, text) => rules.find(([re]) => re.test(text))

export function lookOf(item) {
  const names = [item.name, ...String(item.aliases || '').split(/[,，、;；/\s]+/)].filter(Boolean)
  for (const n of names) {
    const hit = match(RULES, n.trim())
    if (hit) return { form: hit[1], ...hit[2] }
  }
  return { form: match(BY_CATEGORY, item.category || '')?.[1] || 'carton' }
}

// ---------- 摆放 ----------
const GAP = 0.014
const MIN_SCALE = 0.6        // 放不下时最多缩到六成, 再小就不像真的了
const DRAWN = 3              // 同一件东西有很多个时, 画出来的个数

function things(item, railed) {
  let look = lookOf(item)
  if (look.form === 'hang' && !railed) look = { form: 'cloth', w: 0.3, h: 0.09, d: 0.24, c: look.c }
  const f = GOODS[look.form], q = Math.ceil(item.quantity || 1)
  const n = f.packed || q > 8 ? 1 : Math.min(q, DRAWN)
  const size = {}
  for (const k of ['w', 'h', 'd']) size[k] = (look[k] || f[k]) * (1 + (f.vary || 0) * (hash(item.id * 7.3 + k.charCodeAt(0)) * 2 - 1))
  return Array.from({ length: n }, (_, copy) => ({ item, look, f, size, rot: (f.turn ?? 0.05) * (hash(item.id * 3.7 + copy * 11) * 2 - 1) }))
}

// 放进这么高的格子里要不要放倒、缩小。放不下返回 null。
function fit(t, w, h, d, least = MIN_SCALE) {
  const s = t.size, k = (a, b) => Math.min(1, w / a, h / b, d / s.d)
  const up = k(s.w, s.h), flat = k(s.h, s.w)
  const lying = up < 0.9 && flat > up + 0.1, scale = lying ? flat : up
  if (scale < least) return null
  const [a, b] = lying ? [s.h * scale, s.w * scale] : [s.w * scale, s.h * scale], c = s.d * scale
  const cos = Math.cos(t.rot), sin = Math.abs(Math.sin(t.rot))
  return { scale, lying, w: a * cos + c * sin, h: b, d: c * cos + a * sin }
}

function painter(t, p) {
  const { item, look, f, size } = t
  return (b, labels) => {
    const s = {
      ...look, ...size, id: item.id, count: item.quantity, blank: labels.blank,
      pick: (list, salt = 0) => list[Math.floor(hash(item.id * 13.7 + salt * 7.1) * list.length) % list.length],
      get text() { return labels.rect(item.name) },
      get side() { return labels.rect(item.name, { vertical: true }) },
    }
    const draw = () => f.draw(b, s)
    if (p.lying) b.at(p.scale * size.h / 2, p.scale * size.w / 2, 0, [0, 0, Math.PI / 2], draw, p.scale)
    else b.at(0, 0, 0, 0, draw, p.scale)
  }
}

// 把东西摆进格子: 同类放一起, 先摆满前排再摆后排, 然后往上摞; 还是放不下就不画了。
// must 里的 (用户正在找的) 一定画出来, 但不影响其他东西的位置 —— 高亮前后柜子里是同一个样子。
export function stock(slots, items, { must = new Set(), taken = [] } = {}) {
  const out = [], bays = []
  const put = (bay, t, p, x, y, z) => {
    const spot = { item: t.item, slot: bay.slot, x, y, z, rot: t.rot, draw: painter(t, p) }
    spot.box = [x - p.w / 2, y, z - p.d / 2, x + p.w / 2, y + p.h, z + p.d / 2]
    out.push(spot)
    return spot
  }
  const railed = slots.some((s) => s.rail)
  const all = items.flatMap((i) => things(i, railed))

  // 用户给了具体坐标的先放, 占住的地方别人不再用
  const used = slots.map((_, i) => [...(taken[i] || [])])
  const rest = all.filter((t) => {
    if (t.item.pos_x == null && t.item.pos_z == null) return true
    let i = -1, p = null
    for (let k = 0; k < slots.length; k++) {
      const s = slots[k], fitted = fit(t, s.x1 - s.x0, s.h, s.z1 - s.z0)
      if (fitted) { i = k; p = fitted; break }
    }
    if (i < 0) return true
    const s = slots[i]
    const inside = (v, a, b, half) => Math.min(Math.max(v, a + half), Math.max(a + half, b - half))
    const x = inside(t.item.pos_x || 0, s.x0, s.x1, p.w / 2), z = inside(t.item.pos_z || 0, s.z0, s.z1, p.d / 2)
    put({ slot: s }, t, p, x, s.y, z)
    used[i].push([x - p.w / 2 - 0.005, x + p.w / 2 + 0.005])
    return false
  })

  slots.forEach((slot, i) => {
    const taken = used[i].filter(([a, b]) => b > a).sort((u, v) => u[0] - v[0])
    let cursor = slot.x0
    for (const [a, b] of taken) {
      if (a >= slot.x1) break
      if (a - cursor > 0.03) bays.push({ slot, x0: cursor, x1: a, w: a - cursor, d: slot.z1 - slot.z0, h: slot.h, rows: [] })
      if (b > cursor) cursor = b
      if (cursor >= slot.x1) break
    }
    if (slot.x1 - cursor > 0.03) bays.push({ slot, x0: cursor, x1: slot.x1, w: slot.x1 - cursor, d: slot.z1 - slot.z0, h: slot.h, rows: [] })
  })

  // 挂衣杆: 衣服挂上去, 下面剩多高算多高
  const hung = rest.filter((t) => t.look.form === 'hang')
  for (const bay of bays.filter((b) => b.slot.rail)) {
    const top = bay.slot.rail - bay.slot.y, row = []
    let x = 0
    while (hung.length) {
      const t = hung[0], h = Math.min(t.size.h, top - 0.03), w = t.size.w
      if (h < 0.45 || x + w > bay.w - 0.02) break
      hung.shift()
      row.push({ t, x: x + w / 2, w, h })
      x += w + 0.012
    }
    if (!row.length) continue
    const from = bay.x0 + (bay.w - x) * 0.4
    for (const { t, x: at, w, h } of row) put(bay, { ...t, size: { ...t.size, h } }, { scale: 1, w, h, d: t.size.d }, from + at, bay.slot.rail - h, 0)
    bay.h = top - Math.max(...row.map((r) => r.h)) - 0.02
  }
  for (const t of hung) rest.push(...things({ ...t.item, quantity: 1 }, false))

  const groups = new Map()
  for (const t of rest) if (t.look.form !== 'hang') groups.set(t.look.form, [...(groups.get(t.look.form) || []), t])
  const wide = (g) => g.reduce((n, t) => n + t.size.w, 0)
  const queue = [...groups.values()].sort((a, b) => wide(b) - wide(a))

  const roomIn = (bay) => bay.w - (bay.rows[bay.rows.length - 1]?.used || 0)
  const deep = (bay) => bay.rows.reduce((n, r) => n + r.d + GAP, 0)
  const nearer = (a, b) => Math.abs(a.slot.y - 1.1) - Math.abs(b.slot.y - 1.1)

  // 往 bay 的最后一排接着放; fresh 时另起一排。depth 不够或者太宽就放弃。
  function append(bay, t, fresh, least) {
    if (bay.slot.single && bay.rows.length) return false
    const p = fit(t, bay.w, bay.h - 0.008, bay.d, least)
    if (!p) return false
    const gap = t.f.gap ?? GAP
    let row = bay.rows[bay.rows.length - 1]
    if (fresh || !row) {
      if (fresh && !row) return false
      if (deep(bay) + p.d > bay.d + 0.004) return false
      row = { used: 0, d: 0, h: 0, list: [] }
      bay.rows.push(row)
    } else if (row.used + gap + p.w > bay.w || deep(bay) - row.d - GAP + Math.max(row.d, p.d) > bay.d + 0.004) return false
    row.list.push({ t, p, gap: row.list.length ? gap : 0, up: [] })
    row.used += p.w + (row.list.length > 1 ? gap : 0)
    row.d = Math.max(row.d, p.d); row.h = Math.max(row.h, p.h)
    return true
  }

  // 摞在同一种东西上面
  function pile(bay, t, least) {
    if (!t.f.stack) return false
    const p = fit(t, bay.w, bay.h, bay.d, least)
    if (!p || p.lying) return false
    const step = typeof t.f.stack === 'number' ? t.f.stack : 1
    let best = null
    for (const r of bay.rows) for (const e of r.list) {
      if (e.t.look.form !== t.look.form || e.p.lying || e.p.w < p.w * 0.9 || e.p.d < p.d * 0.9) continue
      const y = e.up.length ? e.up[e.up.length - 1].top : e.p.h
      const low = step < 1 ? y - p.h * (1 - step) : y
      if (low + p.h <= bay.h - 0.005 && (!best || low < best.y)) best = { e, y: low }
    }
    if (!best) return false
    best.e.up.push({ t, p, y: best.y, top: best.y + p.h })
    return true
  }

  function spread(list, pool, least) {
    let left = list
    const each = (fn) => { left = left.filter((t) => !fn(t)) }
    for (const how of ['front', 'back', 'pile']) {
      if (!left.length) break
      const order = [...pool].sort((a, b) => (how === 'front' && !!a.rows.length - !!b.rows.length) || roomIn(b) - roomIn(a) || nearer(a, b))
      for (const bay of order) each((t) => (how === 'pile' ? pile(bay, t, least) : append(bay, t, how === 'back', least) || (how === 'back' && append(bay, t, false, least))))
    }
    return left
  }

  const main = bays.filter((b) => !b.slot.spare), spare = bays.filter((b) => b.slot.spare)
  const lost = []
  for (const g of queue) lost.push(...spread(spread(g, main), spare))
  const seen = new Set([...out.map((p) => p.item.id), ...bays.flatMap((b) => b.rows.flatMap((r) => r.list.flatMap((e) => [e.t.item.id, ...e.up.map((u) => u.t.item.id)])))])
  const wanted = lost.filter((t) => must.has(t.item.id) && !seen.has(t.item.id) && seen.add(t.item.id))

  // 每一排真正落位: 高的挪到后排, 前沿对齐, 剩下的宽度匀一点到东西之间
  for (const bay of bays) {
    if (!bay.rows.length) continue
    const { slot } = bay, total = deep(bay) - GAP, spareDepth = Math.max(0, bay.d - total)
    const middle = slot.bin || (slot.open && bay.d > 0.42) || slot.single
    bay.rows.sort((a, b) => a.h - b.h)
    // 抽屉里的往后放一点, 贴着前面板的话从正面看不见
    const lead = middle ? spareDepth / 2 : slot.mover >= 0 ? Math.min(0.17, spareDepth * 0.65) : Math.min(0.022, spareDepth / 2)
    let front = slot.z1 - lead
    bay.rows.forEach((row, r) => {
      const n = row.list.length, slack = bay.w - row.used, seed = slot.level * 5.3 + r * 2.9 + bay.x0
      const air = Math.min(0.03, slack / (n + 1)), loose = row.list.filter((e, i) => i && e.gap >= 0.005).length
      let x = bay.x0 + (slack - air * loose) * (middle ? 0.5 : 0.12 + 0.5 * hash(seed))
      for (const e of row.list) {
        if (e !== row.list[0]) x += e.gap + (e.gap >= 0.005 ? air : 0)
        const back = e.gap >= 0.005 || n === 1 ? hash(e.t.item.id * 2.3) * Math.min(0.02, row.d - e.p.d) : hash(e.t.item.id * 2.3) * 0.004
        const cx = x + e.p.w / 2, cz = front - e.p.d / 2 - Math.max(0, back)
        put(bay, e.t, e.p, cx, slot.y, cz)
        e.up.forEach((u, i) => put(bay, u.t, u.p, cx + (hash(u.t.item.id + i) - 0.5) * 0.004, slot.y + u.y, cz + (hash(u.t.item.id * 1.7 + i) - 0.5) * 0.004))
        x += e.p.w
      }
      front -= row.d + GAP
    })
  }

  // 柜子塞满了也要把正在找的那件摆出来: 顶面优先, 否则放在最前面
  for (const t of wanted) {
    const bay = [...bays].sort((a, b) => (b.slot.open ? 1 : 0) - (a.slot.open ? 1 : 0) || b.w - a.w)[0]
    if (!bay) break
    const p = fit(t, bay.w, bay.slot.h, bay.d, 0)
    put(bay, t, p, (bay.x0 + bay.x1) / 2, bay.slot.y, bay.slot.z1 - p.d / 2)
  }
  return out
}
