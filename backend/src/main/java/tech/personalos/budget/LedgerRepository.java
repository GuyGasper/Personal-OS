package tech.personalos.budget;

import com.fasterxml.jackson.annotation.JsonProperty;
import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.LocalDate;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Repository
class LedgerRepository {
    private static final String ENTRY_SELECT = """
            SELECT l.*, c.name AS category_name, m.id AS matched_manual_id,
                ((m.id IS NOT NULL AND (m.manual_amount <> l.amount OR m.manual_currency IS DISTINCT FROM l.currency OR l.removed))
                OR (l.matched_bank_id IS NOT NULL AND (b.amount <> l.amount OR b.currency IS DISTINCT FROM l.currency OR b.removed))) AS match_needs_review
            FROM budget_ledger l LEFT JOIN budget_categories c ON c.id=l.category_id
            LEFT JOIN budget_ledger_entries m ON m.matched_bank_id=l.id
            LEFT JOIN budget_ledger b ON b.id=l.matched_bank_id
            """;
    private static final String RULE_CANDIDATES = """
            SELECT id FROM budget_ledger WHERE environment=? AND merchant_key=? AND NOT removed AND NOT pending
                AND NOT hidden AND NOT category_explicit AND split_amount IS NULL AND treatment='DEFAULT'
                AND NOT EXISTS (SELECT 1 FROM budget_ledger_entries m WHERE m.matched_bank_id=budget_ledger.id)
            """;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final String environment;

