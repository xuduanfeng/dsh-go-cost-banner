import test from 'node:test'
import assert from 'node:assert/strict'
import { apply, cardFor, compact, isPeak, money, priceAt, sinceText } from '../lib/index.js'

// Beijing = UTC+8. 2026-11-26 is a Thursday; 2026-11-28 a Saturday.
const at = (iso) => Date.parse(iso)

test('peak is Beijing weekdays 09–12 and 14–18, never on a weekend', () => {
  assert.equal(isPeak(at('2026-11-26T01:30:00Z')), true) // 09:30 Thu
  assert.equal(isPeak(at('2026-11-26T04:00:00Z')), false) // 12:00 Thu
  assert.equal(isPeak(at('2026-11-26T06:00:00Z')), true) // 14:00 Thu
  assert.equal(isPeak(at('2026-11-26T10:00:00Z')), false) // 18:00 Thu
  assert.equal(isPeak(at('2026-11-28T02:00:00Z')), false) // 10:00 Sat
  assert.equal(isPeak(at('2026-10-01T02:00:00Z')), false) // National Day
})

test('peak is exactly double the off-peak price', () => {
  const off = priceAt('deepseek-flash', at('2026-11-26T00:00:00Z')) // 08:00 Thu
  const on = priceAt('deepseek-flash', at('2026-11-26T02:00:00Z')) // 10:00 Thu
  assert.deepEqual([off.miss, off.hit, off.output], [1, 0.02, 4])
  assert.deepEqual([on.miss, on.hit, on.output], [2, 0.04, 8])
  assert.equal(priceAt('deepseek-v4-pro', at('2026-11-26T02:00:00Z')).miss, 9)
})

test('numbers read like the desktop card', () => {
  assert.equal(compact(105_000), '105k')
  assert.equal(compact(8_400), '8.4k')
  assert.equal(compact(512), '512')
  assert.equal(sinceText(30_000), '刚刚还在用')
  assert.equal(sinceText(14 * 60_000), '14 分钟前')
  assert.equal(sinceText(3 * 3600_000), '3 小时前')
  assert.equal(money(0.001), '<0.01')
})

test('a small chat that was just used says nothing', () => {
  const now = at('2026-11-26T00:10:00Z')
  assert.equal(cardFor({ context: 10_000, model: 'deepseek-flash', lastAt: now - 60_000 }, now), null)
})

test('a big chat says what it costs to stay, at the price of the moment', () => {
  const now = at('2026-11-26T02:00:00Z') // 10:00 Thu, peak
  const card = cardFor({ context: 105_000, model: 'deepseek-flash', lastAt: now - 60_000 }, now)
  assert.match(card.text, /本会话上下文 ≈ 105k token · 刚刚还在用 · 若缓存失效约 0\.21 元/)
  assert.match(card.note, /新开约 <0\.01 元 · 高峰价/)
  assert.equal(card.tone, 'warn')
  assert.deepEqual(card.actions.map((a) => a.id), ['open', 'dismiss'])
})

test('the same chat off-peak costs half', () => {
  const now = at('2026-11-26T00:10:00Z') // 08:10 Thu, off-peak
  const card = cardFor({ context: 105_000, model: 'deepseek-flash', lastAt: now - 60_000 }, now)
  assert.match(card.text, /若缓存失效约 0\.11 元/)
  assert.match(card.note, /空闲价/)
  assert.equal(card.tone, 'muted')
})

test('a cold small chat may speak once it has been quiet for 12 hours', () => {
  const now = at('2026-11-26T10:00:00Z')
  assert.ok(cardFor({ context: 30_000, model: 'deepseek-flash', lastAt: now - 13 * 3600_000 }, now))
})

test('a dismissed bucket stays quiet until the context grows a step', () => {
  const now = at('2026-11-26T00:10:00Z')
  const dismissed = new Set([5]) // round(105k / 20k) = 5
  assert.equal(cardFor({ context: 105_000, model: 'deepseek-flash', lastAt: now - 60_000 }, now, { dismissed }), null)
  assert.ok(cardFor({ context: 125_000, model: 'deepseek-flash', lastAt: now - 60_000 }, now, { dismissed }))
})

test('an estimated card says so, on both lines', () => {
  const now = at('2026-11-26T00:10:00Z') // 08:10 Thu, off-peak
  const card = cardFor({ context: 105_000, model: undefined, lastAt: now - 60_000, estimated: true }, now)
  assert.match(card.text, /若缓存失效约 0\.11 元（估算）/)
  assert.match(card.note, /无 usage 记录，按历史文本估算/)
})

