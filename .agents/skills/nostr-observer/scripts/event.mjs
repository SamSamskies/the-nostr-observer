// NIP-01 event id and BIP-340 schnorr.
//
// Fallback readiness reads leave the search relay and ask public hosts. `req`
// keeps any EVENT that carries an id, so those answers are checked here before
// they can become a write list or a rank service. Search-relay reads stay on
// the existing contract: this skill still has no install step, and Node's
// secp256k1 support is ECDSA, not the schnorr Nostr uses.

import { createHash, randomBytes } from 'node:crypto'

const FIELD = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn
const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n
const G = {
  x: 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  y: 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
}

const HEX32 = /^[0-9a-f]{64}$/
const HEX64 = /^[0-9a-f]{128}$/

const mod = (value, m = FIELD) => {
  const rest = value % m
  return rest >= 0n ? rest : rest + m
}

function pow (base, exp, m) {
  let out = 1n
  let cur = mod(base, m)
  let e = exp
  while (e > 0n) {
    if (e & 1n) out = mod(out * cur, m)
    cur = mod(cur * cur, m)
    e >>= 1n
  }
  return out
}

const inv = (value, m = FIELD) => pow(value, m - 2n, m)

function bytes32 (hex) {
  return Buffer.from(hex, 'hex')
}

function hexOf (bytes) {
  return Buffer.from(bytes).toString('hex')
}

function intOf (hex) {
  return BigInt('0x' + hex)
}

function hex32 (value) {
  return value.toString(16).padStart(64, '0')
}

function taggedHash (tag, ...parts) {
  const tagHash = createHash('sha256').update(tag).digest()
  return createHash('sha256').update(tagHash).update(tagHash).update(Buffer.concat(parts)).digest()
}

function liftX (x) {
  if (x >= FIELD) return null
  const ySq = mod(x * x * x + 7n)
  const y = pow(ySq, (FIELD + 1n) / 4n, FIELD)
  if (mod(y * y) !== ySq) return null
  return { x, y: y % 2n === 0n ? y : FIELD - y }
}

function pointAdd (left, right) {
  if (!left) return right
  if (!right) return left
  if (left.x === right.x) {
    if (left.y !== right.y) return null
    if (left.y === 0n) return null
    const slope = mod(3n * left.x * left.x * inv(2n * left.y))
    const x = mod(slope * slope - 2n * left.x)
    return { x, y: mod(slope * (left.x - x) - left.y) }
  }
  const slope = mod((right.y - left.y) * inv(right.x - left.x))
  const x = mod(slope * slope - left.x - right.x)
  return { x, y: mod(slope * (left.x - x) - left.y) }
}

function pointMul (point, scalar) {
  let out = null
  let cur = point
  let k = scalar
  while (k > 0n) {
    if (k & 1n) out = pointAdd(out, cur)
    cur = pointAdd(cur, cur)
    k >>= 1n
  }
  return out
}

function hasEvenY (point) {
  return point != null && point.y % 2n === 0n
}

/** BIP-340 verify. `message` is the 32-byte digest Nostr signs. */
export function schnorrVerify (pubkeyHex, message, signatureHex) {
  const pubkey = String(pubkeyHex || '').toLowerCase()
  const signature = String(signatureHex || '').toLowerCase()
  if (!HEX32.test(pubkey) || !HEX64.test(signature) || message?.length !== 32) return false
  const point = liftX(intOf(pubkey))
  if (!point) return false
  const r = intOf(signature.slice(0, 64))
  const s = intOf(signature.slice(64))
  if (r >= FIELD || s >= ORDER) return false
  const challenge = mod(intOf(hexOf(taggedHash(
    'BIP0340/challenge',
    bytes32(signature.slice(0, 64)),
    bytes32(pubkey),
    message,
  ))), ORDER)
  const rPoint = pointAdd(pointMul(G, s), pointMul(point, mod(-challenge, ORDER)))
  return hasEvenY(rPoint) && rPoint.x === r
}

/** BIP-340 sign. Tests use this to mint fallback fixtures; production only verifies. */
export function schnorrSign (seckeyHex, message, aux = randomBytes(32)) {
  const secret = intOf(String(seckeyHex || '').toLowerCase())
  if (secret <= 0n || secret >= ORDER || message?.length !== 32) {
    throw new Error('schnorrSign needs a 32-byte secret and a 32-byte message.')
  }
  const point = pointMul(G, secret)
  const d = hasEvenY(point) ? secret : ORDER - secret
  const t = Buffer.from(hex32(d), 'hex')
  const auxHash = taggedHash('BIP0340/aux', aux)
  for (let i = 0; i < 32; i++) t[i] ^= auxHash[i]
  const pubkey = hex32(point.x)
  const k0 = mod(intOf(hexOf(taggedHash('BIP0340/nonce', t, bytes32(pubkey), message))), ORDER)
  if (k0 === 0n) throw new Error('schnorrSign produced a zero nonce.')
  const rPoint = pointMul(G, k0)
  const k = hasEvenY(rPoint) ? k0 : ORDER - k0
  const challenge = mod(intOf(hexOf(taggedHash(
    'BIP0340/challenge',
    Buffer.from(hex32(rPoint.x), 'hex'),
    bytes32(pubkey),
    message,
  ))), ORDER)
  return hex32(rPoint.x) + hex32(mod(k + challenge * d, ORDER))
}

export function pubkeyOf (seckeyHex) {
  const secret = intOf(String(seckeyHex || '').toLowerCase())
  if (secret <= 0n || secret >= ORDER) throw new Error('Not a secp256k1 secret.')
  return hex32(pointMul(G, secret).x)
}

/** NIP-01 id: sha256 of the canonical serialization. */
export function eventId (event) {
  const payload = JSON.stringify([
    0,
    event.pubkey,
    event.created_at,
    event.kind,
    event.tags,
    event.content,
  ])
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

/** Fill id and sig. `draft` must already name pubkey, created_at, kind, tags, content. */
export function signEvent (draft, seckeyHex) {
  const event = {
    pubkey: String(draft.pubkey || pubkeyOf(seckeyHex)).toLowerCase(),
    created_at: draft.created_at,
    kind: draft.kind,
    tags: draft.tags || [],
    content: draft.content ?? '',
  }
  if (event.pubkey !== pubkeyOf(seckeyHex)) {
    throw new Error('signEvent pubkey does not match the secret.')
  }
  const id = eventId(event)
  return { ...event, id, sig: schnorrSign(seckeyHex, bytes32(id), Buffer.alloc(32)) }
}

/** True when the id hashes the body and the signature is the author's. */
export function verified (event) {
  if (!event || typeof event !== 'object') return false
  const id = String(event.id || '').toLowerCase()
  const pubkey = String(event.pubkey || '').toLowerCase()
  const sig = String(event.sig || '').toLowerCase()
  if (!HEX32.test(id) || !HEX32.test(pubkey) || !HEX64.test(sig)) return false
  if (!Number.isInteger(event.kind) || !Number.isFinite(event.created_at)) return false
  if (!Array.isArray(event.tags) || typeof event.content !== 'string') return false
  const computed = eventId({ ...event, pubkey })
  if (computed !== id) return false
  return schnorrVerify(pubkey, bytes32(computed), sig)
}
