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
