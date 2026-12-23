import request from 'supertest'
import { app } from '../app'
import { WEBHOOK_PATH } from './tucopramp-webhooks'
import { DIRECT_WEBHOOK_PATH } from './tucopramp-webhooks-direct'

function limitOf(header: string | undefined): string | undefined {
  return /limit=(\d+)/.exec(header ?? '')?.[1]
}

describe('per-IP rate limit and ramp webhooks', () => {
  it.each([WEBHOOK_PATH, DIRECT_WEBHOOK_PATH])('puts %s under its own ceiling', async (path) => {
    const res = await request(app).post(path).send('{}')
    expect(limitOf(res.headers['ratelimit'])).toBe('1200')
  })

  it('keeps the global ceiling everywhere else', async () => {
    const res = await request(app).get('/api/no-such-route')
    expect(limitOf(res.headers['ratelimit'])).toBe('300')
  })

  it('does not count webhook posts against the global ceiling', async () => {
    const before = await request(app).get('/api/no-such-route')
    const remainingBefore = Number(/remaining=(\d+)/.exec(before.headers['ratelimit'] ?? '')?.[1])
    for (let i = 0; i < 310; i += 1) {
      const res = await request(app).post(DIRECT_WEBHOOK_PATH).send('{}')
      expect(res.status).not.toBe(429)
    }
    const after = await request(app).get('/api/no-such-route')
    expect(after.status).not.toBe(429)
    const remainingAfter = Number(/remaining=(\d+)/.exec(after.headers['ratelimit'] ?? '')?.[1])
    expect(remainingAfter).toBe(remainingBefore - 1)
  })
})
