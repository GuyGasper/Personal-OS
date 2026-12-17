package tech.personalos.budget;

import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDate;
import java.util.List;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Objects;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Repository
class BudgetRepository {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;
    private final NetWorthRepository netWorth;
    BudgetRepository(JdbcTemplate jdbc, PlatformTransactionManager manager, NetWorthRepository netWorth) {
        this.jdbc = jdbc; transactions = new TransactionTemplate(manager);
        this.netWorth = netWorth;
    }
    void saveItem(String id, String environment, String encryptedToken) {
        int changed = jdbc.update("""
                INSERT INTO plaid_items (id, environment, access_token) VALUES (?, ?, ?)
                ON CONFLICT (id) DO UPDATE SET access_token=excluded.access_token
                WHERE plaid_items.environment=excluded.environment
                """, id, environment, encryptedToken);
        if (changed != 1) throw new ResponseStatusException(HttpStatus.CONFLICT, "Plaid environment mismatch");
    }
    Item item(String id, String environment) {
        return jdbc.query("SELECT * FROM plaid_items WHERE id=? AND environment=?", (r, row) ->
                new Item(r.getString("id"), r.getString("access_token"), r.getString("cursor")), id, environment)
                .stream().findFirst().orElseThrow(() -> new ResponseStatusException(HttpStatus.NOT_FOUND));
    }
    List<ItemStatus> items(String environment) {
        var accounts = new HashMap<String, List<ConnectionAccount>>();
        jdbc.query("""
                SELECT a.item_id,a.name,a.mask FROM budget_accounts a JOIN plaid_items i ON a.item_id=i.id
                WHERE i.environment=? ORDER BY a.name,a.id
                """, row -> {
            accounts.computeIfAbsent(row.getString("item_id"), ignored -> new ArrayList<>())
                    .add(new ConnectionAccount(row.getString("name"), row.getString("mask")));
        }, environment);
        return jdbc.query("""
                SELECT id,last_success_at,reconnect_required,cursor IS NOT NULL AS transactions_ready
                FROM plaid_items WHERE environment=? ORDER BY id
                """, (r, row) -> {
            Timestamp time = r.getTimestamp("last_success_at");
            String id = r.getString("id");
            return new ItemStatus(id, time == null ? null : time.toInstant(), r.getBoolean("transactions_ready"),
                    r.getBoolean("reconnect_required"), accounts.getOrDefault(id, List.of()));
        }, environment);
    }
    void markReconnectRequired(Item item) {
        jdbc.update("UPDATE plaid_items SET reconnect_required=true WHERE id=? AND access_token=? AND cursor IS NOT DISTINCT FROM ?",
                item.id(), item.encryptedToken(), item.cursor());
    }

