// How the customer booked an appointment (quotations.booking_channel — backend db/appointmentSchema.js)
export const BOOKING_CHANNELS = [
  { value: 'facebook', label: 'ทักทางเพจ Facebook', short: 'เพจ' },
  { value: 'line', label: 'LINE', short: 'LINE' },
  { value: 'phone', label: 'โทรมา', short: 'โทร' },
  { value: 'walk_in', label: 'มาที่ร้าน', short: 'หน้าร้าน' },
];

export const channelShort = (value) => BOOKING_CHANNELS.find((c) => c.value === value)?.short || null;
