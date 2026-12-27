import { Router } from 'express'
import { perIpLimiter } from './wri'

// Retired. It paid for an approve() inside the wallet's executor, which only
// the wallet itself can call, so it could never go through. Nobody needs it:
// Celo charges network fees in USDC and USDT without an allowance. Installed
// apps still call it and know this answer.
const router = Router()

router.post('/api/wri/fee-adapter-bootstrap', perIpLimiter, (_req, res) => {
  res.status(503).json({ error: 'fee bootstrap disabled' })
})

export default router
