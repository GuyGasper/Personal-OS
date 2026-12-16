import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { loadShoes, type Shoe, type ShoeData } from './shoes';
import './ShoeRotation.css';

const RETIREMENT_MILES = 350;
const number = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const colors = [
  { position: 0, rgb: [67, 130, 79] },
  { position: 0.5, rgb: [184, 157, 66] },
  { position: 0.75, rgb: [184, 96, 62] },
  { position: 1, rgb: [112, 28, 44] },
];

function mileageColor(position: number) {
  const index = colors.findIndex(stop => stop.position >= position);
  if (index <= 0) return `rgb(${colors[0].rgb.join(', ')})`;
  const before = colors[index - 1];
  const after = colors[index];
  const weight = (position - before.position) / (after.position - before.position);
  return `rgb(${before.rgb.map((channel, i) => Math.round(channel + (after.rgb[i] - channel) * weight)).join(', ')})`;
}

function ShoeRow({ shoe }: { shoe: Shoe }) {
  const progress = Math.max(0, Math.min(1, shoe.miles / RETIREMENT_MILES));
  const remaining = Math.max(0, RETIREMENT_MILES - shoe.miles);
  const style = { '--shoe-color': mileageColor(progress), '--shoe-position': `${progress * 100}%` } as CSSProperties;
  return <li className="shoe-row" style={style}>
    <span className="shoe-icon" aria-hidden="true"><svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 11c2 2 4 3 7 2l3-5 4 6c2 2 4 3 8 4l1 5H4l1-12Z" /><path d="M4 23v3h24v-3M15 12l-3 3m6 0-3 3m6-1-3 3M5 18l5 2" /></svg></span>
    <div className="shoe-name"><h3>{shoe.name}</h3><span>{remaining === 0 ? 'Retirement target reached' : remaining <= 35 ? 'Near retirement' : progress < 0.25 ? 'Fresh pair' : 'In rotation'}</span></div>
    <div className="shoe-meter-column">
      <div className="shoe-meter" role="meter" aria-label={`${shoe.name} mileage`} aria-valuemin={0} aria-valuemax={RETIREMENT_MILES} aria-valuenow={Math.min(shoe.miles, RETIREMENT_MILES)} aria-valuetext={`${number.format(shoe.miles)} miles of a ${RETIREMENT_MILES} mile retirement target`}>
        <span className="shoe-meter-colors" /><span className="shoe-meter-remaining" /><span className="shoe-meter-marker" />
      </div>
      <span className="shoe-remaining">{remaining > 0 ? `${number.format(remaining)} mi to retirement` : 'Retirement target reached'}</span>
    </div>
    <div className="shoe-mileage"><strong>{number.format(shoe.miles)}<span> mi</span></strong><span>of {RETIREMENT_MILES} mi</span></div>
  </li>;
}

export default function ShoeRotation() {
  const [data, setData] = useState<ShoeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    const timeout = globalThis.setTimeout(() => controller.abort(), 10_000);
    try {
      const result = await loadShoes(controller.signal);
      if (request.current === controller) setData(result);
    } catch (error) {
      if (request.current === controller) setError(controller.signal.aborted ? 'Loading your shoes took too long. Please try again.'
        : error instanceof Error ? error.message : 'Your shoes could not be loaded. Please try again.');
    } finally {
      globalThis.clearTimeout(timeout);
      if (request.current === controller) { setLoading(false); request.current = null; }
    }
  }, []);
  useEffect(() => {
    void load();
    return () => { request.current?.abort(); request.current = null; };
  }, [load]);

  const message = data?.status === 'profile_access_required' ? 'Reconnect Strava with profile access to update your shoes.'
    : data?.status === 'authorization_required' ? 'Reconnect Strava to update your shoes.'
    : data?.status === 'unavailable' ? (data.shoes.length ? 'Shoe updates are unavailable. Showing the last imported data.' : 'Shoe updates are unavailable. Please try again after the next import.')
    : data?.status === 'not_synced' ? 'Your shoes will appear after the next Strava import.' : null;
  return <section className="shoe-rotation" aria-labelledby="shoe-rotation-title" aria-busy={loading}>
    <div className="shoe-card-heading">
      <div><div className="shoe-card-title"><h2 id="shoe-rotation-title">Shoe rotation</h2></div><p>Lifetime mileage <span aria-hidden="true">·</span> {RETIREMENT_MILES} mi retirement target</p></div>
      {data && (data.status === 'ready' || data.shoes.length > 0) && <span className="shoe-active-count">{data.shoes.length} active</span>}
    </div>
    {loading && !data && <p className="shoe-empty" role="status">Loading your Strava shoes…</p>}
    {error && <p className="shoe-load-error" role="alert">{error}</p>}
    {message && <p className="shoe-notice" role="status">{message}</p>}
    {data && (data.shoes.length ? <ul className="shoe-list" aria-label="Active shoes">{data.shoes.map(shoe => <ShoeRow key={shoe.id} shoe={shoe} />)}</ul>
      : data.status === 'ready' && <p className="shoe-empty">No active shoes in Strava. Retired shoes are hidden from this card.</p>)}
    <div className="shoe-card-footer"><span>{data?.updatedAt ? `Synced ${new Date(data.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : 'Updates with your Strava import'}</span><div>
      <a href="https://www.strava.com/settings/gear" target="_blank" rel="noopener noreferrer">Manage in Strava ↗</a>
      <button type="button" disabled={loading} onClick={() => void load()}>{loading ? 'Refreshing…' : 'Refresh shoes'}</button>
    </div></div>
  </section>;
}