test('a transcript with no usage at all is estimated from its text', () => {
  const now = at('2026-11-26T00:10:00Z')
  // 90k chars / 3 chars-per-token = 30k tokens: past MIN_CONTEXT, below BIG_CONTEXT.
  const events = [{ time: now - 13 * 3600_000, data: { message: { content: '字'.repeat(90_000) } } }]
  const session = { id: 's-est', snapshotEvents: () => events }
  let dataFn
  const ctx = {
    on() {},
    inject(_deps, fn) {
      fn(Object.assign(Object.create(ctx), { dshGo: { banner(_id, options) { dataFn = options.data } } }))
    },
    get(name) {
      return name === 'sessions' ? { get: () => session } : undefined
    },
  }
  apply(ctx, { now: () => now })
  let card
  dataFn({ sessionId: 's-est' }, (value) => { card = value })
  assert.ok(card, 'expected a card for a long imported transcript')
  assert.match(card.text, /本会话上下文 ≈ 30k token.*（估算）/)
  assert.match(card.note, /无 usage 记录，按历史文本估算/)
})

test('retries snapshotEvents when the first read throws', async () => {
  const now = at('2026-11-26T00:10:00Z')
  // 502,816 = 4083 + 493440 + 0 + 5293, the real number from 美以伊战争 (seq 915).
  const events = [
    {
      type: 'assistant/message',
      time: now - 11 * 24 * 3600_000,
      data: { usage: { inputTokens: 4083, cacheReadTokens: 493440, cacheWriteTokens: 0, outputTokens: 5293 } },
    },
  ]
  let calls = 0
  const session = {
    id: 's-retry',
    snapshotEvents() {
      calls += 1
      if (calls === 1) throw new Error('session not ready')
      return events
    },
  }
  let dataFn
  const ctx = {
    on() {},
    inject(_deps, fn) {
      fn(Object.assign(Object.create(ctx), { dshGo: { banner(_id, options) { dataFn = options.data } } }))
    },
    get(name) {
      return name === 'sessions' ? { get: () => session } : undefined
    },
  }
  apply(ctx, { now: () => now })
  const seen = []
  dataFn({ sessionId: 's-retry' }, (value) => seen.push(value))
  assert.equal(seen.at(-1), null, 'the first emit has no card yet')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.ok(calls >= 2, 'expected a retry')
  assert.ok(seen.at(-1), 'expected a card after the retry')
  assert.match(seen.at(-1).text, /≈ 503k token/)
})

test('defers a too-small estimate and retries until the transcript is ready', async () => {
  const now = at('2026-11-26T00:10:00Z')
  const ready = [
    {
      type: 'assistant/message',
      time: now - 11 * 24 * 3600_000,
      data: { usage: { inputTokens: 4083, cacheReadTokens: 493440, cacheWriteTokens: 0, outputTokens: 5293 } },
    },
  ]
  // 会话刚打开时只回放了这一小段；不能把它当成有效估算缓存下来。
  const partial = [{ type: 'assistant/message', time: now - 1000, data: { message: { content: 'hi' } } }]
  let calls = 0
  const session = {
    id: 's-partial',
    snapshotEvents() {
      calls += 1
      return calls === 1 ? partial : ready
    },
  }
  let dataFn
  const ctx = {
    on() {},
    inject(_deps, fn) {
      fn(Object.assign(Object.create(ctx), { dshGo: { banner(_id, options) { dataFn = options.data } } }))
    },
    get(name) {
      return name === 'sessions' ? { get: () => session } : undefined
    },
  }
  apply(ctx, { now: () => now })
  const seen = []
  dataFn({ sessionId: 's-partial' }, (value) => seen.push(value))
  assert.equal(seen.at(-1), null, 'no card for the partial transcript')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  assert.ok(calls >= 2, 'expected a retry after a too-small estimate')
  assert.ok(seen.at(-1), 'expected a card once the transcript is ready')
  assert.match(seen.at(-1).text, /≈ 503k token/)
})

test('logs and stays quiet when snapshotEvents keeps throwing', async () => {
  const now = at('2026-11-26T00:10:00Z')
  const session = {
    id: 's-broken',
    snapshotEvents() {
      throw new Error('boom')
    },
  }
  let dataFn
  const ctx = {
    on() {},
    inject(_deps, fn) {
      fn(Object.assign(Object.create(ctx), { dshGo: { banner(_id, options) { dataFn = options.data } } }))
    },
    get(name) {
      return name === 'sessions' ? { get: () => session } : undefined
    },
  }
  const warnings = []
  const original = console.warn
  console.warn = (...args) => warnings.push(args.join(' '))
  try {
    apply(ctx, { now: () => now })
    const seen = []
    dataFn({ sessionId: 's-broken' }, (value) => seen.push(value))
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(seen.at(-1), null, 'no card when the transcript cannot be read')
    assert.ok(
      warnings.some((line) => line.includes('look failed for s-broken')),
      `expected a look failure log, got: ${warnings.join(' | ')}`,
    )
  } finally {
    console.warn = original
  }
})

