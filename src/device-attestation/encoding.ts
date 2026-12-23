// Small strict readers for the two encodings an App Attest object uses. They
// only accept what those objects contain (definite lengths, low tags) and
// throw on anything else, since every byte here comes from an unknown caller.

const MAX_DEPTH = 8

export type CborValue = number | string | boolean | null | Buffer | CborValue[] | Map<string | number, CborValue>

function cborItem(buf: Buffer, start: number, depth: number): { value: CborValue; end: number } {
  if (depth > MAX_DEPTH) throw new Error('cbor: too deep')
  const first = buf[start]
  if (first === undefined) throw new Error('cbor: truncated')
  const major = first >> 5
  const info = first & 0x1f
  let pos = start + 1
  let arg: number
  if (info < 24) {
    arg = info
  } else if (info <= 26) {
    const size = 1 << (info - 24)
    if (pos + size > buf.length) throw new Error('cbor: truncated')
    arg = buf.readUIntBE(pos, size)
    pos += size
  } else {
    throw new Error('cbor: unsupported length')
  }

  switch (major) {
    case 0:
      return { value: arg, end: pos }
    case 1:
      return { value: -1 - arg, end: pos }
    case 2:
    case 3: {
      const end = pos + arg
      if (end > buf.length) throw new Error('cbor: truncated')
      const bytes = buf.subarray(pos, end)
      return { value: major === 2 ? bytes : bytes.toString('utf8'), end }
    }
    case 4: {
      const items: CborValue[] = []
      for (let i = 0; i < arg; i++) {
        const item = cborItem(buf, pos, depth + 1)
        items.push(item.value)
        pos = item.end
      }
      return { value: items, end: pos }
    }
    case 5: {
      const map = new Map<string | number, CborValue>()
      for (let i = 0; i < arg; i++) {
        const key = cborItem(buf, pos, depth + 1)
        if (typeof key.value !== 'string' && typeof key.value !== 'number') throw new Error('cbor: bad key')
        if (map.has(key.value)) throw new Error('cbor: repeated key')
        const item = cborItem(buf, key.end, depth + 1)
        map.set(key.value, item.value)
        pos = item.end
      }
      return { value: map, end: pos }
    }
    case 7:
      if (info === 20 || info === 21) return { value: info === 21, end: pos }
      if (info === 22) return { value: null, end: pos }
      throw new Error('cbor: unsupported value')
    default:
      throw new Error('cbor: unsupported type')
  }
}

export function decodeCbor(buf: Buffer): CborValue {
  const { value, end } = cborItem(buf, 0, 0)
  if (end !== buf.length) throw new Error('cbor: trailing bytes')
  return value
}

export function readCborPrefix(buf: Buffer): { value: CborValue; end: number } {
  return cborItem(buf, 0, 0)
}

interface DerNode {
  tag: number
  content: Buffer
}

function derChildren(buf: Buffer): DerNode[] {
  const out: DerNode[] = []
  let pos = 0
  while (pos < buf.length) {
    const tag = buf[pos]!
    if ((tag & 0x1f) === 0x1f) throw new Error('der: unsupported tag')
    const first = buf[pos + 1]
    if (first === undefined) throw new Error('der: truncated')
    pos += 2
    let length = first
    if (first & 0x80) {
      const size = first & 0x7f
      if (size === 0 || size > 4 || pos + size > buf.length) throw new Error('der: bad length')
      length = buf.readUIntBE(pos, size)
      pos += size
    }
    if (pos + length > buf.length) throw new Error('der: truncated')
    out.push({ tag, content: buf.subarray(pos, pos + length) })
    pos += length
  }
  return out
}

const SEQUENCE = 0x30
const OBJECT_ID = 0x06
const OCTET_STRING = 0x04
const EXTENSIONS = 0xa3
const CONTEXT_1 = 0xa1

function only(buf: Buffer, tag: number): Buffer {
  const nodes = derChildren(buf)
  const node = nodes[0]
  if (nodes.length !== 1 || !node || node.tag !== tag) throw new Error('der: unexpected structure')
  return node.content
}

// The octet string inside a certificate extension shaped like Apple's nonce:
// SEQUENCE { [1] { OCTET STRING } }.
export function certificateExtensionOctets(certificate: Buffer, oid: Buffer): Buffer {
  const tbs = derChildren(only(certificate, SEQUENCE))[0]
  if (!tbs || tbs.tag !== SEQUENCE) throw new Error('der: unexpected structure')
  const wrapper = derChildren(tbs.content).find((n) => n.tag === EXTENSIONS)
  if (!wrapper) throw new Error('der: no extensions')
  const matches = derChildren(only(wrapper.content, SEQUENCE)).filter((ext) => {
    const id = ext.tag === SEQUENCE ? derChildren(ext.content)[0] : undefined
    return id?.tag === OBJECT_ID && id.content.equals(oid)
  })
  const match = matches[0]
  if (matches.length !== 1 || !match) throw new Error('der: extension not found')
  const value = derChildren(match.content).at(-1)
  if (!value || value.tag !== OCTET_STRING) throw new Error('der: unexpected structure')
  return only(only(only(value.content, SEQUENCE), CONTEXT_1), OCTET_STRING)
}
