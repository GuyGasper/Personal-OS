export type BudgetSession = { environment: 'sandbox' | 'production' };

export type LedgerEntry = {
  id: string;
  plaidId: string | null;
  accountId: string | null;
  date: string;
  name: string;
  merchantName: string | null;
  amount: number;
  currency: string | null;
  unofficialCurrency: string | null;
  categoryName: string | null;
  treatment: 'PERSONAL' | 'SETTLEMENT' | 'TRANSFER' | 'INCOME';
  split: boolean;
  splitNeedsReview: boolean;
  matchedManualId: string | null;
  matchNeedsReview: boolean;
};

type CategorySpending = { categoryId: string | null; name: string | null; spent: number };
export type BudgetSummary = { month: string; currency: string; spent: number; categories: CategorySpending[] };
export type BankConnection = {
  id: string;
  lastSuccessAt: string | null;
  transactionsReady: boolean;
  reconnectRequired: boolean;
  accounts: { name: string; mask: string | null }[];
};
export type BankLinkFlow = { id: string; linkToken: string; expiration: string };
type Account = { id: string; name: string; mask: string | null };
type Transactions = { transactions: LedgerEntry[] };

export class BudgetHttpError extends Error {
  constructor(readonly status: number, readonly code?: string) { super(`Budgeting request failed (${status})`); }
}

async function budgetFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/budget${path}`, { ...options, credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) {
    const problem: unknown = await response.json().catch(() => null);
    const code = problem && typeof problem === 'object' && 'code' in problem && typeof problem.code === 'string' ? problem.code : undefined;
    throw new BudgetHttpError(response.status, code);
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

const mutationHeaders = { 'X-Budget-Request': '1' };
export const getBudgetSession = (signal: AbortSignal) => budgetFetch<BudgetSession>('/session', { signal });
export const startBudgetSession = (token: string) => budgetFetch<BudgetSession>('/session', {
  method: 'POST', headers: { ...mutationHeaders, Authorization: `Bearer ${token}` },
});
export const endBudgetSession = () => budgetFetch<void>('/session', { method: 'DELETE', headers: mutationHeaders });

function budgetPost<T>(path: string, body?: object) {
  return budgetFetch<T>(path, {
    method: 'POST', headers: { ...mutationHeaders, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

export const getBankConnections = (signal: AbortSignal) => budgetFetch<BankConnection[]>('/plaid/items', { signal });
export const startBankLink = (itemId?: string) => budgetPost<BankLinkFlow>('/plaid/link-flow', { itemId });
export const resumeBankLink = (signal: AbortSignal) => budgetFetch<BankLinkFlow>('/plaid/link-flow', { signal });
export const completeBankLink = (id: string, publicToken: string | null) =>
  budgetPost<{ itemId: string; reconnected: boolean }>(`/plaid/link-flow/${encodeURIComponent(id)}/complete`, { publicToken });
export const cancelBankLink = (id: string) => budgetFetch<void>(`/plaid/link-flow/${encodeURIComponent(id)}`, {
  method: 'DELETE', headers: mutationHeaders,
});
export const syncBank = (id: string) =>
  budgetPost<{ changes: number; transactionsReady: boolean }>(`/plaid/items/${encodeURIComponent(id)}/sync`);

export function loadBudget(month: string, offset: number, limit: number, signal: AbortSignal) {
  const monthQuery = new URLSearchParams({ month });
  const transactionQuery = new URLSearchParams({ month, offset: String(offset), limit: String(limit + 1) });
  return Promise.all([
    budgetFetch<BudgetSummary>(`/summary?${monthQuery}`, { signal }),
    budgetFetch<Transactions>(`/transactions?${transactionQuery}`, { signal }),
    budgetFetch<Account[]>('/accounts', { signal }),
  ]).then(([summary, { transactions }, accounts]) => ({
    summary,
    transactions: transactions.slice(0, limit),
    hasMore: transactions.length > limit,
    accounts: new Map(accounts.map(account => [account.id, account.mask ? `${account.name} ••${account.mask}` : account.name])),
  }));
}

export type BudgetView = Awaited<ReturnType<typeof loadBudget>>;
