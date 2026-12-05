// 历史会话的回填：把所有会话的上下文长度算一遍，写进 store。
//
// 为什么需要单独一趟：卡片只在「打开某个会话」时才算，用户没点开过的历史会话
// 永远不知道缓存失效要花多少钱。手机引擎不常驻活 Session，批量读取只能走
// sessionQuery.listSessions() + readSession()（从磁盘回放整份日志）。
//
// 纪律（手机侧实测 + 报告 2/2）：
// - 纯后台：apply 后延迟启动，不阻塞首屏；
// - 一次只读一个会话，会话之间留间隔；
// - 每算完一个就落盘，进度就是 store 里的条目，杀进程后可断点续跑；
// - 有总时长预算，超时留到下次启动继续；
// - 已有缓存的会话直接跳过，不重复回放。
const DEFAULT_GAP_MS = 250
// 预算按"还能不能再开一次读"来判（见循环内 now-started+readTimeout > budget），
// 所以这里要大于单读超时：一次回填最多跑 budgetMs，不会因最后一次读拖到预算 2 倍。
const DEFAULT_BUDGET_MS = 300_000
const DEFAULT_START_DELAY_MS = 3_000
// 回填单读上限 200s：交互侧重试链总窗口 764s，回填卡死时交互侧还有机会补读；
// 回填超时只冷却 10 分钟（onTimeout），不会把大会话永久静音。
const DEFAULT_READ_TIMEOUT_MS = 200_000

const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  if (typeof timer?.unref === 'function') timer.unref()
})

/**
 * @param {{
 *   query: { listSessions?: (signal?: AbortSignal) => Promise<any[]>, readSession?: (id: string) => Promise<any> } | (() => any),
 *   seed: (sessionId: string, events: any[], source: string) => boolean,
 *   has: (sessionId: string) => boolean,
 *   flush?: () => void,
 *   inFlight?: Set<string>, muted?: Set<string>, onTimeout?: (sessionId: string) => void,
 *   onLog?: (message: string) => void,
 *   gapMs?: number, budgetMs?: number, maxSessions?: number, readTimeoutMs?: number, retryDelayMs?: number, now?: () => number,
 * }} options
 */
