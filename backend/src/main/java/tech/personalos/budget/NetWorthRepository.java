package tech.personalos.budget;

import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.NavigableMap;
import java.util.TreeMap;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.server.ResponseStatusException;

@Repository
class NetWorthRepository {
    private static final ZoneId OWNER_ZONE = ZoneId.of("America/Chicago");
    private final JdbcTemplate jdbc;
    private final String environment;

    NetWorthRepository(JdbcTemplate jdbc, BudgetSettings settings) {
        this.jdbc = jdbc;
        environment = settings.plaidEnvironment();
    }

    Portfolio portfolio(LocalDate today) {
        LocalDate historyStart = jdbc.query("SELECT history_start FROM net_worth_preferences WHERE environment=?",
                (r, row) -> r.getObject(1, LocalDate.class), environment).stream().findFirst().orElse(null);
        LocalDate start = today.minusYears(1);
        if (historyStart != null && historyStart.isAfter(start)) start = historyStart;
        var accounts = new ArrayList<Account>();
        NavigableMap<LocalDate, BigDecimal> changes = new TreeMap<>();
        // One read of account metadata and balances keeps totals and history on the same database snapshot.
        var rows = jdbc.query("""
                SELECT a.id, COALESCE(a.display_name, a.name) AS name, a.mask, a.source, a.liability, a.included,
                       b.balance_date, b.signed_value, b.recorded_at, b.note
                FROM net_worth_accounts a
                LEFT JOIN LATERAL (
                    (SELECT balance_date, signed_value, recorded_at, note FROM net_worth_balances
                     WHERE account_id=a.id AND balance_date<? ORDER BY balance_date DESC LIMIT 1)
                    UNION ALL
                    (SELECT balance_date, signed_value, recorded_at, note FROM net_worth_balances
                     WHERE account_id=a.id AND balance_date>=?)
                ) b ON true
                WHERE a.environment=?
                ORDER BY lower(COALESCE(a.display_name, a.name)), a.id, b.balance_date
                """, (r, index) -> {
            var date = r.getObject("balance_date", LocalDate.class);
            String source = r.getString("source");
            Instant recordedAt = date == null ? null : r.getTimestamp("recorded_at").toInstant();
            if (recordedAt != null && !"MANUAL".equals(source)) date = ownerDate(recordedAt);
            return new Account(r.getObject("id", UUID.class), r.getString("name"), r.getString("mask"),
                    source, r.getBoolean("liability"), r.getBoolean("included"), date,
                    r.getBigDecimal("signed_value"), recordedAt,
                    r.getString("note"));
        }, start, start, environment);

        Account previous = null;
        for (Account row : rows) {
            boolean sameAccount = previous != null && row.id().equals(previous.id());
            if (row.included() && row.date() != null) {
                // Older clients used UTC for manual entry defaults, so an entry could be dated a day after it was captured locally.
                LocalDate observed = ownerDate(row.recordedAt());
                LocalDate valuationDay = row.date().isAfter(observed) ? observed : row.date();
                LocalDate day = valuationDay.isBefore(start) ? start : valuationDay;
                BigDecimal prior = sameAccount ? previous.value() : BigDecimal.ZERO;
                changes.merge(day, row.value().subtract(prior), BigDecimal::add);
            }
            if (sameAccount) accounts.set(accounts.size() - 1, row);
            else accounts.add(row);
            previous = row;
        }

        var assets = BigDecimal.ZERO;
        var liabilities = BigDecimal.ZERO;
        for (Account account : accounts) {
            if (!account.included() || account.value() == null) continue;
            if (account.value().signum() < 0) liabilities = liabilities.subtract(account.value());
            else assets = assets.add(account.value());
        }
        var points = new ArrayList<Point>();
        var total = BigDecimal.ZERO;
        for (var change : changes.entrySet()) {
            total = total.add(change.getValue());
            points.add(new Point(change.getKey(), total));
        }
        Instant tastytradeSyncedAt = accounts.stream().filter(a -> "TASTYTRADE".equals(a.source()))
                .map(Account::recordedAt).filter(java.util.Objects::nonNull).max(Instant::compareTo).orElse(null);
        return new Portfolio(assets, liabilities, assets.subtract(liabilities), accounts, points, tastytradeSyncedAt, historyStart);
    }

    static LocalDate ownerDate(Instant time) { return LocalDate.ofInstant(time, OWNER_ZONE); }

    void setHistoryStart(LocalDate date) {
        if (date == null) {
            jdbc.update("DELETE FROM net_worth_preferences WHERE environment=?", environment);
            return;
        }
        jdbc.update("""
                INSERT INTO net_worth_preferences (environment,history_start) VALUES (?,?)
                ON CONFLICT (environment) DO UPDATE SET history_start=excluded.history_start
                """, environment, date);
    }

