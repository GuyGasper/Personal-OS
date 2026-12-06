package tech.personalos.budget;

import java.net.URI;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Service
class BudgetLinkFlows {
    private static final Duration MAX_FLOW_AGE = Duration.ofMinutes(30);
    private final BudgetSettings settings;
    private final BudgetSessions sessions;
    private final BudgetTokenCipher cipher;
    private final PlaidService plaid;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transactions;

    BudgetLinkFlows(BudgetSettings settings, BudgetSessions sessions, BudgetTokenCipher cipher, PlaidService plaid,
                    JdbcTemplate jdbc, PlatformTransactionManager manager) {
        this.settings = settings;
        this.sessions = sessions;
        this.cipher = cipher;
        this.plaid = plaid;
        this.jdbc = jdbc;
        this.transactions = new TransactionTemplate(manager);
    }

    LinkFlow start(String cookie, String itemId, String origin) {
        byte[] session = sessions.requireBrowserSession(cookie);
        checkRedirect(origin);
        checkNewConnection(itemId);
        var existing = current(session);
        if (existing.isPresent()) return existingFlow(existing.get(), itemId);

        // Do not hold a database transaction while Plaid issues a Link token.
        var token = plaid.linkToken(itemId);
        Instant requestedExpiry;
        try { requestedExpiry = Instant.parse(token.expiration()); }
        catch (java.time.format.DateTimeParseException e) { throw new PlaidFailure("PLAID_INVALID_RESPONSE"); }
        Instant cutoff = Instant.now().plus(MAX_FLOW_AGE);
        Instant expiresAt = (requestedExpiry.isBefore(cutoff) ? requestedExpiry : cutoff).truncatedTo(ChronoUnit.MICROS);
        if (!expiresAt.isAfter(Instant.now())) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
        UUID id = UUID.randomUUID();
        return transactions.execute(status -> {
            // Keep two browser tabs or sessions from starting separate connections concurrently.
            LedgerRepository.lockWrites(jdbc);
            checkNewConnection(itemId);
            jdbc.update("""
                    DELETE FROM budget_plaid_link_flows f WHERE f.environment=? AND
                    (f.expires_at <= CURRENT_TIMESTAMP OR (NOT f.claimed AND NOT EXISTS
                        (SELECT 1 FROM budget_sessions s WHERE s.token_hash=f.session_hash AND s.expires_at > CURRENT_TIMESTAMP)))
                    """, settings.plaidEnvironment());
            var concurrent = current(session);
            if (concurrent.isPresent()) return existingFlow(concurrent.get(), itemId);
            int inserted = jdbc.update("""
                    INSERT INTO budget_plaid_link_flows (environment,id,session_hash,link_token,item_id,expires_at)
                    VALUES (?,?,?,?,?,?) ON CONFLICT (environment) DO NOTHING
                    """, settings.plaidEnvironment(), id, session, cipher.encrypt(context(id), token.linkToken()), itemId, Timestamp.from(expiresAt));
            if (inserted != 1) throw conflict("Another bank authorization is in progress. Finish it before starting a new one.");
            return new LinkFlow(id, token.linkToken(), expiresAt);
        });
    }

    LinkFlow resume(String cookie) {
        return current(sessions.requireBrowserSession(cookie)).map(this::reveal).orElseThrow(BudgetLinkFlows::missingFlow);
    }

    void cancel(String cookie, UUID id) {
        jdbc.update("DELETE FROM budget_plaid_link_flows WHERE environment=? AND id=? AND session_hash=? AND NOT claimed",
                settings.plaidEnvironment(), id, sessions.requireBrowserSession(cookie));
    }