export function createCollector(options) {
  const queryOf = () => (typeof options.query === 'function' ? options.query() : options.query)
  const seed = options.seed
  const has = options.has
  const flush = options.flush ?? (() => {})
  // 读完整份日志也没有可用 usage 的会话：落终态，下次回填直接跳过。
  const onEmpty = typeof options.onEmpty === 'function' ? options.onEmpty : () => {}
  const inFlight = options.inFlight ?? new Set()
  // 交互侧超时/放弃的会话（与 index 的 zombie 共用）：回填不再发第二份重放。
  const muted = options.muted ?? new Set()
  const onLog = options.onLog ?? (() => {})
  const gapMs = Number.isFinite(options.gapMs) ? options.gapMs : DEFAULT_GAP_MS
  const budgetMs = Number.isFinite(options.budgetMs) ? options.budgetMs : DEFAULT_BUDGET_MS
  const maxSessions = Number.isFinite(options.maxSessions) ? options.maxSessions : 200
  const readTimeoutMs = Number.isFinite(options.readTimeoutMs) ? options.readTimeoutMs : DEFAULT_READ_TIMEOUT_MS
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? options.retryDelayMs : 10_000
  const now = options.now ?? (() => Date.now())

  // readSession 没有 AbortSignal：单次回放卡死时要能放弃，否则 running/inFlight 永久占位。
  const timed = (promise) => {
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), readTimeoutMs)
      if (typeof timer?.unref === 'function') timer.unref()
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
  }

  let running = false
  let cancelled = false
  let scheduled = false

  /** 后台回填一趟；重复调用会被忽略。返回本次统计，便于测试。 */
  const run = async () => {
    if (running) return undefined
    const query = queryOf()
    if (typeof query?.listSessions !== 'function' || typeof query?.readSession !== 'function') {
      onLog('collect skipped: no sessionQuery.listSessions/readSession')
      return undefined
    }
    running = true
    cancelled = false
    const started = now()
    const stats = { total: 0, pending: 0, read: 0, empty: 0, failed: 0, skipped: 0, timedOut: 0, budgetHit: false }
    try {
      const records = await query.listSessions()
      if (!Array.isArray(records)) {
        onLog('collect skipped: listSessions did not return an array')
        return stats
      }
      const pending = []
      for (const record of records) {
        const id = record?.header?.id
        if (typeof id !== 'string') continue
        if (has(id) || inFlight.has(id)) stats.skipped += 1
        else pending.push(id)
      }
      stats.total = records.length
      stats.pending = pending.length
      onLog(`collect start: ${records.length} session(s), ${pending.length} to backfill`)

      for (const id of pending.slice(0, maxSessions)) {
        if (cancelled) break
        // 用户在回填途中打开的会话已经由 data() 读过，别白读第二遍。
        if (has(id) || inFlight.has(id) || muted.has(id)) {
          stats.skipped += 1
          continue
        }
        // 预算要覆盖"这次读本身"：否则可以在 t=179s 起一次 200s 的读，跑到 379s。
        if (now() - started + readTimeoutMs > budgetMs) {
          stats.budgetHit = true
          onLog(`collect budget reached after ${stats.read + stats.empty + stats.failed} session(s)`)
          break
        }
        inFlight.add(id)
        try {
          const snapshot = await timed(query.readSession(id))
          if (snapshot?.__timeout === true) {
            stats.timedOut += 1
            // 回填超时只冷却（onTimeout），不永久静音：大会话正是最该出卡的那批。
            if (typeof options.onTimeout === 'function') options.onTimeout(id)
            else muted.add(id)
            onLog(`collect timeout for ${id} after ${readTimeoutMs}ms, stop this run`)
            break
          }
          const events = Array.isArray(snapshot?.events) ? snapshot.events : []
          if (events.length === 0) {
            // 0 事件可能只是日志正在落盘/轮转的瞬时结果：不落终态，下轮再试。
            stats.empty += 1
            onLog(`collect empty: ${id} 0 event(s), will retry`)
          } else {
            const written = seed(id, events, 'backfill')
            if (written) {
              stats.read += 1
              flush()
              onLog(`collect: ${id} context=${written?.context ?? '?'}${written?.estimated === true ? ' (estimated)' : ''}`)
            } else {
              stats.empty += 1
              onEmpty(id)
              flush()
              onLog(`collect empty: ${id} ${events.length} event(s), no usable usage`)
            }
          }
        } catch (error) {
          stats.failed += 1
          onLog(`collect failed for ${id}: ${error?.message ?? error}`)
        } finally {
          inFlight.delete(id)
        }
        await sleep(gapMs)
      }
      onLog(
        `collect done: read ${stats.read}, empty ${stats.empty}, failed ${stats.failed}, timeout ${stats.timedOut}, skipped ${stats.skipped}${stats.budgetHit ? ' (budget)' : ''}`,
      )
      return stats
    } catch (error) {
      onLog(`collect failed: ${error?.message ?? error}`)
      return stats
    } finally {
      running = false
    }
  }

  const cancel = () => {
    cancelled = true
  }

  let startAttempts = 0
  const start = (delayMs = DEFAULT_START_DELAY_MS) => {
    if (scheduled) return undefined
    scheduled = true
    const timer = setTimeout(async () => {
      if (cancelled) return
      scheduled = false
      const stats = await run()
      // 服务还没注入（热装/引擎启动竞态）时本轮什么都没读，隔 10 秒再试，最多 2 次；
      // 否则这次 dshGo 注入就成了唯一机会，回填可能整趟不跑。
      if (stats === undefined && !cancelled && startAttempts < 2) {
        startAttempts += 1
        start(retryDelayMs)
      }
    }, delayMs)
    if (typeof timer?.unref === 'function') timer.unref()
    return timer
  }

  return { run, start, cancel, isRunning: () => running }
}
