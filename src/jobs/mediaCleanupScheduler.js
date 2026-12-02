import { pool } from '../config/db.js'
import { deleteR2ObjectByUrl } from '../utils/r2Cleanup.js'

// Not time-sensitive at all (unlike cashCutScheduler) — this just needs to
// run occasionally, so a wide interval is fine.
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // every 6 hours

// How long an uploaded-but-never-attached photo sits before it's treated as
// orphaned — long enough that it's never deleted out from under an admin
// who uploaded it moments ago and hasn't saved the product/banner/category
// it's meant for yet.
const GRACE_HOURS = 48

/** Every image ever uploaded through the admin goes into media_library
 * immediately (see upload.controller.js), whether or not it ends up
 * attached to anything — picking a different photo before saving, or just
 * abandoning a draft, leaves the first one sitting in R2 forever with
 * nothing pointing at it. deleteR2ObjectByUrl already has the full,
 * carefully-checked "is this actually still in use anywhere" logic (reused
 * as-is here, not reimplemented) — this just finds candidates old enough to
 * be worth checking and runs that same safe delete on each. */
async function checkAndClean() {
  try {
    const [rows] = await pool.query(
      'SELECT url FROM media_library WHERE created_at < (NOW() - INTERVAL ? HOUR)',
      [GRACE_HOURS]
    )
    if (rows.length === 0) return

    let deleted = 0
    for (const { url } of rows) {
      if (await deleteR2ObjectByUrl(url)) deleted++
    }
    if (deleted > 0) {
      console.log(`[mediaCleanupScheduler] Deleted ${deleted} orphaned image(s) of ${rows.length} candidate(s)`)
    }
  } catch (err) {
    console.error('[mediaCleanupScheduler] Error checking for orphaned images:', err)
  }
}

/** Started once at server boot, same pattern as cashCutScheduler/
 * notificationScheduler — a single in-process interval is plenty here. */
export function startMediaCleanupScheduler() {
  checkAndClean()
  setInterval(checkAndClean, CHECK_INTERVAL_MS)
}
