import { Router } from 'express'
import { listHeldSales, createHeldSale, deleteHeldSale } from '../controllers/heldSales.controller.js'
import { requireAdmin } from '../middleware/auth.js'

const router = Router()

router.get('/', requireAdmin, listHeldSales)
router.post('/', requireAdmin, createHeldSale)
router.delete('/:id', requireAdmin, deleteHeldSale)

export default router
