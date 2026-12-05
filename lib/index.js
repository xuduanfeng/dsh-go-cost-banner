// dsh-go-cost-banner: the cold-session hint for dsh-Go.
//
// Two lines above the composer: how big this chat's context is, how long since
// the last call, what the next call costs if the prompt cache has gone cold,
// and what starting over would cost instead. Prices are looked up by the clock
// at the moment the card is read: DeepSeek is half price off-peak (Beijing time,
// weekdays 09:00–12:00 and 14:00–18:00 are peak; weekends and public holidays
// are off-peak all day).
//
// Host half only: the manifest (package.json "dshGo") declares the card; this
// file feeds it. The numbers come from the engine's own session events.

import { appendFileSync, renameSync, statSync } from 'node:fs'
import { createCollector } from './collect.js'
import { createStore } from './store.js'

const MIN_CONTEXT = 20_000
const BIG_CONTEXT = 80_000
const COLD_AFTER_MS = 12 * 60 * 60 * 1000
const ESTIMATE_TOKENS = 3072 / 3
/** Chars per token when a transcript has no usage at all (mixed zh/en). */
const ESTIMATE_CHARS_PER_TOKEN = 3
// 估算低于这个值视为「会话还没回放完」，不写缓存、交给 look 重试。
const MIN_READY_TOKENS = 1_000

/** CNY per 1M tokens: off-peak, peak is double. */
const PRICES = {
  flash: { miss: 1, hit: 0.02, output: 4 },
  pro: { miss: 4.5, hit: 0.15, output: 13.5 },
}

/** Chinese public holidays that fall on a weekday (all-day off-peak). */
export const DEFAULT_HOLIDAYS = [
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
]

const num = (v) => (Number.isFinite(v) && v > 0 ? v : 0)

