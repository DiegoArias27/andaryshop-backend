import { Router } from 'express'
import {
  listProducts,
  getProductBySlug,
  getProductById,
  createProduct,
  updateProduct,
  deleteProduct,
  bulkDeleteProducts,
  addProductImages,
  checkSimilarImages,
  updateProductImage,
  reorderProductImages,
  deleteProductImage,
  setProductTags,
  bulkUpdateDiscount,
  bulkSetNew,
  clearAllNewTags,
  getProductSalesCounts,
} from '../controllers/products.controller.js'
import {
  addVariant,
  updateVariant,
  deleteVariant,
} from '../controllers/variants.controller.js'
import { requireAdmin } from '../middleware/auth.js'

const router = Router()

router.get('/', listProducts)
router.patch('/bulk-discount', requireAdmin, bulkUpdateDiscount)
router.patch('/bulk-new', requireAdmin, bulkSetNew)
router.patch('/clear-new', requireAdmin, clearAllNewTags)
router.delete('/bulk', requireAdmin, bulkDeleteProducts)
router.get('/slug/:slug', getProductBySlug)
router.get('/sales-counts', requireAdmin, getProductSalesCounts)
router.get('/:id', getProductById)
router.post('/', requireAdmin, createProduct)
router.put('/:id', requireAdmin, updateProduct)
router.delete('/:id', requireAdmin, deleteProduct)

router.post('/:id/images', requireAdmin, addProductImages)
router.post('/images/similar', requireAdmin, checkSimilarImages)
router.put('/:id/images/reorder', requireAdmin, reorderProductImages)
router.put('/images/:imageId', requireAdmin, updateProductImage)
router.delete('/images/:imageId', requireAdmin, deleteProductImage)
router.put('/:id/tags', requireAdmin, setProductTags)

router.post('/:id/variants', requireAdmin, addVariant)
router.put('/variants/:variantId', requireAdmin, updateVariant)
router.delete('/variants/:variantId', requireAdmin, deleteVariant)

export default router
