package tech.personalos.budget;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Instant;
import java.time.LocalDate;
import java.util.HexFormat;
import java.util.List;
import java.util.UUID;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

import static tech.personalos.budget.LedgerRepository.invalid;
import static tech.personalos.budget.LedgerRepository.lockWrites;

@Repository
class SettlementRepository {
    private static final String FIND_PAYMENT = """
            FROM budget_ledger l WHERE l.environment=? AND l.amount=? AND l.currency='USD' AND l.date>=?
                AND l.plaid_id IS NOT NULL AND NOT l.pending AND NOT l.removed AND l.split_amount IS NULL
                AND NOT EXISTS (SELECT 1 FROM budget_ledger_entries m WHERE m.matched_bank_id=l.id)
                AND NOT EXISTS (SELECT 1 FROM budget_settlements s WHERE s.bank_entry_id=l.id)
            """;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final String environment;

    SettlementRepository(JdbcTemplate jdbc, PlatformTransactionManager manager, BudgetSettings settings) {
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
        this.environment = settings.plaidEnvironment();
    }

    List<Person> people() {
        return jdbc.query("SELECT * FROM budget_people WHERE environment=? ORDER BY archived,lower(name),id",
                SettlementRepository::person, environment);
    }

    Person savePerson(UUID id, String name, Boolean archived) {
        try {
            return transaction.execute(status -> {
                lockWrites(jdbc);
                if (id == null) return jdbc.queryForObject(
                        "INSERT INTO budget_people (environment,name) VALUES (?,?) RETURNING *",
                        SettlementRepository::person, environment, name);
                person(id);
                return jdbc.queryForObject("""
                        UPDATE budget_people SET name=coalesce(?,name), archived=coalesce(?,archived)
                        WHERE environment=? AND id=? RETURNING *
                        """, SettlementRepository::person, name, archived, environment, id);
            });
        } catch (DuplicateKeyException error) {
            throw conflict("A person with that name already exists.");
        }
    }

    static void requirePerson(JdbcTemplate jdbc, String environment, UUID id, boolean mustBeActive) {
        if (id == null) return;
        if (!Boolean.TRUE.equals(jdbc.queryForObject("""
                SELECT EXISTS (SELECT 1 FROM budget_people WHERE environment=? AND id=? AND (NOT ? OR NOT archived))
                """, Boolean.class, environment, id, mustBeActive))) throw invalid("Choose an active person.");
    }

    static void checkShare(BigDecimal amount, String currency) {
        if (!"USD".equals(currency) || amount.stripTrailingZeros().scale() > 2)
            throw invalid("Partner settlement amounts must be in US dollars and whole cents.");
    }

    Preview preview(UUID id) {
        Person person = person(id);
        var lines = jdbc.query("""
                WITH eligible AS (
                    SELECT l.id AS entry_id,l.date AS entry_date,coalesce(l.merchant_name,l.name) AS name,
                        'SHARED' AS kind,sum(s.amount) AS amount
                    FROM budget_ledger l JOIN budget_splits s ON s.entry_id=l.id
                    WHERE l.environment=? AND s.person_id=? AND l.plaid_id IS NOT NULL AND s.excluded
                        AND l.effective_treatment='PERSONAL' AND l.currency='USD' AND NOT l.split_needs_review
                        AND NOT l.pending AND NOT l.removed
                    GROUP BY l.id,l.date,l.merchant_name,l.name
                    UNION ALL
                    SELECT e.id,e.manual_date,e.manual_name,'MANUAL',e.manual_amount
                    FROM budget_ledger_entries e WHERE e.environment=? AND e.pay_to_id=?
                )
                SELECT * FROM eligible e WHERE NOT EXISTS (
                    SELECT 1 FROM budget_settlement_lines s WHERE s.entry_id=e.entry_id AND s.person_id=? AND NOT s.released
                ) ORDER BY entry_date,entry_id
                """, SettlementRepository::line, environment, id, environment, id, id);
        var shared = total(lines, "SHARED");
        var manual = total(lines, "MANUAL");
        return new Preview(person, lines, shared, manual, shared.subtract(manual), reviewKey(lines));
    }

