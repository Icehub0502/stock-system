import { useCallback, useEffect, useState } from 'react';
import client from '../api/client';

// Is paying parts out of the stock switched on for the signed-in branch? (GET /stock-deductions/settings)
// A branch may switch it off for a while; then the deduction page and the pay-out mode of the scan page are closed.
// true until known, so a slow answer never hides a menu that is on.
let cache = { token: null, enabled: null, promise: null };
const listeners = new Set();

function load() {
  const token = localStorage.getItem('token');
  if (!token) return Promise.resolve(true);
  if (cache.token === token && cache.enabled !== null) return Promise.resolve(cache.enabled);
  if (cache.token === token && cache.promise) return cache.promise;
  cache = { token, enabled: null, promise: null };
  cache.promise = client.get('/stock-deductions/settings')
    .then((res) => res.data?.data?.enabled !== false)
    .catch(() => true)
    .then((enabled) => {
      if (cache.token === token) cache = { token, enabled, promise: null };
      listeners.forEach((fn) => fn(enabled));
      return enabled;
    });
  return cache.promise;
}

export default function useStockDeduction() {
  const token = localStorage.getItem('token');
  const [enabled, setEnabled] = useState(() => (cache.token === token && cache.enabled !== null ? cache.enabled : true));
  useEffect(() => {
    listeners.add(setEnabled);
    load().then(setEnabled);
    return () => listeners.delete(setEnabled);
  }, [token]);
  // managers switch it on the deduction page; every open screen follows
  const save = useCallback(async (next) => {
    const res = await client.put('/stock-deductions/settings', { enabled: next });
    const value = res.data.data.enabled;
    cache = { token: localStorage.getItem('token'), enabled: value, promise: null };
    listeners.forEach((fn) => fn(value));
    return value;
  }, []);
  return { enabled, save };
}
