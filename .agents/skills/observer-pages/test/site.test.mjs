import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  parseName,
  headlineOf,
  dekOf,
  teaserOf,
  firstImageOf,
  socialMetaBlock,
  withSocialMeta,
  stripSocialMeta,
  formatDate,
  formatRssDate,
  editionUrl,
  matchSelectors,
  papersIn,
  add,
  remove,
  check,
  writeSite,
  renderIndex,
  renderFeed,
  withFavicon,
  localToday,
  PUBLIC_ORIGIN,
  FEED_LINK,
  VERCEL_JSON,
} from '../scripts/site.mjs'

function paper (file, headline, dek = '') {
  const dekTag = dek ? `<p class="dek">${dek}</p>` : ''
  return `<!doctype html><html><head><title>The Nostr Observer</title></head>
<body><h1>The Nostr Observer</h1><h2 class="main-head">${headline}</h2>${dekTag}</body></html>`
}

function stage () {
  const root = mkdtempSync(join(tmpdir(), 'observer-pages-'))
  const editions = join(root, 'editions')
  const dist = join(root, 'dist')
  mkdirSync(editions)
  mkdirSync(dist)
  writeFileSync(join(editions, 'observer-2026-08-27-1EAF35.html'), paper('x', 'In Goma, Life Without Banks Turns to Bitcoin', 'Shopkeepers settle daily trade over Lightning as cash vanishes.'))
  writeFileSync(join(editions, 'observer-2026-08-25-16946F.html'), paper('x', 'First paper of the 25th', 'Morning notes from the relays.'))
  writeFileSync(join(editions, 'observer-2026-08-25-183A1C.html'), paper('x', 'Second paper of the 25th', 'Afternoon follow-up across the desks.'))
  writeFileSync(join(editions, 'corpus.json'), '{"events":[]}')
  writeFileSync(join(editions, 'digest.md'), '# digest')
  return { root, editions, dist }
}

test('parseName accepts only observer-date-code.html', () => {
  assert.deepEqual(parseName('observer-2026-08-27-1EAF35.html'), {
    file: 'observer-2026-08-27-1EAF35.html',
    date: '2026-08-27',
    code: '1EAF35',
  })
  assert.equal(parseName('corpus.json'), null)
  assert.equal(parseName('index.html'), null)
  assert.equal(parseName('observer-today.html'), null)
})

test('headlineOf takes the first h2, not the masthead', () => {
  assert.equal(
    headlineOf(paper('x', 'In Goma, Life Without Banks Turns to Bitcoin')),
    'In Goma, Life Without Banks Turns to Bitcoin',
  )
})

test('headlineOf prefers lead-head over an earlier section h2', () => {
  const html = `<!doctype html><html><body>
    <h2>Gazette</h2>
    <h2 class="main-head">The Real Lead</h2>
    <h2 class="lead-head">A Secondary Lead</h2>
  </body></html>`
  assert.equal(headlineOf(html), 'The Real Lead')
})

test('withSocialMeta stamps og and twitter tags from the lead story', () => {
  const html = `<!doctype html><html><head><title>T</title></head><body>
    <h2 class="lead-head">Robotics Fleet Floods Relays</h2>
    <p class="dek">An accidental signaling proof.</p>
    <img src="https://example.test/photo.jpg" alt="x">
  </body></html>`
  const out = withSocialMeta(html, {
    file: 'observer-2026-08-28-5FE9EE.html',
    date: '2026-08-28',
    code: '5FE9EE',
    headline: 'Robotics Fleet Floods Relays',
  })
  assert.ok(out.includes(`property="og:url" content="${PUBLIC_ORIGIN}/observer-2026-08-28-5FE9EE.html"`))
  assert.ok(out.includes('property="og:title" content="Robotics Fleet Floods Relays"'))
  assert.ok(out.includes('property="og:description" content="An accidental signaling proof."'))
  assert.ok(out.includes('property="og:image" content="https://example.test/photo.jpg"'))
  assert.ok(out.includes('name="twitter:card" content="summary_large_image"'))
})