    Settlement create(UUID personId, String reviewKey) {
        return transaction.execute(status -> {
            lockWrites(jdbc);
            Preview current = preview(personId);
            if (!current.reviewKey().equals(reviewKey)) throw conflict("The open items changed. Refresh your review before saving.");
            if (current.lines().isEmpty()) throw conflict("There are no open items to settle.");
            UUID id = jdbc.queryForObject("""
                    INSERT INTO budget_settlements (environment,person_id,person_name,net_amount)
                    VALUES (?,?,?,?) RETURNING id
                    """, UUID.class, environment, personId, current.person().name(), current.netAmount());
            jdbc.batchUpdate("""
                    INSERT INTO budget_settlement_lines (settlement_id,entry_id,person_id,entry_date,name,kind,amount)
                    VALUES (?,?,?,?,?,?,?)
                    """, current.lines(), 100, (statement, line) -> {
                statement.setObject(1, id);
                statement.setObject(2, line.entryId());
                statement.setObject(3, personId);
                statement.setObject(4, line.date());
                statement.setString(5, line.name());
                statement.setString(6, line.kind());
                statement.setBigDecimal(7, line.amount());
            });
            return settlement(id);
        });
    }

    List<Settlement> history(int offset, int limit) {
        return jdbc.query("""
                SELECT * FROM budget_settlements WHERE environment=? ORDER BY created_at DESC,id LIMIT ? OFFSET ?
                """, SettlementRepository::settlement, environment, limit, offset);
    }

    Detail detail(UUID id) {
        Settlement settlement = settlement(id);
        var lines = jdbc.query("""
                SELECT * FROM budget_settlement_lines WHERE settlement_id=? ORDER BY entry_date,entry_id
                """, SettlementRepository::line, id);
        return new Detail(settlement, lines);
    }

    List<Payment> payments(UUID id) {
        Detail detail = detail(id);
        var settlement = detail.settlement();
        if (settlement.netAmount().signum() == 0 || settlement.bankEntryId() != null || settlement.status().equals("CANCELED"))
            return List.of();
        return jdbc.query("SELECT l.id,l.date,coalesce(l.merchant_name,l.name) AS name,l.amount " + FIND_PAYMENT
                        + " ORDER BY l.date DESC,l.id LIMIT 50",
                (r, row) -> new Payment(r.getObject("id", UUID.class), r.getObject("date", LocalDate.class),
                        r.getString("name"), r.getBigDecimal("amount")),
                environment, settlement.netAmount().negate(), latestDate(detail.lines()));
    }

    Settlement pay(UUID id, UUID bankEntryId) {
        return transaction.execute(status -> {
            lockWrites(jdbc);
            Detail detail = detail(id);
            Settlement settlement = detail.settlement();
            if (settlement.status().equals("CANCELED")) throw conflict("This settlement was canceled.");
            if (bankEntryId != null && !bankEntryId.equals(settlement.bankEntryId())) {
                if (settlement.bankEntryId() != null || settlement.netAmount().signum() == 0)
                    throw conflict("This settlement cannot use that payment.");
                boolean eligible = Boolean.TRUE.equals(jdbc.queryForObject(
                        "SELECT EXISTS (SELECT 1 " + FIND_PAYMENT + " AND l.id=?)", Boolean.class,
                        environment, settlement.netAmount().negate(), latestDate(detail.lines()), bankEntryId));
                if (!eligible) throw conflict("Choose an available bank payment with the exact amount and direction.");
                jdbc.update("""
                        UPDATE budget_ledger_entries SET treatment='SETTLEMENT',category_id=NULL,category_explicit=false WHERE id=?
                        """, bankEntryId);
            }
            jdbc.update("""
                    UPDATE budget_settlements SET status='PAID',paid_at=coalesce(paid_at,now()),
                        bank_entry_id=coalesce(?,bank_entry_id) WHERE id=?
                    """, bankEntryId, id);
            return settlement(id);
        });
    }

