import { useCallback, useEffect, useState } from 'react';
import BudgetDialog, { useBudgetAction } from './BudgetDialog';
import {
  BudgetHttpError, budgetMoney, cancelSettlement, createBudgetPerson, createSettlement, editBudgetPerson,
  getBudgetPeople, getSettlementDetail, getSettlementHistory, getSettlementPayments, getSettlementReview, paySettlement,
  type BudgetPerson, type Settlement, type SettlementDetail, type SettlementLine, type SettlementPayment,
} from './budget';

const format = (amount: number) => budgetMoney(amount, 'USD');
const shortDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const statusName = { PENDING: 'Awaiting payment', PAID: 'Paid', CANCELED: 'Canceled' };
const historyPageSize = 15;

function settlementBalance(amount: number, name: string) {
  if (amount === 0) return 'Even · no transfer needed';
  return amount > 0 ? name + ' pays you ' + format(amount) : 'You pay ' + name + ' ' + format(-amount);
}

function useSettlementData<T>(load: (signal: AbortSignal) => Promise<T>, onEnded: () => void, revision: number) {
  const [state, setState] = useState<{ load: typeof load; revision: number; value?: T; error?: boolean }>();
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then(value => {
      if (!controller.signal.aborted) setState({ load, revision, value });
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof BudgetHttpError && failure.status === 401) onEnded();
      else setState({ load, revision, error: true });
    });
    return () => controller.abort();
  }, [load, onEnded, revision]);
  return state?.load === load && state.revision === revision ? state : undefined;
}

function SettlementItems({ lines, name }: { lines: SettlementLine[]; name: string }) {
  return <div className="budget-settlement-items">
    {([
      { kind: 'SHARED', label: name + '’s shares on your bank payments' },
      { kind: 'MANUAL', label: 'Your manual expenses payable to ' + name },
    ] as const).map(group => {
      const items = lines.filter(line => line.kind === group.kind);
      return <section className="budget-edit-section" key={group.kind}>
        <h3>{group.label}</h3>
        {items.length ? <ul className="budget-settings-list">{items.map(item => <li key={item.entryId}>
          <span>{item.name}<small>{item.date}</small></span><strong>{format(item.amount)}</strong>
        </li>)}</ul> : <p className="budget-muted">No items.</p>}
      </section>;
    })}
  </div>;
}

function SettlementRecord({ data, busy, onPaid, onCancel, onReload }: {
  data: { detail: SettlementDetail; payments: SettlementPayment[] };
  busy: boolean;
  onPaid: (bankEntryId: string | null) => void;
  onCancel: () => void;
  onReload: () => void;
}) {
  const [payment, setPayment] = useState('');
  const [confirmCancel, setConfirmCancel] = useState(false);
  const { settlement, lines } = data.detail;
  const pending = settlement.status === 'PENDING';
  const mayLink = settlement.status !== 'CANCELED' && settlement.netAmount !== 0 && !settlement.bankEntryId;

  return <div className="budget-settlement-record">
    <p className="budget-muted">{statusName[settlement.status]} · Created {shortDate.format(new Date(settlement.createdAt))}
      {settlement.paidAt && ' · Paid ' + shortDate.format(new Date(settlement.paidAt))}</p>
    <p className="budget-settlement-balance">{settlementBalance(settlement.netAmount, settlement.personName)}</p>
    <SettlementItems lines={lines} name={settlement.personName} />
    {(mayLink || pending || settlement.bankEntryId) && <section className="budget-edit-section">
      <h3>Payment</h3>
      {settlement.bankEntryId && <p className="budget-muted">Linked bank transfer · excluded from personal spending.</p>}
      {mayLink && <div className="budget-fields">
        <label>Bank transfer (optional)
          <select disabled={busy} value={payment} onChange={event => setPayment(event.currentTarget.value)}>
            <option value="">Record payment without linking</option>
            {data.payments.map(candidate => <option key={candidate.id} value={candidate.id}>
              {candidate.date} · {candidate.name} · {format(Math.abs(candidate.amount))}
            </option>)}
          </select>
        </label>
        <p className="budget-muted">{data.payments.length
          ? 'Choose the Venmo transfer to exclude it from personal spending.'
          : 'No matching bank transfer yet. You can link it here after your next bank sync.'}</p>
      </div>}
      <div className="budget-actions">
        {pending && <button type="button" className="primary-button" disabled={busy} onClick={() => onPaid(payment || null)}>Mark as paid</button>}
        {!pending && mayLink && <button type="button" className="primary-button" disabled={busy || !payment}
          onClick={() => onPaid(payment)}>Link bank transfer</button>}
        {mayLink && <button type="button" className="budget-secondary" disabled={busy} onClick={onReload}>Refresh transfers</button>}
        {pending && <button type="button" className="budget-secondary" disabled={busy}
          onClick={() => setConfirmCancel(!confirmCancel)}>{confirmCancel ? 'Keep settlement' : 'Cancel settlement'}</button>}
      </div>
      {confirmCancel && pending && <div className="budget-actions">
        <p className="budget-muted">Canceling returns these items to the next review.</p>
        <button type="button" className="budget-secondary budget-danger" disabled={busy} onClick={onCancel}>Confirm cancellation</button>
      </div>}
    </section>}
  </div>;
}

