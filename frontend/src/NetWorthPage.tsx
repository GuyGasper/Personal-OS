import { useEffect, useState, type FormEvent } from 'react';
import BudgetDialog, { useBudgetAction } from './BudgetDialog';
import {
  BudgetHttpError, createNetWorthAccount, endBudgetSession, getNetWorth, includeNetWorthAccount,
  refreshTastytradeBalances, renameNetWorthAccount, saveNetWorthAccountEnding, saveNetWorthValuation,
  type BudgetSession, type NetWorthAccount, type NetWorthDashboard, type NetWorthPoint,
} from './budget';
import './NetWorthPage.css';

const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
const shortUsd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 2 });
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
const syncDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const sourceNames = { PLAID: 'Plaid', TASTYTRADE: 'Tastytrade', MANUAL: 'Manual' };
const accountName = (account: NetWorthAccount) =>
  account.source === 'TASTYTRADE' && account.name === 'tastytrade' ? sourceNames.TASTYTRADE : account.name;
const ranges = [{ months: 3, label: '3M' }, { months: 6, label: '6M' }, { months: 12, label: '1Y' }];
const dateLabel = (date: string) => fullDate.format(new Date(date));
const days = (date: string) => Date.parse(date) / 86_400_000;

function rangeStart(today: string, months: number) {
  const date = new Date(today);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - months + 1, 0);
  date.setUTCDate(Math.min(date.getUTCDate(), day));
  return date.toISOString().slice(0, 10);
}