    Completed complete(String cookie, UUID id, String publicToken) {
        byte[] session = sessions.requireBrowserSession(cookie);
        Flow row = current(session).filter(flow -> flow.id().equals(id)).orElseThrow(BudgetLinkFlows::missingFlow);
        if (row.itemId() == null && (publicToken == null || publicToken.isBlank() || publicToken.length() > 1024))
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Missing or invalid Plaid public token");
        checkNewConnection(row.itemId());
        int claimed = jdbc.update("""
                UPDATE budget_plaid_link_flows SET claimed=true,
                    expires_at=greatest(expires_at, CURRENT_TIMESTAMP + interval '2 minutes')
                WHERE environment=? AND id=? AND session_hash=? AND NOT claimed AND expires_at > CURRENT_TIMESTAMP
                """, settings.plaidEnvironment(), id, session);
        if (claimed != 1) throw missingFlow();
        try {
            if (row.itemId() != null) {
                plaid.confirmReconnect(row.itemId());
                return new Completed(row.itemId(), true);
            }
            return new Completed(plaid.exchange(publicToken).id(), false);
        } finally {
            jdbc.update("DELETE FROM budget_plaid_link_flows WHERE id=?", id);
        }
    }

    private Optional<Flow> current(byte[] session) {
        return jdbc.query("""
                SELECT id,item_id,link_token,expires_at FROM budget_plaid_link_flows
                WHERE environment=? AND session_hash=? AND NOT claimed AND expires_at > CURRENT_TIMESTAMP
                """, BudgetLinkFlows::flow, settings.plaidEnvironment(), session).stream().findFirst();
    }

    private void checkNewConnection(String itemId) {
        if (itemId == null && "production".equals(settings.plaidEnvironment()) && Boolean.TRUE.equals(jdbc.queryForObject(
                "SELECT EXISTS (SELECT 1 FROM plaid_items WHERE environment='production')", Boolean.class))) {
            throw conflict("A live bank is already connected. Use Reconnect for that connection.");
        }
    }

    private void checkRedirect(String origin) {
        if (settings.redirectUri().isBlank()) {
            if ("production".equals(settings.plaidEnvironment())) throw new PlaidFailure("PLAID_REDIRECT_REQUIRED");
            return;
        }
        URI redirect;
        try { redirect = URI.create(settings.redirectUri()); }
        catch (IllegalArgumentException error) { throw new PlaidFailure("PLAID_REDIRECT_REQUIRED"); }
        boolean https = "https".equals(redirect.getScheme());
        boolean sandboxLoopback = "sandbox".equals(settings.plaidEnvironment()) && "http".equals(redirect.getScheme())
                && ("localhost".equals(redirect.getHost()) || "127.0.0.1".equals(redirect.getHost()));
        if ((!https && !sandboxLoopback) || redirect.getHost() == null || redirect.getUserInfo() != null
                || !"/budgeting/plaid/callback".equals(redirect.getPath()) || redirect.getQuery() != null || redirect.getFragment() != null) {
            throw new PlaidFailure("PLAID_REDIRECT_REQUIRED");
        }
        if (origin != null && !origin.equals(redirect.getScheme() + "://" + redirect.getAuthority())) {
            throw new PlaidFailure("PLAID_ORIGIN_MISMATCH");
        }
    }

    private LinkFlow existingFlow(Flow existing, String itemId) {
        if (!Objects.equals(existing.itemId(), itemId)) throw conflict("Finish the active bank authorization before starting another one.");
        return reveal(existing);
    }

    private LinkFlow reveal(Flow flow) {
        return new LinkFlow(flow.id(), cipher.decrypt(context(flow.id()), flow.encryptedToken()), flow.expiresAt());
    }

    private static Flow flow(ResultSet row, int number) throws SQLException {
        return new Flow(row.getObject("id", UUID.class), row.getString("item_id"), row.getString("link_token"),
                row.getTimestamp("expires_at").toInstant());
    }

    private static String context(UUID id) { return "link-flow:" + id; }
    private static ResponseStatusException conflict(String message) { return new ResponseStatusException(HttpStatus.CONFLICT, message); }
    private static ResponseStatusException missingFlow() { return new ResponseStatusException(HttpStatus.NOT_FOUND, "That bank authorization has ended"); }

    record LinkFlow(UUID id, String linkToken, Instant expiration) {}
    record Completed(String itemId, boolean reconnected) {}
    private record Flow(UUID id, String itemId, String encryptedToken, Instant expiresAt) {}
}
