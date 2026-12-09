import { useEffect, useState } from 'react';
import BudgetDialog, { CategorySelect, useBudgetAction } from './BudgetDialog';
import {
  BudgetHttpError, createBudgetCategory, deleteMerchantRule, editBudgetCategory, getBudgetCategories,
  getMerchantRules, previewMerchantRule, saveMerchantRule, type BudgetCategory, type MerchantRule,
} from './budget';

export default function BudgetCategories({ draftRule, onClose, onChanged, onEnded }: {
  draftRule?: MerchantRule;
  onClose: () => void;
  onChanged: () => void;
  onEnded: () => void;
}) {
  const [data, setData] = useState<{ categories: BudgetCategory[]; rules: MerchantRule[] }>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState<string>();
  const [name, setName] = useState('');
  const [rule, setRule] = useState<MerchantRule>(draftRule ?? { merchant: '', categoryId: '' });
  const [preview, setPreview] = useState<number>();
  const [applyHistory, setApplyHistory] = useState(false);
  const [notice, setNotice] = useState('');
  const { busy, error, run } = useBudgetAction(onEnded);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.all([getBudgetCategories(controller.signal), getMerchantRules(controller.signal)]).then(([categories, rules]) => {
      if (!controller.signal.aborted) setData({ categories, rules });
    }).catch(failure => {
      if (controller.signal.aborted) return;
      if (failure instanceof BudgetHttpError && failure.status === 401) onEnded();
      else setLoadFailed(true);
    });
    return () => controller.abort();
  }, [onEnded, revision]);

  function reload() {
    setLoadFailed(false);
    setData(undefined);
    setRevision(value => value + 1);
  }

  function changeRule(next: MerchantRule) {
    setRule(next);
    setPreview(undefined);
    setApplyHistory(false);
    setNotice('');
  }

  function saved(message: string) {
    setNotice(message);
    onChanged();
    reload();
  }

  const canSaveRule = Boolean(rule.merchant.trim() && data?.categories.some(category => !category.archived && category.id === rule.categoryId));

  return <BudgetDialog title="Categories and merchant rules" onClose={onClose} busy={busy} error={error}>
    {notice && <p role="status" className="budget-muted">{notice}</p>}
    {loadFailed ? <div className="budget-actions">
      <p role="alert" className="budget-error">Could not load categories and rules.</p>
      <button type="button" className="budget-secondary" onClick={reload}>Try again</button>
    </div> : !data ? <p role="status" className="budget-muted">Loading categories and rules…</p> : <>
      <section className="budget-edit-section" aria-labelledby="budget-category-heading">
        <h3 id="budget-category-heading">Categories</h3>
        <form onSubmit={event => {
          event.preventDefault();
          if (!name.trim()) return;
          void run(async () => {
            if (editing) await editBudgetCategory(editing, { name: name.trim() });
            else await createBudgetCategory(name.trim());
            setName('');
            setEditing(undefined);
            saved(editing ? 'Category renamed.' : 'Category created.');
          });
        }}>
          <fieldset disabled={busy} className="budget-fields">
            <label>{editing ? 'Rename category' : 'New category'}<input value={name} maxLength={80} required
              onChange={event => setName(event.currentTarget.value)} /></label>
            <div className="budget-actions">
              <button className="budget-secondary" disabled={!name.trim()}>{editing ? 'Save name' : 'Create category'}</button>
              {editing && <button className="budget-secondary" type="button" onClick={() => {
                setEditing(undefined);
                setName('');
              }}>Cancel rename</button>}
            </div>
          </fieldset>
        </form>
        {data.categories.length > 0 && <ul className="budget-settings-list">
          {data.categories.map(category => <li key={category.id}>
            <span>{category.name}{category.archived && <small>Archived</small>}</span>
            <div className="budget-actions">
              <button type="button" className="budget-secondary" disabled={busy} aria-label={`Rename ${category.name}`} onClick={() => {
                setEditing(category.id);
                setName(category.name);
              }}>Rename</button>
              <button type="button" className="budget-secondary" disabled={busy}
                aria-label={`${category.archived ? 'Restore' : 'Archive'} ${category.name}`} onClick={() => void run(async () => {
                  await editBudgetCategory(category.id, { archived: !category.archived });
                  saved(category.archived ? 'Category restored.' : 'Category archived. Existing assignments are preserved.');
                })}>{category.archived ? 'Restore' : 'Archive'}</button>
            </div>
          </li>)}
        </ul>}
      </section>
      <section className="budget-edit-section" aria-labelledby="budget-rule-heading">
        <h3 id="budget-rule-heading">Merchant rules</h3>
        <p className="budget-muted">Rules match the full merchant name, ignoring capitalization. Saving a rule with an existing merchant updates it.</p>
        <form onSubmit={event => {
          event.preventDefault();
          if (!canSaveRule) return;
          void run(async () => {
            const result = await saveMerchantRule({ ...rule, merchant: rule.merchant.trim() }, applyHistory);
            changeRule({ merchant: '', categoryId: '' });
            saved(applyHistory ? `Rule saved. Updated ${result.matchedTransactions} transactions.` : 'Rule saved for new transactions.');
          });
        }}>
          <fieldset disabled={busy} className="budget-fields">
            <label>Merchant name<input value={rule.merchant} maxLength={256} required
              onChange={event => changeRule({ ...rule, merchant: event.currentTarget.value })} /></label>
            <CategorySelect label="Rule category" categories={data.categories} value={rule.categoryId} required
              onChange={categoryId => changeRule({ ...rule, categoryId })} />
            {preview !== undefined && <>
              <p className="budget-muted" role="status">Eligible existing transactions: {preview}. Your manual edits are preserved.</p>
              {preview > 0 && <label className="budget-check"><input type="checkbox" checked={applyHistory}
                onChange={event => setApplyHistory(event.currentTarget.checked)} /> Apply to eligible existing transactions</label>}
            </>}
            <div className="budget-actions">
              <button className="budget-secondary" type="button" disabled={!canSaveRule} onClick={() => void run(async () => {
                setPreview((await previewMerchantRule({ ...rule, merchant: rule.merchant.trim() })).matchedTransactions);
                setApplyHistory(false);
              })}>Preview existing transactions</button>
              <button className="primary-button" disabled={!canSaveRule}>Save rule</button>
            </div>
          </fieldset>
        </form>
        {data.rules.length > 0 && <ul className="budget-settings-list">
          {data.rules.map(current => {
            const category = data.categories.find(item => item.id === current.categoryId);
            return <li key={current.merchant}>
              <span>{current.merchant}<small>{category?.name}{category?.archived ? ' (archived)' : ''}</small></span>
              <div className="budget-actions">
                <button type="button" className="budget-secondary" disabled={busy} aria-label={`Edit rule for ${current.merchant}`}
                  onClick={() => changeRule(current)}>Edit</button>
                <button type="button" className="budget-secondary" disabled={busy} aria-label={`Remove rule for ${current.merchant}`}
                  onClick={() => void run(async () => {
                    await deleteMerchantRule(current.merchant);
                    saved('Rule removed.');
                  })}>Remove</button>
              </div>
            </li>;
          })}
        </ul>}
      </section>
    </>}
  </BudgetDialog>;
}
