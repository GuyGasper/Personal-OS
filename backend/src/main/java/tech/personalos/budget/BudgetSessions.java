package tech.personalos.budget;

import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.time.Duration;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.springframework.http.ResponseCookie;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Component;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.web.server.ResponseStatusException;

@Component
class BudgetSessions {
    static final String COOKIE_NAME = "__Host-personal-os-budget";
    private static final Duration LIFETIME = Duration.ofHours(12);

    private final BudgetSettings settings;
    private final JdbcTemplate jdbc;
    private final TransactionTemplate transaction;
    private final SecureRandom random = new SecureRandom();

    BudgetSessions(BudgetSettings settings, JdbcTemplate jdbc, PlatformTransactionManager manager) {
        this.settings = settings;
        this.jdbc = jdbc;
        this.transaction = new TransactionTemplate(manager);
    }

    ResponseCookie start(String previous) {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        String token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        transaction.executeWithoutResult(status -> {
            revoke(previous);
            jdbc.update("DELETE FROM budget_sessions WHERE expires_at <= CURRENT_TIMESTAMP");
            jdbc.update("INSERT INTO budget_sessions VALUES (?, CURRENT_TIMESTAMP + (? * interval '1 second'))",
                    sessionHash(token), LIFETIME.toSeconds());
        });
        return cookie(token, LIFETIME);
    }

    boolean valid(String token) {
        return wellFormed(token) && Boolean.TRUE.equals(jdbc.queryForObject("""
                SELECT EXISTS (SELECT 1 FROM budget_sessions WHERE token_hash=? AND expires_at > CURRENT_TIMESTAMP)
                """, Boolean.class, sessionHash(token)));
    }

    byte[] requireBrowserSession(String token) {
        if (!valid(token)) throw new ResponseStatusException(HttpStatus.UNAUTHORIZED);
        return sessionHash(token);
    }

    ResponseCookie end(String token) {
        revoke(token);
        return cookie("", Duration.ZERO);
    }

    private void revoke(String token) {
        if (wellFormed(token)) jdbc.update("DELETE FROM budget_sessions WHERE token_hash=?", sessionHash(token));
    }

    private static boolean wellFormed(String token) {
        return token != null && token.length() == 43 && token.matches("[A-Za-z0-9_-]+");
    }

    private byte[] sessionHash(String token) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(settings.apiToken().getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            // Changing the owner token or Plaid environment invalidates existing sessions.
            return mac.doFinal(("personal-os-budget-session-v1:" + settings.plaidEnvironment() + ":" + token)
                    .getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException("Budget session verification unavailable", e);
        }
    }

    private static ResponseCookie cookie(String value, Duration age) {
        return ResponseCookie.from(COOKIE_NAME, value).secure(true).httpOnly(true).sameSite("Strict")
                .path("/").maxAge(age).build();
    }
}