    void cancel(UUID id) {
        transaction.executeWithoutResult(status -> {
            lockWrites(jdbc);
            if (settlement(id).status().equals("PAID")) throw conflict("Paid settlements cannot be canceled.");
            jdbc.update("UPDATE budget_settlement_lines SET released=true WHERE settlement_id=?", id);
            jdbc.update("UPDATE budget_settlements SET status='CANCELED' WHERE id=?", id);
        });
    }

    private Person person(UUID id) {
        return jdbc.query("SELECT * FROM budget_people WHERE environment=? AND id=?", SettlementRepository::person, environment, id)
                .stream().findFirst().orElseThrow(SettlementRepository::notFound);
    }

    private Settlement settlement(UUID id) {
        return jdbc.query("SELECT * FROM budget_settlements WHERE environment=? AND id=?", SettlementRepository::settlement, environment, id)
                .stream().findFirst().orElseThrow(SettlementRepository::notFound);
    }

    private static Person person(ResultSet r, int row) throws SQLException {
        return new Person(r.getObject("id", UUID.class), r.getString("name"), r.getBoolean("archived"));
    }

    private static Settlement settlement(ResultSet r, int row) throws SQLException {
        var paid = r.getTimestamp("paid_at");
        return new Settlement(r.getObject("id", UUID.class), r.getObject("person_id", UUID.class), r.getString("person_name"),
                r.getString("status"), r.getBigDecimal("net_amount"), r.getTimestamp("created_at").toInstant(),
                paid == null ? null : paid.toInstant(), r.getObject("bank_entry_id", UUID.class));
    }

    private static Line line(ResultSet r, int row) throws SQLException {
        return new Line(r.getObject("entry_id", UUID.class), r.getObject("entry_date", LocalDate.class),
                r.getString("name"), r.getString("kind"), r.getBigDecimal("amount"));
    }

    private static BigDecimal total(List<Line> lines, String kind) {
        return lines.stream().filter(line -> line.kind().equals(kind)).map(Line::amount).reduce(BigDecimal.ZERO, BigDecimal::add);
    }

    private static LocalDate latestDate(List<Line> lines) { return lines.getLast().date(); }

    private static String reviewKey(List<Line> lines) {
        try {
            var digest = MessageDigest.getInstance("SHA-256");
            for (Line line : lines) {
                var snapshot = line.entryId() + ":" + line.date() + ":" + line.kind() + ":" + line.amount().toPlainString()
                        + ":" + line.name().length() + ":" + line.name();
                digest.update(snapshot.getBytes(StandardCharsets.UTF_8));
            }
            return HexFormat.of().formatHex(digest.digest());
        } catch (NoSuchAlgorithmException error) {
            throw new IllegalStateException(error);
        }
    }

    private static ResponseStatusException notFound() { return new ResponseStatusException(HttpStatus.NOT_FOUND); }
    private static ResponseStatusException conflict(String message) { return new ResponseStatusException(HttpStatus.CONFLICT, message); }

    record Person(UUID id, String name, boolean archived) {}
    record Line(UUID entryId, LocalDate date, String name, String kind, BigDecimal amount) {}
    record Preview(Person person, List<Line> lines, BigDecimal sharedAmount, BigDecimal manualAmount, BigDecimal netAmount, String reviewKey) {}
    record Settlement(UUID id, UUID personId, String personName, String status, BigDecimal netAmount, Instant createdAt,
                      Instant paidAt, UUID bankEntryId) {}
    record Detail(Settlement settlement, List<Line> lines) {}
    record Payment(UUID id, LocalDate date, String name, BigDecimal amount) {}
}
