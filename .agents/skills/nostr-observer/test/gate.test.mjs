// The relay's auth gate, reproduced, with the whole readiness chain run
// through it.
//
// Measured 2026-08-30: search-staging CLOSES any REQ or COUNT whose `search`
// carries neither `observer:<hex>` nor `include:spam`. The failure mode is the
// usual one — a CLOSED subscription yields an empty list, which looks exactly
// like a reader who has published nothing — so the chain would report
// `no-relay-list` to a reader whose relay list is sitting right there. This
// pins that every question the chain asks clears the gate.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { closeAll } from '../scripts/nostr.mjs'
import { gather, storage } from '../scripts/readiness.mjs'
import { assess, PROBE_LIMIT } from '../scripts/chain.mjs'
import { signEvent, pubkeyOf } from '../scripts/event.mjs'
import { fakeRelay, event } from './fakerelay.mjs'

const OBSERVER = 'aa'.repeat(32)
const SERVICE = 'bb'.repeat(32)
const READER_SECKEY = '0000000000000000000000000000000000000000000000000000000000000003'
const READER = pubkeyOf(READER_SECKEY)
const OTHER_SECKEY = '0000000000000000000000000000000000000000000000000000000000000004'

function signed (kind, extra = {}, seckey = READER_SECKEY) {
  return signEvent({
    created_at: extra.created_at ?? 1_786_900_000,
    kind,
    tags: extra.tags ?? [],
    content: extra.content ?? '',
  }, seckey)
}

const REFUSAL = 'auth-required: this relay answers through a web of trust and has no house '
  + 'observer to lend you. Sign in (NIP-42), or name whose trust ranks this read with the '
  + 'NIP-50 `observer:<64-hex pubkey>` token, or ask for the whole corpus unranked with `include:spam`.'

