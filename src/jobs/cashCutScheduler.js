import { pool } from '../config/db.js'
import { runCashCut } from '../controllers/cashCuts.controller.js'
import { createNotification } from '../controllers/notifications.controller.js'

const CHECK_INTERVAL_MS = 60_000

// The shop's own timezone — `hour`/`weekday` in cash_cut_settings are what
// the admin typed while looking at a clock in Mexico, but this scheduler
// runs on whatever server Railway happens to host it in (typically UTC).
// Date#setHours/getDay operate in THAT server's local zone, not the shop's,
// so using them directly fired the cut at the wrong real-world time —
// correct by the server's clock, several hours off from what the admin
// actually configured. Every slot below is computed by first reading the
// current wall-clock date/time AS OBSERVED IN this timezone, never the
// server's ambient one.
const SHOP_TIMEZONE = 'America/Mexico_City'

function wallClockParts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  })
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]))
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
  }
}

// How far SHOP_TIMEZONE's wall clock lags UTC at this exact instant (ms,
// positive = behind UTC) — computed fresh each call instead of a hardcoded
// offset so DST elsewhere (not Mexico, which no longer observes it) can
// never silently go stale.
function shopOffsetMs(date) {
  const p = wallClockParts(date, SHOP_TIMEZONE)
  const asIfUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return date.getTime() - asIfUTC
}

// pool.js reads MySQL DATETIME/TIMESTAMP columns back as plain strings
// ("2026-11-29 23:00:00", no offset — dateStrings: true) already in the
// session's own fixed -06:00 (the same one every connection is SET to).
// New Date() on a string like that gets parsed as the SERVER's ambient
// timezone (Railway: UTC), not -06:00 — silently shifting it 6 hours off
// from its real instant. Appending the offset explicitly is what every
// JS engine parses unambiguously and correctly.
function parseDbTimestamp(value) {
  return new Date(`${value.replace(' ', 'T')}-06:00`)
}

/** The most recent daily hour:minute slot (in SHOP_TIMEZONE) at or before
 * `now`, returned as a real absolute instant. */
function mostRecentDailySlot(hour, minute, now) {
  const offset = shopOffsetMs(now)
  const p = wallClockParts(now, SHOP_TIMEZONE)
  let slotMs = Date.UTC(p.year, p.month - 1, p.day, hour, minute, 0) + offset
  if (slotMs > now.getTime()) slotMs -= 24 * 60 * 60 * 1000
  return new Date(slotMs)
}

/** The most recent weekly weekday+hour:minute slot (in SHOP_TIMEZONE) at or
 * before `now`. Matches JS's Date#getDay() convention (0 = Sunday .. 6 =
 * Saturday) — SHOP_TIMEZONE's weekday, not the server's. */
function mostRecentWeeklySlot(hour, minute, weekday, now) {
  const offset = shopOffsetMs(now)
  const p = wallClockParts(now, SHOP_TIMEZONE)
  // getUTCDay() on a plain Y-M-D (no time-of-day) reads its weekday
  // correctly regardless of timezone — a calendar date has one weekday,
  // full stop, there's no offset to apply to it.
  const currentWeekday = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay()
  const diff = (currentWeekday - weekday + 7) % 7
  let slotMs = Date.UTC(p.year, p.month - 1, p.day, hour, minute, 0) + offset - diff * 24 * 60 * 60 * 1000
  if (slotMs > now.getTime()) slotMs -= 7 * 24 * 60 * 60 * 1000
  return new Date(slotMs)
}

/** Computed independent of how often this checker actually ticks — so a
 * missed tick (server restart, a slow query) still fires exactly once on
 * the next check after the slot, instead of needing to land on the exact
 * minute. Firing is gated by comparing against the last cut's own
 * timestamp, not by tracking "did we already fire this tick" in memory.
 *
 * The whole check-then-insert runs under a MySQL named lock (GET_LOCK),
 * held on one dedicated connection for the duration — Railway restarting
 * this service mid-deploy briefly runs the old and new instance together,
 * each with their own in-memory setInterval and each calling this
 * immediately at startup; without a lock that spans an actual DB round
 * trip, two instances can both read "no cut yet for this slot" before
 * either has inserted one, and both fire. GET_LOCK is scoped to the
 * connection that acquired it, so this must use the SAME connection for
 * the lock and the release — a pool.query() for each could silently run
 * on two different underlying connections. */
async function checkAndRun() {
  const connection = await pool.getConnection()
  try {
    const [[lockRow]] = await connection.query("SELECT GET_LOCK('andary_cash_cut_scheduler', 0) AS acquired")
    if (!lockRow.acquired) return // another instance is already running this exact check

    try {
      const [settingsRows] = await connection.query('SELECT * FROM cash_cut_settings WHERE id = 1')
      const settings = settingsRows[0]
      if (!settings || !settings.enabled) return

      const now = new Date()
      const slot =
        settings.frequency === 'weekly'
          ? mostRecentWeeklySlot(settings.hour, settings.minute ?? 0, settings.weekday ?? 0, now)
          : mostRecentDailySlot(settings.hour, settings.minute ?? 0, now)

      // This slot already passed too long ago to "catch up" — e.g. the
      // server (or this exact feature) was down/being fixed/redeployed
      // across the scheduled time, so the very first tick that's finally
      // able to check this correctly would otherwise fire a cut hours (or a
      // full day) later than configured, which reads as "it cut at a random
      // wrong time" even though the slot math itself is correct. Simply
      // skipping a slot this stale and waiting for the NEXT regular
      // occurrence is a better trade-off than always firing late — a brief
      // restart (seconds to a few minutes) is still well within this
      // window, so normal deploys keep catching up exactly like before.
      const GRACE_MS = 90 * 60 * 1000
      if (now.getTime() - slot.getTime() > GRACE_MS) return

      // Two independent signals, either one enough to skip: a cash_cuts row
      // at/after the slot (a manual cut already covered this period), OR
      // last_auto_fired_at at/after it (the scheduler already fired for
      // this exact slot before, even if that cut was deleted since —
      // deleting one is for undoing a mistake, not an invitation to redo
      // it a minute later).
      const [lastCutRows] = await connection.query('SELECT created_at FROM cash_cuts ORDER BY id DESC LIMIT 1')
      const lastCutAt = lastCutRows[0]?.created_at ?? null
      if (lastCutAt && parseDbTimestamp(lastCutAt) >= slot) return
      if (settings.last_auto_fired_at && parseDbTimestamp(settings.last_auto_fired_at) >= slot) return

      await connection.query('UPDATE cash_cut_settings SET last_auto_fired_at = NOW() WHERE id = 1')
      const cut = await runCashCut('Automático')
      const total = Number(cut.total_amount).toLocaleString('es-MX', { style: 'currency', currency: 'MXN' })
      await createNotification({
        type: 'cash_cut',
        title: 'Corte de caja automático',
        body: `Se generó el corte #${cut.id} por ${total} (${cut.sales_count} ventas).`,
      }).catch((err) => console.error('[cashCutScheduler] notification failed', err))
      console.log(`[cashCutScheduler] Corte automático generado (slot: ${slot.toISOString()})`)
    } finally {
      await connection.query("SELECT RELEASE_LOCK('andary_cash_cut_scheduler')")
    }
  } catch (err) {
    console.error('[cashCutScheduler] Error checking/running scheduled cut:', err)
  } finally {
    connection.release()
  }
}

/** Started once at server boot — a single in-process interval is plenty for
 * this app's scale, no external cron/queue needed. */
export function startCashCutScheduler() {
  checkAndRun()
  setInterval(checkAndRun, CHECK_INTERVAL_MS)
}