function NetWorthChart({ history, today }: { history: NetWorthPoint[]; today: string }) {
  const [months, setMonths] = useState(6);
  const [selected, setSelected] = useState<string>();
  const start = rangeStart(today, months);
  const firstInRange = history.findIndex(point => point.date >= start);
  const points = firstInRange < 0 ? history.slice(-1) : history.slice(firstInRange);
  if (firstInRange > 0 && points[0].date !== start) points.unshift({ ...history[firstInRange - 1], date: start });
  const index = points.findIndex(point => point.date === selected);
  const activeIndex = index < 0 ? points.length - 1 : index;
  const active = points[activeIndex];
  const first = points[0];
  const values = points.map(point => point.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const padding = max === min ? Math.max(Math.abs(max) * 0.05, 1) : (max - min) * 0.16;
  const bottom = min - padding;
  const top = max + padding;
  const x = (point: NetWorthPoint) => points.length === 1 ? 200
    : 6 + 388 * (days(point.date) - days(first.date)) / (days(points[points.length - 1].date) - days(first.date));
  const y = (value: number) => 12 + 112 * (top - value) / (top - bottom);
  const curve = points.map(point => `${x(point)},${y(point.value)}`).join(' L');

  return <section className="budget-card nw-trend" aria-labelledby="nw-history-heading">
    <div className="nw-panel-heading">
      <h2 id="nw-history-heading">Net worth over time</h2>
      <div className="nw-ranges" role="group" aria-label="History range">
        {ranges.map(range => <button key={range.months} type="button" className="budget-filter" aria-pressed={months === range.months}
          onClick={() => setMonths(range.months)}>{range.label}</button>)}
      </div>
    </div>
    {active ? <>
      <div className="nw-chart">
        <div className="nw-chart-values" aria-hidden="true">{[top, (top + bottom) / 2, bottom].map(value =>
          <span key={value}>{shortUsd.format(value)}</span>)}</div>
        <div className="nw-chart-plot">
          <svg viewBox="0 0 400 136" preserveAspectRatio="none" role="img" aria-label="Recorded net worth trend">
            {[12, 68, 124].map(line => <line key={line} className="nw-grid-line" x1="0" x2="400" y1={line} y2={line} />)}
            {points.length > 1 && <>
              <path className="nw-chart-area" d={`M${curve} L${x(points[points.length - 1])},124 L${x(first)},124 Z`} />
              <path className="nw-chart-line" d={`M${curve}`} />
            </>}
            <line className="nw-chart-guide" x1={x(active)} x2={x(active)} y1="12" y2="124" />
            <circle cx={x(active)} cy={y(active.value)} r="4" />
          </svg>
          <div className="nw-chart-dates" aria-hidden="true">
            {points.length > 1 && <><span>{shortDate.format(new Date(first.date))}</span>
              <span>{shortDate.format(new Date(points[points.length - 1].date))}</span></>}
          </div>
        </div>
      </div>
      <div className="nw-chart-detail">
        <p aria-live="polite"><time dateTime={active.date}>{dateLabel(active.date)}</time><strong>{usd.format(active.value)}</strong></p>
        <div role="group" aria-label="Browse recorded dates">
          <button className="budget-secondary" type="button" aria-label="Previous valuation date" disabled={activeIndex === 0}
            onClick={() => setSelected(points[activeIndex - 1].date)}>←</button>
          <button className="budget-secondary" type="button" aria-label="Next valuation date" disabled={activeIndex === points.length - 1}
            onClick={() => setSelected(points[activeIndex + 1].date)}>→</button>
        </div>
      </div>
    </> : <p className="budget-muted nw-empty">Record a valuation or sync an account to start your history.</p>}
  </section>;
}

function AccountEndingField({ value }: { value?: string | null }) {
  return <label>Account number last four digits (optional)
    <input name="lastFour" inputMode="numeric" autoComplete="off" pattern="[0-9]{4}" defaultValue={value ?? ''} />
  </label>;
}

function AddAccount({ busy, onSave }: { busy: boolean; onSave: (name: string, liability: boolean, lastFour: string) => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSave(String(form.get('name')).trim(), form.get('type') === 'liability', String(form.get('lastFour')));
  }
  return <form className="budget-fields nw-form" onSubmit={submit}>
    <label>Account name<input name="name" list="nw-account-examples" placeholder="e.g. Fidelity 401(k)" required maxLength={120} /></label>
    <datalist id="nw-account-examples">
      {['Masterworks', 'Northwestern Mutual', 'Fidelity Personal', 'Fidelity 401(k)'].map(name => <option key={name} value={name} />)}
    </datalist>
    <label>Account type<select name="type"><option value="asset">Asset</option><option value="liability">Liability</option></select></label>
    <AccountEndingField />
    <button className="primary-button" type="submit" disabled={busy}>Create account</button>
  </form>;
}

function EditAccountEnding({ account, busy, onSave }: { account: NetWorthAccount; busy: boolean; onSave: (lastFour: string) => void }) {
  return <form className="budget-fields nw-form" onSubmit={event => {
    event.preventDefault();
    onSave(String(new FormData(event.currentTarget).get('lastFour')));
  }}>
    <p>{account.name}</p>
    <AccountEndingField value={account.mask} />
    <button className="primary-button" type="submit" disabled={busy}>Save account ending</button>
  </form>;
}

function RenameAccount({ account, busy, onSave }: { account: NetWorthAccount; busy: boolean; onSave: (name: string) => void }) {
  return <form className="budget-fields nw-form" onSubmit={event => {
    event.preventDefault();
    onSave(String(new FormData(event.currentTarget).get('name')).trim());
  }}>
    <label>Account name<input name="name" defaultValue={accountName(account)} required maxLength={120} /></label>
    <button className="primary-button" type="submit" disabled={busy}>Save name</button>
  </form>;
}

function ValuationForm({ accounts, id, today, busy, onSave }: {
  accounts: NetWorthAccount[]; id?: string; today: string; busy: boolean;
  onSave: (account: NetWorthAccount, valuation: { date: string; amount: string; note: string }) => void;
}) {
  const [accountId, setAccountId] = useState(id ?? accounts[0].id);
  const account = accounts.find(candidate => candidate.id === accountId) ?? accounts[0];
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    onSave(account, { date: String(form.get('date')), amount: String(form.get('amount')).trim(), note: String(form.get('note')) });
  }
  return <form className="budget-fields nw-form" onSubmit={submit}>
    <label>Account<select value={account.id} onChange={event => setAccountId(event.target.value)}>
      {accounts.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {account.value !== null && account.date && <p className="budget-muted">Last valuation {usd.format(Math.abs(account.value))} on {dateLabel(account.date)}.</p>}
    <div className="budget-field-pair">
      <label>Valuation date<input type="date" name="date" min="1900-01-01" max={today} defaultValue={today} required /></label>
      <label>{account.liability ? 'Amount owed (USD)' : 'Value (USD)'}<input key={account.id} name="amount" inputMode="decimal"
        placeholder="0.00" pattern="[0-9]{1,15}(\.[0-9]{1,2})?" maxLength={18} required /></label>
    </div>
    <label>Note (optional)<textarea name="note" rows={2} maxLength={500} /></label>
    <p className="budget-muted">Saving a valuation for an existing date replaces the value for that day.</p>
    <button className="primary-button" type="submit" disabled={busy}>Save valuation</button>
  </form>;
}

function AccountGroup({ title, accounts, busy, onUpdate, onEditEnding, onRename, onInclude }: {
  title: string; accounts: NetWorthAccount[]; busy: boolean; onUpdate: (id: string) => void;
  onEditEnding: (account: NetWorthAccount) => void; onRename: (account: NetWorthAccount) => void;
  onInclude: (account: NetWorthAccount) => void;
}) {
  const sortedAccounts = [...accounts].sort((a, b) => {
    const aAmount = a.value === null ? -1 : Math.abs(a.value);
    const bAmount = b.value === null ? -1 : Math.abs(b.value);
    return bAmount - aAmount;
  });
  return <section className="nw-account-group" aria-label={title}>
    <h3>{title}</h3>
    <ul className="nw-account-list" aria-label={`${title} accounts`}>
      {sortedAccounts.map(account => <li key={account.id} className="nw-account">
        <div className="nw-account-name">
          <strong>{accountName(account)}{account.mask && <span className="budget-muted"> ··{account.mask}</span>}</strong>
          {account.note && <small className="budget-muted">{account.note}</small>}
        </div>
        <div className="nw-account-source">
          <span className={`nw-source nw-source-${account.source.toLowerCase()}`}>{sourceNames[account.source]}</span>
          <small className="budget-muted">{account.date ? <>{account.source === 'MANUAL' ? 'As of ' : 'Synced '}
            <time dateTime={account.date}>{dateLabel(account.date)}</time></> : 'No valuation yet'}</small>
        </div>
        <div className="nw-account-actions">
          <strong>{account.value === null ? '—' : usd.format(Math.abs(account.value))}</strong>
          <div>
            {account.source === 'MANUAL' && <>
              <button type="button" className="budget-secondary" aria-label={`Update ${account.name}`}
                onClick={() => onUpdate(account.id)}>Update</button>
              <button type="button" className="text-button" aria-label={`Edit account ending for ${account.name}`}
                onClick={() => onEditEnding(account)}>Edit ending</button>
            </>}
            <button type="button" className="text-button" aria-label={`Rename ${accountName(account)}`}
              onClick={() => onRename(account)}>Rename</button>
            <button type="button" className="text-button" disabled={busy} aria-label={`${account.included ? 'Exclude' : 'Include'} ${accountName(account)}`}
              onClick={() => onInclude(account)}>{account.included ? 'Exclude' : 'Include'}</button>
          </div>
        </div>
      </li>)}
    </ul>
  </section>;
}

type Editor = { kind: 'account' } | { kind: 'valuation'; id?: string } | { kind: 'ending' | 'rename'; account: NetWorthAccount };
const editorTitles = { account: 'Add manual account', valuation: 'Add valuation', ending: 'Edit account ending', rename: 'Rename account' };

export default function NetWorthPage({ session, onEnded }: { session: BudgetSession; onEnded: () => void }) {
  const [dashboard, setDashboard] = useState<NetWorthDashboard>();
  const [revision, setRevision] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState('');
  const [editor, setEditor] = useState<Editor>();
  const [showExcluded, setShowExcluded] = useState(false);
  const action = useBudgetAction(onEnded);

  useEffect(() => {
    const controller = new AbortController();
    void getNetWorth(controller.signal).then(data => {
      if (!controller.signal.aborted) {
        setDashboard(data);
        setLoadError(false);
      }
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (error instanceof BudgetHttpError && error.status === 401) onEnded();
      else setLoadError(true);
    });
    return () => controller.abort();
  }, [revision, onEnded]);

  function refresh() { setRevision(value => value + 1); }
  function saved(message: string) {
    setEditor(undefined);
    setNotice(message);
    refresh();
  }
  const portfolio = dashboard?.portfolio;
  const accounts = portfolio?.accounts ?? [];
  const included = accounts.filter(account => account.included);
  const excluded = accounts.filter(account => !account.included);
  const manual = (showExcluded ? accounts : included).filter(account => account.source === 'MANUAL');
  const isLiability = (account: NetWorthAccount) => account.value ? account.value < 0 : account.liability;

  return <div className="nw-page">
    <div className="budget-toolbar nw-toolbar">
      <div><h1>Net Worth</h1><p className="budget-muted">Balances, holdings, and debts over time.</p></div>
      <div className="budget-toolbar-actions">
        <div className="budget-session">
          {session.environment === 'sandbox' && <span className="budget-badge">Sandbox data</span>}
          <a className="budget-tool-link" href="/budgeting">Budgeting <span aria-hidden="true">↗</span></a>
          <button type="button" className="text-button" disabled={action.busy}
            onClick={() => void action.run(async () => { await endBudgetSession(); onEnded(); })}>Sign out</button>
        </div>
        <div className="budget-actions">
          <button className="budget-secondary" type="button" disabled={!dashboard || action.busy}
            onClick={() => setEditor({ kind: 'account' })}>Add account</button>
          <button className="primary-button" type="button" disabled={!manual.length || action.busy}
            onClick={() => setEditor({ kind: 'valuation' })}>Add valuation</button>
        </div>
      </div>
    </div>
    {notice && <p role="status" className="budget-ledger-notice budget-muted">{notice}</p>}
    {!editor && action.error && <p role="alert" className="budget-error">{action.error}</p>}
    {loadError && <section className="budget-card budget-notice">
      <p className="budget-error" role="alert">Could not load the latest balances.</p>
      <button className="budget-secondary" type="button" onClick={refresh}>Try again</button>
    </section>}
    {dashboard && portfolio ? <>
      <div className="nw-overview">
        <section className="nw-total" aria-labelledby="nw-total-heading">
          <h2 id="nw-total-heading">Total net worth</h2>
          <strong className="nw-total-value">{portfolio.history.length ? usd.format(portfolio.netWorth) : '—'}</strong>
          <p>Latest recorded balances · USD</p>
          <dl><div><dt>Assets</dt><dd>{usd.format(portfolio.assets)}</dd></div>
            <div><dt>Liabilities</dt><dd>{usd.format(portfolio.liabilities)}</dd></div></dl>
        </section>
        <NetWorthChart history={portfolio.history} today={dashboard.today} />
      </div>
      <section className="budget-card nw-holdings" aria-labelledby="nw-holdings-heading">
        <div className="nw-panel-heading">
          <h2 id="nw-holdings-heading">Accounts and holdings</h2>
          {excluded.length > 0 && <button type="button" className="budget-secondary" aria-expanded={showExcluded}
            onClick={() => setShowExcluded(value => !value)}>{showExcluded ? 'Hide excluded accounts' : 'Show excluded accounts'}</button>}
        </div>
        <div className="nw-connections">
          <a className="budget-tool-link" href="/budgeting#budget-connections-title">Sync Plaid in Budgeting ↗</a>
          {dashboard.tastytradeConfigured ? <button type="button" className="budget-secondary" disabled={action.busy}
            onClick={() => void action.run(async () => {
              await refreshTastytradeBalances();
              saved('Tastytrade refresh completed.');
            })}>Refresh Tastytrade</button> : <span className="budget-muted">Tastytrade setup required</span>}
          {portfolio.tastytradeSyncedAt && <span className="budget-muted">Tastytrade last synced {syncDate.format(new Date(portfolio.tastytradeSyncedAt))}</span>}
        </div>
        {!portfolio.accounts.length && <p className="budget-muted nw-empty">Add a manual account to enter your first valuation.</p>}
        {excluded.length > 0 && !included.length && !showExcluded && <p className="budget-muted nw-empty">No included accounts.</p>}
        {[{ title: 'Assets', accounts: included.filter(account => !isLiability(account)) },
          { title: 'Liabilities', accounts: included.filter(isLiability) },
          { title: 'Excluded from totals', accounts: showExcluded ? excluded : [] }]
          .filter(group => group.accounts.length > 0).map(group => <AccountGroup key={group.title} {...group} busy={action.busy}
            onUpdate={id => setEditor({ kind: 'valuation', id })} onEditEnding={account => setEditor({ kind: 'ending', account })}
            onRename={account => setEditor({ kind: 'rename', account })}
            onInclude={account => void action.run(async () => {
              await includeNetWorthAccount(account.id, !account.included);
              if (!account.included && excluded.length === 1) setShowExcluded(false);
              saved(`${accountName(account)} ${account.included ? 'excluded from' : 'included in'} your totals.`);
            })} />)}
      </section>
      {editor && <BudgetDialog title={editorTitles[editor.kind]}
        busy={action.busy} error={action.error} onClose={() => setEditor(undefined)}>
        {editor.kind === 'account' && <AddAccount busy={action.busy} onSave={(name, liability, lastFour) => void action.run(async () => {
          await createNetWorthAccount(name, liability, lastFour);
          saved(`${name} added. You can now record a valuation.`);
        })} />}
        {editor.kind === 'ending' && <EditAccountEnding account={editor.account} busy={action.busy} onSave={lastFour => void action.run(async () => {
          await saveNetWorthAccountEnding(editor.account.id, lastFour);
          saved(`${editor.account.name} account ending ${lastFour ? 'saved' : 'cleared'}.`);
        })} />}
        {editor.kind === 'rename' && <RenameAccount account={editor.account} busy={action.busy} onSave={name => void action.run(async () => {
          await renameNetWorthAccount(editor.account.id, name);
          saved(`${name} renamed.`);
        })} />}
        {editor.kind === 'valuation' && <ValuationForm accounts={manual} id={editor.id} today={dashboard.today} busy={action.busy}
          onSave={(account, valuation) => void action.run(async () => {
            await saveNetWorthValuation(account.id, valuation);
            saved(`${account.name} valuation saved for ${dateLabel(valuation.date)}.`);
          })} />}
      </BudgetDialog>}
    </> : !loadError && <section className="budget-card budget-notice"><p role="status">Loading your balances…</p></section>}
  </div>;
}
