import { useRef, useState } from 'react';
import { CategorySelect, PersonSelect } from './BudgetDialog';
import type { BudgetCategory, BudgetPerson, LedgerDetail, SplitChange } from './budget';

export const amountPattern = '(?:[0-9]{1,15}(?:\\.[0-9]{0,4})?|\\.[0-9]{1,4})';

export function amountUnits(value: string) {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole || '0') * 10_000n + BigInt(fraction.padEnd(4, '0'));
}

function decimal(units: bigint) {
  const fraction = String(units % 10_000n).padStart(4, '0').replace(/0+$/, '');
  return `${units / 10_000n}${fraction ? `.${fraction}` : ''}`;
}

export default function BudgetSplit({ detail, categories, people, busy, onSave }: {
  detail: LedgerDetail;
  categories: BudgetCategory[];
  people: BudgetPerson[];
  busy: boolean;
  onSave: (parts: SplitChange[]) => void;
}) {
  const { entry, splits } = detail;
  const [open, setOpen] = useState(() => entry.split);
  const [parts, setParts] = useState(() => splits.length ? splits.map((part, position) => ({
    id: position, amount: part.amountDecimal.replace(/^-/, ''), categoryId: part.categoryId ?? '', excluded: part.excluded, personId: part.personId ?? '',
  })) : [
    { id: 0, amount: '', categoryId: categories.some(category => category.id === entry.categoryId && !category.archived) ? entry.categoryId! : '', excluded: false, personId: '' },
    { id: 1, amount: '', categoryId: '', excluded: true, personId: '' },
  ]);
  const nextId = useRef(parts.length);
  const isRefund = entry.amountDecimal.startsWith('-');
  const total = amountUnits(entry.amountDecimal.replace(/^-/, ''));
  const validAmount = new RegExp(`^${amountPattern}$`);
  const values = parts.map(part => validAmount.test(part.amount) ? amountUnits(part.amount) : 0n);
  const remaining = total - values.reduce((sum, amount) => sum + amount, 0n);
  const currency = entry.currency ?? entry.unofficialCurrency;
  const canTagPerson = entry.plaidId !== null && entry.currency === 'USD';
  const settledPeople = detail.settledPeople ?? [];
  const savedArchivedId = (id: string) => splits.some(part => part.categoryId === id) ? id : undefined;

  function changePart(id: number, changes: Partial<(typeof parts)[number]>) {
    setParts(current => current.map(part => part.id === id ? { ...part, ...changes } : part));
  }

  if (total === 0n) return null;
  return <section className="budget-edit-section" aria-labelledby="budget-split-heading">
    <h3 id="budget-split-heading">Split payment</h3>
    {entry.splitNeedsReview && <p className="budget-error">The bank changed this payment. Update or remove the split to include it in spending again.</p>}
    {entry.split && !entry.splitNeedsReview && <p className="budget-muted">Only your shares count toward personal spending.</p>}
    {open ? <form onSubmit={event => {
      event.preventDefault();
      if (remaining !== 0n || values.some(value => value === 0n)) return;
      onSave(parts.map((part, position) => ({
        amount: `${isRefund ? '-' : ''}${decimal(values[position])}`,
        categoryId: part.excluded ? null : part.categoryId || null,
        excluded: part.excluded,
        personId: part.excluded ? part.personId || null : null,
      })));
    }}>
      <fieldset className="budget-fields" disabled={busy}>
        <p className="budget-muted">{isRefund ? 'Enter each share as a positive amount. Shares will be saved as refunds.' : 'Exclude anyone else’s share from your spending.'}</p>
        {settledPeople.length > 0 && <p className="budget-muted">Shares captured in a settlement keep their person and amount.</p>}
        {parts.map((part, position) => <fieldset className="budget-split-part" key={part.id}>
          <legend>Share {position + 1}</legend>
          <label>Amount<input inputMode="decimal" required pattern={amountPattern} maxLength={20} value={part.amount}
            readOnly={settledPeople.includes(part.personId)}
            onChange={event => changePart(part.id, { amount: event.currentTarget.value })} /></label>
          <label>Counts toward spending<select disabled={settledPeople.includes(part.personId)} value={part.excluded ? 'excluded' : 'personal'} onChange={event =>
            changePart(part.id, { excluded: event.currentTarget.value === 'excluded' })}>
            <option value="personal">My share</option><option value="excluded">Exclude from spending</option>
          </select></label>
          {!part.excluded && <CategorySelect label="Category" categories={categories} value={part.categoryId}
            keepArchived={savedArchivedId(part.categoryId)} onChange={categoryId => changePart(part.id, { categoryId })} />}
          {part.excluded && (canTagPerson || part.personId) && <PersonSelect label="Person (optional)" people={people}
            value={part.personId} disabled={!canTagPerson || settledPeople.includes(part.personId)}
            onChange={personId => changePart(part.id, { personId })} />}
          {parts.length > 2 && !settledPeople.includes(part.personId) && <button className="budget-secondary" type="button" onClick={() =>
            setParts(current => current.filter(item => item.id !== part.id))}>Remove share {position + 1}</button>}
        </fieldset>)}
        <p className="budget-muted" role="status">{remaining === 0n ? 'Shares add up to the payment amount.'
          : `${remaining < 0n ? 'Over by' : 'Left to allocate'} ${decimal(remaining < 0n ? -remaining : remaining)}${currency ? ` ${currency}` : ''}.`}</p>
        <div className="budget-actions">
          <button className="budget-secondary" type="button" disabled={parts.length === 25} onClick={() => {
            const id = nextId.current++;
            setParts(current => [...current, { id, amount: '', categoryId: '', excluded: false, personId: '' }]);
          }}>Add share</button>
          <button className="primary-button" disabled={remaining !== 0n || values.some(value => value === 0n)}>Save split</button>
          {entry.split && settledPeople.length === 0 && <button className="budget-secondary" type="button" onClick={() => onSave([])}>Remove split</button>}
        </div>
      </fieldset>
    </form> : <button className="budget-secondary" type="button" disabled={busy} onClick={() => setOpen(true)}>Split payment</button>}
  </section>;
}
