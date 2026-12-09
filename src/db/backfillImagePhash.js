import { pool } from '../config/db.js'
import { computeDHash } from '../utils/imageHash.js'

// One-off: fills phash for every photo uploaded BEFORE migration 026 added
// the column — everything uploaded after it already gets hashed at upload
// time (see uploadImage). Run once per environment: `node src/db/backfillImagePhash.js`.
// Fetches each image over HTTP (its own public R2 url) since the original
// upload bytes aren't kept anywhere — only the already-processed file is.
async function backfillImagePhash() {
  const [rows] = await pool.query('SELECT id, url FROM media_library WHERE phash IS NULL')
  console.log(`${rows.length} media_library row(s) missing a phash.`)

  let done = 0
  let failed = 0
  for (const row of rows) {
    try {
      const response = await fetch(row.url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const buffer = Buffer.from(await response.arrayBuffer())
      const hash = await computeDHash(buffer)
      await pool.query('UPDATE media_library SET phash = ? WHERE id = ?', [hash.toString(), row.id])
      done++
    } catch (err) {
      failed++
      console.error(`Failed on ${row.url}: ${err.message}`)
    }
  }
  console.log(`media_library: ${done} hashed, ${failed} failed.`)

  // Copies over onto product_images — the actual table checkSimilarImages
  // scans — for every row still missing it, whether it predates this script
  // or was just filled in above.
  const [result] = await pool.query(
    `UPDATE product_images pi
     JOIN media_library ml ON ml.url = pi.image_url
     SET pi.phash = ml.phash
     WHERE pi.phash IS NULL AND ml.phash IS NOT NULL`
  )
  console.log(`product_images: ${result.affectedRows} row(s) updated from media_library.`)

  process.exit(0)
}

backfillImagePhash().catch((err) => {
  console.error('Backfill failed:', err)
  process.exit(1)
})
