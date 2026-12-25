// 一次听写: 边录边送去认, 听出什么时候说完。只管收声音和拿主意, 不碰麦克风, 在 Node 里也能跑。
// 时间一律按收到的录音算, 页面卡了一下也不会误当成"说完了"。
import { RATE, createEar, resampler, toInt16, wav } from './pcm'

const PAUSE = 260             // 停顿这么久 (毫秒), 先把到这儿为止的送去认: 多半就是整句, 等确定说完时结果已经回来了
const QUIET = 700             // 安静这么久就算说完
const QUIET_OPEN = 1300       // 听着还没说完的, 多等一会儿
const QUIET_WHOLE = 1200      // 没有实时字幕, 看不出说没说完时
const EVERY = 700             // 说着话时隔这么久更新一次字幕
const STILL = 1700            // 屋里太吵, 听不出安静: 字幕这么久没变长, 也算说完
const NOISE = 2000            // 有响动却认不出字, 过这么久就当是杂音, 从头听
const LONGEST = 20_000

export const plain = (s) => s.replace(/[\s。．.，,、；;：:！!？?…]+$/, '')

// 停在这种地方多半是在想下半句: "把", "放到", "拿了两个", "药箱里", 或者光说了一样东西还没说要干嘛。
// 猜错了只是晚 0.6 秒。不用后行断言, iPadOS 16.4 以前不认。
const ASKS = /([吗呢吧啊呀啥]|哪[儿里]?|什么|多少|没有|在不在)$/
const HOLD = /(^|[^一二两三四五六七八九十几半\d拖门车])[把将]/          // "把…", 不是"一把"、"拖把"
const DANGLING = /((^|[^拖门车])把|[将和跟与及或在从给往向再又还就的是要想去有]|放[到在进回]?|还有|然后|顺便|另外|以及|或者|接着|[那这]个|(^|[^了])一下|看看|嗯|呃)$/
const BARE = /^(我|想|要|刚|刚才|又|再|请|帮我|给我)*(新?买|拿|取|用|借|吃|喝|找|新增|添加|登记|删)?([走出]?了|[走出])?([一二两三四五六七八九十几半\d]+[个把盒瓶包袋支卷条张双块片件本节根箱])?$/
const MOVES = /放(?!大)|[搁塞存收挂装丢扔拿取移搬删登加带还借送倒换给][到回进在走掉除了起出上下给入我]/
const SAYS = /[在有没不了吗呢哪啥几拿取放用吃喝买找借还删加增登收挂装丢扔移搬带送换要想算去来疼痛痒晕烧伤烫漏断坏停咬掉破流吐泻摔堵冷热饿渴困病酸肿胀]|什么|多少|下雨|感冒/
export function dangling(text) {
  const t = plain(text)
  if (ASKS.test(t)) return false
  if (DANGLING.test(t) || BARE.test(t)) return true
  const after = t.slice(t.search(HOLD) + 1)
  if (HOLD.test(t) && !MOVES.test(after) && !/了$/.test(t)) return true      // "把卷尺…" 还没说拿它怎么办
  return /[里上面]$/.test(t) ? !MOVES.test(t) : !SAYS.test(t)
}

// live: 边说边认 (本机识别, 一次几十毫秒)。不 live 就等说完了把整段录音交出去, 由调用的人去认。
// done 只会叫一次: { text } 认好了 | { blob } 整段录音 | { error } 认字那边出错了。
// 另外带着 cut: 是人按了"说完了"。
export function dictate({ rate, timeout, live, transcribe, onText, done }) {
  const convert = resampler(rate), ear = createEar()
  const chunks = []
  let text = ''
  let heardTo = 0             // text 认到录音的哪儿为止
  let grewAt = 0, newAt = 0   // 字幕上一次变长、上一次有变化时认到了哪儿
  let sentAt = 0, busy = false, failed = false
  let cut = false, over = false

  function finish(result) {
    over = true
    done({ cut, ...result })
  }
  // 从开口前半秒算起。再往前是安静, 留着反而会多认出字来
  function recording() {
    let skip = ear.talked ? Math.max(0, (ear.began - 500) * RATE / 1000) : 0
    return wav(chunks.map((c) => {
      const rest = c.subarray(Math.min(skip, c.length))
      skip = Math.max(0, skip - c.length)
      return rest
    }))
  }

  async function recognize(partial) {
    const upTo = sentAt = ear.now
    busy = true
    try {
      const got = (await transcribe(recording(), partial)).text
      if (over) return
      if (plain(got) !== plain(text)) newAt = upTo
      if (!text || plain(got).length > plain(text).length) grewAt = upTo
      text = got
      heardTo = upTo
      failed = false
      if (text) onText(plain(text))
    } catch (e) {
      if (over || partial) return
      if (failed || cut) return finish({ error: e })
      failed = true                                                  // 再试一次
    } finally { busy = false }
    decide()
  }

  function decide() {
    if (over || busy) return
    const { now, talked, began, last } = ear
    const quiet = now - last
    const known = heardTo >= last + 160                              // 最后一声之后的也认过了, 不用再认
    if (cut || (talked ? now - began > LONGEST : now > timeout)) {   // 不再听了, 认完这一次就交
      if (known && heardTo) return finish({ text })
      busy = true
      transcribe(recording(), false).then((r) => finish({ text: r.text }), (error) => finish({ error }))
      return
    }
    if (!talked) return
    if (!known && quiet >= PAUSE) return recognize(false)
    if (!text && now > timeout + (known ? 0 : 1500)) return finish({ text })
    if (known && !text) return quiet > NOISE && ear.forget()
    const enough = dangling(text) ? QUIET_OPEN : QUIET
    if (known && quiet >= enough) return finish({ text })
    if (text && (heardTo - newAt >= enough || heardTo - grewAt > STILL)) return finish({ text })      // 屋里太吵, 听不出安静: 字幕不动了也算说完
    if (quiet < PAUSE && now - Math.max(sentAt, began) >= EVERY) recognize(true)
  }

  function decideWhole() {
    const { now, talked, began, last } = ear
    if (over) return
    if (cut && !talked) return finish({ text: '' })                  // 还没开口就按了
    if (cut || (talked ? now - last > QUIET_WHOLE || now - began > LONGEST : now > timeout)) finish({ text: '', blob: recording() })
  }

  const step = live ? decide : decideWhole
  return {
    push(block) {
      if (over) return
      const samples = convert(block)
      chunks.push(toInt16(samples))
      ear.push(samples)
      step()
    },
    enough() { cut = true; step() },
    drop() { over = true },
  }
}
