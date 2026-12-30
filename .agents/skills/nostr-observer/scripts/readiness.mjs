#!/usr/bin/env node
// Asks the relay the four questions `chain.mjs` decides on.
//
// The decision is pure and lives next door; this is the half that talks to the
// network, kept separate for exactly that reason. Every fact it cannot
// establish is left NULL rather than guessed, because null drives `checking`
// and a guess drives a confident wrong answer.
//
// NO NIP-45 COUNT ANYWHERE, and that is the one real departure from
// `ReadinessProbe.kt`. AGENTS.md records that this store sends an AUTH
// challenge before it answers a COUNT even though `auth_required` is false,
// that four concurrent COUNTs turned a three-second check into a hang, and
// that it goes through spells of not answering COUNTs at all. Every question
// here is a REQ, so none of that can happen.
//
// WHAT THAT COSTS. The Kotlin asks COUNT for link 3 and reports an import
// percentage from it. This asks a REQ with `limit: 1` instead, which answers
// the only question that BLOCKS - "does this relay hold any of that service's
// cards" - and cannot answer "what fraction". So this never prints a
// percentage and never reports `importing`. That is the existing contract, not
// a new one: `Readiness.fraction` already returns null when there is no honest
// denominator, and callers must draw nothing rather than estimate.
//
// Usage: node readiness.mjs <npub> [--relay wss://...] [--json out.json]

import { req, one, toHex, toNpub, closeAll, INCLUDE_SPAM } from './nostr.mjs'
import {
  assess, REMEDY, writeRelays, rankProvider, blossomServers, rankedProbe,
  KIND_RELAY_LIST, KIND_TRUST_PROVIDERS, KIND_CONTACT_CARD, KIND_BLOSSOM_SERVERS,
} from './chain.mjs'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const DEFAULT_RELAY = 'wss://search.brainstorm.world'
export const WINDOW_SECONDS = 24 * 60 * 60
export const DISCOVERY_RELAYS = [
  'wss://purplepag.es',
  'wss://relay.damus.io',
  'wss://relay.primal.net',
  'wss://nos.lol',
  'wss://indexer.coracle.social',
]

const normalizeRelay = (url) => String(url || '').trim().replace(/\/+$/, '').toLowerCase()

function isLoopback (url) {
  try {
    const host = new URL(url).hostname
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  } catch {
    return false
  }
}

/**
 * A fallback relay is not this skill's search relay. `req` keeps any EVENT that
 * carries an id, so a mismatched or substituted event would otherwise win on
 * `created_at` and become the write list or the rank service. Kind and pubkey
 * are the fields the later links read; the skill holds no schnorr verifier.
 */
function answers (event, filter) {
  if (!event || !Number.isFinite(event.created_at)) return false
  const kind = filter.kinds?.[0]
  const author = filter.authors?.[0]
  if (kind != null && event.kind !== kind) return false
  if (author && String(event.pubkey || '').toLowerCase() !== String(author).toLowerCase()) return false
  return true
}

/**
 * Query a set of standard relays (without `include:spam`, which is specific to
 * the search relay's auth gate and may be rejected by relays without NIP-50)
 * and return the newest matching replaceable event, or null.
 */
async function newestFrom (relays, filter, label) {
  if (!relays.length) return null
  // `one` keeps a single newest event before we can reject it, so a newer
  // substitute on the same relay would hide the matching one. Collect first.
  // Default idle, same as every other read: the clock starts before the
  // websocket is open, and the relay that actually holds the event is often
  // the slow one.
  const found = await Promise.all(
    relays.map((url) => req(url, filter, { label })
      .then((result) => result.events)
      .catch(() => []))
  )
  return found.flat()
    .filter((event) => answers(event, filter))
    .sort((a, b) => b.created_at - a.created_at)[0] || null
}

function arg (name, fallback = null) {
  const at = process.argv.indexOf(name)
  return at > -1 ? process.argv[at + 1] : fallback
}

