import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BudgetHttpError, cancelBankLink, completeBankLink, getBankConnections, resumeBankLink, startBankLink, syncBank,
  type BankConnection, type BankLinkFlow, type BudgetSession,
} from './budget';
import { loadPlaidLink, type PlaidLink } from './plaidLink';

function bankError(error: unknown, fallback: string) {
  if (!(error instanceof BudgetHttpError)) return fallback;
  switch (error.code) {
    case 'ITEM_LOGIN_REQUIRED': return 'The bank needs you to authorize access again. Choose Reconnect.';
    case 'INVALID_API_KEYS':
    case 'UNAUTHORIZED_ENVIRONMENT': return 'Plaid rejected the server credentials for this environment.';
    case 'PLAID_REDIRECT_REQUIRED': return 'A Plaid return URL must be configured before connecting a live bank.';
    case 'PLAID_ORIGIN_MISMATCH': return 'Open Budgeting on the hostname registered for the bank return and try again.';
    case 'PRODUCT_NOT_READY': return 'Plaid is still preparing transactions. Try Sync now again in a few minutes.';
    default:
      if (error.status === 404) return 'This bank authorization has ended. Start again from Budgeting.';
      if (error.status === 409) return 'Check your existing connections or finish the bank authorization already in progress.';
      return fallback;
  }
}

function label(connection: BankConnection, index: number, count: number) {
  if (connection.accounts.length === 0) return count === 1 ? 'Bank connection' : `Bank connection ${index + 1}`;
  return connection.accounts.map(account => account.mask ? `${account.name} ••${account.mask}` : account.name).join(', ');
}

const syncTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export default function BudgetConnections({ environment, redirect, onReturned, onSynced, onEnded }: {
  environment: BudgetSession['environment'];
  redirect: string | null;
  onReturned: () => void;
  onSynced: () => void;
  onEnded: () => void;
}) {
  const [connections, setConnections] = useState<BankConnection[] | null>(null);
  const [listError, setListError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(redirect !== null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const activeLink = useRef<PlaidLink | null>(null);

  const closeLink = useCallback(() => {
    const handler = activeLink.current;
    activeLink.current = null;
    handler?.destroy();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setListError(false);
    void getBankConnections(controller.signal).then(items => {
      if (!controller.signal.aborted) setConnections(items);
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof BudgetHttpError && failure.status === 401) onEnded();
      else setListError(true);
    });
    return () => controller.abort();
  }, [onEnded, refresh]);

  const fail = useCallback((failure: unknown, fallback: string) => {
    if (failure instanceof BudgetHttpError && failure.status === 401) onEnded();
    else setError(bankError(failure, fallback));
  }, [onEnded]);

  const openLink = useCallback(async (flow: BankLinkFlow, receivedRedirectUri?: string, signal?: AbortSignal) => {
    const sdk = await loadPlaidLink();
    if (signal?.aborted) return;
    let closed = false;
    const handler = sdk.create({
      token: flow.linkToken, receivedRedirectUri,
      onSuccess: publicToken => {
        if (closed) return;
        closed = true;
        closeLink();
        void completeBankLink(flow.id, publicToken).then(({ reconnected }) => {
          setNotice(reconnected ? 'Bank reconnected. Choose Sync now to update transactions.'
            : 'Bank connected. Choose Sync now to import transactions.');
        }).catch(failure => fail(failure, 'Could not finish bank authorization. Check your connections before trying again.'))
          .finally(() => {
            setRefresh(value => value + 1);
            setBusy(false);
            if (receivedRedirectUri) onReturned();
          });
      },
      onExit: linkError => {
        if (closed) return;
        closed = true;
        closeLink();
        void cancelBankLink(flow.id).catch(() => {}).finally(() => {
          if (linkError) setError('Plaid could not finish bank authorization. Try again.');
          else setNotice('Bank authorization canceled.');
          setBusy(false);
          if (receivedRedirectUri) onReturned();
        });
      },
    });
    activeLink.current = handler;
    handler.open();
  }, [closeLink, fail, onReturned]);

  useEffect(() => closeLink, [closeLink]);

  useEffect(() => {
    if (redirect === null) return;
    const controller = new AbortController();
    if (!new URL(redirect).searchParams.get('oauth_state_id')) {
      setError('There is no bank authorization to resume. Start again from Budgeting.');
      setBusy(false);
      onReturned();
      return;
    }
    let activeFlow: BankLinkFlow | undefined;
    void resumeBankLink(controller.signal).then(flow => {
      activeFlow = flow;
      return openLink(flow, redirect, controller.signal);
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (activeFlow) void cancelBankLink(activeFlow.id).catch(() => {});
      closeLink();
      fail(failure, 'Could not resume bank authorization. Start again from Budgeting.');
      setBusy(false);
      onReturned();
    });
    return () => controller.abort();
  }, [closeLink, redirect, fail, onReturned, openLink]);

  async function start(itemId?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    let flow: BankLinkFlow | undefined;
    try {
      flow = await startBankLink(itemId);
      await openLink(flow);
    } catch (failure) {
      if (flow) void cancelBankLink(flow.id).catch(() => {});
      closeLink();
      fail(failure, 'Could not open Plaid Link. Try again.');
      setBusy(false);
    }
  }

  async function sync(id: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await syncBank(id);
      setNotice(!result.transactionsReady ? 'Plaid is still preparing transactions. Try again in a few minutes.'
        : result.changes ? `Sync complete. ${result.changes} transaction ${result.changes === 1 ? 'change' : 'changes'} imported.`
        : 'Sync complete. There are no new transaction changes.');
      onSynced();
    } catch (failure) {
      fail(failure, 'Could not sync this bank. Try again.');
    } finally {
      setRefresh(value => value + 1);
      setBusy(false);
    }
  }

  return <section className="budget-card budget-connections" aria-labelledby="budget-connections-title">
    <div className="budget-connection-header">
      <h2 id="budget-connections-title">Bank connections</h2>
      {connections && !listError && (connections.length === 0 || environment === 'sandbox') &&
        <button type="button" className="primary-button" disabled={busy} onClick={() => void start()}>Connect bank</button>}
    </div>
    {listError ? <p className="budget-muted">Could not load connections. <button className="text-button" type="button"
      onClick={() => setRefresh(value => value + 1)}>Try again</button></p>
      : !connections ? <p className="budget-muted">Loading connections…</p>
      : connections.length === 0 ? <p className="budget-muted">No bank connected yet.</p>
      : <ul className="budget-bank-list">
        {connections.map((connection, index) => <li key={connection.id}>
          <div>
            <strong>{label(connection, index, connections.length)}</strong>
            <p className="budget-muted">
              {connection.reconnectRequired ? 'Reconnect required.' : connection.lastSuccessAt && connection.transactionsReady
                ? `Last synced ${syncTime.format(new Date(connection.lastSuccessAt))}` : 'Waiting for the first transaction import.'}
            </p>
          </div>
          <div className="budget-bank-actions">
            <button className="budget-secondary" type="button" disabled={busy || connection.reconnectRequired}
              onClick={() => void sync(connection.id)}>Sync now</button>
            <button className="budget-secondary" type="button" disabled={busy} onClick={() => void start(connection.id)}>Reconnect</button>
          </div>
        </li>)}
      </ul>}
    {busy && <p className="budget-muted" role="status">{redirect ? 'Resuming bank authorization…' : 'Working on your bank connection…'}</p>}
    {notice && <p className="budget-muted" role="status">{notice}</p>}
    {error && <p className="budget-error" role="alert">{error}</p>}
  </section>;
}
