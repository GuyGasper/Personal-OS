import { useEffect, useState } from 'react';
import BudgetDialog, { CategorySelect, PersonSelect, useBudgetAction } from './BudgetDialog';
import BudgetSplit, { amountPattern, amountUnits } from './BudgetSplit';
import {
  BudgetHttpError, budgetMoney, classifyPayment, createManualExpense, deleteManualExpense, editManualExpense,
  getBudgetCategories, getBudgetPeople, getLedgerDetail, getMatchingPayments, matchPayment, savePaymentSplit, setPaymentHidden, unlinkPayment,
  type BudgetCategory, type BudgetPerson, type Expense, type LedgerDetail, type LedgerEntry, type MerchantRule, type Treatment,
} from './budget';

function defaultDate(month: string) {
  const today = new Date();
  const todayMonth = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
  return `${month}-${todayMonth === month ? String(today.getDate()).padStart(2, '0') : '01'}`;
}

function ExpenseForm({ month, detail, categories, people, busy, onSave }: {
  month: string;
  detail: LedgerDetail | null;
  categories: BudgetCategory[];
  people: BudgetPerson[];
  busy: boolean;
  onSave: (expense: Expense) => void;
}) {
  const entry = detail?.entry;
  const settled = Boolean(detail?.settledPeople?.length);
  const [expense, setExpense] = useState<Expense>(() => ({
    date: entry?.date ?? defaultDate(month),
    name: entry?.name ?? '',
    amount: entry?.amountDecimal ?? '',
    currency: entry?.currency ?? 'USD',
    categoryId: entry?.categoryId ?? null,
    note: entry?.note ?? '',
    payToId: detail?.payToId ?? null,
  }));
  const lockAmount = Boolean(settled || entry?.split || entry?.matchedBankId);
  const [invalidAmount, setInvalidAmount] = useState(false);

  return <form onSubmit={event => {
    event.preventDefault();
    if (!expense.name.trim()) return;
    if (amountUnits(expense.amount) === 0n) {
      setInvalidAmount(true);
      return;
    }
    onSave({ ...expense, name: expense.name.trim() });
  }}>
    <fieldset className="budget-fields" disabled={busy}>
      <label>Description<input value={expense.name} maxLength={256} required
        onChange={event => setExpense({ ...expense, name: event.currentTarget.value })} /></label>
      <div className="budget-field-pair">
        <label>Date<input type="date" min="1900-01-01" max="9998-12-31" value={expense.date} required
          onChange={event => setExpense({ ...expense, date: event.currentTarget.value })} /></label>
        <label>Amount ({expense.currency})<input inputMode="decimal" required pattern={amountPattern} maxLength={20}
          aria-invalid={invalidAmount} readOnly={lockAmount} value={expense.amount} onChange={event => {
            setInvalidAmount(false);
            setExpense({ ...expense, amount: event.currentTarget.value });
          }} /></label>
      </div>
      {lockAmount && <p className="budget-muted">{settled ? 'The amount and payee belong to a saved settlement.'
        : 'Remove the split or unlink the payment to change the amount.'}</p>}
      {invalidAmount && <p role="alert" className="budget-error">Enter an amount greater than zero.</p>}
      {!entry?.split && <CategorySelect label="Category" categories={categories} value={expense.categoryId ?? ''}
        keepArchived={entry?.categoryId} onChange={categoryId => setExpense({ ...expense, categoryId: categoryId || null })} />}
      {expense.currency === 'USD' && <PersonSelect label="Pay to (optional)" people={people} value={expense.payToId ?? ''}
        disabled={settled} onChange={payToId => setExpense({ ...expense, payToId: payToId || null })} />}
      <label>Note (optional)<textarea value={expense.note} maxLength={2000} rows={2}
        onChange={event => setExpense({ ...expense, note: event.currentTarget.value })} /></label>
      <div className="budget-actions"><button className="primary-button" disabled={!expense.name.trim()}>
        {entry ? 'Save expense' : 'Add expense'}
      </button></div>
    </fieldset>
  </form>;
}

