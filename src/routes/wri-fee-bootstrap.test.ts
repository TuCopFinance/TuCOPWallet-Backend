import request from 'supertest'
import { app } from '../app'

const mockRelayClients = jest.fn()
jest.mock('../lib/wriRelay', () => ({
  ...jest.requireActual('../lib/wriRelay'),
  getRelayClients: () => mockRelayClients(),
}))

describe('POST /api/wri/fee-adapter-bootstrap', () => {
  afterEach(() => {
    delete process.env.WRI_FEE_BOOTSTRAP_ENABLED
  })

  it.each(['false', 'true'])('answers disabled and never touches the relay wallet (old switch: %s)', async (old) => {
    process.env.WRI_FEE_BOOTSTRAP_ENABLED = old
    const res = await request(app)
      .post('/api/wri/fee-adapter-bootstrap')
      .send({ address: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })
    expect(res.status).toBe(503)
    expect(res.body).toEqual({ error: 'fee bootstrap disabled' })
    expect(mockRelayClients).not.toHaveBeenCalled()
  })
})
