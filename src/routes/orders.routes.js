import { Router } from 'express'
import {
  createOrder,
  getMyUncontactedOrder,
  createPosSale,
  listOrders,
  getAllTimeStats,
  getPendingCatalogItems,
  linkPendingCatalogItem,
  updatePendingCatalogItem,
  markPendingCatalogItemUnique,
  getOrder,
  getOrderByToken,
  claimOrder,
  updateMyOrderItems,
  listMyOrders,
  listMyOrdersByDevice,
  updateOrder,
  updateOrderPhone,
  updateOrderName,
  updateUncontacted,
  updateFulfillmentStatus,
  confirmOrder,
  cancelOrder,
  cancelConfirmedOrder,
} from '../controllers/orders.controller.js'
import { requireAdmin, requireCustomer } from '../middleware/auth.js'
import { orderRateLimit } from '../middleware/rateLimit.js'

const router = Router()

// Public — hit right when a customer clicks "Enviar pedido por WhatsApp",
// guest or logged in.
router.post('/', orderRateLimit, createOrder)
// Public, keyed by the caller's own IP alone — see getMyUncontactedOrder.
// A real path segment, registered before /:id below for the usual reason.
router.get('/my-uncontacted', getMyUncontactedOrder)
// Public too — anyone holding the link (see createOrder's returned token)
// can view that one order's status, no login needed. /:token has its own
// path segment (/public/...) so it never collides with the admin-only
// /:id route below.
router.get('/public/:token', getOrderByToken)
// Logged in, but intentionally NOT requireAdmin — claiming only ever
// touches the one order matching this exact token (see claimOrder).
router.post('/public/:token/claim', requireCustomer, claimOrder)
// Public too, same "holding the token is the authorization" rule — lets
// the customer edit their own still-pending order (see OrderStatus.tsx's
// self-service editor) without needing to be logged in at all.
router.patch('/public/:token/items', orderRateLimit, updateMyOrderItems)
// A real path segment before /:id below — registered first so Express
// never mistakes "mine" for an :id.
router.get('/mine', requireCustomer, listMyOrders)
// Public, keyed by X-Device-Id alone — see listMyOrdersByDevice. A guest's
// equivalent of /mine above, for Account.tsx's AuthGate.
router.get('/mine-by-device', listMyOrdersByDevice)

router.post('/pos', requireAdmin, createPosSale)
router.get('/stats/all-time', requireAdmin, getAllTimeStats)
// Real path segments before /:id below — registered first so Express never
// mistakes them for an :id (same reason /stats/all-time is already here).
router.get('/pending-catalog-items', requireAdmin, getPendingCatalogItems)
router.patch('/items/:itemId/link', requireAdmin, linkPendingCatalogItem)
router.patch('/items/:itemId/mark-unique', requireAdmin, markPendingCatalogItemUnique)
router.patch('/items/:itemId', requireAdmin, updatePendingCatalogItem)
router.get('/', requireAdmin, listOrders)
router.get('/:id', requireAdmin, getOrder)
router.put('/:id', requireAdmin, updateOrder)
router.patch('/:id/phone', requireAdmin, updateOrderPhone)
router.patch('/:id/name', requireAdmin, updateOrderName)
router.patch('/:id/uncontacted', requireAdmin, updateUncontacted)
router.patch('/:id/fulfillment-status', requireAdmin, updateFulfillmentStatus)
router.post('/:id/confirm', requireAdmin, confirmOrder)
router.post('/:id/cancel', requireAdmin, cancelOrder)
router.post('/:id/cancel-confirmed', requireAdmin, cancelConfirmedOrder)

export default router