    LedgerRepository(JdbcTemplate jdbc, PlatformTransactionManager manager, BudgetSettings settings) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.environment = settings.plaidEnvironment();
    }

    // Serialize local ledger mutations with Plaid writes across API replicas. No network calls hold this lock.
    static void lockWrites(JdbcTemplate jdbc) {
        jdbc.query("SELECT pg_advisory_xact_lock(1886351983, 3)", result -> {});
    }

    static String merchantKey(String merchant) { return merchant.strip().replaceAll("(?U)\\s+", " ").toLowerCase(Locale.ROOT); }

    List<Category> categories() {
        return jdbc.query("SELECT * FROM budget_categories WHERE environment=? ORDER BY archived, lower(name), id",
                LedgerRepository::category, environment);
    }

    Category saveCategory(UUID id, String name, Boolean archived) {
        return transaction.execute(status -> {
            lockWrites(jdbc);
            if (id != null) requireCategory(id, false);
            if (name != null && Boolean.TRUE.equals(jdbc.queryForObject("""
                    SELECT EXISTS (SELECT 1 FROM budget_categories WHERE environment=? AND lower(name)=lower(?)
                        AND id IS DISTINCT FROM ?)
                    """, Boolean.class, environment, name, id))) throw conflict("A category with that name already exists");
            if (id == null) return jdbc.queryForObject("INSERT INTO budget_categories (environment,name) VALUES (?,?) RETURNING *",
                    LedgerRepository::category, environment, name);
            return jdbc.queryForObject("""
                    UPDATE budget_categories SET name=coalesce(?,name),archived=coalesce(?,archived)
                    WHERE id=? RETURNING *
                    """, LedgerRepository::category, name, archived, id);
        });
    }

    private void requireCategory(UUID id, boolean active) {
        if (id == null) return;
        var found = jdbc.query("SELECT archived FROM budget_categories WHERE environment=? AND id=?",
                (r, row) -> r.getBoolean(1), environment, id);
        if (found.isEmpty() || (active && found.getFirst())) throw invalid("Choose an active category");
    }

    List<Rule> rules() {
        return jdbc.query("SELECT merchant_key,category_id FROM budget_rules WHERE environment=? ORDER BY merchant_key",
                (r, row) -> new Rule(r.getString(1), r.getObject(2, UUID.class)), environment);
    }

    long previewRule(String merchant, UUID categoryId) {
        requireCategory(categoryId, true);
        return jdbc.queryForObject("SELECT count(*) FROM (" + RULE_CANDIDATES + ") candidates", Long.class,
                environment, merchantKey(merchant));
    }

    int saveRule(String merchant, UUID categoryId, boolean applyHistory) {
        return transaction.execute(status -> {
            lockWrites(jdbc);
            requireCategory(categoryId, true);
            String key = merchantKey(merchant);
            jdbc.update("""
                    INSERT INTO budget_rules (environment,merchant_key,category_id) VALUES (?,?,?)
                    ON CONFLICT (environment,merchant_key) DO UPDATE SET category_id=excluded.category_id
                    """, environment, key, categoryId);
            return applyHistory ? jdbc.update("UPDATE budget_ledger_entries SET category_id=? WHERE id IN (" + RULE_CANDIDATES + ")",
                    categoryId, environment, key) : 0;
        });
    }

    void deleteRule(String merchant) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            jdbc.update("DELETE FROM budget_rules WHERE environment=? AND merchant_key=?", environment, merchantKey(merchant));
        });
    }

    List<Entry> entries(LocalDate start, LocalDate end, boolean includeHidden, boolean uncategorized, int limit, int offset) {
        return jdbc.query(ENTRY_SELECT + """
                WHERE l.environment=? AND NOT l.removed AND NOT l.pending AND l.date>=? AND l.date<?
                    AND (? OR NOT l.hidden)
                    AND (NOT ? OR (l.effective_treatment='PERSONAL' AND m.id IS NULL AND (
                        (l.split_amount IS NULL AND l.category_id IS NULL) OR EXISTS (SELECT 1 FROM budget_splits s
                            WHERE s.entry_id=l.id AND NOT s.excluded AND s.category_id IS NULL))))
                ORDER BY l.date DESC,l.id LIMIT ? OFFSET ?
                """, LedgerRepository::entry, environment, start, end, includeHidden, uncategorized, limit, offset);
    }

    private Entry entry(UUID id) {
        return jdbc.query(ENTRY_SELECT + "WHERE l.environment=? AND l.id=?", LedgerRepository::entry, environment, id)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }

    Detail detail(UUID id) {
        return new Detail(entry(id), splits(id));
    }

    private List<Split> splits(UUID id) {
        return jdbc.query("SELECT * FROM budget_splits WHERE entry_id=? ORDER BY position",
                (r, row) -> new Split(r.getBigDecimal("amount"), r.getObject("category_id", UUID.class), r.getBoolean("excluded")), id);
    }

    UUID createManual(Manual expense) {
        return transaction.execute(status -> {
            lockWrites(jdbc);
            requireCategory(expense.categoryId(), true);
            return jdbc.queryForObject("""
                    INSERT INTO budget_ledger_entries (environment,manual_date,manual_name,manual_amount,manual_currency,note,
                        category_id,category_explicit,treatment) VALUES (?,?,?,?,?,?,?,true,'PERSONAL') RETURNING id
                    """, UUID.class, environment, expense.date(), expense.name(), expense.amount(), expense.currency(),
                    expense.note(), expense.categoryId());
        });
    }

    void editManual(UUID id, Manual expense) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            Entry entry = entry(id);
            if (!entry.manual()) throw invalid("Only manual expenses can be edited here");
            if (!Objects.equals(entry.categoryId(), expense.categoryId())) requireCategory(expense.categoryId(), true);
            boolean moneyChanged = entry.amount().compareTo(expense.amount()) != 0 || !entry.currency().equals(expense.currency());
            if (moneyChanged && (entry.split() || entry.matchedBankId() != null))
                throw conflict("Remove the split or unlink the bank transaction before changing the amount or currency");
            jdbc.update("""
                    UPDATE budget_ledger_entries SET manual_date=?,manual_name=?,manual_amount=?,manual_currency=?,note=?,category_id=?
                    WHERE id=?
                    """, expense.date(), expense.name(), expense.amount(), expense.currency(), expense.note(), expense.categoryId(), id);
        });
    }

    void deleteManual(UUID id) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            if (!entry(id).manual()) throw invalid("Only manual expenses can be deleted");
            jdbc.update("DELETE FROM budget_ledger_entries WHERE id=?", id);
        });
    }

    void hidden(UUID id, boolean hidden) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            entry(id);
            jdbc.update("UPDATE budget_ledger_entries SET hidden=? WHERE id=?", hidden, id);
        });
    }

    void classify(UUID id, Treatment treatment, UUID categoryId) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            Entry current = entry(id);
            if (current.matchedManualId() != null) throw conflict("Unlink the matched expense before classifying this transaction");
            if (current.split() && treatment != Treatment.PERSONAL) throw conflict("Remove the split before changing its treatment");
            if (current.manual() && treatment != Treatment.PERSONAL) throw invalid("Manual entries are personal expenses");
            if (!Objects.equals(current.categoryId(), categoryId)) requireCategory(categoryId, true);
            jdbc.update("UPDATE budget_ledger_entries SET treatment=?,category_id=?,category_explicit=? WHERE id=?",
                    treatment.name(), categoryId, treatment == Treatment.PERSONAL, id);
        });
    }

    void split(UUID id, List<Split> parts) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            Entry entry = entry(id);
            if (!parts.isEmpty()) {
                if (entry.removed() || entry.pending() || entry.matchedManualId() != null)
                    throw conflict("This transaction is unavailable for splitting");
                if (!"PERSONAL".equals(entry.treatment())) throw conflict("Classify this transaction as personal before splitting");
                var existing = entry.split() ? splits(id) : List.<Split>of();
                BigDecimal total = BigDecimal.ZERO;
                for (Split part : parts) {
                    if (part.amount().signum() != entry.amount().signum()) throw invalid("Split amounts must have the same sign as the transaction");
                    if (existing.stream().noneMatch(saved -> Objects.equals(saved.categoryId(), part.categoryId())))
                        requireCategory(part.categoryId(), true);
                    total = total.add(part.amount());
                }
                if (total.compareTo(entry.amount()) != 0) throw invalid("Split amounts must add up to the transaction amount");
            }
            jdbc.update("DELETE FROM budget_splits WHERE entry_id=?", id);
            for (int position = 0; position < parts.size(); position++) {
                Split part = parts.get(position);
                jdbc.update("INSERT INTO budget_splits VALUES (?,?,?,?,?)", id, position, part.amount(), part.categoryId(), part.excluded());
            }
            jdbc.update("UPDATE budget_ledger_entries SET split_amount=?,split_currency=? WHERE id=?",
                    parts.isEmpty() ? null : entry.amount(), parts.isEmpty() ? null : entry.currency(), id);
        });
    }

    List<Entry> matchingPayments(UUID id, LocalDate start, LocalDate end) {
        Entry manual = entry(id);
        if (!manual.manual() || manual.hidden()) throw invalid("Choose a visible manual expense");
        return jdbc.query(ENTRY_SELECT + """
                WHERE l.environment=? AND l.date>=? AND l.date<? AND l.amount=? AND l.currency=?
                    AND l.plaid_id IS NOT NULL AND NOT l.pending AND NOT l.removed AND NOT l.hidden
                    AND l.split_amount IS NULL AND l.effective_treatment<>'SETTLEMENT' AND m.id IS NULL
                ORDER BY l.date DESC,l.id
                """, LedgerRepository::entry, environment, start, end, manual.amount(), manual.currency());
    }

    void match(UUID manualId, UUID bankId) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            Entry manual = entry(manualId);
            if (!manual.manual()) throw invalid("Match from a manual expense");
            if (bankId != null) {
                Entry bank = entry(bankId);
                if (bank.manual() || bank.pending() || bank.removed() || bank.hidden() || bank.split()
                        || "SETTLEMENT".equals(bank.treatment()) || bank.amount().compareTo(manual.amount()) != 0
                        || !Objects.equals(bank.currency(), manual.currency()))
                    throw invalid("Choose an active, unsplit bank payment with the same amount and currency");
                if (bank.matchedManualId() != null && !manualId.equals(bank.matchedManualId()))
                    throw conflict("That bank payment is already matched");
                if (manual.hidden()) throw invalid("Restore the manual expense before matching");
            }
            jdbc.update("UPDATE budget_ledger_entries SET matched_bank_id=? WHERE id=?", bankId, manualId);
        });
    }

    List<CategorySpending> spending(LocalDate start, LocalDate end, String currency) {
        return jdbc.query("""
                WITH included AS (
                    SELECT l.id,l.amount,l.category_id,l.split_amount FROM budget_ledger l
                    WHERE l.environment=? AND l.date>=? AND l.date<? AND l.currency=? AND NOT l.hidden
                        AND NOT l.removed AND NOT l.pending AND l.effective_treatment='PERSONAL' AND NOT l.split_needs_review
                        AND NOT EXISTS (SELECT 1 FROM budget_ledger_entries m WHERE m.matched_bank_id=l.id)
                ), amounts AS (
                    SELECT category_id, amount FROM included WHERE split_amount IS NULL
                    UNION ALL
                    SELECT s.category_id,s.amount FROM budget_splits s JOIN included l ON l.id=s.entry_id WHERE NOT s.excluded
                )
                SELECT a.category_id, c.name, sum(a.amount) AS spent FROM amounts a
                LEFT JOIN budget_categories c ON c.id=a.category_id
                GROUP BY a.category_id,c.name ORDER BY c.name NULLS LAST
                """, (r, row) -> new CategorySpending(r.getObject(1, UUID.class), r.getString(2), r.getBigDecimal(3)),
                environment, start, end, currency);
    }

    private static Category category(ResultSet r, int row) throws SQLException {
        return new Category(r.getObject("id", UUID.class), r.getString("name"), r.getBoolean("archived"));
    }

    private static Entry entry(ResultSet r, int row) throws SQLException {
        return new Entry(r.getObject("id", UUID.class), r.getString("plaid_id"), r.getString("account_id"),
                r.getObject("date", LocalDate.class), r.getString("name"), r.getString("merchant_name"),
                r.getBigDecimal("amount"), r.getString("currency"), r.getString("unofficial_currency"), r.getString("note"),
                r.getObject("category_id", UUID.class), r.getString("category_name"), r.getBoolean("category_explicit"),
                r.getBoolean("hidden"), r.getBoolean("pending"), r.getBoolean("removed"), r.getString("effective_treatment"),
                Treatment.valueOf(r.getString("treatment")),
                r.getBigDecimal("split_amount") != null, r.getBoolean("split_needs_review"), r.getObject("matched_bank_id", UUID.class),
                r.getObject("matched_manual_id", UUID.class), r.getBoolean("match_needs_review"));
    }

    private static ResponseStatusException conflict(String message) { return new ResponseStatusException(HttpStatus.CONFLICT, message); }
    static ResponseStatusException invalid(String message) { return new ResponseStatusException(HttpStatus.BAD_REQUEST, message); }

    enum Treatment { DEFAULT, PERSONAL, SETTLEMENT, TRANSFER, INCOME }
    record Category(UUID id, String name, boolean archived) {}
    record Rule(String merchant, UUID categoryId) {}
    record Manual(LocalDate date, String name, BigDecimal amount, String currency, UUID categoryId, String note) {}
    record Split(BigDecimal amount, UUID categoryId, boolean excluded) {
        @JsonProperty("amountDecimal") String amountDecimal() { return amount.stripTrailingZeros().toPlainString(); }
    }
    record CategorySpending(UUID categoryId, String name, BigDecimal spent) {}
    record Detail(Entry entry, List<Split> splits) {}
    record Entry(UUID id, String plaidId, String accountId, LocalDate date, String name, String merchantName, BigDecimal amount,
                 String currency, String unofficialCurrency, String note, UUID categoryId, String categoryName, boolean categoryExplicit,
                 boolean hidden, boolean pending, boolean removed, String treatment, Treatment classification, boolean split, boolean splitNeedsReview,
                 UUID matchedBankId, UUID matchedManualId, boolean matchNeedsReview) {
        @JsonProperty("amountDecimal") String amountDecimal() { return amount.stripTrailingZeros().toPlainString(); }
        boolean manual() { return plaidId == null; }
    }
}
