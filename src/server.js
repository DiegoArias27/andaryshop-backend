import express from 'express'
import cors from 'cors'
import helmet from 'helmet'
import { env } from './config/env.js'
import authRoutes from './routes/auth.routes.js'
import customersRoutes from './routes/customers.routes.js'
import { googleLoginCallback } from './controllers/customers.controller.js'
import { authRateLimit } from './middleware/rateLimit.js'
import categoriesRoutes from './routes/categories.routes.js'
import tagsRoutes from './routes/tags.routes.js'
import brandsRoutes from './routes/brands.routes.js'
import sizeOptionsRoutes from './routes/sizeOptions.routes.js'
import productsRoutes from './routes/products.routes.js'
import variantsRoutes from './routes/variants.routes.js'
import uploadRoutes from './routes/upload.routes.js'
import collectionsRoutes from './routes/collections.routes.js'
import bannersRoutes from './routes/banners.routes.js'
import bannerTemplatesRoutes from './routes/bannerTemplates.routes.js'
import pageLayoutsRoutes from './routes/pageLayouts.routes.js'
import packagesTileRoutes from './routes/packagesTile.routes.js'
import wholesaleRoutes from './routes/wholesale.routes.js'
import ordersRoutes from './routes/orders.routes.js'
import returnsRoutes from './routes/returns.routes.js'
import cashCutsRoutes from './routes/cashCuts.routes.js'
import heldSalesRoutes from './routes/heldSales.routes.js'
import settingsRoutes from './routes/settings.routes.js'
import notificationsRoutes from './routes/notifications.routes.js'
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js'
import { startCashCutScheduler } from './jobs/cashCutScheduler.js'
import { startNotificationScheduler } from './jobs/notificationScheduler.js'
import { startMediaCleanupScheduler } from './jobs/mediaCleanupScheduler.js'
import { startDbBackupScheduler } from './jobs/dbBackupScheduler.js'

const app = express()

// Railway (and most hosts) put the app behind a reverse proxy — without
// this, req.ip is the proxy's own address for every request, which breaks
// express-rate-limit's per-IP keying below (everyone would share one
// bucket) and any future IP-based logic. `1` trusts exactly one hop
// (the platform's own edge), not an arbitrary chain an attacker could spoof.
app.set('trust proxy', 1)

app.use(
  helmet({
    // A pure JSON API with no HTML/inline scripts of its own — CSP has
    // nothing to protect here, and cross-origin resource policy must stay
    // open since the storefront and admin panel (different origins) both
    // fetch() this API directly.
    contentSecurityPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
)
// Google's hosted sign-in page lands here as a top-level form POST (not a
// fetch() call), with Origin: https://accounts.google.com — registered
// before the cors() allowlist below so that request never has to pass it
// (the generic origin check otherwise answers it with a raw
// {"error":"Not allowed by CORS"} body instead of the redirect it expects).
app.post(
  '/api/customers/google/callback',
  express.urlencoded({ extended: true }),
  authRateLimit,
  googleLoginCallback
)

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || env.allowedOrigins.includes(origin)) {
        callback(null, true)
      } else {
        callback(new Error('Not allowed by CORS'))
      }
    },
  })
)
app.use(express.json())
// Google's own hosted sign-in page POSTs the credential here as a plain
// HTML form (application/x-www-form-urlencoded), not JSON — see
// customers.controller.js's googleLoginCallback.
app.use(express.urlencoded({ extended: true }))

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok' })
})

app.use('/api/auth', authRoutes)
app.use('/api/customers', customersRoutes)
app.use('/api/categories', categoriesRoutes)
app.use('/api/tags', tagsRoutes)
app.use('/api/brands', brandsRoutes)
app.use('/api/size-options', sizeOptionsRoutes)
app.use('/api/products', productsRoutes)
app.use('/api/variants', variantsRoutes)
app.use('/api/uploads', uploadRoutes)
app.use('/api/collections', collectionsRoutes)
app.use('/api/banners', bannersRoutes)
app.use('/api/banner-templates', bannerTemplatesRoutes)
app.use('/api/page-layouts', pageLayoutsRoutes)
app.use('/api/packages-tile', packagesTileRoutes)
app.use('/api/wholesale-tiers', wholesaleRoutes)
app.use('/api/orders', ordersRoutes)
app.use('/api/returns', returnsRoutes)
app.use('/api/cash-cuts', cashCutsRoutes)
app.use('/api/held-sales', heldSalesRoutes)
app.use('/api/settings', settingsRoutes)
app.use('/api/notifications', notificationsRoutes)

app.use(notFoundHandler)
app.use(errorHandler)

app.listen(env.port, () => {
  console.log(`ANDARY SHOP API listening on port ${env.port}`)
  startCashCutScheduler()
  startNotificationScheduler()
  startMediaCleanupScheduler()
  startDbBackupScheduler()
})
