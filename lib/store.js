// 会话上下文长度的本地缓存。
//
// 手机引擎不常驻「活 Session」：会话刚打开时 snapshotEvents() 只回放了一小段，
// 卡片要等 45–100 秒才拿得到完整 usage（实测 155k/160k token 的会话）。把算出来的
// 长度落到插件自己的小 JSON 里，重启后第一屏直接出卡，不用再等回放。
//
// 只写插件自己的文件：tmp 写 + rename 原子替换；读失败/坏文件一律降级为空缓存。
// 格式带版本号，DSH 内部事件结构变化时解析失败即忽略，不影响卡片回退到实时计算。
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const STORE_VERSION = 1
/** OHOS 沙箱里 App 自己的可写目录（cost-banner.log 也在这里）。 */
export const STORE_PATH = '/data/storage/el2/base/files/cost-banner-state.json'

const validEntry = (value) => {
  if (value === null || typeof value !== 'object') return false
  // empty 条目表示「读完整份日志也没有可用 usage」：落终态，避免每次启动重读。
  if (!(Number.isFinite(value.context) && value.context > 0) && value.empty !== true) return false
  if (!(Number.isFinite(value.lastAt) && value.lastAt > 0)) return false
  return true
}

/**
 * 同步读入缓存，之后 set() 走 1.5 秒防抖的原子落盘。
 * @param {{ path?: string, debounceMs?: number, onLog?: (message: string) => void }} [options]
 */
export function createStore(options = {}) {
  const path = typeof options.path === 'string' && options.path !== '' ? options.path : STORE_PATH
  const debounceMs = Number.isFinite(options.debounceMs) ? options.debounceMs : 1500
  const onLog = typeof options.onLog === 'function' ? options.onLog : () => {}

  const state = { v: STORE_VERSION, sessions: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.v === STORE_VERSION && parsed.sessions && typeof parsed.sessions === 'object') {
      let kept = 0
      for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
        if (typeof sessionId !== 'string' || !validEntry(entry)) continue
        state.sessions[sessionId] = {
          context: Math.round(entry.context ?? 0),
          ...(typeof entry.model === 'string' && entry.model !== '' ? { model: entry.model } : {}),
          lastAt: entry.lastAt,
          ...(entry.estimated === true ? { estimated: true } : {}),
          ...(entry.empty === true ? { empty: true } : {}),
        }
        kept += 1
      }
      if (kept > 0) onLog(`store loaded: ${kept} session(s) from ${path}`)
    } else {
      onLog(`store ignored: unexpected shape at ${path}`)
    }
  } catch (error) {
    // ENOENT 是第一次装插件，属正常；其它错误也降级，不阻塞启动。
    if (error?.code !== 'ENOENT') onLog(`store unreadable (${error?.code ?? error?.message}): ${path}`)
  }

  let timer
  let dirty = false
  let disabled = false
  // 热重载插件时旧实例会在 dispose 后继续被定时器/迟到回调调用；close 后一律不再写，
  // 否则旧实例的整份 state 会把新实例刚写的条目覆盖掉。
  let closed = false

  const flush = () => {
    if (closed || !dirty || disabled) return
    dirty = false
    try {
      // 不 mkdir：OHOS 的 files 目录本来就在；桌面宿主误装时不要真的造出 X:\data\...
      if (!existsSync(dirname(path))) {
        disabled = true
        onLog(`store disabled: directory missing (${dirname(path)})`)
        return
      }
      const tmp = `${path}.tmp`
      writeFileSync(tmp, JSON.stringify(state), 'utf8')
      renameSync(tmp, path)
    } catch (error) {
      dirty = true
      onLog(`store write failed: ${error?.message ?? error}`)
    }
  }

  const schedule = () => {
    dirty = true
    if (timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      flush()
    }, debounceMs)
    // 不让缓存写入把进程钉住（Windows/Node 有 unref，鸿蒙侧没有就跳过）。
    if (typeof timer?.unref === 'function') timer.unref()
  }

  return {
    path,
    /** 已读入的条目（sessionId -> entry），apply() 用它预热内存表。 */
    snapshot: () => state.sessions,
    get: (sessionId) => (typeof sessionId === 'string' ? state.sessions[sessionId] : undefined),
    set: (sessionId, value) => {
      if (closed) return
      if (typeof sessionId !== 'string' || value === undefined || value === null) return
      if (!validEntry(value)) return
      state.sessions[sessionId] = {
        context: Math.round(value.context ?? 0),
        ...(typeof value.model === 'string' && value.model !== '' ? { model: value.model } : {}),
        lastAt: value.lastAt,
        ...(value.estimated === true ? { estimated: true } : {}),
        ...(value.empty === true ? { empty: true } : {}),
      }
      schedule()
    },
    flush,
    close: () => {
      if (closed) return
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      flush()
      closed = true
    },
  }
}
