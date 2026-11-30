import test from 'node:test'
import assert from 'node:assert/strict'
import { cardFor, compact, isPeak, money, priceAt, sinceText } from '../lib/index.js'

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
