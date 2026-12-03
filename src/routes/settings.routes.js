import { Router } from 'express'
import { getSettings, updateSettings, getPublicSettings } from '../controllers/settings.controller.js'
import { requireAdmin } from '../middleware/auth.js'

const router = Router()

router.get('/public', getPublicSettings)
router.get('/', requireAdmin, getSettings)
router.put('/', requireAdmin, updateSettings)

export default router
