import { Router } from 'express'
import {
  listSizeOptions,
  createSizeOption,
  updateSizeOption,
  deleteSizeOption,
} from '../controllers/sizeOptions.controller.js'
import { requireAdmin } from '../middleware/auth.js'

const router = Router()

router.get('/', listSizeOptions)
router.post('/', requireAdmin, createSizeOption)
router.put('/:id', requireAdmin, updateSizeOption)
router.delete('/:id', requireAdmin, deleteSizeOption)

export default router
