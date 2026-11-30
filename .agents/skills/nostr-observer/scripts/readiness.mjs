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

import { req, toHex, toNpub, closeAll, INCLUDE_SPAM } from './nostr.mjs'
import {
  assess, REMEDY, writeRelays, rankProvider, blossomServers, rankedProbe,
  KIND_RELAY_LIST, KIND_TRUST_PROVIDERS, KIND_CONTACT_CARD, KIND_BLOSSOM_SERVERS,
} from './chain.mjs'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const DEFAULT_RELAY = 'wss://search.brainstorm.world'
export const WINDOW_SECONDS = 24 * 60 * 60

function arg (name, fallback = null) {
  const at = process.argv.indexOf(name)
  return at > -1 ? process.argv[at + 1] : fallback
}

/**
 * Transport failure — the socket was never usable.
 *
 * `idle` is relay-side silence on an open connection (AGENTS.md: a REQ dropped
 * without NOTICE or CLOSED). `relay closed the subscription:` is the auth gate
 * answering. Neither is "network access is required" for ordinary fetches.
 * `deadline` is the wall clock — Kotlin's requireReachable treats that as
 * unreachable, so the reachability probe does too.
 */
function isUnreachable (note) {
  if (!note) return false
  return note.startsWith('socket error')
    || note === 'socket closed'
    || note.startsWith('could not open')
    || note.startsWith('could not reach')
}

function unreachableError (relay, note) {
  const detail = note.includes(relay) ? note : `${note} on ${relay}`
  return new Error(`Could not reach relay (${detail}). Network access to ${relay} is required.`)
}

/** The newest event matching, or null — throwing if the socket never opened. */
async function fetchOne (relay, filter, options) {
  const { events, note } = await req(relay, { ...filter, limit: 1 }, options)
  if (events.length === 0 && isUnreachable(note)) throw unreachableError(relay, note)
  return events.sort((a, b) => b.created_at - a.created_at)[0] || null
}

/**
 * Prove the relay answers a NIP-01 REQ before empty fetches look like a missing
 * list. Matches Kotlin: socket failure and wall-clock deadline throw; idle
 * (connected, silent sub) and CLOSED (auth gate) do not.
 */
async function requireReachable (relay, options) {
  const { note } = await req(
    relay,
    { kinds: [1], limit: 1, search: INCLUDE_SPAM },
    options,
  )
  if (isUnreachable(note) || note === 'deadline') throw unreachableError(relay, note || 'deadline')
}

/**
 * Every fact `assess` needs, gathered from one relay.
 *
 * `options.idleMs` shortens the REQ idle window — for tests that reproduce a
 * silent subscription without waiting out the production 15s default.
 */