test('socialMetaBlock falls back to the favicon when there is no art', () => {
  const block = socialMetaBlock({
    headline: 'A quiet day',
    description: 'Nothing much happened.',
    url: `${PUBLIC_ORIGIN}/observer-2026-08-22-D8C3EA.html`,
    image: `${PUBLIC_ORIGIN}/favicon.svg`,
  })
  assert.ok(block.includes(`${PUBLIC_ORIGIN}/favicon.svg`))
})

test('formatDate is UTC, so evening in the Americas does not slip the day', () => {
  assert.equal(formatDate('2026-08-27'), 'Thursday, August 27, 2026')
})

test('list ignores the corpus sitting next to the papers', () => {
  const { editions } = stage()
  const listed = papersIn(editions).map((p) => p.file)
  assert.deepEqual(listed, [
    'observer-2026-08-27-1EAF35.html',
    'observer-2026-08-25-183A1C.html',
    'observer-2026-08-25-16946F.html',
  ])
})

test('a date that printed twice selects both papers', () => {
  const { editions } = stage()
  const { papers, missing } = matchSelectors(papersIn(editions), ['2026-08-25'])
  assert.equal(missing.length, 0)
  assert.deepEqual(papers.map((p) => p.code).sort(), ['16946F', '183A1C'])
})

test('today is the local calendar date, not UTC', () => {
  const { editions } = stage()
  const now = new Date(2026, 7, 27, 22, 0, 0)
  assert.equal(localToday(now), '2026-08-27')
  const { papers } = matchSelectors(papersIn(editions), ['today'], now)
  assert.equal(papers.length, 1)
  assert.equal(papers[0].code, '1EAF35')
})

test('add copies only the named HTML into dist', () => {
  const { editions, dist } = stage()
  add(editions, dist, ['1EAF35'])
  assert.equal(existsSync(join(dist, 'observer-2026-08-27-1EAF35.html')), true)
  assert.equal(existsSync(join(dist, 'corpus.json')), false)
  assert.equal(existsSync(join(dist, 'observer-2026-08-25-16946F.html')), false)
  assert.equal(existsSync(join(dist, 'index.html')), true)
  assert.equal(existsSync(join(dist, 'vercel.json')), true)
})

test('add refuses a selector that is not an edition', () => {
  const { editions, dist } = stage()
  assert.throws(() => add(editions, dist, ['corpus.json']), /not in editions/)
})

test('check fails closed if the corpus landed in dist', () => {
  const { dist } = stage()
  writeFileSync(join(dist, 'corpus.json'), '{}')
  const result = check(dist)
  assert.equal(result.ok, false)
  assert.ok(result.junk.includes('corpus.json'))
})

test('check accepts a shelf of papers plus the generated furniture', () => {
  const { editions, dist } = stage()
  add(editions, dist, ['1EAF35'])
  const result = check(dist)
  assert.equal(result.ok, true)
  assert.equal(result.papers.length, 1)
})

test('index lists newest first and escapes a headline', () => {
  const html = renderIndex([
    { file: 'observer-2026-08-27-1EAF35.html', date: '2026-08-27', code: '1EAF35', headline: 'We <ran> it "once" & twice' },
    { file: 'observer-2026-08-22-D8C3EA.html', date: '2026-08-22', code: 'D8C3EA', headline: 'Older' },
  ])
  assert.ok(html.indexOf('We &lt;ran&gt; it &quot;once&quot; &amp; twice') > -1)
  assert.ok(html.indexOf('href="observer-2026-08-27-1EAF35.html"') > -1)
  assert.ok(html.indexOf('Thursday, August 27, 2026') > -1)
  assert.ok(html.indexOf('The shelf is empty') === -1)
})