    UUID createManual(String name, boolean liability, String mask) {
        var ids = jdbc.query("""
                INSERT INTO net_worth_accounts (environment, source, name, liability, mask) VALUES (?, 'MANUAL', ?, ?, ?)
                ON CONFLICT DO NOTHING RETURNING id
                """, (r, index) -> r.getObject("id", UUID.class), environment, name, liability, mask);
        if (ids.isEmpty()) throw new ResponseStatusException(HttpStatus.CONFLICT, "A manual account already has this name.");
        return ids.getFirst();
    }

    void updateManualMask(UUID id, String mask) {
        requireAccount(jdbc.update("UPDATE net_worth_accounts SET mask=? WHERE id=? AND environment=? AND source='MANUAL'",
                mask, id, environment));
    }

    void renameAccount(UUID id, String name) {
        try {
            requireAccount(jdbc.update("""
                    UPDATE net_worth_accounts SET
                        name=CASE WHEN source='MANUAL' THEN ? ELSE name END,
                        display_name=CASE WHEN source='MANUAL' THEN NULL ELSE ? END
                    WHERE id=? AND environment=?
                    """, name, name, id, environment));
        } catch (DuplicateKeyException failure) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "A manual account already has this name.");
        }
    }

    void saveManual(UUID id, LocalDate date, BigDecimal amount, String note) {
        int count = jdbc.update("""
                INSERT INTO net_worth_balances (account_id, balance_date, signed_value, note)
                SELECT id, ?, CASE WHEN liability THEN -CAST(? AS numeric) ELSE CAST(? AS numeric) END, ?
                FROM net_worth_accounts WHERE id=? AND environment=? AND source='MANUAL'
                ON CONFLICT (account_id, balance_date) DO UPDATE
                SET signed_value=excluded.signed_value, note=excluded.note, recorded_at=excluded.recorded_at
                """, date, amount, amount, note, id, environment);
        requireAccount(count);
    }

    void setIncluded(UUID id, boolean included) {
        requireAccount(jdbc.update("UPDATE net_worth_accounts SET included=? WHERE id=? AND environment=?",
                included, id, environment));
    }

    private static void requireAccount(int count) {
        if (count == 0) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Account not found.");
    }

    // Called inside the Plaid import transaction with only the accounts received on that sync.
    void capturePlaid(String itemId, List<BudgetRepository.Account> accounts, Instant observed) {
        LocalDate date = LocalDate.ofInstant(observed, ZoneOffset.UTC);
        for (var account : accounts) {
            if (!"USD".equals(account.currency()) || account.currentBalance() == null) continue;
            jdbc.update("""
                    WITH holding AS (
                        INSERT INTO net_worth_accounts (environment,source,source_key,name,mask,liability)
                        SELECT environment,'PLAID',?,?,?,? FROM plaid_items WHERE id=?
                        ON CONFLICT (environment,source,source_key) DO UPDATE
                        SET name=excluded.name, mask=excluded.mask, liability=excluded.liability RETURNING id,liability
                    )
                    INSERT INTO net_worth_balances (account_id,balance_date,signed_value,recorded_at)
                    SELECT id,?,CASE WHEN liability THEN -CAST(? AS numeric) ELSE CAST(? AS numeric) END,? FROM holding
                    ON CONFLICT (account_id,balance_date) DO UPDATE
                    SET signed_value=excluded.signed_value, recorded_at=excluded.recorded_at
                    """, account.id(), account.name(), account.mask(), "credit".equals(account.type()) || "loan".equals(account.type()),
                    itemId, date, account.currentBalance(), account.currentBalance(), Timestamp.from(observed));
        }
    }

    @Transactional
    void captureTastytrade(List<TastytradeClient.Balance> balances, Instant observed) {
        LocalDate date = LocalDate.ofInstant(observed, ZoneOffset.UTC);
        for (var balance : balances) {
            jdbc.update("""
                    WITH holding AS (
                        INSERT INTO net_worth_accounts (environment,source,source_key,name,mask,liability)
                        VALUES (?,'TASTYTRADE',?,?,?,false)
                        ON CONFLICT (environment,source,source_key) DO UPDATE
                        SET name=excluded.name RETURNING id
                    )
                    INSERT INTO net_worth_balances (account_id,balance_date,signed_value,recorded_at)
                    SELECT id,?,?,? FROM holding
                    ON CONFLICT (account_id,balance_date) DO UPDATE
                    SET signed_value=excluded.signed_value, recorded_at=excluded.recorded_at
                    WHERE net_worth_balances.recorded_at <= excluded.recorded_at
                    """, environment, balance.key(), balance.name(), balance.mask(), date, balance.value(), Timestamp.from(observed));
        }
    }

    record Account(UUID id, String name, String mask, String source, boolean liability, boolean included,
                   LocalDate date, BigDecimal value, Instant recordedAt, String note) {}
    record Point(LocalDate date, BigDecimal value) {}
    record Portfolio(BigDecimal assets, BigDecimal liabilities, BigDecimal netWorth, List<Account> accounts,
                     List<Point> history, Instant tastytradeSyncedAt, LocalDate historyStart) {}
}