export async function gather (observerHex, relay, since, options = {}) {
  const reqOpts = (label) => ({
    label,
    ...(options.idleMs != null ? { idleMs: options.idleMs } : {}),
  })

  // Before any empty 10002 can look like no-relay-list — same gate as Kotlin.
  await requireReachable(relay, reqOpts('reachability'))

  // Link 4's two reads do not depend on links 1-3, so they start now. They are
  // the only thing that can see a service whose cards are stored but not yet
  // projected.
  const probes = Promise.all([
    req(relay, rankedProbe(observerHex, since), reqOpts('observed probe')),
    req(relay, rankedProbe(null, since), reqOpts('anonymous probe')),
  ])

  // Independent of each other, so one round trip rather than two. Only the
  // card read below has to wait, because it needs the service from the 10040.
  // Each lookup says `include:spam` because the relay's auth gate CLOSES a
  // tokenless query — see INCLUDE_SPAM. The reader's own 10002 is exactly the
  // kind of plain read the gate refuses.
  // Note: you can always check wss://relay.damus.io and wss://purplepag.es for kind 10002.
  let [relayListEvent, scoreListEvent] = await Promise.all([
    fetchOne(relay, { kinds: [KIND_RELAY_LIST], authors: [observerHex], search: INCLUDE_SPAM }, reqOpts('kind 10002')),
    fetchOne(relay, { kinds: [KIND_TRUST_PROVIDERS], authors: [observerHex], search: INCLUDE_SPAM }, reqOpts('kind 10040')),
  ])

  const [observed, anonymous] = await probes
  // One hung subscription while its sibling answered is the documented silent-
  // REQ hazard, and the shape of `projection-pending` (observed=0, anonymous>0).
  // Only when BOTH come back empty with a transport failure is the relay gone.
  if (observed.events.length === 0 && anonymous.events.length === 0) {
    const note = [observed.note, anonymous.note].find(isUnreachable)
    if (note) throw unreachableError(relay, note)
  }
  // Quiet window (both probes empty) or ranked reads with a missing list: a
  // null 10002/10040 may be idle/timeout — retry after a reachability check,
  // same as Kotlin gather.
  if (relayListEvent == null || scoreListEvent == null) {
    await requireReachable(relay, reqOpts('reachability-retry'))
    if (relayListEvent == null) {
      relayListEvent = await fetchOne(
        relay,
        { kinds: [KIND_RELAY_LIST], authors: [observerHex], search: INCLUDE_SPAM },
        reqOpts('kind 10002 retry'),
      )
    }
    if (scoreListEvent == null) {
      scoreListEvent = await fetchOne(
        relay,
        { kinds: [KIND_TRUST_PROVIDERS], authors: [observerHex], search: INCLUDE_SPAM },
        reqOpts('kind 10040 retry'),
      )
    }
  }

  const provider = rankProvider(scoreListEvent)
  // Only asked when there is a service to ask about. Null, not false: we did
  // not look, which is a different sentence from "the relay holds none".
  // After the 10040 retry above so a recovered score list still gets its card.
  const card = provider
    ? await fetchOne(relay, { kinds: [KIND_CONTACT_CARD], authors: [provider.service], search: INCLUDE_SPAM }, reqOpts('kind 30382'))
    : null

  return {
    writeRelays: writeRelays(relayListEvent) ?? [],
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
 *
 * Matches Kotlin `lookupBlossomServers`: search plus up to three write relays.
 * One live host is enough — search down with a write relay that holds 10063
 * must not look like unreachable.
 */
export async function storage (observerHex, searchRelay, options = {}) {
  const writeRelays = options.writeRelays || []
  const targets = [searchRelay, ...writeRelays.slice(0, 3)]
    .filter(Boolean)
    .filter((url, i, all) => all.indexOf(url) === i)
  const reqOpts = (label) => ({
    label,
    ...(options.idleMs != null ? { idleMs: options.idleMs } : {}),
  })

  let anyReachable = false
  let lastUnreachable = null
  const found = []
  for (const host of targets) {
    try {
      await requireReachable(host, reqOpts(`reachability ${host}`))
      anyReachable = true
    } catch (error) {
      lastUnreachable = error
      continue
    }
    const event = await fetchOne(
      host,
      { kinds: [KIND_BLOSSOM_SERVERS], authors: [observerHex], search: INCLUDE_SPAM },
      reqOpts(`kind 10063 ${host}`),
    )
    if (event) found.push(event)
  }
  if (!anyReachable) throw lastUnreachable || unreachableError(searchRelay, 'could not reach')

  const newest = found.sort((a, b) => b.created_at - a.created_at)[0] || null
  return { seen: newest != null, servers: blossomServers(newest) ?? [] }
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

  // Lens first so storage can fan out to the reader's write relays the way
  // Kotlin does — search alone misses a 10063 that only lives on their outbox.
  const facts = await gather(observerHex, relay, since)
  const verdict = assess(facts)

  for (const item of verdict.chain) {
    console.log(`  ${MARK[item.status] || '?'} ${LABEL[item.key] || item.key}  ${item.detail || ''}`)
  }

  const remedy = REMEDY[verdict.state] || { say: verdict.state, do: null }
  console.log(`\n  ${remedy.say}`)
  if (remedy.do) console.log(`\n  What to do: ${remedy.do}`)

  const servers = await storage(observerHex, relay, { writeRelays: facts.writeRelays || [] })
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
    closeAll()
    process.exit(3)
  })
}