test('index and a stamped edition both point at the site favicon', () => {
  const html = renderIndex([])
  assert.ok(html.includes('href="/favicon.svg"'))
  const stamped = withFavicon('<!doctype html><html><head><title>T</title></head><body></body></html>')
  assert.ok(stamped.includes('href="/favicon.svg"'))
  assert.equal(withFavicon(stamped), stamped, 'stamping twice must not duplicate the link')
})

test('writeSite copies the favicon into dist', () => {
  const { dist } = stage()
  writeSite(dist)
  assert.equal(existsSync(join(dist, 'favicon.svg')), true)
  const result = check(dist)
  assert.equal(result.ok, true)
})

test('index is newsprint, not the browser dark scheme', () => {
  const html = renderIndex([])
  assert.equal(html.includes('prefers-color-scheme'), false)
  assert.ok(html.includes('color-scheme: light'))
})

test('an empty shelf still writes a page, not a blank directory listing', () => {
  const html = renderIndex([])
  assert.ok(html.includes('The shelf is empty'))
  assert.match(html, /<title>The Nostr Observer/)
})

test('remove takes a paper off the shelf and leaves the others', () => {
  const { editions, dist } = stage()
  add(editions, dist, ['2026-08-25'])
  assert.equal(papersIn(dist).length, 2)
  remove(dist, ['16946F'])
  assert.deepEqual(papersIn(dist).map((p) => p.code), ['183A1C'])
  const index = readFileSync(join(dist, 'index.html'), 'utf8')
  assert.ok(index.includes('183A1C'))
  assert.ok(!index.includes('16946F'))
})

test('writeSite on an empty dist is a valid empty shelf', () => {
  const { dist } = stage()
  writeSite(dist)
  assert.ok(readFileSync(join(dist, 'index.html'), 'utf8').includes('The shelf is empty'))
})

// --- Audit, 2026-09-21 ------------------------------------------------------

test('stamping is idempotent even when the paper wrote its meta tags inline', () => {
  // The strip anchored to line boundaries, so a writer that emitted its tags
  // on one line kept the stale ones and the page went to press with two
  // og:url values — one of them the observer.invalid placeholder every freshly
  // printed edition is born with.
  const inline = '<!doctype html><html><head><title>T</title>'
    + '<meta property="og:title" content="STALE">'
    + '<meta property="og:url" content="https://observer.invalid/observer-2026-08-28-5FE9EE.html">'
    + '</head><body><h2 class="lead-head">A Headline</h2></body></html>'
  const out = withSocialMeta(inline, {
    file: 'observer-2026-08-28-5FE9EE.html', date: '2026-08-28', code: '5FE9EE', headline: 'A Headline',
  })
  assert.equal([...out.matchAll(/property="og:url"/g)].length, 1)
  assert.equal([...out.matchAll(/property="og:title"/g)].length, 1)
  assert.ok(!out.includes('observer.invalid'))
  assert.ok(!out.includes('STALE'))
})

