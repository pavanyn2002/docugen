export interface Booking { id: string; memberId: string; guests: number; status: 'held' | 'confirmed' | 'cancelled'; heldUntil: number; startsAt: number }

const bookings = new Map<string, Booking>();

export const store = {
  find: (id: string) => bookings.get(id),
  save: (booking: Booking) => { bookings.set(booking.id, booking); return booking; },
};
