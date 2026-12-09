export type BudgetSession = { environment: 'sandbox' | 'production' };
export type Treatment = 'DEFAULT' | 'PERSONAL' | 'SETTLEMENT' | 'TRANSFER' | 'INCOME';
export type BudgetCategory = { id: string; name: string; archived: boolean };
export type MerchantRule = { merchant: string; categoryId: string };

export type LedgerEntry = {
  id: string;
  plaidId: string | null;
  accountId: string | null;
  date: string;
  name: string;
  merchantName: string | null;
  amount: number;
  amountDecimal: string;
  currency: string | null;
  unofficialCurrency: string | null;
  note: string | null;
  categoryId: string | null;
  categoryName: string | null;
  treatment: Exclude<Treatment, 'DEFAULT'>;
  classification: Treatment;
  hidden: boolean;
  split: boolean;
  splitNeedsReview: boolean;
  matchedBankId: string | null;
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
export type SplitChange = { amount: string; categoryId: string | null; excluded: boolean };
type LedgerSplit = Omit<SplitChange, 'amount'> & { amountDecimal: string };
export type LedgerDetail = { entry: LedgerEntry; splits: LedgerSplit[] };
export type Expense = { date: string; name: string; amount: string; currency: string; categoryId: string | null; note: string };

export class BudgetHttpError extends Error {
  constructor(readonly status: number, readonly code?: string, readonly problem?: string) { super(`Budgeting request failed (${status})`); }
}

async function budgetFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const response = await fetch(`/api/budget${path}`, { ...options, credentials: 'same-origin', cache: 'no-store' });
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => null);
    const fields = body && typeof body === 'object' ? body : {};
    const code = 'code' in fields && typeof fields.code === 'string' ? fields.code : undefined;
    const problem = 'message' in fields && typeof fields.message === 'string' ? fields.message : undefined;
    throw new BudgetHttpError(response.status, code, problem);
  }
  return response.status === 204 ? undefined as T : await response.json() as T;
}

const mutationHeaders = { 'X-Budget-Request': '1' };
export const getBudgetSession = (signal: AbortSignal) => budgetFetch<BudgetSession>('/session', { signal });
export const startBudgetSession = (token: string) => budgetFetch<BudgetSession>('/session', {
  method: 'POST', headers: { ...mutationHeaders, Authorization: `Bearer ${token}` },
});
export const endBudgetSession = () => budgetFetch<void>('/session', { method: 'DELETE', headers: mutationHeaders });

function budgetWrite<T>(method: 'POST' | 'PUT' | 'PATCH' | 'DELETE', path: string, body?: object) {
  return budgetFetch<T>(path, {
    method, headers: body ? { ...mutationHeaders, 'Content-Type': 'application/json' } : mutationHeaders,
    body: body && JSON.stringify(body),
  });
}

const budgetPost = <T,>(path: string, body?: object) => budgetWrite<T>('POST', path, body);

export const getBudgetCategories = (signal: AbortSignal) => budgetFetch<BudgetCategory[]>('/categories', { signal });
export const createBudgetCategory = (name: string) => budgetPost<BudgetCategory>('/categories', { name });
export const editBudgetCategory = (id: string, changes: { name?: string; archived?: boolean }) =>
  budgetWrite<BudgetCategory>('PATCH', `/categories/${id}`, changes);
export const getMerchantRules = (signal: AbortSignal) => budgetFetch<MerchantRule[]>('/rules', { signal });
export const previewMerchantRule = (rule: MerchantRule) => budgetPost<{ matchedTransactions: number }>('/rules/preview', rule);
export const saveMerchantRule = (rule: MerchantRule, applyHistory: boolean) =>
  budgetWrite<{ matchedTransactions: number }>('PUT', '/rules', { ...rule, applyHistory });
export const deleteMerchantRule = (merchant: string) =>
  budgetWrite<void>('DELETE', `/rules?${new URLSearchParams({ merchant })}`);

export const getLedgerDetail = (id: string, signal: AbortSignal) => budgetFetch<LedgerDetail>(`/transactions/${id}`, { signal });
export const createManualExpense = (expense: Expense) => budgetPost<LedgerDetail>('/transactions/manual', expense);
export const editManualExpense = (id: string, expense: Expense) => budgetWrite<void>('PUT', `/transactions/manual/${id}`, expense);
export const deleteManualExpense = (id: string) => budgetWrite<void>('DELETE', `/transactions/manual/${id}`);
export const classifyPayment = (id: string, treatment: Treatment, categoryId: string | null) =>
  budgetWrite<void>('PUT', `/transactions/${id}/classification`, { treatment, categoryId });
export const setPaymentHidden = (id: string, hidden: boolean) => budgetWrite<void>('PUT', `/transactions/${id}/visibility`, { hidden });
export const savePaymentSplit = (id: string, parts: SplitChange[]) => budgetWrite<void>('PUT', `/transactions/${id}/split`, { parts });
export const getMatchingPayments = (id: string, month: string, signal: AbortSignal) =>
  budgetFetch<LedgerEntry[]>(`/transactions/manual/${id}/matching-payments?${new URLSearchParams({ month })}`, { signal });
export const matchPayment = (id: string, bankEntryId: string) =>
  budgetWrite<void>('PUT', `/transactions/manual/${id}/match`, { bankEntryId });
export const unlinkPayment = (id: string) => budgetWrite<void>('DELETE', `/transactions/manual/${id}/match`);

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

export function loadBudget(month: string, offset: number, limit: number, includeHidden: boolean, uncategorized: boolean, signal: AbortSignal) {
  const monthQuery = new URLSearchParams({ month });
  const transactionQuery = new URLSearchParams({ month, offset: String(offset), limit: String(limit + 1),
    includeHidden: String(includeHidden), uncategorized: String(uncategorized) });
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
