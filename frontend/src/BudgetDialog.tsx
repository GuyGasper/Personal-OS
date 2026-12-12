import { useEffect, useRef, useState, type ReactNode } from 'react';
import { BudgetHttpError, type BudgetCategory, type BudgetPerson } from './budget';

export function useBudgetAction(onEnded: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef(false);

  async function run(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (failure) {
      if (failure instanceof BudgetHttpError && failure.status === 401) onEnded();
      else setError(failure instanceof BudgetHttpError && failure.status < 500 && failure.problem
        ? failure.problem : 'Could not complete the request. Try again.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return { busy, error, run };
}

export default function BudgetDialog({ title, onClose, busy, error, children }: {
  title: string;
  onClose: () => void;
  busy: boolean;
  error: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return <dialog ref={dialog} className="budget-card budget-dialog" aria-label={title}
    onCancel={event => {
      event.preventDefault();
      if (!busy) onClose();
    }}>
    <header className="budget-dialog-header">
      <h2>{title}</h2>
      <button type="button" className="budget-secondary" onClick={onClose} disabled={busy}>Close</button>
    </header>
    {error && <p role="alert" className="budget-error">{error}</p>}
    {children}
  </dialog>;
}

export function CategorySelect({ label, categories, value, onChange, required = false, keepArchived }: {
  label: string;
  categories: BudgetCategory[];
  value: string;
  onChange: (id: string) => void;
  required?: boolean;
  keepArchived?: string | null;
}) {
  return <label>{label}
    <select value={value} onChange={event => onChange(event.currentTarget.value)} required={required}>
      <option value="">{required ? 'Choose a category' : 'Uncategorized'}</option>
      {categories.filter(category => !category.archived || category.id === keepArchived || category.id === value).map(category =>
        <option key={category.id} value={category.id} disabled={category.archived && category.id !== keepArchived}>
          {category.name}{category.archived ? ' (archived)' : ''}
        </option>)}
    </select>
  </label>;
}

export function PersonSelect({ label, people, value, onChange, disabled }: {
  label: string;
  people: BudgetPerson[];
  value: string;
  onChange: (id: string) => void;
  disabled?: boolean;
}) {
  return <label>{label}
    <select value={value} disabled={disabled} onChange={event => onChange(event.currentTarget.value)}>
      <option value="">None</option>
      {people.filter(person => !person.archived || person.id === value).map(person =>
        <option key={person.id} value={person.id}>{person.name}{person.archived ? ' (archived)' : ''}</option>)}
    </select>
  </label>;
}
