package com.nosfabrica.observer.nostr

import com.vitorpamplona.quartz.nip01Core.core.Event
import com.vitorpamplona.quartz.nip01Core.metadata.MetadataEvent
import com.vitorpamplona.quartz.nip01Core.relay.filters.Filter
import com.vitorpamplona.quartz.nip65RelayList.AdvertisedRelayListEvent
import com.vitorpamplona.quartz.nip85TrustedAssertions.list.TrustProviderListEvent
import com.vitorpamplona.quartz.nip85TrustedAssertions.list.serviceProviders
import com.vitorpamplona.quartz.nip85TrustedAssertions.list.tags.ProviderTypes
import com.vitorpamplona.quartz.nip85TrustedAssertions.users.ContactCardEvent
import com.vitorpamplona.quartz.nipB7Blossom.BlossomServersEvent
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope

/**
 * Asks the relay the four questions [Readiness] decides on.
 *
 * [Readiness] is pure and testable; this is the half that talks to the network,
 * kept separate for exactly that reason. Every fact it cannot establish is left
 * null rather than guessed, because null drives `checking` and a guess drives a
 * confident wrong answer.
 *
 * THE TAG PARSING IS QUARTZ'S, not ours. An earlier version of this file read
 * the `r` tags of a kind 10002 and the `30382:rank` tag of a kind 10040 by
 * hand, which was both redundant and riskier than it looked: quartz's
 * `ServiceProviderTag.parse` requires all three fields, so a hintless entry is
 * rejected there rather than by a `takeIf` somebody could later "simplify"
 * away — and this project reads a relay that resolves those same tags through
 * the same library. Two parsers for one wire format is one parser too many.
 *
 * Measured against search-staging on 2026-08-17 for the prototype observer:
 * 149,171 of the provider's 149,266 cards are here (99.9%), own posts 27,058.
 */