export default function BudgetSettlements({ onClose, onEnded, onChanged }: {
  onClose: () => void;
  onEnded: () => void;
  onChanged: () => void;
}) {
  const [tab, setTab] = useState<'review' | 'history' | 'people'>('review');
  const [personId, setPersonId] = useState('');
  const [name, setName] = useState('');
  const [editing, setEditing] = useState<BudgetPerson>();
  const [id, setId] = useState('');
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const { busy, error, run } = useBudgetAction(onEnded);
  const reload = () => setRevision(value => value + 1);

  const people = useSettlementData(getBudgetPeople, onEnded, revision);
  const activePerson = personId || people?.value?.find(person => !person.archived)?.id || people?.value?.[0]?.id || '';
  const loadReview = useCallback((signal: AbortSignal) =>
    tab === 'review' && activePerson ? getSettlementReview(activePerson, signal) : Promise.resolve(undefined), [tab, activePerson]);
  const loadHistory = useCallback((signal: AbortSignal) =>
    tab === 'history' && !id ? getSettlementHistory(offset, historyPageSize + 1, signal) : Promise.resolve(undefined), [tab, id, offset]);
  const loadDetail = useCallback(async (signal: AbortSignal) => {
    if (tab !== 'history' || !id) return undefined;
    const [detail, payments] = await Promise.all([getSettlementDetail(id, signal), getSettlementPayments(id, signal)]);
    return { detail, payments };
  }, [tab, id]);
  const preview = useSettlementData(loadReview, onEnded, revision);
  const history = useSettlementData(loadHistory, onEnded, revision);
  const detail = useSettlementData(loadDetail, onEnded, revision);

  const loading = () => <p className="budget-muted" role="status">Loading settlements…</p>;
  const failed = () => <div className="budget-actions"><p role="alert" className="budget-error">Could not load settlements.</p>
    <button className="budget-secondary" type="button" onClick={reload} disabled={busy}>Try again</button></div>;
  function show(next: typeof tab) { setTab(next); setId(''); }
  function changed() { reload(); onChanged(); }

  return <BudgetDialog title="Settlements" onClose={onClose} busy={busy} error={error}>
    <div className="budget-filters" role="group" aria-label="Settlement views">
      {([
        ['review', 'Review'], ['history', 'History'], ['people', 'People'],
      ] as const).map(([value, label]) => <button key={value} type="button" className="budget-filter" aria-pressed={tab === value}
        disabled={busy} onClick={() => show(value)}>{label}</button>)}
    </div>
    {tab === 'review' && (people?.error ? failed() : !people?.value ? loading() : !activePerson ? <div className="budget-fields">
      <p className="budget-muted">Add someone to assign them a split share or mark a manual expense as payable to them.</p>
      <div><button type="button" className="primary-button" onClick={() => show('people')}>Add a person</button></div>
    </div> : <>
      <div className="budget-fields">
        <label>Settle with<select value={activePerson} disabled={busy} onChange={event => setPersonId(event.currentTarget.value)}>
          {people.value.map(person => <option key={person.id} value={person.id}>{person.name}{person.archived ? ' (archived)' : ''}</option>)}
        </select></label>
      </div>
      {preview?.error ? failed() : !preview?.value ? loading() : preview.value.lines.length === 0 ?
        <p className="budget-muted" role="status">No open items for {preview.value.person.name}.</p> : <>
          <dl className="budget-accounting budget-settlement-totals">
            <div><dt>{preview.value.person.name}’s shared charges</dt><dd>{format(preview.value.sharedAmount)}</dd></div>
            <div><dt>What you owe {preview.value.person.name}</dt><dd>{format(preview.value.manualAmount)}</dd></div>
          </dl>
          <p className="budget-settlement-balance">{settlementBalance(preview.value.netAmount, preview.value.person.name)}</p>
          <SettlementItems lines={preview.value.lines} name={preview.value.person.name} />
          <div className="budget-edit-section">
            <p className="budget-muted">Saving reserves these items, even while payment is pending.</p>
            <div className="budget-actions">
              <button type="button" className="primary-button" disabled={busy} onClick={() => void run(async () => {
                const reviewed = preview.value!;
                const saved = await createSettlement(reviewed.person.id, reviewed.reviewKey);
                setTab('history');
                setId(saved.id);
                reload();
              })}>Save settlement</button>
              <button type="button" className="budget-secondary" disabled={busy} onClick={reload}>Refresh review</button>
            </div>
          </div>
        </>}
    </>)}
    {tab === 'history' && (id ? <>
      <button type="button" className="budget-secondary" disabled={busy} onClick={() => setId('')}>Back to history</button>
      {detail?.error ? failed() : !detail?.value ? loading() : <SettlementRecord data={detail.value} busy={busy} onReload={reload}
        onPaid={payment => void run(async () => { await paySettlement(id, payment); changed(); })}
        onCancel={() => void run(async () => { await cancelSettlement(id); changed(); })} />}
    </> : history?.error ? failed() : !history?.value ? loading() : <>
      {history.value.length === 0 && <p className="budget-muted">No settlements yet.</p>}
      <ul className="budget-settings-list">{history.value.slice(0, historyPageSize).map(item => <li key={item.id}>
        <span>{item.personName} · {shortDate.format(new Date(item.createdAt))}
          <small>{statusName[item.status]} · {settlementBalance(item.netAmount, item.personName)}</small></span>
        <button type="button" className="budget-secondary" disabled={busy} onClick={() => setId(item.id)}>View settlement</button>
      </li>)}</ul>
      {(offset > 0 || history.value.length > historyPageSize) && <div className="budget-pagination">
        <button type="button" className="budget-secondary" disabled={offset === 0}
          onClick={() => setOffset(value => value - historyPageSize)}>Previous page</button>
        <button type="button" className="budget-secondary" disabled={history.value.length <= historyPageSize}
          onClick={() => setOffset(value => value + historyPageSize)}>Next page</button>
      </div>}
    </>)}
    {tab === 'people' && (people?.error ? failed() : !people?.value ? loading() : <>
      <form onSubmit={event => {
        event.preventDefault();
        const trimmed = name.trim();
        if (!trimmed) return;
        void run(async () => {
          if (editing) await editBudgetPerson(editing.id, { name: trimmed });
          else setPersonId((await createBudgetPerson(trimmed)).id);
          setEditing(undefined);
          setName('');
          reload();
        });
      }}>
        <fieldset className="budget-fields" disabled={busy}>
          <label>{editing ? 'Rename person' : 'Person name'}<input value={name} required maxLength={80}
            onChange={event => setName(event.currentTarget.value)} /></label>
          <div className="budget-actions">
            <button className="primary-button" disabled={!name.trim()}>{editing ? 'Save name' : 'Add person'}</button>
            {editing && <button type="button" className="budget-secondary" onClick={() => { setEditing(undefined); setName(''); }}>Cancel rename</button>}
          </div>
        </fieldset>
      </form>
      <ul className="budget-settings-list">{people.value.map(person => <li key={person.id}>
        <span>{person.name}{person.archived && <small>Archived</small>}</span>
        <div className="budget-actions">
          <button type="button" className="budget-secondary" disabled={busy} aria-label={'Rename ' + person.name}
            onClick={() => { setEditing(person); setName(person.name); }}>Rename</button>
          <button type="button" className="budget-secondary" disabled={busy} aria-label={(person.archived ? 'Restore ' : 'Archive ') + person.name}
            onClick={() => void run(async () => { await editBudgetPerson(person.id, { archived: !person.archived }); reload(); })}>
            {person.archived ? 'Restore' : 'Archive'}
          </button>
        </div>
      </li>)}</ul>
      <p className="budget-muted">Archived people stay in history and can still settle their open items.</p>
    </>)}
  </BudgetDialog>;
}
