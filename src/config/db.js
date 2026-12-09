import mysql from 'mysql2/promise'
import { env } from './env.js'

// Railway's managed MySQL runs its session clock in UTC by default. Left
// alone, CURRENT_TIMESTAMP/NOW() (orders.created_at, confirmed_at, etc.)
// get stamped in UTC while every admin page filters "hoy"/"esta semana"
// against the business's own local calendar day (Aguascalientes, UTC-6
// year-round — Mexico dropped DST almost everywhere in 2022) — an order
// placed in the evening already lands on "tomorrow" for the server, so it
// silently falls outside today's date range (shows up eventually once the
// range widens, but never where you'd expect it that same day). Setting
// the session's own time_zone on every pooled connection fixes this at the
// source instead of having to convert it back and forth in every query
// across orders/cashCuts/returns/restock history.
export const pool = mysql.createPool({
  host: env.db.host,
  port: env.db.port,
  user: env.db.user,
  password: env.db.password,
  database: env.db.name,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  dateStrings: true,
  // Without this, mysql2 reads a BIGINT (product_images.phash,
  // media_library.phash — currently the only BIGINT columns in the schema)
  // back as a lossy JS number once it passes Number.MAX_SAFE_INTEGER, which
  // a 64-bit hash routinely does — corrupting it silently instead of
  // throwing, so every phash comparison would quietly stop matching. Forces
  // it to come back as the exact decimal string instead (same shape
  // DECIMAL columns like price already come back as, so nothing downstream
  // of THOSE changes).
  supportBigNumbers: true,
  bigNumberStrings: true,
  // Controls how a plain JS Date object gets serialized when passed
  // straight in as a query parameter (e.g. `new Date()` for period_to) —
  // independent from dateStrings above, which only governs the read side.
  // Left at mysql2's 'local' default, it formats using the SERVER
  // PROCESS's own ambient timezone (UTC on Railway), then this session's
  // SET time_zone = '-06:00' re-interprets that already-UTC-shaped string
  // as if it were -06:00 wall-clock and shifts it another 6h on storage —
  // showing up later as a period_to/created_at 6h apart that should've
  // been seconds apart. Matching this to the session's own fixed offset
  // makes both sides agree.
  timezone: '-06:00',
})

pool.on('connection', (connection) => {
  connection.query("SET time_zone = '-06:00'")
})
