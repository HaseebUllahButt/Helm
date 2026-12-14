import { useState } from 'react';
import type { UsagePrices } from './client';
import { Sheet } from './Modal';

const KEY = 'helm.usagePrices.v1';
const fields = [
  ['input', 'New input'], ['output', 'Output'], ['cacheRead', 'Cached input'], ['cacheWrite', 'Cache writes'],
] as const;

export function readPrices(): UsagePrices {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) || '{}');
    return Object.fromEntries(Object.entries<UsagePrices[string]>(parsed)
      .filter(([, rate]) => fields.every(([key]) => Number.isFinite(rate?.[key]) && rate[key] >= 0)));
  } catch { return {}; }
}

export function PriceEditor({ initial, models, prices, onSave, onClose }: {
  initial: string; models: string[]; prices: UsagePrices;
  onSave: (prices: UsagePrices) => void; onClose: () => void;
}) {
  const [model, setModel] = useState(initial);
  const [error, setError] = useState(false);
  const existing = Object.hasOwn(prices, model) ? prices[model] : undefined;
  function save(rate?: UsagePrices[string]) {
    const next = { ...prices };
    if (rate) next[model] = rate;
    else delete next[model];
    try { localStorage.setItem(KEY, JSON.stringify(next)); }
    catch { setError(true); return; }
    onSave(next);
  }
  return <Sheet label="Model prices" onClose={onClose}>
    <div className="usage-prices">
      <div className="modal-head"><div className="modal-title">Model prices</div>
        <button className="ghost" onClick={onClose}>Close</button>
      </div>
      <select aria-label="Model" value={model} onChange={e => setModel(e.target.value)}>
        {models.map(id => <option key={id} value={id}>{id || 'Unknown model'}</option>)}
      </select>
      <p>Enter US dollars per million tokens. Helm uses these prices on this device only when a price is missing.</p>
      <form key={model} onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const input = Number(data.get('input'));
        save({ input, output: Number(data.get('output')),
          cacheRead: Number(data.get('cacheRead') || input), cacheWrite: Number(data.get('cacheWrite') || input) });
      }}>
        <div className="usage-price-fields">
          {fields.map(([key, label]) => <label key={key}>{label}
            <input type="number" inputMode="decimal" name={key} min="0" step="any" defaultValue={existing?.[key]}
              required={!key.startsWith('cache')} placeholder={key.startsWith('cache') ? 'Same as input' : '0.00'} />
          </label>)}
        </div>
        {error && <p role="alert">Helm could not save the price. Allow this site to store data and try again.</p>}
        <div className="modal-actions">
          {existing && <button className="ghost" type="button" onClick={() => save()}>Remove price</button>}
          <button type="submit" className="primary">Save price</button>
        </div>
      </form>
    </div>
  </Sheet>;
}
