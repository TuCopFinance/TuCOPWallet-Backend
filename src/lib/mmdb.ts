import { isIP } from 'node:net'

// Minimal reader for MaxMind DB files (the format DB-IP Lite also uses).
// Read-only, in memory, no network. Spec: https://maxmind.github.io/MaxMind-DB/
const METADATA_MARKER = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com')])
const DATA_SECTION_SEPARATOR = 16

export type MmdbValue = string | number | bigint | boolean | Buffer | MmdbValue[] | { [k: string]: MmdbValue } | null

class Decoder {
  constructor(
    private readonly buf: Buffer,
    private readonly base: number,
  ) {}

  decode(offset: number): [MmdbValue, number] {
    const ctrl = this.buf[offset]
    if (ctrl === undefined) throw new Error('mmdb: read past end')
    let pos = offset + 1
    let type = ctrl >> 5
    if (type === 1) {
      const [target, next] = this.pointer(ctrl, pos)
      const [value] = this.decode(this.base + target)
      return [value, next]
    }
    if (type === 0) {
      const ext = this.buf[pos]
      if (ext === undefined) throw new Error('mmdb: read past end')
      type = 7 + ext
      pos += 1
    }
    let size = ctrl & 0x1f
    if (size === 29) {
      size = 29 + this.byte(pos)
      pos += 1
    } else if (size === 30) {
      size = 285 + this.buf.readUInt16BE(pos)
      pos += 2
    } else if (size === 31) {
      size = 65821 + this.buf.readUIntBE(pos, 3)
      pos += 3
    }
    switch (type) {
      case 2:
        return [this.buf.toString('utf8', pos, pos + size), pos + size]
      case 3:
        return [this.buf.readDoubleBE(pos), pos + 8]
      case 4:
        return [this.buf.subarray(pos, pos + size), pos + size]
      case 5:
      case 6:
      case 8:
        return [size === 0 ? 0 : this.buf.readUIntBE(pos, size), pos + size]
      case 9:
      case 10: {
        let v = 0n
        for (let i = 0; i < size; i++) v = (v << 8n) | BigInt(this.byte(pos + i))
        return [v, pos + size]
      }
      case 7: {
        const out: { [k: string]: MmdbValue } = {}
        for (let i = 0; i < size; i++) {
          const [key, afterKey] = this.decode(pos)
          const [value, afterValue] = this.decode(afterKey)
          out[String(key)] = value
          pos = afterValue
        }
        return [out, pos]
      }
      case 11: {
        const out: MmdbValue[] = []
        for (let i = 0; i < size; i++) {
          const [value, next] = this.decode(pos)
          out.push(value)
          pos = next
        }
        return [out, pos]
      }
      case 14:
        return [size !== 0, pos]
      case 15:
        return [this.buf.readFloatBE(pos), pos + 4]
      default:
        throw new Error(`mmdb: unknown type ${type}`)
    }
  }

  private byte(pos: number): number {
    const b = this.buf[pos]
    if (b === undefined) throw new Error('mmdb: read past end')
    return b
  }

  private pointer(ctrl: number, pos: number): [number, number] {
    const ss = (ctrl >> 3) & 0x3
    const vvv = ctrl & 0x7
    if (ss === 0) return [(vvv << 8) | this.byte(pos), pos + 1]
    if (ss === 1) return [((vvv << 16) | this.buf.readUInt16BE(pos)) + 2048, pos + 2]
    if (ss === 2) return [((vvv << 24) | this.buf.readUIntBE(pos, 3)) + 526336, pos + 3]
    return [this.buf.readUInt32BE(pos), pos + 4]
  }
}

function ipBits(ip: string): number[] | null {
  const v = isIP(ip)
  if (v === 4) {
    const parts = ip.split('.').map(Number)
    return parts.flatMap((p) => Array.from({ length: 8 }, (_, i) => (p >> (7 - i)) & 1))
  }
  if (v !== 6) return null
  let text = ip
  let tail: number[] = []
  const lastColon = text.lastIndexOf(':')
  const maybeV4 = text.slice(lastColon + 1)
  if (isIP(maybeV4) === 4) {
    const p = maybeV4.split('.').map(Number)
    tail = [((p[0] ?? 0) << 8) | (p[1] ?? 0), ((p[2] ?? 0) << 8) | (p[3] ?? 0)]
    text = text.slice(0, lastColon + 1) + '0'
  }
  const [head, rest] = text.split('::') as [string, string | undefined]
  const parse = (s: string) => (s === '' ? [] : s.split(':').map((h) => parseInt(h, 16)))
  let groups = parse(head)
  if (rest !== undefined) {
    const right = parse(rest)
    groups = [...groups, ...Array(8 - groups.length - right.length).fill(0), ...right]
  }
  if (tail.length) groups = [...groups.slice(0, 6), ...tail]
  if (groups.length !== 8 || groups.some((g) => Number.isNaN(g))) return null
  return groups.flatMap((g) => Array.from({ length: 16 }, (_, i) => (g >> (15 - i)) & 1))
}

export class MmdbReader {
  private readonly nodeCount: number
  private readonly recordSize: number
  private readonly ipVersion: number
  private readonly treeSize: number
  private readonly decoder: Decoder
  private ipv4Start: number | null = null

  constructor(private readonly buf: Buffer) {
    const at = buf.lastIndexOf(METADATA_MARKER)
    if (at < 0) throw new Error('mmdb: no metadata')
    const metaStart = at + METADATA_MARKER.length
    const [meta] = new Decoder(buf, metaStart).decode(metaStart)
    const m = meta as { [k: string]: MmdbValue }
    this.nodeCount = Number(m.node_count)
    this.recordSize = Number(m.record_size)
    this.ipVersion = Number(m.ip_version)
    if (![24, 28, 32].includes(this.recordSize) || !(this.nodeCount > 0)) throw new Error('mmdb: bad metadata')
    this.treeSize = (this.recordSize * 2 * this.nodeCount) / 8
    this.decoder = new Decoder(buf, this.treeSize + DATA_SECTION_SEPARATOR)
  }

  private record(node: number, bit: number): number {
    const b = this.buf
    if (this.recordSize === 24) {
      const off = node * 6 + bit * 3
      return b.readUIntBE(off, 3)
    }
    if (this.recordSize === 28) {
      const off = node * 7
      const middle = b[off + 3] ?? 0
      return bit === 0
        ? ((middle & 0xf0) << 20) | b.readUIntBE(off, 3)
        : ((middle & 0x0f) << 24) | b.readUIntBE(off + 4, 3)
    }
    return b.readUInt32BE(node * 8 + bit * 4)
  }

  lookup(ip: string): MmdbValue {
    const bits = ipBits(ip)
    if (!bits) return null
    let node = 0
    if (bits.length === 32 && this.ipVersion === 6) {
      if (this.ipv4Start === null) {
        let n = 0
        for (let i = 0; i < 96 && n < this.nodeCount; i++) n = this.record(n, 0)
        this.ipv4Start = n
      }
      node = this.ipv4Start
    }
    for (const bit of bits) {
      if (node >= this.nodeCount) break
      node = this.record(node, bit)
    }
    if (node <= this.nodeCount) return null
    const [value] = this.decoder.decode(this.treeSize + (node - this.nodeCount))
    return value
  }
}
