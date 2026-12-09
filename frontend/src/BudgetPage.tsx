import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BudgetHttpError, endBudgetSession, getBudgetSession, loadBudget, startBudgetSession,
  type BudgetSession, type BudgetView, type LedgerEntry, type MerchantRule,
} from './budget';
import './BudgetPage.css';
import BudgetCategories from './BudgetCategories';
import BudgetConnections from './BudgetConnections';
import BudgetTransaction from './BudgetTransaction';

const PAGE_SIZE = 25;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });

function currentMonth() {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
}

function money(amount: number, currency: string | null, unofficialCurrency?: string | null) {
  if (currency && /^[A-Z]{3}$/.test(currency)) {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, currencyDisplay: currency === 'USD' ? 'symbol' : 'code' }).format(amount);
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(amount)} ${unofficialCurrency ?? ''}`.trim();
}

function statusOf(error: unknown) { return error instanceof BudgetHttpError ? error.status : undefined; }

type Access = { state: 'checking' | 'signed-out' | 'disabled' | 'error' } | { state: 'signed-in'; session: BudgetSession };

function BudgetSignIn({ onSuccess, onDisabled }: { onSuccess: (session: BudgetSession) => void; onDisabled: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!input.current || busy) return;
    const token = input.current.value.trim();
    if (!token) return;
    input.current.value = '';
    setBusy(true);
    setError('');
    try {
      onSuccess(await startBudgetSession(token));
    } catch (failure) {
      const status = statusOf(failure);
      if (status === 404) onDisabled();
      else {
        setError(status === 401 ? 'That budgeting access token is incorrect.' : 'Could not sign in. Try again.');
        input.current?.focus();
      }
    } finally {
      setBusy(false);
    }
  }

  return <form className="budget-card budget-access" onSubmit={event => void signIn(event)} aria-labelledby="budget-sign-in">
    <h2 id="budget-sign-in">Sign in to Budgeting</h2>
    <p>Enter your budgeting access token to view your ledger.</p>
    <label htmlFor="budget-owner-token">Budgeting access token</label>
    <input ref={input} id="budget-owner-token" type="password" autoComplete="off" required maxLength={1024} />
    {error && <p className="budget-error" role="alert">{error}</p>}
    <button className="primary-button" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
  </form>;
}

function entryLabel(entry: LedgerEntry) {
  if (entry.splitNeedsReview || entry.matchNeedsReview) return 'Needs review';
  if (entry.matchedManualId) return 'Matched payment';
  if (entry.treatment === 'SETTLEMENT') return 'Settlement';
  if (entry.treatment === 'TRANSFER') return 'Transfer';
  if (entry.treatment === 'INCOME') return 'Income';
  if (entry.split) return 'Split';
  return entry.categoryName ?? 'Uncategorized';
}

function LedgerRows({ data, onEdit }: { data: BudgetView; onEdit: (id: string) => void }) {
  return <ul className="budget-entries" aria-label="Monthly transactions">
    {data.transactions.map(entry => {
      const account = entry.plaidId === null ? 'Manual expense' : data.accounts.get(entry.accountId ?? '') ?? 'Bank transaction';
      return <li className="budget-entry" key={entry.id}>
        <time dateTime={entry.date}>{dateFormat.format(new Date(`${entry.date}T00:00:00Z`))}</time>
        <div className="budget-entry-description">
          <strong>{entry.merchantName ?? entry.name}</strong>
          <span>{account}</span>
        </div>
        <span className="budget-entry-label">{entryLabel(entry)}{entry.hidden ? ' · Hidden' : ''}</span>
        <strong className="budget-entry-amount">{money(entry.amount, entry.currency, entry.unofficialCurrency)}</strong>
        <button className="budget-secondary budget-entry-edit" type="button" onClick={() => onEdit(entry.id)}
          aria-label={`Edit ${entry.merchantName ?? entry.name}`}>Edit</button>
      </li>;
    })}
  </ul>;
}

type DataState = { state: 'loading' | 'error'; key: string } | { state: 'ready'; key: string; data: BudgetView };
type Editor = { panel: 'expense'; id?: string } | { panel: 'categories'; rule?: MerchantRule };

function BudgetLedger({ session, redirect, onReturned, onEnded }: {
  session: BudgetSession;
  redirect: string | null;
  onReturned: () => void;
  onEnded: () => void;
}) {
  const [window, setWindow] = useState(() => ({ month: currentMonth(), offset: 0 }));
  const [retry, setRetry] = useState(0);
  const [dataState, setDataState] = useState<DataState>({ state: 'loading', key: '' });
  const [signOutState, setSignOutState] = useState<'idle' | 'busy' | 'error'>('idle');
  const [includeHidden, setIncludeHidden] = useState(false);
  const [uncategorized, setUncategorized] = useState(false);
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState('');
  const { month, offset } = window;
  const key = `${month}:${offset}:${includeHidden}:${uncategorized}:${retry}`;
  const refreshLedger = useCallback(() => setRetry(value => value + 1), []);
  const openTransaction = (id: string) => setEditor({ panel: 'expense', id });

  useEffect(() => {
    const controller = new AbortController();
    void loadBudget(month, offset, PAGE_SIZE, includeHidden, uncategorized, controller.signal).then(data => {
      if (!controller.signal.aborted) setDataState({ state: 'ready', key, data });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (statusOf(error) === 401) onEnded();
      else setDataState({ state: 'error', key });
    });
    return () => controller.abort();
  }, [month, offset, includeHidden, uncategorized, key, onEnded]);

  async function signOut() {
    setSignOutState('busy');
    try {
      await endBudgetSession();
      onEnded();
    } catch {
      setSignOutState('error');
    }
  }

  const activeState = dataState.key === key ? dataState : { state: 'loading' };
  const ready = activeState.state === 'ready' && 'data' in activeState ? activeState.data : null;
  const monthLabel = monthFormat.format(new Date(`${month}-01T00:00:00Z`));

  return <>
    <div className="budget-toolbar">
      <label htmlFor="budget-month">Month <input id="budget-month" type="month" min="1900-01" max="9998-12" value={month}
        onChange={event => {
          const value = event.currentTarget.value;
          if (/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(value) && value >= '1900-01' && value <= '9998-12') setWindow({ month: value, offset: 0 });
        }} /></label>
      <div className="budget-session">
        {session.environment === 'sandbox' && <span className="budget-badge">Sandbox data</span>}
        <button type="button" className="text-button" disabled={signOutState === 'busy'} onClick={() => void signOut()}>
          {signOutState === 'busy' ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
    </div>
    {signOutState === 'error' && <p role="alert" className="budget-error">Could not sign out. Try again.</p>}
    <BudgetConnections environment={session.environment} redirect={redirect} onReturned={onReturned}
      onSynced={refreshLedger} onEnded={onEnded} />
    <div className="budget-ledger-controls">
      <div className="budget-actions">
        <button type="button" className="primary-button" onClick={() => setEditor({ panel: 'expense' })}>Add expense</button>
        <button type="button" className="budget-secondary" onClick={() => setEditor({ panel: 'categories' })}>Manage categories</button>
      </div>
      <div role="group" aria-label="Transaction filters" className="budget-actions">
        <label className="budget-check"><input type="checkbox" checked={includeHidden} onChange={event => {
          setIncludeHidden(event.currentTarget.checked);
          setWindow({ month, offset: 0 });
        }} /> Show hidden</label>
        <label className="budget-check"><input type="checkbox" checked={uncategorized} onChange={event => {
          setUncategorized(event.currentTarget.checked);
          setWindow({ month, offset: 0 });
        }} /> Uncategorized only</label>
      </div>
    </div>
    {notice && <p role="status" className="budget-ledger-notice budget-muted">{notice}</p>}
    {ready ? <div className="budget-layout">
      <section className="budget-card budget-summary" aria-labelledby="budget-spending">
        <h2 id="budget-spending">Personal spending</h2>
        <p className="budget-total">{money(ready.summary.spent, ready.summary.currency)} <span>{ready.summary.currency}</span></p>
        <p className="budget-muted">{monthLabel}</p>
        {ready.summary.categories.length > 0 && <dl className="budget-categories">
          {ready.summary.categories.map(category => <div key={category.categoryId ?? 'uncategorized'}>
            <dt>{category.name ?? 'Uncategorized'}</dt><dd>{money(category.spent, ready.summary.currency)}</dd>
          </div>)}
        </dl>}
      </section>
      <section className="budget-card budget-ledger" aria-labelledby="budget-transactions">
        <h2 id="budget-transactions">Transactions</h2>
        {ready.transactions.length === 0 ? <p className="budget-muted">{uncategorized ? `No uncategorized transactions for ${monthLabel}.` : `No transactions for ${monthLabel}.`}</p> : <>
          <p className="budget-muted">Amounts show the full transaction. Personal spending reflects your splits and exclusions.</p>
          <LedgerRows data={ready} onEdit={openTransaction} />
        </>}
        {(offset > 0 || ready.hasMore) && <div className="budget-pagination">
          <button className="budget-secondary" type="button" disabled={offset === 0}
            onClick={() => setWindow({ month, offset: Math.max(0, offset - PAGE_SIZE) })}>Previous page</button>
          <button className="budget-secondary" type="button" disabled={!ready.hasMore}
            onClick={() => setWindow({ month, offset: offset + PAGE_SIZE })}>Next page</button>
        </div>}
      </section>
    </div> : <section className="budget-card budget-notice" aria-busy={activeState.state === 'loading'}>
      {activeState.state === 'loading' ? <p role="status">Loading your ledger…</p> : <>
        <p role="alert" className="budget-error">Could not load your ledger.</p>
        <button type="button" className="budget-secondary" onClick={() => setRetry(value => value + 1)}>Try again</button>
      </>}
    </section>}
    {editor?.panel === 'categories' && <BudgetCategories draftRule={editor.rule} onEnded={onEnded}
      onChanged={refreshLedger} onClose={() => setEditor(undefined)} />}
    {editor?.panel === 'expense' && <BudgetTransaction key={editor.id ?? 'new'} id={editor.id} month={month} onEnded={onEnded}
      onRule={rule => setEditor({ panel: 'categories', rule })} onEdit={openTransaction} onClose={() => setEditor(undefined)}
      onSaved={(message, date) => {
        const savedMonth = date?.slice(0, 7);
        if (savedMonth && savedMonth !== month) setWindow({ month: savedMonth, offset: 0 });
        else if (!editor.id && offset !== 0) setWindow({ month, offset: 0 });
        setEditor(undefined);
        setNotice(message);
        refreshLedger();
      }} />}
  </>;
}

export default function BudgetPage({ plaidReturn }: { plaidReturn: boolean }) {
  const [access, setAccess] = useState<Access>({ state: 'checking' });
  const [recheck, setRecheck] = useState(0);
  const handleEnded = useCallback(() => setAccess({ state: 'signed-out' }), []);
  const [redirect, setRedirect] = useState(() => plaidReturn ? window.location.href : null);
  const handleReturned = useCallback(() => {
    window.history.replaceState(null, '', '/budgeting');
    setRedirect(null);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void getBudgetSession(controller.signal).then(session => {
      if (!controller.signal.aborted) setAccess({ state: 'signed-in', session });
    }).catch(error => {
      if (!controller.signal.aborted) {
        const status = statusOf(error);
        setAccess({ state: status === 401 ? 'signed-out' : status === 404 ? 'disabled' : 'error' });
      }
    });
    return () => controller.abort();
  }, [recheck]);

  useEffect(() => {
    function revalidate(event: PageTransitionEvent) {
      if (event.persisted) {
        setAccess({ state: 'checking' });
        setRecheck(value => value + 1);
      }
    }
    globalThis.addEventListener('pageshow', revalidate);
    return () => globalThis.removeEventListener('pageshow', revalidate);
  }, []);

  return <div className="budget-page">
    <section className="hero budget-hero" aria-labelledby="budget-title">
      <h1 id="budget-title">Budgeting</h1>
      <p>Your transactions and personal spending, month by month.</p>
    </section>
    {access.state === 'signed-in' ? <BudgetLedger session={access.session} redirect={redirect} onReturned={handleReturned} onEnded={handleEnded} />
      : access.state === 'signed-out' ? <BudgetSignIn onSuccess={session => setAccess({ state: 'signed-in', session })}
        onDisabled={() => setAccess({ state: 'disabled' })} />
      : <section className="budget-card budget-notice">
        {access.state === 'checking' ? <p role="status">Checking your session…</p>
          : access.state === 'disabled' ? <p>Budgeting is currently disabled.</p>
          : <><p role="alert" className="budget-error">Could not check your session.</p>
            <button type="button" className="budget-secondary" onClick={() => {
              setAccess({ state: 'checking' });
              setRecheck(value => value + 1);
            }}>Try again</button></>}
      </section>}
  </div>;
}