/** `YYYY-MM-DD` in Beijing time. */
export function dayInBeijing(at) {
  const d = new Date(at + 8 * 3600_000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
}

/** True inside a peak window (Beijing time, weekdays that are not holidays). */
export function isPeak(at, holidays = DEFAULT_HOLIDAYS) {
  const d = new Date(at + 8 * 3600_000)
  const weekday = d.getUTCDay() // 0 = Sunday
  if (weekday === 0 || weekday === 6) return false
  if (holidays.includes(dayInBeijing(at))) return false
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes()
  return (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
}

/** The model family a name belongs to. */
export function familyOf(model) {
  return typeof model === 'string' && /pro/i.test(model) ? 'pro' : 'flash'
}

/** CNY per 1M tokens of [family] at [at]. */
export function priceAt(model, at, holidays) {
  const base = PRICES[familyOf(model)]
  const factor = isPeak(at, holidays) ? 2 : 1
  return { miss: base.miss * factor, hit: base.hit * factor, output: base.output * factor, peak: factor === 2 }
}

/** `105k`, `8.4k`, `512`. */
export function compact(tokens) {
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 100_000) {
    const k = tokens / 1000
    return `${k < 10 ? k.toFixed(1).replace(/\.0$/, '') : Math.round(k)}k`
  }
  return `${Math.round(tokens / 1000)}k`
}

/**
 * `0.11`, `<0.01`. Rounds *up* to the fen: a cost warning that rounds down
 * would quietly understate the bill (0.105 must read 0.11, not 0.10).
 */
export function money(amount) {
  if (!(amount >= 0.01)) return '<0.01'
  if (amount >= 10) return (Math.ceil(amount * 10 - 1e-9) / 10).toFixed(1)
  return (Math.ceil(amount * 100 - 1e-9) / 100).toFixed(2)
}

/** 「刚刚还在用」/「14 分钟前」/「3 小时前」. */
export function sinceText(ms) {
  if (!(ms >= 0)) return '刚刚还在用'
  const min = Math.floor(ms / 60_000)
  if (min < 3) return '刚刚还在用'
  if (min < 60) return `${min} 分钟前`
  const hours = Math.floor(min / 60)
  if (hours < 48) return `${hours} 小时前`
  return `${Math.floor(hours / 24)} 天前`
}

/** The card for one chat, or null when there is nothing worth saying. */
export function cardFor(chat, at, { holidays = DEFAULT_HOLIDAYS, dismissed, approximate = false, abandoned = false } = {}) {
  if (chat === null || chat === undefined) return null
  const { context, model, lastAt } = chat
  if (!(context >= MIN_CONTEXT)) return null
  const idle = at - lastAt
  if (context < BIG_CONTEXT && idle < COLD_AFTER_MS) return null
  const bucket = Math.round(context / 20_000)
  if (dismissed?.has(bucket)) return null
  const estimated = chat.estimated === true
  // 快照近似值：正在读完整日志，先标明可能少报；放弃后改说没读到。
  const snapshotOnly = approximate === true && !estimated
  // 模型缺失时价格族回退到 flash，卡片上说明，避免 pro 会话被静默低估。
  const unknownModel = !estimated && (model === undefined || model === null || model === '')
  const snapshotNote = snapshotOnly
    ? abandoned === true
      ? ' · 快照值可能少报，完整日志未读到'
      : ' · 快照值可能少报，正在读完整日志'
    : ''
  const price = priceAt(model, at, holidays)
  const missCost = (context * price.miss) / 1e6
  const handoff = (ESTIMATE_TOKENS * price.miss) / 1e6
  const fresh = handoff + (ESTIMATE_TOKENS * price.hit) / 1e6
  return {
    text: `本会话上下文 ≈ ${compact(context)} token · ${sinceText(idle)} · 若缓存失效约 ${money(missCost)} 元${estimated ? '（估算）' : snapshotOnly ? '（快照值）' : ''}`,
    note: `新开约 ${money(fresh)} 元 · ${price.peak ? '高峰价' : '空闲价'}${estimated ? ' · 无 usage 记录，按历史文本估算' : snapshotNote}${estimated && abandoned === true ? ' · 完整日志未读到' : ''}${unknownModel ? ' · 未记录模型，按 flash 价' : ''}`,
    icon: 'wallet',
    tone: price.peak ? 'warn' : 'muted',
    actions: [
      { id: 'open', label: '新开会话' },
      { id: 'dismiss', label: '知道了' },
    ],
  }
}

export const name = 'dsh-go-cost-banner'

/** @param {{ now?: () => number, holidays?: string[], storePath?: string, storeDebounceMs?: number, readTimeoutMs?: number, logRetryDelays?: number[], backfillCooldownMs?: number, collectGapMs?: number, collectBudgetMs?: number, collectMaxSessions?: number, collectReadTimeoutMs?: number, collectRetryDelayMs?: number, collectStartDelayMs?: number }} [options] for tests */
export function apply(ctx, options = {}) {
  const now = options.now ?? (() => Date.now())
  const holidays = options.holidays ?? DEFAULT_HOLIDAYS
  // readSession 没有 AbortSignal：卡死的回放不能把 inFlight 永久占住。
  const readTimeoutMs = Number.isFinite(options.readTimeoutMs) ? options.readTimeoutMs : 180_000
  const timed = (promise, ms) => {
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), ms)
      if (typeof timer?.unref === 'function') timer.unref()
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }
  /** sessionId -> { context, model, lastAt } */
  const chats = new Map()
  /** sessionId -> buckets the user sent away. */
  const dismissed = new Map()
  const listeners = new Set()
  // 插件被热重载/卸载后，迟到的定时器与读回调一律短路。
  let disposed = false

  // 日志三写：诊断日志会随切会话/回填增长，超过 2 MB 轮转成 .log.1，避免无限膨胀。
  const LOG_PATH = '/data/storage/el2/base/files/cost-banner.log'
  let logWrites = 0
  const warn = (message) => {
    const line = `[dsh-go-cost-banner] ${message}`
    try {
      if (typeof ctx?.logger?.warn === 'function') ctx.logger.warn(message)
    } catch {
      /* logging is best-effort */
    }
    try {
      console.warn(line)
    } catch {
      /* logging is best-effort */
    }
    try {
      logWrites += 1
      if (logWrites % 200 === 0) {
        try {
          if (statSync(LOG_PATH).size > 2 * 1024 * 1024) renameSync(LOG_PATH, `${LOG_PATH}.1`)
        } catch {
          /* rotation is best-effort */
        }
      }
      appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* not on OHOS, or no access */
    }
  }

  // 上次进程算好的上下文长度：重启后第一屏直接出卡，不等 45–100 秒的会话回放。
  const store = createStore({ path: options.storePath, debounceMs: options.storeDebounceMs, onLog: warn })
  for (const [sessionId, entry] of Object.entries(store.snapshot())) chats.set(sessionId, entry)
  // 已落盘的会话：回填据此跳过；快照近似值不许覆盖它们，也不许落盘（否则锁死）。
  const persisted = new Set(Object.keys(store.snapshot()))
  // 内存里只有快照近似值的会话：≥20k 时 data() 早退，得靠这个集合触发一次读盘升级。
  const approximate = new Set()
  // 读盘已放弃（超时/重试耗尽）：卡片不再宣称「正在读」，改为如实说没读到。
  const gaveUp = new Set()
  // 宿主 emit 抛错不能顺着事件总线炸回引擎：逐个隔离。
  const notifyAll = (sessionId) => {
    if (disposed) return
    for (const notify of listeners) {
      try {
        notify(sessionId)
      } catch (error) {
        warn(`listener failed: ${error?.message ?? error}`)
      }
    }
  }

  /** The usage a message event carries, or undefined when it carries none. */
  const usageOf = (event) => {
    if (event?.type !== 'assistant/message') return undefined
    const u = event.data?.usage
    if (typeof u !== 'object' || u === null) return undefined
    const context = num(u.inputTokens) + num(u.cacheReadTokens) + num(u.cacheWriteTokens) + num(u.outputTokens)
    if (!(context > 0)) return undefined
    const model = event.data?.message?.source?.model
    return {
      context,
      model: typeof model === 'string' && model !== '' ? model : undefined,
      lastAt: Number.isFinite(event.time) ? event.time : undefined,
    }
  }

  // 快照里最新一条 usage 的时间：用来判断 store 里的「精确值」是否已经陈旧。
  const latestUsageTime = (session) => {
    try {
      const events = session.snapshotEvents()
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const found = usageOf(events[i])
        if (found !== undefined) return found.lastAt ?? 0
      }
    } catch {
      /* snapshot may fail; treat as unknown */
    }
    return 0
  }

  const absorb = (sessionId, event) => {
    if (typeof sessionId !== 'string') return false
    const found = usageOf(event)
    if (found === undefined) return false
    chatSet(sessionId, {
      context: found.context,
      model: found.model ?? chats.get(sessionId)?.model,
      lastAt: found.lastAt ?? now(),
    })
    return true
  }

  const chatSet = (sessionId, value, { persist = true } = {}) => {
    if (typeof sessionId !== 'string') return false
    const previous = chats.get(sessionId)
    // 快照种子只是"当前可见事件"的近似值（手机侧可能只回放了开头一段），
    // 不落盘：一旦落盘，回填的 has() 会跳过它、look() 又因 >= 门槛早退，值就永远锁死。
    // 已有精确值（live 事件 / readSession / 回填）时，近似值也不许把它盖掉。
    if (!persist && persisted.has(sessionId)) return previous ?? false
    // 新值覆盖旧值，绝不取 max：compact 会让上下文变小，取最大会让压过的会话
    // 永远显示旧高峰。model 缺失时沿用上一个值（估算记录常常没有 model）。
    const next = {
      context: value.context,
      model: value.model ?? previous?.model,
      lastAt: value.lastAt ?? now(),
      ...(value.estimated === true ? { estimated: true } : {}),
      ...(value.empty === true ? { empty: true } : {}),
    }
    // 同一条事件被 seed/absorb 重复写入时不 notify：否则 banner 的 push → look → seed
    // 会同步递归（活会话上下文 1000–20000 时必现，实测一次事件 1197 次 emit）。
    if (
      previous !== undefined &&
      previous.context === next.context &&
      previous.model === next.model &&
      previous.lastAt === next.lastAt &&
      previous.estimated === next.estimated &&
      previous.empty === next.empty
    ) {
      // 快照近似值被 live 事件确认一致时，顺手升级成精确值落盘。
      if (persist && !persisted.has(sessionId)) {
        store.set(sessionId, previous)
        persisted.add(sessionId)
        // 值没变、但这是近似值被确认成精确值：卡面的「（快照值）」要立刻消失。
        gaveUp.delete(sessionId)
        if (approximate.delete(sessionId)) notifyAll(sessionId)
      } else if (!persist && !persisted.has(sessionId)) {
        approximate.add(sessionId)
      }
      return previous
    }
    chats.set(sessionId, next)
    if (persist) {
      store.set(sessionId, next)
      persisted.add(sessionId)
      approximate.delete(sessionId)
      gaveUp.delete(sessionId)
    } else if (!persisted.has(sessionId)) {
      // 活会话快照只是近似值：不落盘，但记下来，等 data() 触发一次读盘升级。
      approximate.add(sessionId)
    }
    notifyAll(sessionId)
    return next
  }

  // 回填读完整份日志也没有可用 usage 的会话：落一个终态，下次启动直接跳过，
  // 不再每次重读那 10 个小会话。已有精确值的会话不会被它覆盖。
  const markEmpty = (sessionId) => {
    if (typeof sessionId !== 'string' || persisted.has(sessionId)) return
    // 内存里已经有一个能出卡的快照值（≥20k）时别落空终态：磁盘日志可能比快照滞后，
    // 把用户正看着的「（快照值）」卡抹成 null 不可接受。小会话/无 usage 不受影响。
    const known = chats.get(sessionId)
    if (known !== undefined && (known.context ?? 0) >= MIN_CONTEXT) return
    chatSet(sessionId, { context: 0, lastAt: now(), empty: true }, { persist: true })
  }

  /**
   * A chat imported from another app carries no usage at all. Estimate its
   * context from the transcript text so the card still says something; the card
   * marks the number as estimated so nobody confuses it with a billed figure.
   */
  const estimateOf = (events) => {
    let chars = 0
    let lastAt
    for (const event of events) {
      if (typeof event?.time === 'number' && (!Number.isFinite(lastAt) || event.time > lastAt)) lastAt = event.time
      const content = event?.data?.message?.content
      if (typeof content === 'string') chars += content.length
      else if (Array.isArray(content)) {
        for (const part of content) if (typeof part?.text === 'string') chars += part.text.length
      }
    }
    if (!(chars > 0)) return undefined
    return {
      context: Math.round(chars / ESTIMATE_CHARS_PER_TOKEN),
      model: undefined,
      lastAt: Number.isFinite(lastAt) ? lastAt : now(),
      estimated: true,
    }
  }

  // 从一批会话事件里取最近一条 usage（倒读），或按文本估算。
  // 返回 false 表示这批数据还不够用（空数组 / 只有开头一小段 / 没有 usage 且文本为 0）。
  // persist=false 用于活会话快照：快照可能只含开头一段，这种近似值不能落盘。
  const seedFromEvents = (sessionId, events, source, persist = true) => {
    const write = (value) => chatSet(sessionId, value, { persist })
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const found = usageOf(events[i])
      if (found === undefined) continue
      return write({
        context: found.context,
        model: found.model,
        lastAt: found.lastAt ?? now(),
      })
    }
    const estimated = estimateOf(events)
    if (estimated !== undefined && (estimated.context ?? 0) >= MIN_READY_TOKENS) {
      return write(estimated)
    }
    // 手机侧实测：这里以前是静默 return false，日志里什么都看不到，只能靠猜。
    warn(
      `look empty for ${sessionId} via ${source}: ${events.length} event(s), ${estimated?.context ?? 0} estimated token(s)`,
    )
    return false
  }

  // 从活会话快照里种卡；会话刚打开时快照可能只有开头一小段。
  const seed = (session) => {
    if (typeof session?.snapshotEvents !== 'function') {
      warn(`look skipped for ${session?.id}: no snapshotEvents`)
      return false
    }
    try {
      const events = session.snapshotEvents()
      if (!Array.isArray(events)) {
        warn(`look skipped for ${session?.id}: events is not an array`)
        return false
      }
      return seedFromEvents(session.id, events, 'snapshotEvents', false)
    } catch (error) {
      warn(`look failed for ${session?.id}: ${error?.message ?? error}`)
      return false
    }
  }

  // 手机引擎不常驻活 Session：快照可能一直不完整，而 sessionQuery.readSession
  // 从磁盘异步回放整份日志，不依赖会话是否被打开（usage-hud 的 replay 也走这条）。
  // 10 分钟窗口内每会话最多试 2 次（大会话回放本身很贵），失败后允许补。
  const logReads = new Set()
  const inFlight = new Set()
  const readAttempts = new Map()
  const READ_ATTEMPT_WINDOW_MS = 10 * 60_000
  const attemptsOf = (sessionId, t) => {
    const kept = (readAttempts.get(sessionId) ?? []).filter((at) => t - at < READ_ATTEMPT_WINDOW_MS)
    readAttempts.set(sessionId, kept)
    return kept
  }
  const missingService = new Set()
  const zombie = new Set()
  const MAX_READ_ATTEMPTS = 2
  // 回填超时的冷却（交互侧仍可试）；与 zombie（交互超时，本进程永久）区分开。
  const backfillCool = new Map()
  const backfillCooldownMs = Number.isFinite(options.backfillCooldownMs) ? options.backfillCooldownMs : 10 * 60_000
  const backfillCooling = (sessionId) => (backfillCool.get(sessionId) ?? 0) > now()
  const coolWaits = new Map()
  // 冷却期间链不结束：排到冷却到期后再试；最多等 2 次，避免无限循环。
  const scheduleCooling = (run, sessionId, chain = 'look') => {
    const key = `${chain}:${sessionId}`
    const waits = (coolWaits.get(key) ?? 0) + 1
    if (waits > 2) return false
    coolWaits.set(key, waits)
    const wait = Math.max(500, (backfillCool.get(sessionId) ?? 0) - now() + 500)
    const timer = setTimeout(run, wait)
    if (typeof timer?.unref === 'function') timer.unref()
    return true
  }
  const collectFromLog = (sessionId) => {
    if (
      disposed ||
      typeof sessionId !== 'string' ||
      logReads.has(sessionId) ||
      inFlight.has(sessionId) ||
      zombie.has(sessionId) ||
      backfillCooling(sessionId)
    ) {
      return
    }
    // 先确认服务在，再消耗配额：服务还没注入时不能把这次机会用掉。
    const query = safeService(ctx, 'sessionQuery')
    if (typeof query?.readSession !== 'function') {
      if (!missingService.has(sessionId)) {
        missingService.add(sessionId)
        warn(`look skipped for ${sessionId}: no sessionQuery.readSession`)
      }
      return
    }
    const recent = attemptsOf(sessionId, now())
    if (recent.length >= MAX_READ_ATTEMPTS) return
    recent.push(now())
    logReads.add(sessionId)
    warn(`look via readSession for ${sessionId} (attempt ${recent.length}/${MAX_READ_ATTEMPTS})`)
    const fail = (message) => {
      warn(message)
      // 失败/空会话不锁死：logReads 只表示「成功或进行中」，失败一律放行；
      // 真正的重试闸门是上面 10 分钟窗口内的 readAttempts（最多 2 次）。
      logReads.delete(sessionId)
    }
    inFlight.add(sessionId)
    try {
      timed(query.readSession(sessionId), readTimeoutMs)
        .then((read) => {
          if (read?.__timeout === true) {
            // 超时后底层回放还在跑：别再发第二份（峰值内存翻倍），本进程放弃该会话。
            zombie.add(sessionId)
            logReads.delete(sessionId)
            gaveUp.add(sessionId)
            notifyAll(sessionId)
            warn(`look timeout for ${sessionId} via readSession after ${readTimeoutMs}ms`)
            return
          }
          const events = Array.isArray(read?.events) ? read.events : []
          const seeded = seedFromEvents(sessionId, events, 'readSession')
          if (seeded) warn(`look: ${sessionId} context=${chats.get(sessionId)?.context ?? 0}`)
          else fail(`look empty for ${sessionId} via readSession: ${events.length} event(s)`)
        })
        .catch((error) => fail(`look failed for ${sessionId} via readSession: ${error?.message ?? error}`))
        .finally(() => inFlight.delete(sessionId))
    } catch (error) {
      inFlight.delete(sessionId)
      fail(`look failed for ${sessionId} via readSession: ${error?.message ?? error}`)
    }
  }

  // 没有活 Session 时（手机引擎的常态）没有 snapshot 可看，只能走 readSession。
  // 宿主每个 feed 只调一次 data()，所以这条链必须自己排定时器覆盖到读窗口之后：
  // 总窗口 1345s > READ_ATTEMPT_WINDOW_MS(600s)，失败后才能等到第 3 次机会。
  const LOG_RETRY_DELAYS = Array.isArray(options.logRetryDelays)
    ? options.logRetryDelays
    : [5000, 20000, 60000, 120000, 240000, 300000, 600000]
  const logChains = new Set()
  const pendingLog = new Set()
  const lookFromLog = (sessionId, attempt = 0, resume = false) => {
    if (disposed || typeof sessionId !== 'string') return
    if (attempt === 0 && !resume) {
      if (logChains.has(sessionId)) {
        // 链在跑：记下补跑，同时立刻给 collectFromLog 一次机会（服务可能刚就绪）。
        pendingLog.add(sessionId)
        collectFromLog(sessionId)
        return
      }
      logChains.add(sessionId)
    } else if (!logChains.has(sessionId)) {
      return
    }
    const done = () => {
      coolWaits.delete(`log:${sessionId}`)
      logChains.delete(sessionId)
      if (pendingLog.delete(sessionId)) lookFromLog(sessionId)
    }
    if (persisted.has(sessionId) && !approximate.has(sessionId)) {
      done()
      return
    }
    if (zombie.has(sessionId)) {
      done()
      return
    }
    const cached = chats.get(sessionId)
    if (cached !== undefined && (cached.context ?? 0) >= MIN_CONTEXT && !approximate.has(sessionId)) {
      done()
      return
    }
    if (backfillCooling(sessionId)) {
      // 冷却期间不结束链、也不消耗 attempt：排到冷却到期后再试。
      if (!scheduleCooling(() => lookFromLog(sessionId, attempt, true), sessionId, 'log')) done()
      return
    }
    collectFromLog(sessionId)
    if (attempt >= LOG_RETRY_DELAYS.length) {
      if (approximate.has(sessionId)) {
        gaveUp.add(sessionId)
        notifyAll(sessionId)
      }
      done()
      return
    }
    const timer = setTimeout(() => lookFromLog(sessionId, attempt + 1), LOG_RETRY_DELAYS[attempt])
    if (typeof timer?.unref === 'function') timer.unref()
  }
  // 兜底重试：手机侧实测大会话回放要 45–100 秒，旧的 1/3/10 秒共 14 秒必然落空。
  // 宿主每个 feed 只在创建时调一次 data()（feed 30s 无订阅者才停），所以链必须
  // 自己覆盖到 10 分钟读窗口之后：总窗口 1364s > READ_ATTEMPT_WINDOW_MS(600s)。
  const RETRY_DELAYS = [1000, 3000, 10000, 30000, 60000, 120000, 240000, 300000, 600000]
  const lookChains = new Set()
  const pendingLook = new Map()
  const look = (session, attempt = 0, resume = false) => {
    const id = session?.id
    if (disposed || typeof id !== 'string') return
    // 同一会话只跑一条重试链；新 feed 在链跑着时进来，等链结束再补跑一次。
    if (attempt === 0 && !resume) {
      if (lookChains.has(id)) {
        pendingLook.set(id, session)
        return
      }
      lookChains.add(id)
    } else if (!lookChains.has(id)) {
      return
    }
    const done = () => {
      coolWaits.delete(`look:${id}`)
      lookChains.delete(id)
      const next = pendingLook.get(id)
      if (next !== undefined) {
        pendingLook.delete(id)
        look(next)
      }
    }
    // store 里是精确值、且没被快照近似值顶掉：<20k 也不会出卡，不必再重放。
    if (persisted.has(id) && !approximate.has(id)) {
      done()
      return
    }
    if (zombie.has(id)) {
      done()
      return
    }
    const cached = chats.get(id)
    if (cached !== undefined && (cached.context ?? 0) >= MIN_CONTEXT && !approximate.has(id)) {
      done()
      return
    }
    // 快照是纯内存操作：先把近似值种出来，别让冷却把首屏也一起挡掉。
    // 种子永远是「近似值」（persist=false），所以种到门槛也不能结束链：继续读盘升级。
    seed(session)
    if (backfillCooling(id)) {
      if (!scheduleCooling(() => look(session, attempt, true), id, 'look')) done()
      return
    }
    // 每次 attempt 都试一次：回填占用中会由 inFlight 让位，回填失败后下一次重试仍能补读。
    collectFromLog(id)
    if (attempt >= RETRY_DELAYS.length) {
      if (approximate.has(id)) {
        gaveUp.add(id)
        notifyAll(id)
      }
      done()
      return
    }
    const timer = setTimeout(() => look(session, attempt + 1), RETRY_DELAYS[attempt])
    if (typeof timer?.unref === 'function') timer.unref()
  }

  // 历史会话回填：点开过的会话靠 data()/look()，没点开过的靠这趟后台任务。
  // 只在 dshGo 注入回调里启动，桌面宿主没有这个面，不会去扫桌面会话。
  const collector = createCollector({
    query: () => safeService(ctx, 'sessionQuery'),
    seed: (sessionId, events, source) => seedFromEvents(sessionId, events, source),
    // 只跳过已落盘的精确值：内存里的快照近似值还要靠回填升级。
    has: (sessionId) => persisted.has(sessionId),
    flush: () => store.flush(),
    onEmpty: markEmpty,
    inFlight,
    // 交互侧超时放弃的会话，回填也别再发第二份（大会话回放峰值内存翻倍）。
    muted: zombie,
    // 回填超时只冷却 10 分钟：交互侧之后仍可尝试，不能把大会话永久静音。
    onTimeout: (id) => backfillCool.set(id, now() + backfillCooldownMs),
    onLog: warn,
    gapMs: options.collectGapMs,
    budgetMs: options.collectBudgetMs,
    maxSessions: options.collectMaxSessions,
    readTimeoutMs: options.collectReadTimeoutMs,
    retryDelayMs: options.collectRetryDelayMs,
    now,
  })

  ctx.on('session/event', (session, event) => {
    if (typeof session?.id === 'string') absorb(session.id, event)
  })

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.banner('cost', {
      data: (scope, emit) => {
        const sessionId = scope?.sessionId
        // chatSet 会 notify 所有 listener；push 里又可能 look→seed→chatSet，
        // 不加重入守卫就会同步递归（活会话上下文 1000–20000 时必现）。
        let pushing = false
        const push = () => {
          if (pushing) return
          pushing = true
          try {
            if (typeof sessionId !== 'string') {
              emit(null)
              return
            }
            const chat = chats.get(sessionId)
            warn(`data for ${sessionId}: ${chat === undefined ? 'miss' : `cache context=${chat.context ?? 0}`}`)
            // 缓存缺失或还不到出卡门槛时，说明上次种的是「会话刚打开时不完整的回放」，
            // 不能直接吃缓存返回 null：先看活会话快照，再走 readSession 磁盘回放兜底。
            // 例外：store 里已是精确值（且没被快照近似值顶掉）→ <20k 不会出卡，别再重放。
            if (chat === undefined || (chat.context ?? 0) < MIN_CONTEXT) {
              if (persisted.has(sessionId) && !approximate.has(sessionId)) {
                // 精确值，无需动作；但若活会话快照比 store 新，说明该值已陈旧，降级重算。
                const live = safeSession(ctx, sessionId)
                if (live !== undefined && latestUsageTime(live) > (chat?.lastAt ?? 0)) {
                  persisted.delete(sessionId)
                  look(live)
                }
              } else {
                const session = safeSession(ctx, sessionId)
                if (session !== undefined) look(session)
                else lookFromLog(sessionId)
              }
            }
            const known = chats.get(sessionId)
            // ≥20k 的快照近似值已经能出卡，但可能少报：读一次盘升级成精确值。
            // 放在 look 之后判断，首屏 seed 出来的近似值也能走到这里。
            if (known !== undefined && (known.context ?? 0) >= MIN_CONTEXT && approximate.has(sessionId)) {
              collectFromLog(sessionId)
            }
            const card = cardFor(known, now(), {
              holidays,
              dismissed: dismissed.get(sessionId),
              approximate: approximate.has(sessionId),
              abandoned: gaveUp.has(sessionId),
            })
            if (card === null) {
              // 手机侧要求：null 时把原值一起打出来，别让「切换快」和「数据慢」分不清。
              warn(
                `card null for ${sessionId}: context=${known?.context ?? 0} min=${MIN_CONTEXT} idle=${known === undefined ? 'n/a' : now() - known.lastAt}`,
              )
            }
            emit(card)
          } finally {
            pushing = false
          }
        }
        try {
          push()
        } catch (error) {
          // 宿主 emit 抛错不能把 data() 的异常带回调用方。
          warn(`data failed for ${sessionId}: ${error?.message ?? error}`)
        }
        listeners.add(push)
        return () => listeners.delete(push)
      },
      actions: {
        open: () => [{ type: 'command', name: 'new' }],
        dismiss: (scope) => {
          const sessionId = scope?.sessionId
          const chat = typeof sessionId === 'string' ? chats.get(sessionId) : undefined
          if (chat !== undefined && typeof sessionId === 'string') {
            const bucket = Math.round(chat.context / 20_000)
            const seen = dismissed.get(sessionId) ?? new Set()
            seen.add(bucket)
            dismissed.set(sessionId, seen)
          }
          notifyAll(sessionId)
          return []
        },
      },
    })
    // 首屏稳定后再跑历史回填；已有缓存的会话会被跳过，杀进程后下次续跑。
    collector.start(options.collectStartDelayMs)
  })

  // 退出时把防抖中的缓存立刻落盘（没有 dispose 事件的宿主直接跳过）。
  try {
    ctx.on('dispose', () => {
      disposed = true
      collector.cancel()
      store.close()
      listeners.clear()
      lookChains.clear()
      logChains.clear()
      pendingLook.clear()
      pendingLog.clear()
    })
  } catch {
    /* 旧版 cordis 没有 dispose 事件 */
  }
}

function safeSession(ctx, sessionId) {
  try {
    return ctx.get('sessions')?.get?.(sessionId)
  } catch {
    return undefined
  }
}

function safeService(ctx, name) {
  try {
    const value = ctx?.[name]
    if (value !== undefined && value !== null) return value
  } catch {
    /* not injected */
  }
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}