/** Every fact `assess` needs, gathered from the search relay with discovery/outbox fallbacks. */
export async function gather (observerHex, relay, since, options = {}) {
  const searchKey = normalizeRelay(relay)
  const local = isLoopback(relay)
  const discoveryRelays = (options.discoveryRelays ?? (local ? [] : DISCOVERY_RELAYS))
    .filter((url) => normalizeRelay(url) !== searchKey)
  const outboxFallback = options.outboxFallback ?? !local

  // Link 4's two reads do not depend on links 1-3, so they start now. They are
  // the only thing that can see a service whose cards are stored but not yet
  // projected.
  const probes = Promise.all([
    req(relay, rankedProbe(observerHex, since), { label: 'observed probe' }),
    req(relay, rankedProbe(null, since), { label: 'anonymous probe' }),
  ])

  // Independent of each other, so one round trip rather than two. Only the
  // card read below has to wait, because it needs the service from the 10040.
  // Each lookup says `include:spam` because the relay's auth gate CLOSES a
  // tokenless query — see INCLUDE_SPAM. The reader's own 10002 is exactly the
  // kind of plain read the gate refuses.
  let [relayListEvent, scoreListEvent] = await Promise.all([
    one(relay, { kinds: [KIND_RELAY_LIST], authors: [observerHex], search: INCLUDE_SPAM }, { label: 'kind 10002' }),
    one(relay, { kinds: [KIND_TRUST_PROVIDERS], authors: [observerHex], search: INCLUDE_SPAM }, { label: 'kind 10040' }),
  ])

  // The search relay mirrors kind 10002 best-effort and can miss an account or
  // return partial results during index degradation. Fall back to popular
  // discovery relays (without `include:spam`) before declaring no-relay-list.
  if (!relayListEvent && discoveryRelays.length > 0) {
    relayListEvent = await newestFrom(
      discoveryRelays,
      { kinds: [KIND_RELAY_LIST], authors: [observerHex] },
      'kind 10002 (discovery)'
    )
  }

  const writes = writeRelays(relayListEvent) ?? []

  // Same for kind 10040: if the search relay did not mirror it, ask the
  // reader's own outbox relays discovered above. Link 3 (kind 30382) and
  // link 4 (ranked probes) still run strictly against the search relay.
  if (!scoreListEvent && outboxFallback && writes.length > 0) {
    const outbox = writes.filter((url) => normalizeRelay(url) !== searchKey).slice(0, 4)
    scoreListEvent = await newestFrom(
      outbox,
      { kinds: [KIND_TRUST_PROVIDERS], authors: [observerHex] },
      'kind 10040 (outbox)'
    )
  }

  const provider = rankProvider(scoreListEvent)

  // Only asked when there is a service to ask about. Null, not false: we did
  // not look, which is a different sentence from "the relay holds none".
  const card = provider
    ? await one(relay, { kinds: [KIND_CONTACT_CARD], authors: [provider.service], search: INCLUDE_SPAM }, { label: 'kind 30382' })
    : null

  const [observed, anonymous] = await probes

  return {
    writeRelays: writes,
    relayListSeen: relayListEvent != null,
    scoreListSeen: scoreListEvent != null,
    rankService: provider?.service ?? null,
    rankRelay: provider?.relay ?? null,
    scoresHere: provider ? card != null : null,
    probeObserved: observed.events.length,
    probeAnonymous: anonymous.events.length,
  }
}

/**
 * The second chain: can you HOST your paper?
 *
 * Two chains, not one, and they fail independently. A reader with no Blossom
 * server can still SEE their edition - they just cannot publish it, which this
 * skill does not do anyway. So this never blocks; it is checked because
 * pre-flight is the cheap moment to learn there is nowhere to put the paper,
 * and publish time is the expensive one.
 */
export async function storage (observerHex, relay) {
  const event = await one(relay, { kinds: [KIND_BLOSSOM_SERVERS], authors: [observerHex], search: INCLUDE_SPAM }, { label: 'kind 10063' })
  return { seen: event != null, servers: blossomServers(event) ?? [] }
}

const MARK = { ok: '✓', broken: '✗', waiting: '·', partial: '~' }
const LABEL = {
  relayList: 'Where you post          ',
  scoreList: 'Who ranks for you       ',
  scores: 'Your scores are here    ',
  ranked: 'A ranked read comes back',
}

async function main () {
  const input = process.argv[2]
  if (!input || input.startsWith('--')) {
    console.error('Usage: node readiness.mjs <npub> [--relay wss://...] [--json out.json]')
    process.exit(2)
  }
  const relay = arg('--relay', DEFAULT_RELAY)
  let observerHex
  try {
    observerHex = toHex(input)
  } catch (error) {
    console.error(`\n  ${error.message}\n`)
    process.exit(2)
  }

  const until = Math.floor(Date.now() / 1000)
  const since = until - WINDOW_SECONDS

  console.log(`\n  Reading for ${toNpub(observerHex)}`)
  console.log(`  through ${relay}\n`)

  // The storage chain is independent of the lens chain — they fail separately
  // — so it rides along instead of costing a seventh round trip afterwards.
  const hosting = storage(observerHex, relay)
  const facts = await gather(observerHex, relay, since)
  const verdict = assess(facts)

  for (const item of verdict.chain) {
    console.log(`  ${MARK[item.status] || '?'} ${LABEL[item.key] || item.key}  ${item.detail || ''}`)
  }

  const remedy = REMEDY[verdict.state] || { say: verdict.state, do: null }
  console.log(`\n  ${remedy.say}`)
  if (remedy.do) console.log(`\n  What to do: ${remedy.do}`)

  const servers = (await hosting)
  console.log('')
  if (servers.servers.length > 0) {
    console.log(`  Aside - you have ${servers.servers.length} Blossom server(s), so this edition could be published later.`)
  } else {
    console.log('  Aside - you have nowhere to store files (no usable kind 10063), so this edition')
    console.log('  could be read but not published. That does not block anything here.')
  }

  const out = arg('--json')
  if (out) {
    writeFileSync(out, JSON.stringify({ ...verdict, observer: observerHex, relay, since, until, facts, storage: servers }, null, 2))
  }

  console.log(`\n  VERDICT: ${verdict.ready ? 'READY' : 'NOT READY - ' + verdict.state}\n`)
  closeAll()
  process.exit(verdict.ready ? 0 : 1)
}

// Importable by the tests; runs only when it is the thing that was invoked.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`\n  Readiness check failed: ${error.message}\n`)
    process.exit(3)
  })
}
