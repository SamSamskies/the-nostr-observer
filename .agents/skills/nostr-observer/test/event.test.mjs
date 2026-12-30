// BIP-340 vectors, plus the NIP-01 id check the fallback path relies on.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { schnorrVerify, schnorrSign, pubkeyOf, signEvent, verified, eventId } from '../scripts/event.mjs'

const VECTOR = {
  secret: '0000000000000000000000000000000000000000000000000000000000000003',
  pubkey: 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9',
  message: Buffer.alloc(32),
  signature: 'e907831f80848d1069a5371b402410364bdf1c5f8307b0084c55f1ce2dca821525f66a4a85ea8b71e482a74f382d2ce5ebeee8fdb2172f477df4900d310536c0',
}

test('BIP-340 vector 0 verifies, and a twin signature does not', () => {
  assert.equal(pubkeyOf(VECTOR.secret), VECTOR.pubkey)
  assert.equal(schnorrVerify(VECTOR.pubkey, VECTOR.message, VECTOR.signature), true)
  assert.equal(schnorrVerify(VECTOR.pubkey, VECTOR.message, '00' + VECTOR.signature.slice(2)), false)
})

test('a signed event verifies, and a rewritten tag does not', () => {
  const event = signEvent({
    created_at: 1_700_000_000,
    kind: 10002,
    tags: [['r', 'wss://one.example']],
    content: '',
  }, VECTOR.secret)
  assert.equal(event.pubkey, VECTOR.pubkey)
  assert.equal(event.id, eventId(event))
  assert.equal(verified(event), true)
  assert.equal(verified({ ...event, tags: [['r', 'wss://evil.example']] }), false)
  const again = schnorrSign(VECTOR.secret, VECTOR.message, Buffer.alloc(32))
  assert.equal(schnorrVerify(VECTOR.pubkey, VECTOR.message, again), true)
})
