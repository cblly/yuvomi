/**
 * What a moved meal does to its reminders (#1702).
 */
import { householdTimeZone, localToUTC, shiftDateKey, utcToWall } from '../utils/timezone.js';

/**
 * A meal moved to another day takes everyone's reminders with it: the same
 * number of days, at the same household wall-clock time (also across a clock
 * change). "Thaw the beef" the day before stays the day before.
 *
 * A time that is still ahead afterwards is armed again (not sent, not
 * dismissed, no delivery on record). A time now in the past keeps its state,
 * so nothing that already went out is sent a second time.
 *
 * @param {any} database
 * @param {number} mealId
 * @param {string} oldDate  YYYY-MM-DD
 * @param {string} newDate  YYYY-MM-DD
 * @param {number} [nowMs]
 */
export function moveMealReminders(database, mealId, oldDate, newDate, nowMs = Date.now()) {
  const days = Math.round((Date.parse(newDate) - Date.parse(oldDate)) / 86400000);
  if (!days) return;
  const zone = householdTimeZone(database);
  const rows = database.prepare(
    `SELECT id, remind_at FROM reminders WHERE entity_type = 'meal' AND entity_id = ?`,
  ).all(mealId);
  for (const row of rows) {
    const wall = utcToWall(`${row.remind_at}Z`, zone);
    if (!wall) continue;
    const next = localToUTC(`${shiftDateKey(wall.date, days)}T${wall.time}`, zone).slice(0, 19);
    database.prepare('UPDATE reminders SET remind_at = ? WHERE id = ?').run(next, row.id);
    if (Date.parse(`${next}Z`) > nowMs) {
      database.prepare('UPDATE reminders SET pushed_at = NULL, dismissed = 0 WHERE id = ?').run(row.id);
      database.prepare('DELETE FROM notification_deliveries WHERE reminder_id = ?').run(row.id);
    }
  }
}
