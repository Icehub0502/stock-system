// The code a scanned label stands for. Rack labels hold the code alone; the wing-arm labels already on the parts
// hold JSON ({"id":..,"sku":"..","name":".."}), whose sku is the code (the JSON can be longer than 100 characters
// because it carries the name, so it is unpacked before the length is checked).
function extractScanCode(raw) {
  const text = String(raw ?? '').trim();
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      const code = parsed && (parsed.sku ?? parsed.model_code ?? parsed.code);
      if (typeof code === 'string' && code.trim()) return code.trim();
    } catch {
      // not real JSON: the text itself is the code
    }
  }
  return text;
}

module.exports = { extractScanCode };