/** Answers like search-staging: the gate first, then by kind. */
function gatedRelay () {
  let refused = 0
  const relay = fakeRelay((filters, sub) => {
    const search = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(search) && !search.includes('include:spam')) {
      refused++
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      10002: [event('e-10002', { kind: 10002, pubkey: OBSERVER, tags: [['r', 'wss://one.example']] })],
      10040: [event('e-10040', { kind: 10040, pubkey: OBSERVER, tags: [['30382:rank', SERVICE, 'wss://hint.example']] })],
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      10063: [event('e-10063', { kind: 10063, pubkey: OBSERVER, tags: [['server', 'https://blossom.example']] })],
      1: [event(`e-1-${sub}`, { kind: 1 })],
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  return { relay, get refused () { return refused } }
}

test('every question the readiness chain asks clears the auth gate', async () => {
  const gate = gatedRelay()
  const relay = await gate.relay
  try {
    const since = 1_786_800_000
    const [facts, hosting] = await Promise.all([
      gather(OBSERVER, relay.url, since),
      storage(OBSERVER, relay.url),
    ])
    // Each of these is false, null or 0 if its query was CLOSED at the gate.
    assert.equal(facts.relayListSeen, true, 'the 10002 lookup was refused')
    assert.equal(facts.scoreListSeen, true, 'the 10040 lookup was refused')
    assert.equal(facts.scoresHere, true, 'the 30382 lookup was refused')
    assert.ok(facts.probeObserved > 0, 'the observed probe was refused')
    assert.ok(facts.probeAnonymous > 0, 'the anonymous probe was refused')
    assert.equal(hosting.seen, true, 'the 10063 lookup was refused')
    // Belt and braces over the per-fact checks above: nothing was refused and
    // quietly recovered from either.
    assert.equal(gate.refused, 0, `${gate.refused} query(ies) hit the gate tokenless`)
  } finally { closeAll(); await relay.close() }
})

test('a refused read degrades to absent, not to a crash', async () => {
  // What the gate does to a tokenless query, end to end: the CLOSED reason
  // arrives, the read resolves empty, and the chain reports honestly instead
  // of hanging. This is the shape of the outage this file exists to prevent.
  const relay = await fakeRelay((filters, sub) => [['CLOSED', sub, REFUSAL]])
  try {
    const facts = await gather(OBSERVER, relay.url, 1_786_800_000)
    assert.equal(facts.relayListSeen, false)
    assert.deepEqual(facts.writeRelays, [])
  } finally { closeAll(); await relay.close() }
})

test('kind 10002 falls back to discovery relays and kind 10040 to outbox relays without include:spam', async () => {
  // Search relay has cards (30382) and ranked events (1), but missed 10002 and 10040.
  // Distinct probe ids so an outbox-only 10040 can still show the lens resolved.
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: [event(`e-1-${sub}`, { kind: 1 })],
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })

  // Outbox relay refuses any filter carrying a `search` field (like standard relays).
  const outbox = await fakeRelay((filters, sub) => {
    assert.equal(filters[0]?.search, undefined, 'outbox relay must not receive include:spam')
    const kind = filters[0]?.kinds?.[0]
    const answer = kind === 10040
      ? [signed(10040, { tags: [['30382:rank', SERVICE, 'wss://hint.example']] })]
      : []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })

  // Older 10002 on one discovery relay, newer 10002 pointing at `outbox` on another.
  const staleDiscovery = await fakeRelay((filters, sub) => {
    assert.equal(filters[0]?.search, undefined, 'discovery relay must not receive include:spam')
    return [
      ['EVENT', sub, signed(10002, { created_at: 100, tags: [['r', 'wss://stale.example']] })],
      ['EOSE', sub],
    ]
  })
  const freshDiscovery = await fakeRelay((filters, sub) => {
    assert.equal(filters[0]?.search, undefined, 'discovery relay must not receive include:spam')
    return [
      ['EVENT', sub, signed(10002, { created_at: 200, tags: [['r', outbox.url]] })],
      ['EOSE', sub],
    ]
  })

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [staleDiscovery.url, freshDiscovery.url],
      outboxFallback: true,
    })
    assert.equal(facts.relayListSeen, true)
    assert.deepEqual(facts.writeRelays, [outbox.url])
    assert.equal(facts.scoreListSeen, true)
    assert.equal(facts.scoreListHere, false)
    assert.equal(facts.rankService, SERVICE)
    assert.equal(facts.rankRelay, 'wss://hint.example')
    assert.equal(facts.scoresHere, true)
    assert.ok(facts.probeObserved > 0)
    assert.ok(facts.probeAnonymous > 0)
    assert.equal(facts.probesMatch, false)
    assert.equal(assess(facts).state, 'ready')
  } finally {
    closeAll()
    await Promise.all([search.close(), outbox.close(), staleDiscovery.close(), freshDiscovery.close()])
  }
})

test('a newer fallback event for the wrong kind or pubkey does not become the lens', async () => {
  // Search relay missed 10002 and 10040, same as the fallback above.
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: [event(`e-1-${sub}`, { kind: 1 })],
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })

  const outbox = await fakeRelay((filters, sub) => {
    const kind = filters[0]?.kinds?.[0]
    // A newer 10040 signed by somebody else must not name the rank service.
    const answer = kind === 10040
      ? [
          signed(10040, { created_at: 200, tags: [['30382:rank', SERVICE, 'wss://hint.example']] }),
          signed(10040, { created_at: 300, tags: [['30382:rank', 'dd'.repeat(32), 'wss://evil.example']] }, OTHER_SECKEY),
        ]
      : []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })

  const honest = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(10002, { created_at: 200, tags: [['r', outbox.url]] })],
    ['EOSE', sub],
  ])
  // Newer, but not the reader's relay list: wrong author, then wrong kind.
  const impostor = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(10002, { created_at: 400, tags: [['r', 'wss://evil.example']] }, OTHER_SECKEY)],
    ['EOSE', sub],
  ])
  const wrongKind = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(1, { created_at: 500, tags: [['r', 'wss://evil.example']] })],
    ['EOSE', sub],
  ])
  const forged = signed(10002, { created_at: 600, tags: [['r', 'wss://evil.example']] })
  forged.sig = '00'.repeat(64)
  const unsigned = await fakeRelay((filters, sub) => [
    ['EVENT', sub, forged],
    ['EOSE', sub],
  ])

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [honest.url, impostor.url, wrongKind.url, unsigned.url],
      outboxFallback: true,
    })
    assert.equal(facts.relayListSeen, true)
    assert.deepEqual(facts.writeRelays, [outbox.url])
    assert.equal(facts.scoreListSeen, true)
    assert.equal(facts.rankService, SERVICE)
    assert.equal(facts.rankRelay, 'wss://hint.example')
  } finally {
    closeAll()
    await Promise.all([search.close(), outbox.close(), honest.close(), impostor.close(), wrongKind.close(), unsigned.close()])
  }
})

