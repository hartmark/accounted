import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Sessions } from './sessions.mjs'

const tick = () => new Promise(resolve => setImmediate(resolve))

test('a start cancelled while Chromium opens keeps its slot until that browser has closed', async () => {
  const pending = []
  const browsers = []
  const adapter = { open: () => new Promise(resolve => { pending.push(resolve) }).then(() => {
    const browser = { closed: false, close: async () => { browser.closed = true } }
    browsers.push(browser)
    return browser
  }) }
  const sessions = new Sessions(adapter, { max: 2 })
  const first = await sessions.create('owner-a', '5566778899')
  await sessions.remove(first.id, 'owner-a')
  // The same owner cannot start again while that browser is still opening.
  await assert.rejects(sessions.create('owner-a', '5566778899'), { code: 'BUSY' })
  await sessions.create('owner-b', '5566778899')
  // The cancelled opening still holds its slot: max 2 is reached.
  await assert.rejects(sessions.create('owner-c', '5566778899'), { code: 'CAPACITY' })
  pending[0]()
  for (let i = 0; i < 5; i++) await tick()
  assert.equal(browsers[0].closed, true)
  const again = await sessions.create('owner-a', '5566778899')
  assert.equal(again.state, 'starting')
  pending.slice(1).forEach(resolve => resolve())
  await sessions.close()
})

test('another payment continues in the open login under a new session id', async () => {
  let opened = 0, idle = true, closed = 0
  const taken = []
  let release; const gate = new Promise(resolve => { release = resolve })
  const sessions = new Sessions({ pay: { open: async () => { opened++; await gate; return { handOver: o => idle && Boolean(taken.push(o.paymentOrderId)), close: async () => { closed++ } } } },
    other: { open: async () => ({ close: async () => {} }) } })
  const first = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'one' })
  // Still opening: nothing to hand over yet.
  await assert.rejects(sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'two' }), { code: 'SESSION_ACTIVE' })
  release()
  await sessions.get(first.id, 'owner').opening
  assert.equal((await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'one' })).id, first.id)
  idle = false
  await assert.rejects(sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'two' }), { code: 'SESSION_ACTIVE' })
  idle = true
  await assert.rejects(sessions.create('owner', '5566778899', 'other', { paymentOrderId: 'two' }), { code: 'SESSION_ACTIVE' })
  const second = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'two' })
  assert.notEqual(second.id, first.id); assert.equal(opened, 1); assert.deepEqual(taken, ['two'])
  assert.throws(() => sessions.get(first.id, 'owner'), { code: 'NOT_FOUND' })
  sessions.get(second.id, 'owner').state = 'failed'
  const third = await sessions.create('owner', '5566778899', 'pay', { paymentOrderId: 'three' })
  await sessions.get(third.id, 'owner').opening
  assert.equal(opened, 2); assert.equal(closed, 1)
  await sessions.close(); assert.equal(closed, 2)
})
