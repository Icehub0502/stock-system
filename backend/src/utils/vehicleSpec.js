// Engine size and gearbox of a car (vehicles.engine_size, vehicles.transmission). Both are optional.
// The frontend keeps the same list of gearboxes in utils/vehicleSpec.js.
const TRANSMISSIONS = ['auto', 'manual'];
const ENGINE_MAX_LENGTH = 20;

// Engine size as staff type it, in one spelling so it can be counted later:
// "1800", "1800 cc", "1.8L" and "1.8" → "1.8"; "2" → "2.0"; other text ("2.5 Hybrid", "EV") is kept.
// '' / null → null (not given); undefined = not valid (too long).
function cleanEngineSize(value) {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (!text) return null;
  const cc = text.match(/^(\d),?(\d{3})\s*(cc|c\.c\.|ซีซี)?\.?$/i);
  if (cc) return (Number(cc[1] + cc[2]) / 1000).toFixed(1);
  const litres = text.match(/^(\d)(\.\d)?\s*(l|ลิตร)?\.?$/i);
  if (litres) return Number(litres[1] + (litres[2] || '')).toFixed(1);
  return text.length <= ENGINE_MAX_LENGTH ? text : undefined;
}

// '' / null → null (not given); undefined = not one of TRANSMISSIONS
function cleanTransmission(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  return TRANSMISSIONS.includes(text) ? text : undefined;
}

// Thai text for exports
const TRANSMISSION_TEXT = { auto: 'ออโต้', manual: 'ธรรมดา' };

module.exports = { TRANSMISSIONS, TRANSMISSION_TEXT, cleanEngineSize, cleanTransmission };
