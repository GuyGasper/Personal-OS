import { budgetMoney, type BudgetSummary } from './budget';

const categoryColors = ['#819b79', '#c9a966', '#c7876a', '#80a2ad', '#a695b3', '#c49da6', '#aabd80', '#a88367'];

export const categoryFilterValue = (id: string | null) => id ?? 'uncategorized';

export function SpendingOverview({ summary, month, activeCategory, onCategory }: {
  summary: BudgetSummary;
  month: string;
  activeCategory: string;
  onCategory: (category: string) => void;
}) {
  const categories = [...summary.categories].sort((left, right) => right.spent - left.spent ||
    (left.name ?? 'Uncategorized').localeCompare(right.name ?? 'Uncategorized'));
  const positive = categories.filter(category => category.spent > 0);
  const identifiers = categories.flatMap(category => category.categoryId ? [category.categoryId] : []).sort();
  const colors = new Map(identifiers.map((id, index) => [id, categoryColors[index % categoryColors.length]]));
  const colorOf = (id: string | null) => id ? colors.get(id) : '#a5aa9b';
  const format = (amount: number) => budgetMoney(amount, summary.currency);

  return <div className="budget-overview">
    <section className="budget-card budget-spending" aria-labelledby="budget-spending-title">
      <h2 id="budget-spending-title">Personal spending</h2>
      <p className="budget-total">{format(summary.spent)} <span>{summary.currency}</span></p>
      <p className="budget-spending-month">{month}</p>
      {positive.length > 0 && <div className="budget-spending-bar" aria-hidden="true">
        {positive.map(category => <span key={categoryFilterValue(category.categoryId)}
          style={{ flexGrow: category.spent, background: colorOf(category.categoryId) }} />)}
      </div>}
      {categories.some(category => category.spent < 0) && positive.length > 0 &&
        <p className="budget-spending-note">The bar shows categories with positive net spending.</p>}
      {summary.excluded !== undefined && summary.excluded !== 0 && <p className="budget-spending-note">
        {format(summary.excluded)} excluded from spending
      </p>}
    </section>
    <section className="budget-card budget-breakdown" aria-labelledby="budget-category-breakdown">
      <h2 id="budget-category-breakdown">By category</h2>
      {categories.length ? <ul className="budget-category-list">
        {categories.map(category => {
          const id = categoryFilterValue(category.categoryId);
          return <li key={id}>
            <button type="button" aria-pressed={activeCategory === id} disabled={!summary.review} onClick={() => onCategory(id)}>
              <span><i aria-hidden="true" style={{ background: colorOf(category.categoryId) }} />{category.name ?? 'Uncategorized'}</span>
              <strong>{format(category.spent)}</strong>
            </button>
          </li>;
        })}
      </ul> : <p className="budget-muted">No categorized spending this month.</p>}
    </section>
  </div>;
}

export function ReviewQueue({ review, onEdit, onReview }: {
  review: NonNullable<BudgetSummary['review']>;
  onEdit: (id: string) => void;
  onReview: () => void;
}) {
  return <section className="budget-card budget-review" aria-labelledby="budget-review-title">
    <div className="budget-section-heading">
      <h2 id="budget-review-title">Needs review</h2>
      <span className="budget-review-count" aria-label={`${review.count} transactions`}>{review.count.toLocaleString()}</span>
    </div>
    {review.count > 0 ? <>
      <ul className="budget-review-list">{review.transactions.map(entry => <li key={entry.id}>
        <button type="button" onClick={() => onEdit(entry.id)}>
          <span>{entry.merchantName ?? entry.name}<small>{entry.splitNeedsReview ? 'Split changed' : entry.matchNeedsReview ? 'Match changed' : 'Uncategorized'}</small></span>
          <strong>{budgetMoney(entry.amount, entry.currency, entry.unofficialCurrency)}</strong>
        </button>
      </li>)}</ul>
      <button type="button" className="budget-secondary" onClick={onReview}>Review transactions</button>
    </> : <p className="budget-muted">You’re caught up for this month.</p>}
  </section>;
}