test('a slow discovery relay that holds kind 10002 is still waited for', async () => {
  // Search missed the 10002; the other facts are on the search relay so this
  // test is only about the fallback clock.
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      10040: [event('e-10040', { kind: 10040, pubkey: READER, tags: [['30382:rank', SERVICE, 'wss://hint.example']] })],
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: [event(`e-1-${sub}`, { kind: 1 })],
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })

  const empty = await fakeRelay((filters, sub) => [['EOSE', sub]])
  // Six seconds: long enough that a shortened fallback clock would give up,
  // short enough for the default idle every other read already uses.
  const slow = await fakeRelay(async (filters, sub) => {
    await new Promise((done) => setTimeout(done, 6_000))
    return [
      ['EVENT', sub, signed(10002, { tags: [['r', 'wss://one.example']] })],
      ['EOSE', sub],
    ]
  })

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [empty.url, slow.url],
    })
    assert.equal(facts.relayListSeen, true)
    assert.deepEqual(facts.writeRelays, ['wss://one.example'])
    assert.equal(facts.scoreListSeen, true)
  } finally {
    closeAll()
    await Promise.all([search.close(), empty.close(), slow.close()])
  }
})

test('a newer discovery 10002 replaces a stale search-relay copy', async () => {
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      10002: [event('e-10002-stale', { kind: 10002, pubkey: READER, created_at: 100, tags: [['r', 'wss://stale.example']] })],
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: [event(`e-1-${sub}`, { kind: 1 })],
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const outbox = await fakeRelay((filters, sub) => {
    const kind = filters[0]?.kinds?.[0]
    const answer = kind === 10040
      ? [signed(10040, { tags: [['30382:rank', SERVICE, 'wss://hint.example']] })]
      : []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const discovery = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(10002, { created_at: 200, tags: [['r', outbox.url]] })],
    ['EOSE', sub],
  ])

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [discovery.url],
      outboxFallback: true,
    })
    assert.deepEqual(facts.writeRelays, [outbox.url])
    assert.equal(facts.scoreListSeen, true)
    assert.equal(facts.rankService, SERVICE)
  } finally {
    closeAll()
    await Promise.all([search.close(), outbox.close(), discovery.close()])
  }
})

test('kind 10040 is read from a write relay past the first four', async () => {
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: [event(`e-1-${sub}`, { kind: 1 })],
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const empty = await Promise.all([1, 2, 3, 4].map(() => fakeRelay((filters, sub) => [['EOSE', sub]])))
  const fifth = await fakeRelay((filters, sub) => {
    const kind = filters[0]?.kinds?.[0]
    const answer = kind === 10040
      ? [signed(10040, { tags: [['30382:rank', SERVICE, 'wss://hint.example']] })]
      : []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const writes = [...empty.map((relay) => relay.url), fifth.url]
  const discovery = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(10002, { tags: writes.map((url) => ['r', url]) })],
    ['EOSE', sub],
  ])

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [discovery.url],
      outboxFallback: true,
    })
    assert.equal(facts.scoreListSeen, true)
    assert.equal(facts.rankService, SERVICE)
    assert.equal(assess(facts).state, 'ready')
  } finally {
    closeAll()
    await Promise.all([search.close(), discovery.close(), fifth.close(), ...empty.map((relay) => relay.close())])
  }
})

