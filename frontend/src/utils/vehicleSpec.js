// Engine size and gearbox of a car (backend utils/vehicleSpec.js)
export const ENGINE_OPTIONS = [
  '1.0', '1.2', '1.3', '1.4', '1.5', '1.6', '1.8', '1.9', '2.0', '2.2', '2.3', '2.4', '2.5', '2.7', '2.8', '3.0', '3.2', '3.5',
  'ไฟฟ้า (EV)',
].map((value) => ({ value }));

export const TRANSMISSIONS = [
  { value: 'auto', label: 'ออโต้' },
  { value: 'manual', label: 'ธรรมดา' },
];

const transmissionLabel = (value) => TRANSMISSIONS.find((t) => t.value === value)?.label || '';

// "เครื่อง 1.8 · เกียร์ออโต้"; '' when neither is known
export function vehicleSpecText({ engine_size: engine, transmission } = {}) {
  const gear = transmissionLabel(transmission);
  return [engine && `เครื่อง ${engine}`, gear && `เกียร์${gear}`].filter(Boolean).join(' · ');
}
