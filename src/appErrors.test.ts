import request from 'supertest'
import { app } from './app'

describe('app error surface', () => {
  it('sets x-request-id on every response and echoes a sane incoming id', async () => {
    const generated = await request(app).get('/definitely-not-a-route')
    expect(generated.status).toBe(404)
    expect(generated.body).toEqual({ error: 'not found' })
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/)

    const echoed = await request(app)
      .get('/definitely-not-a-route')
      .set('X-Request-Id', 'wallet-req-1234')
    expect(echoed.headers['x-request-id']).toBe('wallet-req-1234')
  })

  it('answers malformed JSON with a JSON error instead of an HTML page', async () => {
    const res = await request(app)
      .post('/api/transactions/watch')
      .set('Content-Type', 'application/json')
      .send('{"address":')
    expect(res.status).toBe(400)
    expect(res.headers['content-type']).toMatch(/application\/json/)
    expect(res.body).toMatchObject({
      code: 'invalid_json',
      request_id: res.headers['x-request-id'],
    })
  })
})