    void clearReconnectRequired(Item item) {
        if (jdbc.update("UPDATE plaid_items SET reconnect_required=false WHERE id=? AND access_token=?",
                item.id(), item.encryptedToken()) != 1) throw new ResponseStatusException(HttpStatus.CONFLICT, "The connection changed; try again");
    }
    void apply(Item original, List<Account> accounts, List<Change> changes, String cursor) {
        transactions.executeWithoutResult(tx -> {
            LedgerRepository.lockWrites(jdbc);
            // Guard against concurrent imports across replicas, including a same-cursor token replacement.
            var current = jdbc.query("SELECT access_token, cursor FROM plaid_items WHERE id=? FOR UPDATE",
                    (r, row) -> new Item(original.id(), r.getString("access_token"), r.getString("cursor")), original.id());
            if (current.isEmpty() || !Objects.equals(current.getFirst(), original))
                throw new ResponseStatusException(HttpStatus.CONFLICT, "Item changed; retry sync");
            for (Account a : accounts) {
                int changed = jdbc.update("""
                        INSERT INTO budget_accounts (id,item_id,name,mask,type,subtype,current_balance,available_balance,currency,unofficial_currency)
                        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET name=excluded.name,
                        mask=excluded.mask,type=excluded.type,subtype=excluded.subtype,current_balance=excluded.current_balance,
                        available_balance=excluded.available_balance,currency=excluded.currency,unofficial_currency=excluded.unofficial_currency
                        WHERE budget_accounts.item_id=excluded.item_id
                        """, a.id(), original.id(), a.name(), a.mask(), a.type(), a.subtype(), a.currentBalance(),
                        a.availableBalance(), a.currency(), a.unofficialCurrency());
                if (changed != 1) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
            }
            // Keep Plaid's page order: a later page can modify/remove an earlier addition.
            for (Change change : changes) {
                if (change.removedId() != null) {
                    jdbc.update("UPDATE budget_transactions SET removed=true WHERE id=? AND item_id=?", change.removedId(), original.id());
                } else {
                    var t = change.transaction();
                    int changed = jdbc.update("""
                            INSERT INTO budget_transactions (id,item_id,account_id,date,name,merchant_name,merchant_key,amount,currency,unofficial_currency,pending,category)
                            VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT (id) DO UPDATE SET account_id=excluded.account_id,
                            date=excluded.date,name=excluded.name,merchant_name=excluded.merchant_name,merchant_key=excluded.merchant_key,amount=excluded.amount,
                            currency=excluded.currency,unofficial_currency=excluded.unofficial_currency,pending=excluded.pending,
                            category=excluded.category,removed=false
                            WHERE budget_transactions.item_id=excluded.item_id
                            """, t.id(), original.id(), t.accountId(), t.date(), t.name(), t.merchantName(),
                            LedgerRepository.merchantKey(t.merchantName() == null ? t.name() : t.merchantName()), t.amount(),
                            t.currency(), t.unofficialCurrency(), t.pending(), t.category());
                    if (changed != 1) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
                    if (!t.pending()) jdbc.update("""
                            INSERT INTO budget_ledger_entries (environment,plaid_id,category_id)
                            SELECT i.environment,?,(SELECT r.category_id FROM budget_rules r JOIN budget_categories c ON c.id=r.category_id
                                WHERE r.environment=i.environment AND r.merchant_key=? AND NOT c.archived)
                            FROM plaid_items i WHERE i.id=? ON CONFLICT (plaid_id) DO NOTHING
                            """, t.id(), LedgerRepository.merchantKey(t.merchantName() == null ? t.name() : t.merchantName()), original.id());
                }
            }
            Instant observed = Instant.now();
            netWorth.capturePlaid(original.id(), accounts, observed);
            jdbc.update("UPDATE plaid_items SET cursor=?, last_success_at=?, reconnect_required=false WHERE id=?",
                    cursor, Timestamp.from(observed), original.id());
        });
    }
    List<Account> accounts(String environment) {
        return jdbc.query("""
                SELECT a.* FROM budget_accounts a JOIN plaid_items i ON a.item_id=i.id
                WHERE i.environment=? ORDER BY a.name, a.id
                """, (r, row) -> new Account(r.getString("id"), r.getString("name"), r.getString("mask"),
                r.getString("type"), r.getString("subtype"), r.getBigDecimal("current_balance"),
                r.getBigDecimal("available_balance"), r.getString("currency"), r.getString("unofficial_currency")), environment);
    }
    List<BankTransaction> transactions(String environment, LocalDate start, LocalDate end, int limit, int offset) {
        return jdbc.query("""
                SELECT t.* FROM budget_transactions t JOIN plaid_items i ON t.item_id=i.id
                WHERE i.environment=? AND NOT t.removed AND t.date>=? AND t.date<? ORDER BY t.date DESC,t.id LIMIT ? OFFSET ?
                """, (r, row) -> new BankTransaction(r.getString("id"), r.getString("account_id"),
                r.getObject("date", LocalDate.class), r.getString("name"), r.getString("merchant_name"),
                r.getBigDecimal("amount"), r.getString("currency"), r.getString("unofficial_currency"),
                r.getBoolean("pending"), r.getString("category")), environment, start, end, limit, offset);
    }
    record Item(String id, String encryptedToken, String cursor) {}
    record ConnectionAccount(String name, String mask) {}
    record ItemStatus(String id, Instant lastSuccessAt, boolean transactionsReady, boolean reconnectRequired,
                      List<ConnectionAccount> accounts) {}
    record Account(String id, String name, String mask, String type, String subtype, BigDecimal currentBalance,
                   BigDecimal availableBalance, String currency, String unofficialCurrency) {}
    record BankTransaction(String id, String accountId, LocalDate date, String name, String merchantName,
                           BigDecimal amount, String currency, String unofficialCurrency, boolean pending, String category) {}
    record Change(BankTransaction transaction, String removedId) {}
}
