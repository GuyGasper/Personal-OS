import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import {
  BudgetHttpError, budgetMoney, endBudgetSession, getBudgetSession, loadBudgetMonth, loadBudgetTransactions, startBudgetSession,
  type BudgetMonth, type BudgetSession, type BudgetTransactions, type LedgerEntry, type LedgerFilter, type MerchantRule,
} from './budget';
import './BudgetPage.css';
import BudgetCategories from './BudgetCategories';
import BudgetConnections from './BudgetConnections';
import { categoryFilterValue, ReviewQueue, SpendingOverview } from './BudgetOverview';
import BudgetTransaction from './BudgetTransaction';
import BudgetSettlements from './BudgetSettlements';
import NetWorthPage from './NetWorthPage';

const PAGE_SIZE = 8;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const monthFormat = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });

function currentMonth() {
  const today = new Date();
  return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`;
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

const filters: { value: LedgerFilter; label: string }[] = [
  { value: 'ALL', label: 'All' }, { value: 'REVIEW', label: 'Needs review' },
  { value: 'MONEY_MOVEMENT', label: 'Transfers & income' }, { value: 'EXCLUDED', label: 'Excluded' },
  { value: 'HIDDEN', label: 'Hidden' },
];

function LedgerRows({ transactions, accounts, showDirection, onEdit }: {
  transactions: LedgerEntry[];
  accounts?: BudgetMonth['accounts'];
  showDirection: boolean;
  onEdit: (id: string) => void;
}) {
  return <ul className="budget-entries" aria-label="Monthly transactions">
    {transactions.map(entry => {
      const account = entry.plaidId === null ? 'Manual expense' : accounts?.get(entry.accountId ?? '') ?? 'Bank transaction';
      const name = entry.merchantName ?? entry.name;
      const initials = name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
      const share = entry.split && !entry.hidden && !entry.splitNeedsReview && entry.personalAmount !== undefined
        ? budgetMoney(entry.personalAmount, entry.currency, entry.unofficialCurrency) : null;
      const amount = budgetMoney(showDirection ? Math.abs(entry.amount) : entry.amount, entry.currency, entry.unofficialCurrency);
      return <li className="budget-entry" key={entry.id}>
        <button type="button" className="budget-entry-button" onClick={() => onEdit(entry.id)} aria-label={`Edit ${name}`}
          aria-describedby={`budget-date-${entry.id} budget-category-${entry.id} budget-amount-${entry.id}`}>
          <span className="budget-entry-description">
            <span className="budget-entry-icon" aria-hidden="true">{initials}</span>
            <span className="budget-entry-identity">
              <strong>{name}</strong>
              <small id={`budget-date-${entry.id}`}><time dateTime={entry.date}>{dateFormat.format(new Date(`${entry.date}T00:00:00Z`))}</time> · {account}</small>
            </span>
          </span>
          <span className="budget-entry-label" id={`budget-category-${entry.id}`}>{entryLabel(entry)}{entry.hidden ? ' · Hidden' : ''}
            {share && <small>My share {share}</small>}
          </span>
          <span className="budget-entry-amount" id={`budget-amount-${entry.id}`}>
            <strong>{amount}</strong>
            {showDirection && <small>{entry.amount < 0 ? 'Money in' : 'Money out'}</small>}
          </span>
        </button>
      </li>;
    })}
  </ul>;
}

type DataState<T> = { state: 'error'; key: string } | { state: 'ready'; key: string; data: T };
type Editor = { panel: 'expense'; id?: string } | { panel: 'categories'; rule?: MerchantRule } | { panel: 'settlements' };
type LedgerWindow = { month: string; offset: number; filter: LedgerFilter; category: string; query: string };
const openMonth = (month: string): LedgerWindow => ({ month, offset: 0, filter: 'ALL', category: '', query: '' });

function BudgetLedger({ session, redirect, onReturned, onEnded }: {
  session: BudgetSession;
  redirect: string | null;
  onReturned: () => void;
  onEnded: () => void;
}) {
  const [ledger, setLedger] = useState(() => openMonth(currentMonth()));
  const [search, setSearch] = useState('');
  const [retry, setRetry] = useState(0);
  const [monthState, setMonthState] = useState<DataState<BudgetMonth>>();
  const [transactionsState, setTransactionsState] = useState<DataState<BudgetTransactions>>();
  const [signOutState, setSignOutState] = useState<'idle' | 'busy' | 'error'>('idle');
  const [editor, setEditor] = useState<Editor>();
  const [notice, setNotice] = useState('');
  const reviewFilter = useRef<HTMLButtonElement>(null);
  const { month, offset, filter, category, query } = ledger;
  const monthKey = `${month}:${retry}`;
  const transactionsKey = JSON.stringify([monthKey, offset, filter, category, query]);
  const refreshLedger = useCallback(() => setRetry(value => value + 1), []);
  const openTransaction = (id: string) => setEditor({ panel: 'expense', id });

  useEffect(() => {
    const pending = globalThis.setTimeout(() => {
      const next = search.trim();
      setLedger(current => current.query === next ? current : { ...current, query: next, offset: 0 });
    }, 220);
    return () => globalThis.clearTimeout(pending);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    void loadBudgetMonth(month, controller.signal).then(data => {
      if (!controller.signal.aborted) setMonthState({ state: 'ready', key: monthKey, data });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (statusOf(error) === 401) onEnded();
      else setMonthState({ state: 'error', key: monthKey });
    });
    return () => controller.abort();
  }, [month, monthKey, onEnded]);

  useEffect(() => {
    const controller = new AbortController();
    void loadBudgetTransactions(month, offset, PAGE_SIZE, filter, category, query, controller.signal).then(data => {
      if (!controller.signal.aborted) setTransactionsState({ state: 'ready', key: transactionsKey, data });
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (statusOf(error) === 401) onEnded();
      else setTransactionsState({ state: 'error', key: transactionsKey });
    });
    return () => controller.abort();
  }, [month, offset, filter, category, query, transactionsKey, onEnded]);

  async function signOut() {
    setSignOutState('busy');
    try {
      await endBudgetSession();
      onEnded();
    } catch {
      setSignOutState('error');
    }
  }

  function changeMonth(value: string) {
    setSearch('');
    setNotice('');
    setLedger(openMonth(value));
  }

  function changeFilter(value: LedgerFilter) {
    setLedger(current => ({ ...current, offset: 0, filter: value, category: '' }));
  }

  const monthly = monthState?.key === monthKey || (monthState?.state === 'ready' && monthState.key.startsWith(`${month}:`)) ? monthState : undefined;
  const listed = transactionsState?.key === transactionsKey ? transactionsState : undefined;
  const monthData = monthly?.state === 'ready' ? monthly.data : undefined;
  const listData = listed?.state === 'ready' ? listed.data : undefined;
  const monthLabel = monthFormat.format(new Date(`${month}-01T00:00:00Z`));
  const review = monthData?.summary.review;
  const accounts = monthData?.accounts;
  const bankLabel = accounts?.size === 1 ? accounts.values().next().value
    : accounts?.size ? `${accounts.size} linked accounts` : 'Bank connections';
  const selectedCategory = monthData?.summary.categories.find(item => categoryFilterValue(item.categoryId) === category);
  const categoryLabel = selectedCategory?.name ?? (category === 'uncategorized' ? 'Uncategorized' : 'Selected category');
  const emptyMessage = query || category ? 'No matching transactions.' : filter === 'REVIEW' ? 'No transactions need review this month.'
    : filter === 'HIDDEN' ? 'No hidden transactions this month.' : filter === 'EXCLUDED' ? 'No excluded payments this month.'
    : filter === 'MONEY_MOVEMENT' ? 'No transfers, income, or settlements this month.'
    : `No transactions for ${monthLabel}.`;

  return <>
    <div className="budget-toolbar">
      <div>
        <h1 id="budget-title">Budgeting</h1>
        <a className="budget-bank-link" href="#budget-connections-title"><span aria-hidden="true" />{bankLabel}</a>
      </div>
      <div className="budget-toolbar-actions">
        <div className="budget-session">
          {session.environment === 'sandbox' && <span className="budget-badge">Sandbox data</span>}
          <a className="budget-tool-link" href="/net-worth">Net Worth <span aria-hidden="true">↗</span></a>
          <button type="button" className="text-button" disabled={signOutState === 'busy'} onClick={() => void signOut()}>
            {signOutState === 'busy' ? 'Signing out…' : 'Sign out'}
          </button>
        </div>
        <div className="budget-actions">
          <input id="budget-month" aria-label="Month" type="month" min="1900-01" max="9998-12" value={month}
            onChange={event => {
              const value = event.currentTarget.value;
              if (/^[0-9]{4}-(0[1-9]|1[0-2])$/.test(value) && value >= '1900-01' && value <= '9998-12') changeMonth(value);
            }} />
          <button type="button" className="budget-secondary" onClick={() => setEditor({ panel: 'categories' })}>Manage categories</button>
          <button type="button" className="budget-secondary" onClick={() => setEditor({ panel: 'settlements' })}>Settlements</button>
          <button type="button" className="primary-button" onClick={() => setEditor({ panel: 'expense' })}>Add expense</button>
        </div>
      </div>
    </div>
    {signOutState === 'error' && <p role="alert" className="budget-error">Could not sign out. Try again.</p>}
    {notice && <p role="status" className="budget-ledger-notice budget-muted">{notice}</p>}
    {monthData ? <SpendingOverview summary={monthData.summary} month={monthLabel} activeCategory={category} onCategory={value => {
      setSearch('');
      setLedger(current => ({ ...current, offset: 0, filter: 'ALL', query: '', category: current.category === value ? '' : value }));
    }} /> : <section className="budget-card budget-notice" aria-busy={!monthly}>
      {monthly?.state === 'error' ? <>
        <p role="alert" className="budget-error">Could not load the spending overview.</p>
        <button type="button" className="budget-secondary" onClick={refreshLedger}>Try again</button>
      </> : <p role="status">Loading your spending overview…</p>}
    </section>}
    <div className="budget-workspace">
      <section className="budget-card budget-ledger" aria-labelledby="budget-transactions">
        <div className="budget-section-heading">
          <h2 id="budget-transactions">Transactions</h2>
          {review && <input className="budget-search" type="search" aria-label="Search transactions" placeholder="Search transactions"
            maxLength={256} value={search} onChange={event => setSearch(event.currentTarget.value)} />}
        </div>
        {review && <div role="group" aria-label="Transaction filters" className="budget-filters">
          {filters.map(item => <button key={item.value} type="button" className="budget-filter" aria-pressed={filter === item.value}
            ref={item.value === 'REVIEW' ? reviewFilter : undefined} onClick={() => changeFilter(item.value)}>{item.label}
            {item.value === 'REVIEW' && review.count > 0 && <span className="budget-filter-count" aria-hidden="true">{review.count.toLocaleString()}</span>}
          </button>)}
          {category && <button type="button" className="budget-filter budget-category-chip" aria-label={`Clear ${categoryLabel} category filter`} onClick={event => {
            setLedger(current => ({ ...current, category: '', offset: 0 }));
            event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
          }}>{categoryLabel} <span aria-hidden="true">×</span></button>}
        </div>}
        <div aria-busy={!listed}>
          {listData ? (listData.transactions.length === 0 ? <p className="budget-muted">{emptyMessage}</p> :
            <LedgerRows transactions={listData.transactions} accounts={accounts} showDirection={filter === 'MONEY_MOVEMENT'} onEdit={openTransaction} />)
            : listed?.state === 'error' ? <div className="budget-notice">
              <p role="alert" className="budget-error">Could not load your transactions.</p>
              <button type="button" className="budget-secondary" onClick={refreshLedger}>Try again</button>
            </div> : <p className="budget-muted" role="status">Loading transactions…</p>}
        </div>
        {(offset > 0 || listData?.hasMore) && <div className="budget-pagination">
          <button className="budget-secondary" type="button" disabled={offset === 0}
            onClick={() => setLedger(current => ({ ...current, offset: Math.max(0, offset - PAGE_SIZE) }))}>Previous page</button>
          <button className="budget-secondary" type="button" disabled={!listData?.hasMore}
            onClick={() => setLedger(current => ({ ...current, offset: offset + PAGE_SIZE }))}>Next page</button>
        </div>}
      </section>
      {review && <ReviewQueue review={review} onEdit={openTransaction} onReview={() => {
        setSearch('');
        setLedger(current => ({ ...current, filter: 'REVIEW', category: '', query: '', offset: 0 }));
        reviewFilter.current?.focus();
      }} />}
    </div>
    <BudgetConnections environment={session.environment} redirect={redirect} onReturned={onReturned}
      onSynced={refreshLedger} onEnded={onEnded} />
    {editor?.panel === 'categories' && <BudgetCategories draftRule={editor.rule} onEnded={onEnded}
      onChanged={refreshLedger} onClose={() => setEditor(undefined)} />}
    {editor?.panel === 'settlements' && <BudgetSettlements onEnded={onEnded}
      onChanged={refreshLedger} onClose={() => setEditor(undefined)} />}
    {editor?.panel === 'expense' && <BudgetTransaction key={editor.id ?? 'new'} id={editor.id} month={month} onEnded={onEnded}
      onRule={rule => setEditor({ panel: 'categories', rule })} onEdit={openTransaction} onClose={() => setEditor(undefined)}
      onSaved={(message, date) => {
        const savedMonth = date?.slice(0, 7) ?? month;
        if (savedMonth !== month || !editor.id) changeMonth(savedMonth);
        setEditor(undefined);
        setNotice(message);
        refreshLedger();
      }} />}
  </>;
}

export default function BudgetPage({ plaidReturn, netWorth }: { plaidReturn: boolean; netWorth: boolean }) {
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
    {access.state !== 'signed-in' && <section className="hero budget-hero" aria-labelledby="budget-title">
      <h1 id="budget-title">{netWorth ? 'Net Worth' : 'Budgeting'}</h1>
      <p>{netWorth ? 'Your balances, holdings, and debts over time.' : 'Your transactions and personal spending, month by month.'}</p>
    </section>}
    {access.state === 'signed-in' ? (netWorth ? <NetWorthPage session={access.session} onEnded={handleEnded} />
      : <BudgetLedger session={access.session} redirect={redirect} onReturned={handleReturned} onEnded={handleEnded} />)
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
