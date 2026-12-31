import path from 'node:path';
import { mutationSuite } from './helpers/mutations.js';

const APP = 'src/app.ts';
const AUTH = 'src/auth.ts';
const SIZE = 'A party has between 1 and 8 guests.';
const HOLD = 'A new booking is held for 15 minutes.';
const EXPIRED = 'Confirming after the hold ended is answered with 410.';
const NOT_HELD = 'Confirming a booking that is not on hold is answered with 409.';
const LATE = 'Cancelling less than 48 hours before the start costs 50 percent.';
const CANCELS = 'Deleting a booking marks it cancelled and answers 204.';
const MANAGER = 'Only a manager can delete a booking.';

mutationSuite('an Express bookings service', path.join(import.meta.dirname, '../../../bench/ai/cases/bookings'), [
  { surface: 'api-bookings', text: SIZE, file: APP, line: 11 },
  { surface: 'api-bookings', text: HOLD, file: APP, line: 12 },
  { surface: 'api-bookings', text: NOT_HELD, file: APP, line: 19 },
  { surface: 'api-bookings', text: EXPIRED, file: APP, line: 20 },
  { surface: 'api-bookings', text: LATE, file: APP, line: 29 },
  { surface: 'api-bookings', text: CANCELS, file: APP, line: 37 },
  { surface: 'api-bookings', text: MANAGER, file: AUTH, line: 9 },
], [
  { name: 'the largest party grows', edit: [['src/limits.ts', 'MAX_GUESTS = 8', 'MAX_GUESTS = 12']], reports: ['behaviour'], outdates: [SIZE] },
  { name: 'the hold is doubled', edit: [['src/limits.ts', '= 15', '= 30']], reports: ['behaviour'], outdates: [HOLD] },
  { name: 'the unit of the hold is wrong', edit: [[APP, 'HOLD_MINUTES * 60 * 1000', 'HOLD_MINUTES * 60']], reports: ['behaviour'], outdates: [HOLD] },
  { name: 'the late cancellation period is halved', edit: [[APP, '>= 48', '>= 24']], reports: ['behaviour'], outdates: [LATE] },
  { name: 'the fee is lowered', edit: [[APP, '? 0 : 50', '? 0 : 25']], reports: ['behaviour'], outdates: [LATE] },
  { name: 'the two sides of a choice are swapped', edit: [[APP, '? 0 : 50', '? 50 : 0']], reports: ['behaviour'], outdates: [LATE] },
  { name: 'only cancelled bookings are refused', edit: [[APP, "booking.status !== 'held'", "booking.status === 'cancelled'"]], reports: ['behaviour'], outdates: [NOT_HELD] },
  { name: 'the expiry check is reversed', edit: [[APP, 'Date.now() > booking.heldUntil', 'Date.now() < booking.heldUntil']], reports: ['behaviour'], outdates: [EXPIRED] },
  { name: 'confirming saves nothing', edit: [[APP, "  store.save({ ...booking, status: 'confirmed' });\n", '']], reports: ['behaviour'] },
  { name: 'deleting answers another status', edit: [[APP, 'res.status(204).end()', 'res.status(200).end()']], reports: ['behaviour'], outdates: [] },
  { name: 'anyone may delete', edit: [[APP, "app.delete('/bookings/:id', requireManager,", "app.delete('/bookings/:id',"]], reports: ['security'] },
  { name: 'the manager check is loosened', edit: [[AUTH, "!== 'manager'", "=== 'guest'"]], reports: ['behaviour'], outdates: [MANAGER] },
  { name: 'a route is removed', edit: [[APP, "app.post('/bookings/:id/cancel', requireMember", "app.post('/bookings/:id/void', requireMember"]], reports: ['breaking'], outdates: [LATE] },
  { name: 'a parameter is renamed in the path', edit: [[APP, "app.delete('/bookings/:id'", "app.delete('/bookings/:bookingId'"]], reports: ['breaking', 'behaviour', 'info'], outdates: [CANCELS] },
  { name: 'comments are added', edit: [[APP, '  const hoursLeft', '  // Time left until the booking starts.\n  const hoursLeft'], [AUTH, 'export function requireManager', '/** Managers only. */\nexport function requireManager']], reports: 'nothing' },
  { name: 'a call is wrapped over lines', edit: [[APP, "res.json({ status: 'cancelled', feePercent });", "res.json({\n    status: 'cancelled',\n    feePercent,\n  });"]], reports: 'nothing' },
  { name: 'semicolons are dropped', edit: [[APP, "store.find(req.params.id);\n  if (!booking) return res.status(404).json({ error: 'No such booking' });\n  if (booking.status", "store.find(req.params.id)\n  if (!booking) return res.status(404).json({ error: 'No such booking' })\n  if (booking.status"]], reports: 'nothing' },
  { name: 'a limit nothing uses is changed', edit: [['src/limits.ts', '= 40', '= 60']], reports: 'nothing' },
  { name: 'a type gets a comment', edit: [['src/store.ts', 'const bookings', '// Kept in memory.\nconst bookings']], reports: 'nothing' },
  { name: 'an unused helper is added', edit: [['src/limits.ts', 'export const HOLD', 'export const label = (count: number) => `${count} guests`;\nexport const HOLD']], reports: 'nothing' },
  { name: 'a value is moved into a constant', edit: [['src/limits.ts', 'export const HOLD', 'export const LATE_HOURS = 48;\nexport const HOLD'], [APP, 'import { HOLD_MINUTES, MAX_GUESTS }', 'import { HOLD_MINUTES, LATE_HOURS, MAX_GUESTS }'], [APP, '>= 48', '>= LATE_HOURS']], reports: 'nothing', overReported: true },
]);
