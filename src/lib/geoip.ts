import { readFileSync } from 'node:fs'
import { env } from './env'
import { createLogger } from './logger'
import { MmdbReader, type MmdbValue } from './mmdb'

const log = createLogger('lib:geoip')

export interface GeoInfo {
  country: string
  asn: number | null
  asnOrg: string | null
}

const UNKNOWN: GeoInfo = { country: 'unknown', asn: null, asnOrg: null }

type Slot = { reader: MmdbReader | null; tried: boolean }
const slots: Record<'country' | 'asn', Slot> = {
  country: { reader: null, tried: false },
  asn: { reader: null, tried: false },
}

function open(kind: 'country' | 'asn'): MmdbReader | null {
  const slot = slots[kind]
  if (slot.tried) return slot.reader
  slot.tried = true
  const path = kind === 'country' ? env.RAMP_GEO_COUNTRY_MMDB : env.RAMP_GEO_ASN_MMDB
  if (!path) return null
  try {
    slot.reader = new MmdbReader(readFileSync(path))
  } catch (err) {
    log.warn(JSON.stringify({ event: 'geoip_unavailable', kind, reason: err instanceof Error ? err.message : 'unreadable' }))
  }
  return slot.reader
}

export function stripControl(s: string): string {
  let out = ''
  for (const ch of s) {
    const c = ch.charCodeAt(0)
    if (c > 0x1f && c !== 0x7f) out += ch
  }
  return out
}

const clean = (v: unknown, max: number): string | null =>
  typeof v === 'string' && v.length > 0 ? stripControl(v).slice(0, max) : null

function field(v: MmdbValue, ...path: string[]): unknown {
  let cur: unknown = v
  for (const k of path) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || Buffer.isBuffer(cur)) return undefined
    cur = (cur as Record<string, unknown>)[k]
  }
  return cur
}

// Country and network of an address from local files only. Any failure gives
// "unknown": this feeds logs, never a decision.
export function geoFor(ip: string | null | undefined): GeoInfo {
  if (!ip) return UNKNOWN
  const addr = ip.startsWith('::ffff:') ? ip.slice(7) : ip
  try {
    const countryDb = open('country')
    const asnDb = open('asn')
    const c = countryDb ? countryDb.lookup(addr) : null
    const a = asnDb ? asnDb.lookup(addr) : null
    const iso = clean(field(c, 'country', 'iso_code'), 2)
    const asn = field(a, 'autonomous_system_number')
    return {
      country: iso ?? 'unknown',
      asn: typeof asn === 'number' ? asn : null,
      asnOrg: clean(field(a, 'autonomous_system_organization'), 60),
    }
  } catch {
    return UNKNOWN
  }
}

export function _resetGeoForTests(readers?: { country?: MmdbReader | null; asn?: MmdbReader | null }): void {
  slots.country = { reader: readers?.country ?? null, tried: readers !== undefined }
  slots.asn = { reader: readers?.asn ?? null, tried: readers !== undefined }
}