function ClassificationForm({ entry, categories, busy, onSave, onRule }: {
  entry: LedgerEntry;
  categories: BudgetCategory[];
  busy: boolean;
  onSave: (treatment: Treatment, categoryId: string | null) => void;
  onRule: (rule: MerchantRule) => void;
}) {
  const [treatment, setTreatment] = useState(entry.classification);
  const [category, setCategory] = useState(entry.categoryId ?? '');
  const canUseCategory = categories.some(item => item.id === category && !item.archived);
  const showCategory = treatment === 'PERSONAL' || (treatment === 'DEFAULT' && entry.treatment === 'PERSONAL');

  return <section className="budget-edit-section" aria-labelledby="budget-classification-heading">
    <h3 id="budget-classification-heading">Classification</h3>
    <form onSubmit={event => {
      event.preventDefault();
      onSave(treatment, treatment === 'PERSONAL' ? category || null : null);
    }}>
      <fieldset className="budget-fields" disabled={busy}>
        <label>Treatment<select value={treatment} onChange={event => setTreatment(event.currentTarget.value as Treatment)}>
          <option value="DEFAULT">Automatic ({entry.classification === 'DEFAULT' ? entry.treatment.toLowerCase() : 'use bank classification'})</option>
          <option value="PERSONAL">Personal spending</option>
          <option value="SETTLEMENT">Settlement</option>
          <option value="TRANSFER">Transfer</option>
          <option value="INCOME">Income</option>
        </select></label>
        {showCategory && <CategorySelect label="Category" categories={categories} value={treatment === 'DEFAULT' ? entry.categoryId ?? '' : category}
          keepArchived={entry.categoryId} onChange={categoryId => {
            setCategory(categoryId);
            setTreatment('PERSONAL');
          }} />}
        {treatment === 'SETTLEMENT' && <p className="budget-muted">Use Settlement for a net payment when the underlying expenses are already in your budget.</p>}
        <div className="budget-actions">
          <button className="primary-button" disabled={treatment === entry.classification &&
            (treatment !== 'PERSONAL' || category === (entry.categoryId ?? ''))}>Save classification</button>
          <button className="budget-secondary" type="button" onClick={() => onRule({
            merchant: entry.merchantName ?? entry.name, categoryId: canUseCategory ? category : '',
          })}>Set up merchant rule</button>
        </div>
      </fieldset>
    </form>
  </section>;
}

function MatchingPayments({ entry, busy, onMatch, onEnded }: {
  entry: LedgerEntry;
  busy: boolean;
  onMatch: (id: string) => void;
  onEnded: () => void;
}) {
  const [month, setMonth] = useState(entry.date.slice(0, 7));
  const [selected, setSelected] = useState('');
  const [search, setSearch] = useState({ month, retry: 0 });
  const [payments, setPayments] = useState<LedgerEntry[]>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void getMatchingPayments(entry.id, search.month, controller.signal).then(items => {
      if (!controller.signal.aborted) setPayments(items);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof BudgetHttpError && error.status === 401) onEnded();
      else setFailed(true);
    });
    return () => controller.abort();
  }, [entry.id, search, onEnded]);

  return <div className="budget-fields">
    <p className="budget-muted">Choose the bank payment for this exact expense so it counts once. For a net payment covering several expenses, mark the bank payment as a settlement instead.</p>
    <form className="budget-actions" onSubmit={event => {
      event.preventDefault();
      setPayments(undefined);
      setSelected('');
      setFailed(false);
      setSearch({ month, retry: search.retry + 1 });
    }}>
      <label>Bank payment month<input type="month" min="1900-01" max="9998-12" required value={month}
        disabled={busy} onChange={event => setMonth(event.currentTarget.value)} /></label>
      <button className="budget-secondary" disabled={busy}>Find payments</button>
    </form>
    {failed ? <p role="alert" className="budget-error">Could not find payments. Try the search again.</p>
      : !payments ? <p role="status" className="budget-muted">Finding payments…</p>
      : payments.length === 0 ? <p className="budget-muted">No available payments for {search.month} with the same amount and currency.</p>
      : <form onSubmit={event => {
        event.preventDefault();
        if (selected) onMatch(selected);
      }}>
        <fieldset className="budget-fields" disabled={busy}>
          <label>Matching payment<select required value={selected} onChange={event => setSelected(event.currentTarget.value)}>
            <option value="">Choose a bank payment</option>
            {payments.map(payment => <option key={payment.id} value={payment.id}>
              {payment.date} · {payment.merchantName ?? payment.name}
            </option>)}
          </select></label>
          <div className="budget-actions"><button className="primary-button" disabled={!selected}>Match payment</button></div>
        </fieldset>
      </form>}
  </div>;
}

