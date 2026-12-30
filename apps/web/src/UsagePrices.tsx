import { useState } from 'react';
import type { UsagePrices } from './client';
import { keep } from './keep';
import { Sheet } from './Modal';
import { modelName } from './usageFormat';

const KEY = 'helm.usagePrices.v1';
const fields = [
  ['input', 'New input'], ['output', 'Output'], ['cacheRead', 'Cached input'], ['cacheWrite', 'Cache writes'],
] as const;

export function readPrices(): UsagePrices {
  try {
    const parsed = JSON.parse(keep.get(KEY) || '{}');
    return Object.fromEntries(Object.entries<UsagePrices[string]>(parsed)
      .filter(([, rate]) => fields.every(([key]) => Number.isFinite(rate?.[key]) && rate[key] >= 0)));
  } catch { return {}; }
}

export function PriceEditor({ initial, models, prices, onSave, onClose }: {
  initial: string; models: string[]; prices: UsagePrices;
  onSave: (prices: UsagePrices) => void; onClose: () => void;
}) {
  const [model, setModel] = useState(initial);
  const existing = Object.hasOwn(prices, model) ? prices[model] : undefined;
  function save(rate?: UsagePrices[string]) {
    const next = readPrices();
    if (rate) next[model] = rate;
    else delete next[model];
    keep.set(KEY, JSON.stringify(next));
    onSave(next);
  }
  return <Sheet label="Model prices" onClose={onClose}>
    <div className="set-sheet">
      <div className="modal-head"><div className="modal-title">Model price</div>
        <button className="set-text" onClick={onClose}>Close</button>
      </div>
      <form key={model} className="set-form" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const input = Number(data.get('input'));
        save({ input, output: Number(data.get('output')),
          cacheRead: Number(data.get('cacheRead') || input), cacheWrite: Number(data.get('cacheWrite') || input) });
      }}>
        {models.length > 1 ? <select aria-label="Model" value={model} onChange={e => setModel(e.target.value)}>
          {models.map(id => <option key={id} value={id}>{modelName(id)}</option>)}
        </select> : <strong>{modelName(model)}</strong>}
        <p>US dollars for one million tokens. Saved on this device.</p>
        <div className="use-prices">
          {fields.map(([key, label]) => <label key={key}>{label}
            <input type="number" inputMode="decimal" name={key} min="0" step="any" defaultValue={existing?.[key]}
              required={!key.startsWith('cache')} placeholder={key.startsWith('cache') ? 'Same as input' : '0.00'} />
          </label>)}
        </div>
        <div className="set-actions">
          {existing && <button className="set-btn bad" type="button" onClick={() => save()}>Remove price</button>}
          <button type="submit" className="primary">Save price</button>
        </div>
      </form>
    </div>
  </Sheet>;
}