test('an outbox-only 10040 does not open the gate when the ranked probe is anonymous', async () => {
  // A full page of the same ids: the observer token did not change the ranking.
  const page = Array.from({ length: PROBE_LIMIT }, (_, n) => event(`e-anon-${n}`, { kind: 1 }))
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: page,
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const outbox = await fakeRelay((filters, sub) => {
    const kind = filters[0]?.kinds?.[0]
    const answer = kind === 10040
      ? [signed(10040, { tags: [['30382:rank', SERVICE, 'wss://hint.example']] })]
      : []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const discovery = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(10002, { tags: [['r', outbox.url]] })],
    ['EOSE', sub],
  ])

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [discovery.url],
      outboxFallback: true,
    })
    assert.equal(facts.scoreListSeen, true)
    assert.equal(facts.scoreListHere, false)
    assert.equal(facts.scoresHere, true)
    assert.equal(facts.probesMatch, true)
    assert.equal(assess(facts).ready, false)
    assert.equal(assess(facts).state, 'lens-unresolved')
  } finally {
    closeAll()
    await Promise.all([search.close(), outbox.close(), discovery.close()])
  }
})

test('a stale search-relay 10040 does not skip the unresolved-lens check', async () => {
  // Search still holds an older list with no rank; the write relay holds the
  // current one. Following that list while treating the stale copy as "here"
  // would open the gate on a silent anonymous ranking.
  const page = Array.from({ length: PROBE_LIMIT }, (_, n) => event(`e-anon-${n}`, { kind: 1 }))
  const search = await fakeRelay((filters, sub) => {
    const searchField = String(filters[0]?.search || '')
    if (!/observer:[0-9a-f]{64}/.test(searchField) && !searchField.includes('include:spam')) {
      return [['CLOSED', sub, REFUSAL]]
    }
    const kind = filters[0]?.kinds?.[0]
    const answer = {
      10040: [event('e-10040-stale', {
        kind: 10040, pubkey: READER, created_at: 100, tags: [['30382:followers', SERVICE, 'wss://hint.example']],
      })],
      30382: [event('e-30382', { kind: 30382, pubkey: SERVICE, tags: [] })],
      1: page,
    }[kind] || []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const outbox = await fakeRelay((filters, sub) => {
    const kind = filters[0]?.kinds?.[0]
    const answer = kind === 10040
      ? [signed(10040, { created_at: 200, tags: [['30382:rank', SERVICE, 'wss://hint.example']] })]
      : []
    return [...answer.map((e) => ['EVENT', sub, e]), ['EOSE', sub]]
  })
  const discovery = await fakeRelay((filters, sub) => [
    ['EVENT', sub, signed(10002, { tags: [['r', outbox.url]] })],
    ['EOSE', sub],
  ])

  try {
    const facts = await gather(READER, search.url, 1_786_800_000, {
      discoveryRelays: [discovery.url],
      outboxFallback: true,
    })
    assert.equal(facts.scoreListSeen, true)
    assert.equal(facts.scoreListHere, false)
    assert.equal(facts.rankService, SERVICE)
    assert.equal(facts.scoresHere, true)
    assert.equal(facts.probesMatch, true)
    assert.equal(assess(facts).ready, false)
    assert.equal(assess(facts).state, 'lens-unresolved')
  } finally {
    closeAll()
    await Promise.all([search.close(), outbox.close(), discovery.close()])
  }
})