class ReadinessProbe(
    private val relays: Relays,
    private val searchRelay: String,
) {
    suspend fun gather(
        observer: String,
        since: Long,
    ): Readiness.Facts {
        // Before any empty fetch can look like "no kind 10002". A failed
        // WebSocket handshake is not a missing relay list; see
        // [UnreachableRelayException].
        relays.requireReachable(searchRelay)
        return coroutineScope {
            // Note: you can always check wss://relay.damus.io and wss://purplepag.es for kind 10002.
            val listEvent = async { one(AdvertisedRelayListEvent.KIND, observer) }
            val scoreEvent = async { one(TrustProviderListEvent.KIND, observer) }
            // Link 4 runs regardless of links 1-3: one cheap pair of reads, and
            // the only thing that can see a service whose cards are stored but
            // not yet projected.
            val authed = async { relays.fetch(searchRelay, rankedProbe(observer, since)).size.toLong() }
            val anon = async { relays.fetch(searchRelay, rankedProbe(null, since)).size.toLong() }

            var relayList = listEvent.await()
            var scoreList = scoreEvent.await()
            val probeAuthed = authed.await()
            val probeAnon = anon.await()
            // Quartz has no per-REQ transport note the way the skill's `req`
            // does. Re-handshake when emptiness could be transport rather than
            // account: both probes empty (quiet window or timed-out ranked
            // REQs), or link 1/2 absent while ranked reads still answered.
            // Always retry missing 10002/10040 after that handshake — a null
            // from the first one() on a quiet day must not become no-relay-list.
            if ((probeAuthed == 0L && probeAnon == 0L) || relayList == null || scoreList == null) {
                relays.requireReachable(searchRelay)
                if (relayList == null) relayList = one(AdvertisedRelayListEvent.KIND, observer)
                if (scoreList == null) scoreList = one(TrustProviderListEvent.KIND, observer)
            }

            val writes = writeRelays(relayList)
            val provider = rankProvider(scoreList)

            // COUNTs, ONE AT A TIME, and this is not an oversight.
            //
            // Running the four concurrently is the obvious optimisation and it
            // was tried: `--check` went from answering in about three seconds to
            // hanging until it was killed, repeatably, against this relay. The
            // likely reason is already written down in AGENTS.md -- the store
            // sends an AUTH challenge before it answers a COUNT even though
            // `auth_required` is false -- and four handshakes racing on one
            // socket is not something this project gets to fix from the outside.
            // The fetches above genuinely do run in parallel; these do not.
            // Any leg that lands on the search relay carries `include:spam`
            // because the auth gate closes a tokenless COUNT too (measured
            // 2026-08-30); any other host gets the plain filter, because it
            // never asked for the token and may refuse a `search` field it
            // does not implement. Decided per HOST and not per side — the
            // "other" side of either pair can itself be the search relay,
            // named by a 10040 hint or first in a reader's 10002.
            val scores =
                provider?.let { (service, hint) ->
                    val cards = Filter(kinds = listOf(ContactCardEvent.KIND), authors = listOf(service))
                    // "There" is the provider's own relay. Asking a second host
                    // is the whole point of the comparison, so failing to reach
                    // it must leave a null denominator rather than borrow ours.
                    Readiness.Counts(relays.count(searchRelay, dressed(searchRelay, cards)), relays.count(hint, dressed(hint, cards)))
                }

            val posts =
                writes.firstOrNull()?.let { theirRelay ->
                    val mine = Filter(kinds = listOf(1), authors = listOf(observer))
                    Readiness.Counts(
                        relays.count(searchRelay, dressed(searchRelay, mine)),
                        relays.count(theirRelay, dressed(theirRelay, mine)),
                    )
                }

            Readiness.Facts(
                writeRelays = writes,
                relayListSeen = relayList != null,
                scoreListSeen = scoreList != null,
                rankService = provider?.first,
                rankRelay = provider?.second,
                scores = scores,
                probeAuthed = probeAuthed,
                probeAnon = probeAnon,
                posts = posts,
            )
        }
    }

    /**
     * Whether a kind 10063 was seen, and which https servers it named.
     *
     * [seen] is false when every reachable host answered without one — not when
     * we could not ask. Asking nobody is [UnreachableRelayException].
     */
    data class BlossomLookup(
        val seen: Boolean,
        val servers: List<String>,
    )

    /**
     * The reader's Blossom servers, from their own kind 10063.
     *
     * Lives here rather than in the publish path because BOTH need it: the
     * storage readiness chain asks at pre-flight so a reader learns they have
     * nowhere to publish BEFORE an edition is written, and the publish path
     * asks again because that is where the manifest is going. One reader, one
     * parser, no chance of the two disagreeing about what counts as a server.
     *
     * https only. A Blossom PUT is an HTTPS call and the sanitizer allows no
     * other scheme; a plain-http entry is a server we cannot use.
     */
    suspend fun blossomServers(
        observer: String,
        hosts: List<String>,
    ): List<String> = lookupBlossomServers(observer, hosts).servers

    suspend fun lookupBlossomServers(
        observer: String,
        hosts: List<String>,
    ): BlossomLookup {
        val filter = Filter(kinds = listOf(BlossomServersEvent.KIND), authors = listOf(observer))
        // A few of their relays, and ours as well -- deliberately NOT what
        // `Announce.editions` does, and for two reasons.
        //
        // Ours is included because this read only decides where to try
        // uploading. An answer we can give and their relays cannot cannot
        // mislead anybody: a wrong server list fails at the upload, loudly and
        // in front of the reader. The archive read makes a claim about what
        // they have published, which is why it may not borrow ours.
        //
        // And three is enough here because a `kind 10063` is REPLACEABLE: every
        // relay that has it has the same one, so asking a fourth is asking the
        // same question again. An archive is a union -- each day is a separate
        // event and any relay may be the only one holding one -- so that read
        // has to ask everywhere. Same-looking code, opposite requirement.
        // Search first so a live house relay is not queued behind stale write
        // relays; requireAnyReachable also races them in parallel.
        val targets = (listOf(searchRelay) + hosts.take(3)).distinct()
        // Same conflation the lens chain refuses: every host refusing the
        // handshake must not look like "no kind 10063". One reachable host is
        // enough — a reader's own relays may answer while search is down.
        relays.requireAnyReachable(targets)

        // fetch() returns empty on timeout rather than throwing. All-empty after
        // a live handshake may be timed-out REQs, not absent 10063 — same retry
        // as gather for 10002/10040. Re-check any target (not only search): a
        // live write relay with no 10063 must not 502 because search is down.
        suspend fun pull(): List<Event> =
            coroutineScope {
                targets
                    .map { host ->
                        async { runCatching { relays.fetch(host, dressed(host, filter), idle = 10_000) }.getOrDefault(emptyList()) }
                    }.awaitAll()
                    .flatten()
            }
        var events = pull()
        if (events.isEmpty()) {
            relays.requireAnyReachable(targets)
            events = pull()
        }
        if (events.isEmpty()) {
            return BlossomLookup(seen = false, servers = emptyList())
        }
        val newest = events.maxByOrNull { it.createdAt }!!
        val servers =
            BlossomServersEvent(newest.id, newest.pubKey, newest.createdAt, newest.tags, newest.content, newest.sig)
                .servers()
                .map { it.trimEnd('/') }
                .filter { it.startsWith("https://", ignoreCase = true) }
                .distinct()
        return BlossomLookup(seen = true, servers = servers)
    }

    /**
     * Just the reader's write relays, for callers that need only those.
     *
     * Publishing needs to know where a manifest goes, and it used to find out by
     * running the whole readiness chain: two NIP-50 searches and four COUNTs
     * against a shared relay, to read one kind 10002. One fetch answers it.
     *
     * When the search relay is unreachable, falls back to the discovery hosts
     * AGENTS.md names for kind 10002 — so archive/storage can still run while
     * the lens chain cannot.
     */
    suspend fun writeRelaysOf(observer: String): List<String> =
        try {
            writeRelaysFromSearch(observer)
        } catch (_: UnreachableRelayException) {
            writeRelaysFromDiscovery(observer)
        }

    private suspend fun writeRelaysFromSearch(observer: String): List<String> {
        // Same conflation as gather: an offline search relay must not look like
        // "this reader has no write relays". Retry once when the first read is empty.
        relays.requireReachable(searchRelay)
        var event = one(AdvertisedRelayListEvent.KIND, observer)
        if (event == null) {
            relays.requireReachable(searchRelay)
            event = one(AdvertisedRelayListEvent.KIND, observer)
        }
        return writeRelays(event)
    }

    /**
     * kind 10002 from the public discovery relays, not the search store.
     *
     * Measured: search may not have mirrored a list yet; damus and purplepag.es
     * always answer kind 10002. No `include:spam` — those hosts never asked for it.
     */
    private suspend fun writeRelaysFromDiscovery(observer: String): List<String> {
        relays.requireAnyReachable(DISCOVERY_RELAYS)
        val filter = Filter(kinds = listOf(AdvertisedRelayListEvent.KIND), authors = listOf(observer), limit = 1)

        suspend fun pull(): List<Event> =
            coroutineScope {
                DISCOVERY_RELAYS
                    .map { host ->
                        async {
                            runCatching { relays.fetch(host, filter, idle = 10_000) }.getOrDefault(emptyList())
                        }
                    }.awaitAll()
                    .flatten()
            }
        var events = pull()
        if (events.isEmpty()) {
            relays.requireAnyReachable(DISCOVERY_RELAYS)
            events = pull()
        }
        val newest = events.maxByOrNull { it.createdAt } ?: return emptyList()
        return writeRelays(newest)
    }

    /**
     * NIP-65 write relays, via quartz.
     *
     * `writeRelays()` already knows that an `r` tag with no marker means BOTH —
     * the rule that, read wrong, reports "no write relays" for the majority of
     * real relay lists and sends the reader off to fix something that works.
     */
    internal fun writeRelays(event: Event?): List<String> =
        asRelayList(event)
            ?.writeRelays()
            // quartz returns what the tag SAID; it does not vet the scheme, and a
            // real 10002 in the wild carries `https://` entries. Measured: for
            // tags [https://example.com, wss://ok.example.com] `writeRelays()`
            // returns both. We dial these, so anything that is not a websocket is
            // dropped here — the marker semantics above are quartz's, this is
            // ours because it is about what we then do with the answer.
            ?.filter { it.startsWith("wss://") || it.startsWith("ws://") }
            ?: emptyList()

    private fun asRelayList(event: Event?): AdvertisedRelayListEvent? =
        when (event) {
            null -> null
            is AdvertisedRelayListEvent -> event
            else -> AdvertisedRelayListEvent(event.id, event.pubKey, event.createdAt, event.tags, event.content, event.sig)
        }

    /**
     * The `30382:rank` service and the relay it publishes to.
     *
     * A 10040 naming only `30382:followers` can ORDER a list but cannot RANK
     * one, and an entry without a relay hint resolves to nothing in the store's
     * provider map. Both are rejected here by quartz's own tag parser rather
     * than by a local rule that could drift away from the relay's.
     */
    internal fun rankProvider(event: Event?): Pair<String, String>? =
        event
            ?.tags
            ?.serviceProviders()
            ?.firstOrNull { it.service == ProviderTypes.rank }
            ?.let { it.pubkey to it.relayUrl.url }

    /**
     * The filter a given host may be asked: the search relay's auth gate
     * demands `include:spam` on any query naming no observer, while every
     * other relay never asked for the token and may refuse a `search` field
     * it does not implement. Matched with [Relays.sameRelay], not string
     * equality — a reader's list writes the same host in more than one
     * spelling, and the mismatched spelling used to get the tokenless filter.
     */
    internal fun dressed(
        host: String,
        filter: Filter,
    ): Filter = if (Relays.sameRelay(host, searchRelay)) filter.copy(search = Relays.INCLUDE_SPAM) else filter

    private suspend fun one(
        kind: Int,
        author: String,
    ): Event? =
        relays
            // `include:spam` because this lookup names no observer and the auth
            // gate closes it without one. See [Relays.INCLUDE_SPAM].
            .fetch(searchRelay, Filter(kinds = listOf(kind), authors = listOf(author), limit = 1, search = Relays.INCLUDE_SPAM))
            .maxByOrNull { it.createdAt }

    /**
     * The same question asked twice, once through the lens and once without.
     *
     * `since` IS REQUIRED, and leaving it off is not a tidier filter but a
     * broken probe. Measured against search-staging on 2026-08-17: this search
     * returns 12 events immediately with a 24-hour `since` and times out with
     * none at all. Both sides then come back zero, which [Readiness] correctly
     * reads as a quiet window rather than a broken lens — so link 4 passes
     * every time while testing nothing. It shipped that way once.
     *
     * The anonymous side carries `include:spam` because the auth gate CLOSES
     * a bare `sort:rank` outright now (see [Relays.INCLUDE_SPAM]). The token
     * does not change what the probe measures: measured 2026-08-30,
     * `include:spam sort:rank` still returns the anonymous ranking — its top
     * 100 shares 0 events with the plain-recency `include:spam` cut.
     */
    internal fun rankedProbe(
        observer: String?,
        since: Long,
    ) = Filter(
        kinds = listOf(1),
        since = since,
        search = if (observer == null) "${Relays.INCLUDE_SPAM} sort:rank" else "observer:$observer sort:rank",
        limit = 12,
    )

    companion object {
        /**
         * Public hosts that answer kind 10002 even when the search store is
         * down or has not mirrored the list yet. See AGENTS.md.
         */
        val DISCOVERY_RELAYS =
            listOf(
                "wss://relay.damus.io",
                "wss://purplepag.es",
            )

        /**
         * kind 0 for a batch of authors. [search] is [Relays.INCLUDE_SPAM] on
         * the search-relay leg of a fan-out and null everywhere else.
         */
        fun profileFilter(
            authors: List<String>,
            search: String? = null,
        ) = Filter(kinds = listOf(MetadataEvent.KIND), authors = authors, search = search)
    }
}