test('a headline containing > does not cut its own tag in half', () => {
  // `<meta[^>]*>` ends at the first `>` wherever it is. The 2026-08-22 audit
  // recorded this for the boundary; the shelf inherited the same shape.
  const html = '<!doctype html><html><head><title>T</title>\n'
    + '  <meta property="og:title" content="Signal > Noise, Say Relays">\n'
    + '  <meta name="keeper" content="untouched">\n'
    + '</head><body></body></html>'
  const out = stripSocialMeta(html)
  assert.equal([...out.matchAll(/property="og:/g)].length, 0)
  assert.ok(out.includes('<meta name="keeper" content="untouched">'))
  assert.ok(out.includes('</head>'))
})

test('stripping a tag that owned a line takes the line, not its neighbour', () => {
  const html = '<head>\n  <meta name="description" content="x">\n  <meta charset="utf-8">\n</head>'
  assert.equal(stripSocialMeta(html), '<head>\n  <meta charset="utf-8">\n</head>')
})

// --- RSS feed ---------------------------------------------------------------

function feedItems (xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
    const block = m[1]
    const tag = (name) => block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`))?.[1] ?? ''
    return {
      title: tag('title'),
      link: tag('link'),
      guid: tag('guid'),
      pubDate: tag('pubDate'),
      description: tag('description'),
    }
  })
}

test('formatRssDate emits noon UTC RFC 2822 and rejects invalid dates', () => {
  assert.equal(formatRssDate('2026-08-27'), 'Thu, 27 Aug 2026 12:00:00 GMT')
  assert.equal(formatRssDate('2026-02-31'), '')
  assert.equal(formatRssDate('not-a-date'), '')
})

test('archive index includes both RSS autodiscovery tag and visible RSS link', () => {
  const html = renderIndex([
    { file: 'observer-2026-08-27-1EAF35.html', date: '2026-08-27', code: '1EAF35', headline: 'Lead' },
  ])
  assert.ok(html.includes(FEED_LINK))
  assert.match(html, /<a\b[^>]*href="\/feed\.xml"[^>]*>RSS feed<\/a>/)
})

test('feed contains only published editions, ordered newest first, with canonical URL as GUID', () => {
  const { editions, dist } = stage()
  add(editions, dist, ['16946F'])
  assert.equal(existsSync(join(dist, 'feed.xml')), true)
  assert.equal(check(dist).ok, true)

  const initialXml = readFileSync(join(dist, 'feed.xml'), 'utf8')
  const initialItems = feedItems(initialXml)
  assert.equal(initialItems.length, 1)
  assert.equal(initialItems[0].title, 'First paper of the 25th')
  assert.equal(initialItems[0].description, 'Morning notes from the relays.')
  assert.equal(initialItems[0].pubDate, 'Tue, 25 Aug 2026 12:00:00 GMT')
  assert.equal(initialItems[0].link, editionUrl('observer-2026-08-25-16946F.html'))
  assert.equal(initialItems[0].guid, editionUrl('observer-2026-08-25-16946F.html'))
  assert.ok(!initialXml.includes('1EAF35'), 'unpublished editions must not leak into feed.xml')
  assert.ok(!initialXml.includes('183A1C'), 'unpublished editions must not leak into feed.xml')

  // Publishing a newer edition adds exactly one item at the top.
  add(editions, dist, ['1EAF35'])
  const updatedXml = readFileSync(join(dist, 'feed.xml'), 'utf8')
  const updatedItems = feedItems(updatedXml)
  assert.equal(updatedItems.length, 2)
  assert.deepEqual(
    updatedItems.map((i) => i.guid),
    [
      editionUrl('observer-2026-08-27-1EAF35.html'),
      editionUrl('observer-2026-08-25-16946F.html'),
    ],
  )
  assert.equal(updatedItems[0].title, 'In Goma, Life Without Banks Turns to Bitcoin')
  assert.equal(updatedItems[0].description, 'Shopkeepers settle daily trade over Lightning as cash vanishes.')
  assert.equal(updatedItems[0].pubDate, 'Thu, 27 Aug 2026 12:00:00 GMT')
  assert.ok(updatedXml.includes(`<guid isPermaLink="true">${editionUrl('observer-2026-08-27-1EAF35.html')}</guid>`))
  assert.ok(updatedXml.includes(`<atom:link href="${PUBLIC_ORIGIN}/feed.xml" rel="self" type="application/rss+xml"/>`))
  assert.ok(updatedXml.includes('<lastBuildDate>Thu, 27 Aug 2026 12:00:00 GMT</lastBuildDate>'))
})

test('republishing a corrected edition preserves its GUID and item count', () => {
  const { editions, dist } = stage()
  add(editions, dist, ['1EAF35'])
  const before = feedItems(readFileSync(join(dist, 'feed.xml'), 'utf8'))
  assert.equal(before.length, 1)

  // Correct the edition headline and dek in editions/, then republish it.
  writeFileSync(
    join(editions, 'observer-2026-08-27-1EAF35.html'),
    paper('x', 'In Goma, Merchants Turn to Bitcoin — Corrected', 'Updated teaser after editorial correction.'),
  )
  add(editions, dist, ['1EAF35'])
  const after = feedItems(readFileSync(join(dist, 'feed.xml'), 'utf8'))
  assert.equal(after.length, 1)
  assert.equal(after[0].guid, before[0].guid)
  assert.equal(after[0].link, before[0].link)
  assert.equal(after[0].title, 'In Goma, Merchants Turn to Bitcoin — Corrected')
  assert.equal(after[0].description, 'Updated teaser after editorial correction.')

  // Re-running writeSite (redeployment) keeps the feed identical.
  const xmlBefore = readFileSync(join(dist, 'feed.xml'), 'utf8')
  writeSite(dist)
  assert.equal(readFileSync(join(dist, 'feed.xml'), 'utf8'), xmlBefore)
})

test('removing an edition removes it from feed.xml', () => {
  const { editions, dist } = stage()
  add(editions, dist, ['2026-08-25'])
  assert.equal(feedItems(readFileSync(join(dist, 'feed.xml'), 'utf8')).length, 2)

  remove(dist, ['16946F'])
  const items = feedItems(readFileSync(join(dist, 'feed.xml'), 'utf8'))
  assert.equal(items.length, 1)
  assert.equal(items[0].guid, editionUrl('observer-2026-08-25-183A1C.html'))
})

test('empty shelf still writes a valid empty RSS feed', () => {
  const { dist } = stage()
  writeSite(dist)
  const xml = readFileSync(join(dist, 'feed.xml'), 'utf8')
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>'))
  assert.ok(xml.includes('<rss version="2.0"'))
  assert.equal(feedItems(xml).length, 0)
  assert.equal(xml.includes('<lastBuildDate>'), false)
  assert.equal(check(dist).ok, true)
})

test('HTML typographic entities decode cleanly and XML special characters are escaped', () => {
  const html = `<!doctype html><html><head><title>T</title></head><body>
    <h2 class="lead-head">How Little &ldquo;Zero Data&rdquo; &amp; &lt;Privacy&gt; Mean</h2>
    <p class="dek">A hole stayed live &mdash; and &apos;trust&apos; broke.</p>
  </body></html>`
  assert.equal(headlineOf(html), 'How Little \u201CZero Data\u201D & <Privacy> Mean')
  assert.equal(dekOf(html), "A hole stayed live \u2014 and 'trust' broke.")

  const xml = renderFeed([
    {
      file: 'observer-2026-11-28-26349C.html',
      date: '2026-11-28',
      code: '26349C',
      headline: headlineOf(html),
      teaser: teaserOf(html),
    },
  ], 'https://shelf.example/')

  const items = feedItems(xml)
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'How Little \u201CZero Data\u201D &amp; &lt;Privacy&gt; Mean')
  assert.equal(items[0].description, 'A hole stayed live \u2014 and &apos;trust&apos; broke.')
  assert.equal(items[0].guid, 'https://shelf.example/observer-2026-11-28-26349C.html')
  assert.ok(xml.includes('<link>https://shelf.example/</link>'))
  assert.ok(!xml.includes('&ldquo;') && !xml.includes('&mdash;'))
})

test('teaserOf falls back to the opening paragraph when an edition has no dek', () => {
  const html = `<!doctype html><html><body>
    <article>
      <h2 class="lead-head">Lead Story</h2>
      <p class="first">Opening paragraph with <a href="https://jumble.social/notes/x">citation</a>.</p>
    </article>
  </body></html>`
  assert.equal(teaserOf(html), 'Opening paragraph with citation.')
})

test('vercel.json serves feed.xml with RSS content type', () => {
  const feedRule = VERCEL_JSON.headers.find((h) => h.source === '/feed.xml')
  assert.ok(feedRule)
  assert.ok(feedRule.headers.some((h) => h.key === 'Content-Type' && h.value === 'application/rss+xml; charset=utf-8'))
})
