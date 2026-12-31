import express from 'express';
import { requireManager, requireMember } from './auth';
import { HOLD_MINUTES, MAX_GUESTS } from './limits';
import { store } from './store';

const app = express();
app.use(express.json());

app.post('/bookings', requireMember, (req, res) => {
  const { id, memberId, guests, startsAt } = req.body;
  if (guests < 1 || guests > MAX_GUESTS) return res.status(422).json({ error: 'Invalid party size' });
  const booking = store.save({ id, memberId, guests, startsAt, status: 'held', heldUntil: Date.now() + HOLD_MINUTES * 60 * 1000 });
  res.status(201).json(booking);
});

app.post('/bookings/:id/confirm', requireMember, (req, res) => {
  const booking = store.find(req.params.id);
  if (!booking) return res.status(404).json({ error: 'No such booking' });
  if (booking.status !== 'held') return res.status(409).json({ error: 'Not on hold' });
  if (Date.now() > booking.heldUntil) return res.status(410).json({ error: 'Hold expired' });
  store.save({ ...booking, status: 'confirmed' });
  res.json({ status: 'confirmed' });
});

app.post('/bookings/:id/cancel', requireMember, (req, res) => {
  const booking = store.find(req.params.id);
  if (!booking) return res.status(404).json({ error: 'No such booking' });
  const hoursLeft = (booking.startsAt - Date.now()) / 3_600_000;
  const feePercent = hoursLeft >= 48 ? 0 : 50;
  store.save({ ...booking, status: 'cancelled' });
  res.json({ status: 'cancelled', feePercent });
});

app.delete('/bookings/:id', requireManager, (req, res) => {
  const booking = store.find(req.params.id);
  if (!booking) return res.status(404).json({ error: 'No such booking' });
  store.save({ ...booking, status: 'cancelled' });
  res.status(204).end();
});

app.listen(3000);
