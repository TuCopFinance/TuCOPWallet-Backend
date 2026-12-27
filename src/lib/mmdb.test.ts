import { _resetGeoForTests, geoFor } from './geoip'
import { MmdbReader } from './mmdb'

// Builds a tiny IPv4 MaxMind DB with one /24 per entry, so the reader is
// checked against bytes laid out exactly as the format describes.
function str(s: string): Buffer {
  const b = Buffer.from(s, 'utf8')
  const head = b.length < 29 ? [(2 << 5) | b.length] : [(2 << 5) | 29, b.length - 29]
  return Buffer.concat([Buffer.from(head), b])
}
function uint32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n)
  return Buffer.concat([Buffer.from([(6 << 5) | 4]), b])
}
function map(entries: Array<[string, Buffer]>): Buffer {
  return Buffer.concat([Buffer.from([(7 << 5) | entries.length]), ...entries.flatMap(([k, v]) => [str(k), v])])
}

function buildDb(entries: Array<{ prefix: [number, number, number]; data: Buffer }>): Buffer {
  const nodes: Array<[number, number]> = [[-1, -1]]
  const dataParts: Buffer[] = []
  const dataOffsets: number[] = []
  let dataLen = 0
  for (const e of entries) {
    dataOffsets.push(dataLen)
    dataParts.push(e.data)
    dataLen += e.data.length
  }
  entries.forEach((e, idx) => {
    const bits = e.prefix.flatMap((p) => Array.from({ length: 8 }, (_, i) => (p >> (7 - i)) & 1))
    let node = 0
    bits.forEach((bit, depth) => {
      const rec = nodes[node]!
      if (depth === bits.length - 1) {
        rec[bit] = -(idx + 2)
        return
      }
      if (rec[bit]! < 0 && rec[bit] === -1) {
        nodes.push([-1, -1])
        rec[bit] = nodes.length - 1
      }
      node = rec[bit]!
    })
  })
  const nodeCount = nodes.length
  const tree = Buffer.alloc(nodeCount * 6)
  nodes.forEach(([l, r], i) => {
    const resolve = (v: number) => (v === -1 ? nodeCount : v < -1 ? nodeCount + 16 + dataOffsets[-v - 2]! : v)
    tree.writeUIntBE(resolve(l), i * 6, 3)
    tree.writeUIntBE(resolve(r), i * 6 + 3, 3)
  })
  const meta = map([
    ['node_count', uint32(nodeCount)],
    ['record_size', uint32(24)],
    ['ip_version', uint32(4)],
  ])
  return Buffer.concat([
    tree,
    Buffer.alloc(16),
    ...dataParts,
    Buffer.from([0xab, 0xcd, 0xef]),
    Buffer.from('MaxMind.com'),
    meta,
  ])
}

const countryDb = new MmdbReader(
  buildDb([
    { prefix: [181, 49, 0], data: map([['country', map([['iso_code', str('CO')]])]]) },
    { prefix: [8, 8, 8], data: map([['country', map([['iso_code', str('US')]])]]) },
  ]),
)
const asnDb = new MmdbReader(
  buildDb([
    {
      prefix: [181, 49, 0],
      data: map([
        ['autonomous_system_number', uint32(14080)],
        ['autonomous_system_organization', str('Telmex\u0007 Colombia')],
      ]),
    },
  ]),
)

describe('MmdbReader', () => {
  it('finds the record of an address inside a known range', () => {
    expect(countryDb.lookup('181.49.0.77')).toEqual({ country: { iso_code: 'CO' } })
    expect(countryDb.lookup('8.8.8.8')).toEqual({ country: { iso_code: 'US' } })
  })

  it('answers null outside every range and for garbage', () => {
    expect(countryDb.lookup('181.49.1.1')).toBeNull()
    expect(countryDb.lookup('10.0.0.1')).toBeNull()
    expect(countryDb.lookup('not-an-ip')).toBeNull()
  })

  it('refuses a file without metadata', () => {
    expect(() => new MmdbReader(Buffer.from('nope'))).toThrow('mmdb: no metadata')
  })
})

describe('geoFor', () => {
  afterEach(() => _resetGeoForTests())

  it('gives country and network, with control characters removed', () => {
    _resetGeoForTests({ country: countryDb, asn: asnDb })
    expect(geoFor('::ffff:181.49.0.9')).toEqual({ country: 'CO', asn: 14080, asnOrg: 'Telmex Colombia' })
    expect(geoFor('8.8.8.8')).toEqual({ country: 'US', asn: null, asnOrg: null })
  })

  it('without files or address everything is unknown', () => {
    _resetGeoForTests({ country: null, asn: null })
    expect(geoFor('181.49.0.9')).toEqual({ country: 'unknown', asn: null, asnOrg: null })
    expect(geoFor(null)).toEqual({ country: 'unknown', asn: null, asnOrg: null })
  })
})
