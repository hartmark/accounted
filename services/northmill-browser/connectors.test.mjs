import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CONNECTORS } from './connectors.mjs'

test('every connector has the shared shape', () => {
  assert.deepEqual(Object.keys(CONNECTORS).sort(), ['avanza', 'hallon', 'northmill'])
  for (const [id, c] of Object.entries(CONNECTORS)) {
    assert.equal(c.id, id)
    assert.equal(typeof c.Adapter.prototype.open, 'function')
    assert.ok(['csv', 'json'].includes(c.fileType))
    assert.equal(typeof c.parseOptions, 'function')
  }
})

test('each connector checks its own options', () => {
  assert.throws(() => CONNECTORS.avanza.parseOptions({}), { code: 'ACCOUNT_NUMBER_REQUIRED' })
  assert.deepEqual(CONNECTORS.avanza.parseOptions({ accountNumber: '3100456', fromDate: '2026-11-29' }), { accountNumber: '3100456', fromDate: '2026-11-29' })
  assert.deepEqual(CONNECTORS.avanza.parseOptions({ accountNumber: '12345' }), { accountNumber: '12345' })
  assert.throws(() => CONNECTORS.avanza.parseOptions({ accountNumber: '123' }), { code: 'ACCOUNT_NUMBER_REQUIRED' })
  assert.throws(() => CONNECTORS.avanza.parseOptions({ accountNumber: '3100456', fromDate: 'x' }), { code: 'INVALID_FROM_DATE' })
  assert.deepEqual(CONNECTORS.hallon.parseOptions({ fromDate: '2026-11-29', knownNumbers: ['80000001'] }), { fromDate: '2026-11-29', knownNumbers: ['80000001'] })
  assert.throws(() => CONNECTORS.hallon.parseOptions({ knownNumbers: ['x'] }), { code: 'INVALID_KNOWN_NUMBERS' })
  assert.throws(() => CONNECTORS.hallon.parseOptions({ fromDate: 'x' }), { code: 'INVALID_FROM_DATE' })
  assert.deepEqual(CONNECTORS.northmill.parseOptions({}), {})
  assert.throws(() => CONNECTORS.northmill.parseOptions({ accountNumber: '6100345' }), { code: 'INVALID_ACTION' })
})
