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

import { appendFileSync } from 'node:fs'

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
export function cardFor(chat, at, { holidays = DEFAULT_HOLIDAYS, dismissed } = {}) {
  if (chat === null || chat === undefined) return null
  const { context, model, lastAt } = chat
  if (!(context >= MIN_CONTEXT)) return null
  const idle = at - lastAt
  if (context < BIG_CONTEXT && idle < COLD_AFTER_MS) return null
  const bucket = Math.round(context / 20_000)
  if (dismissed?.has(bucket)) return null
  const estimated = chat.estimated === true
  const price = priceAt(model, at, holidays)
  const missCost = (context * price.miss) / 1e6
  const handoff = (ESTIMATE_TOKENS * price.miss) / 1e6
  const fresh = handoff + (ESTIMATE_TOKENS * price.hit) / 1e6
  return {
    text: `本会话上下文 ≈ ${compact(context)} token · ${sinceText(idle)} · 若缓存失效约 ${money(missCost)} 元${estimated ? '（估算）' : ''}`,
    note: `新开约 ${money(fresh)} 元 · ${price.peak ? '高峰价' : '空闲价'}${estimated ? ' · 无 usage 记录，按历史文本估算' : ''}`,
    icon: 'wallet',
    tone: price.peak ? 'warn' : 'muted',
    actions: [
      { id: 'open', label: '新开会话' },
      { id: 'dismiss', label: '知道了' },
    ],
  }
}

export const name = 'dsh-go-cost-banner'

/** @param {{ now?: () => number, holidays?: string[] }} [options] for tests */
export function apply(ctx, options = {}) {
  const now = options.now ?? (() => Date.now())
  const holidays = options.holidays ?? DEFAULT_HOLIDAYS
  /** sessionId -> { context, model, lastAt } */
  const chats = new Map()
  /** sessionId -> buckets the user sent away. */
  const dismissed = new Map()
  const listeners = new Set()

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

  const chatSet = (sessionId, value) => {
    chats.set(sessionId, value)
    for (const notify of listeners) notify(sessionId)
  }

  /**
   * Seed one chat's card from the tail of its history.
   *
   * `snapshotEvents()` hands back the whole transcript, and a long session can
   * carry hundreds of events; walking it front to back (and notifying on every
   * usage event) is what made the card appear seconds after the chat opened.
   * Only the newest usage matters for the card, so read backwards and stop at
   * the first one. No listener notification: the caller emits right after.
   */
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

  const warn = (message) => {
    // 三写：ctx.logger 进 DSH 日志；console.warn 进引擎日志；再落一份到 App files
    // （/data/storage/el2/base/files/cost-banner.log，hdc 与 App 都能读）。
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
      appendFileSync('/data/storage/el2/base/files/cost-banner.log', `${new Date().toISOString()} ${line}\n`)
    } catch {
      /* not on OHOS, or no access */
    }
  }

  // 从会话历史里种一张卡。返回 false 表示这次没种上（可重试）。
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
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const found = usageOf(events[i])
        if (found === undefined) continue
        chats.set(session.id, {
          context: found.context,
          model: found.model ?? chats.get(session.id)?.model,
          lastAt: found.lastAt ?? now(),
        })
        return true
      }
      const estimated = estimateOf(events)
      if (estimated !== undefined) {
        // 会话刚打开时 snapshotEvents 可能只回放了一小段；这种「很小」的估算
        // 不能当成有效结果写进缓存，否则再也不会重试，卡片要等下一个事件才出来。
        if ((estimated.context ?? 0) >= MIN_READY_TOKENS) {
          chats.set(session.id, estimated)
          return true
        }
        warn(`look deferred for ${session.id}: only ${estimated.context ?? 0} tokens, transcript not ready`)
        return false
      }
      return false
    } catch (error) {
      warn(`look failed for ${session?.id}: ${error?.message ?? error}`)
      return false
    }
  }

  // 首次打开时会话数据可能还没就绪：失败就短延时重试（200ms / 1s）。
  // 会话刚打开时 snapshotEvents 可能还没就绪；1s/3s/10s 指数退避，
  // 总窗口约 14s，比最初的 200ms/1s 更能扛住大会话回放。
  const RETRY_DELAYS = [1000, 3000, 10000]
  const look = (session, attempt = 0) => {
    if (seed(session)) {
      // 第一次是同步的，调用方紧接着会 emit；重试成功需要主动唤醒卡片。
      if (attempt > 0) for (const notify of listeners) notify(session.id)
      return
    }
    if (attempt >= RETRY_DELAYS.length) return
    setTimeout(() => look(session, attempt + 1), RETRY_DELAYS[attempt])
  }

  ctx.on('session/event', (session, event) => absorb(session.id, event))

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.banner('cost', {
      data: (scope, emit) => {
        const sessionId = scope?.sessionId
        const push = () => {
          if (typeof sessionId !== 'string') return emit(null)
          const chat = chats.get(sessionId)
          warn(`data for ${sessionId}: ${chat === undefined ? 'miss' : `cache context=${chat.context ?? 0}`}`)
          // 缓存的上下文还不到出卡门槛时，说明之前种的是「会话刚打开时不完整的回放」，
          // 不能直接吃缓存返回 null，要重新 look（look 内部有 1s/3s/10s 重试）。
          if (chat === undefined || (chat.context ?? 0) < MIN_CONTEXT) {
            const session = safeSession(ctx, sessionId)
            if (session !== undefined) look(session)
          }
          const known = chats.get(sessionId)
          const card = cardFor(known, now(), { holidays, dismissed: dismissed.get(sessionId) })
          if (card === null) warn(`card null for ${sessionId}: context=${known?.context ?? 0}`)
          emit(card)
        }
        push()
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
          for (const notify of listeners) notify(sessionId)
          return []
        },
      },
    })
  })
}

function safeSession(ctx, sessionId) {
  try {
    return ctx.get('sessions')?.get?.(sessionId)
  } catch {
    return undefined
  }
}