export default function BudgetTransaction({ id, month, onClose, onSaved, onEnded, onRule, onEdit }: {
  id?: string;
  month: string;
  onClose: () => void;
  onSaved: (message: string, date?: string) => void;
  onEnded: () => void;
  onRule: (rule: MerchantRule) => void;
  onEdit: (id: string) => void;
}) {
  const [data, setData] = useState<{ categories: BudgetCategory[]; people: BudgetPerson[]; detail: LedgerDetail | null }>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [lookForMatch, setLookForMatch] = useState(false);
  const { busy, error, run } = useBudgetAction(onEnded);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([getBudgetCategories(controller.signal), getBudgetPeople(controller.signal),
      id ? getLedgerDetail(id, controller.signal) : null])
      .then(([categories, people, detail]) => {
        if (!controller.signal.aborted) setData({ categories, people, detail });
      }).catch(failure => {
        if (controller.signal.aborted) return;
        if (failure instanceof BudgetHttpError && failure.status === 401) onEnded();
        else setLoadFailed(true);
      });
    return () => controller.abort();
  }, [id, onEnded, retry]);

  const entry = data?.detail?.entry;
  const manual = entry?.plaidId === null;
  const name = entry?.merchantName ?? entry?.name;

  function mutate(work: () => Promise<unknown>, message: string, date?: string) {
    void run(async () => {
      await work();
      onSaved(message, date);
    });
  }

  return <BudgetDialog title={name ? `Edit ${name}` : id ? 'Edit transaction' : 'Add manual expense'} onClose={onClose} busy={busy} error={error}>
    {loadFailed ? <div className="budget-actions">
      <p role="alert" className="budget-error">Could not load the editor.</p>
      <button type="button" className="budget-secondary" onClick={() => {
        setLoadFailed(false);
        setRetry(value => value + 1);
      }}>Try again</button>
    </div> : !data ? <p role="status" className="budget-muted">Loading editor…</p> : <>
      {entry && <p className="budget-muted">{entry.date} · {entry.amountDecimal} {entry.currency ?? entry.unofficialCurrency} · {manual ? 'Manual expense' : 'Bank payment'}{entry.hidden ? ' · Hidden' : ''}</p>}
      {entry && entry.personalAmount !== undefined && (entry.split || entry.treatment === 'SETTLEMENT' || entry.hidden || entry.matchedManualId) &&
        <dl className="budget-accounting">
          <div><dt>Counts toward personal spending</dt><dd>{budgetMoney(entry.personalAmount, entry.currency, entry.unofficialCurrency)}</dd></div>
          <div><dt>Excluded from personal spending</dt><dd>{budgetMoney(entry.amount - entry.personalAmount, entry.currency, entry.unofficialCurrency)}</dd></div>
        </dl>}
      {(!entry || manual) && <ExpenseForm month={month} detail={data.detail} categories={data.categories} people={data.people} busy={busy} onSave={expense =>
        mutate(() => entry ? editManualExpense(entry.id, expense) : createManualExpense(expense),
          entry ? 'Expense updated.' : 'Expense added.', expense.date)} />}
      {entry && !manual && !entry.split && !entry.matchedManualId && <ClassificationForm entry={entry} categories={data.categories}
        busy={busy} onSave={(treatment, categoryId) => mutate(() => classifyPayment(entry.id, treatment, categoryId), 'Classification saved.')}
        onRule={onRule} />}
      {entry && data.detail && !entry.matchedManualId && entry.treatment === 'PERSONAL' &&
        <BudgetSplit detail={data.detail} categories={data.categories} people={data.people} busy={busy} onSave={parts =>
          mutate(() => savePaymentSplit(entry.id, parts), parts.length ? 'Split saved.' : 'Split removed.')} />}
      {entry && ((manual && (!entry.hidden || entry.matchedBankId) && !data.detail?.payToId) || entry.matchedManualId) &&
        <section className="budget-edit-section" aria-labelledby="budget-match-heading">
          <h3 id="budget-match-heading">Bank payment match</h3>
          {entry.matchNeedsReview && <p className="budget-error">The matched bank payment changed. Review the match.</p>}
          {entry.matchedManualId ? <div className="budget-actions">
            <p className="budget-muted">This payment is linked to a manual expense.</p>
            <button type="button" className="budget-secondary" disabled={busy} onClick={() => onEdit(entry.matchedManualId!)}>Open matched expense</button>
          </div> : entry.matchedBankId ? <button type="button" className="budget-secondary" disabled={busy}
            onClick={() => mutate(() => unlinkPayment(entry.id), 'Bank payment unlinked.')}>Unlink bank payment</button>
          : lookForMatch ? <MatchingPayments entry={entry} busy={busy} onEnded={onEnded}
            onMatch={bankEntryId => mutate(() => matchPayment(entry.id, bankEntryId), 'Bank payment matched.')} />
          : <button type="button" className="budget-secondary" disabled={busy}
            onClick={() => setLookForMatch(true)}>Find a matching bank payment</button>}
        </section>}
      {entry && (!manual || entry.hidden || !data.detail?.settledPeople?.length) && <section className="budget-edit-section" aria-labelledby="budget-remove-heading">
        <h3 id="budget-remove-heading">{entry.hidden ? 'Restore transaction' : 'Remove from budget'}</h3>
        {(!manual || entry.hidden) && <div className="budget-actions">
          <button type="button" className="budget-secondary" disabled={busy} onClick={() =>
            mutate(() => setPaymentHidden(entry.id, !entry.hidden), entry.hidden ? 'Transaction restored.' : 'Payment hidden.')}
          >{entry.hidden ? 'Restore payment' : 'Hide payment'}</button>
          {!entry.hidden && <p className="budget-muted">Hidden bank payments stay in your records. Use the Hidden filter to restore them.</p>}
        </div>}
        {data.detail?.splits.some(part => part.personId) && <p className="budget-muted">
          Shares assigned to a person still count in Settlements when the bank payment is hidden.
        </p>}
        {manual && !data.detail?.settledPeople?.length && (confirmDelete ? <div className="budget-fields">
          <p className="budget-muted">Permanently delete this manual expense?{entry.matchedBankId ? ' Its bank payment will be unlinked.' : ''}</p>
          <div className="budget-actions">
            <button type="button" className="budget-secondary" disabled={busy} onClick={() => setConfirmDelete(false)}>Cancel deletion</button>
            <button type="button" className="budget-secondary budget-danger" disabled={busy}
              onClick={() => mutate(() => deleteManualExpense(entry.id), 'Expense deleted.')}>Delete permanently</button>
          </div>
        </div> : <button type="button" className="budget-secondary budget-danger" disabled={busy}
          onClick={() => setConfirmDelete(true)}>Delete expense</button>)}
      </section>}
    </>}
  </BudgetDialog>;
}
