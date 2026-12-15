import { useRef, useState, type CSSProperties } from 'react';
import './ShoeRotation.css';

type Shoe = { id: string; name: string; miles: number };
const RETIREMENT_MILES = 350;
const sampleShoes: Shoe[] = [
  { id: 'daily', name: 'Daily trainer', miles: 48.6 },
  { id: 'tempo', name: 'Tempo pair', miles: 184.2 },
  { id: 'long-run', name: 'Long-run pair', miles: 327.8 },
];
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

function ShoeRow({ shoe, retired, onAction }: { shoe: Shoe; retired: boolean; onAction: () => void }) {
  const progress = Math.max(0, Math.min(1, shoe.miles / RETIREMENT_MILES));
  const remaining = Math.max(0, RETIREMENT_MILES - shoe.miles);
  const style = { '--shoe-color': mileageColor(progress), '--shoe-position': `${progress * 100}%` } as CSSProperties;
  return <li className={'shoe-row' + (retired ? ' shoe-is-retired' : '')} style={style}>
    <span className="shoe-icon" aria-hidden="true"><svg viewBox="0 0 32 32" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"><path d="M5 11c2 2 4 3 7 2l3-5 4 6c2 2 4 3 8 4l1 5H4l1-12Z" /><path d="M4 23v3h24v-3M15 12l-3 3m6 0-3 3m6-1-3 3M5 18l5 2" /></svg></span>
    <div className="shoe-name"><h3>{shoe.name}</h3><span>{retired ? 'Retired' : remaining <= 35 ? 'Near retirement' : progress < 0.25 ? 'Fresh pair' : 'In rotation'}</span></div>
    <div className="shoe-meter-column">
      <div className="shoe-meter" role="meter" aria-label={`${shoe.name} mileage`} aria-valuemin={0} aria-valuemax={RETIREMENT_MILES} aria-valuenow={Math.min(shoe.miles, RETIREMENT_MILES)} aria-valuetext={`${number.format(shoe.miles)} miles of a ${RETIREMENT_MILES} mile retirement target`}>
        <span className="shoe-meter-colors" /><span className="shoe-meter-remaining" /><span className="shoe-meter-marker" />
      </div>
      <span className="shoe-remaining">{remaining > 0 ? `${number.format(remaining)} mi to retirement` : 'Retirement target reached'}</span>
    </div>
    <div className="shoe-mileage"><strong>{number.format(shoe.miles)}<span> mi</span></strong><span>of {RETIREMENT_MILES} mi</span></div>
    <button type="button" className="shoe-action" data-shoe-id={shoe.id} onClick={onAction} aria-label={`${retired ? 'Restore' : 'Retire'} ${shoe.name}`}>{retired ? 'Restore' : 'Retire'}</button>
  </li>;
}

export default function ShoeRotation() {
  const [retiredIds, setRetiredIds] = useState<string[]>([]);
  const [showRetired, setShowRetired] = useState(false);
  const [lastRetired, setLastRetired] = useState<Shoe | null>(null);
  const card = useRef<HTMLElement>(null);
  const undo = useRef<HTMLButtonElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const active = sampleShoes.filter(shoe => !retiredIds.includes(shoe.id));
  const retired = sampleShoes.filter(shoe => retiredIds.includes(shoe.id));

  function retire(shoe: Shoe) {
    setRetiredIds(previous => previous.includes(shoe.id) ? previous : [...previous, shoe.id]);
    setLastRetired(shoe);
    requestAnimationFrame(() => undo.current?.focus());
  }
  function restore(shoe: Shoe) {
    setRetiredIds(previous => previous.filter(id => id !== shoe.id));
    if (lastRetired?.id === shoe.id) setLastRetired(null);
    if (retired.length === 1) setShowRetired(false);
    requestAnimationFrame(() => card.current?.querySelector<HTMLButtonElement>(`button[data-shoe-id="${shoe.id}"]`)?.focus());
  }

  return <section className="shoe-rotation" ref={card} aria-labelledby="shoe-rotation-title">
    <div className="shoe-card-heading">
      <div><div className="shoe-card-title"><h2 id="shoe-rotation-title">Shoe rotation</h2><span className="shoe-preview-badge">Preview</span></div><p>Lifetime mileage <span aria-hidden="true">·</span> {RETIREMENT_MILES} mi retirement target</p></div>
      <span className="shoe-active-count">{active.length} active</span>
    </div>
    {active.length ? <ul className="shoe-list" aria-label="Active shoes">{active.map(shoe => <ShoeRow key={shoe.id} shoe={shoe} retired={false} onAction={() => retire(shoe)} />)}</ul>
      : <p className="shoe-empty">All shoes are retired. Open retired shoes to restore a pair.</p>}
    {lastRetired && <div className="shoe-undo"><span role="status">{lastRetired.name} retired.</span><button type="button" ref={undo} onClick={() => restore(lastRetired)}>Undo</button></div>}
    <div className="shoe-card-footer"><span>Sample shoes &amp; mileage</span><button type="button" ref={toggle} disabled={retired.length === 0} onClick={() => setShowRetired(previous => !previous)} aria-expanded={showRetired} aria-controls="retired-shoes">Retired ({retired.length}) <span aria-hidden="true">{showRetired ? '−' : '+'}</span></button></div>
    {showRetired && retired.length > 0 && <div className="shoe-retired-section" id="retired-shoes"><h3>Retired shoes</h3><ul className="shoe-list" aria-label="Retired shoes">{retired.map(shoe => <ShoeRow key={shoe.id} shoe={shoe} retired onAction={() => restore(shoe)} />)}</ul></div>}
  </section>;
}
