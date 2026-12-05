package tech.personalos.budget;

import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.CookieValue;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

@RestController
@RequestMapping("/api/budget/session")
class BudgetSessionController {
    private final BudgetSessions sessions;
    private final BudgetSettings settings;

    BudgetSessionController(BudgetSessions sessions, BudgetSettings settings) {
        this.sessions = sessions;
        this.settings = settings;
    }

    @PostMapping
    ResponseEntity<Session> signIn(@CookieValue(name = BudgetSessions.COOKIE_NAME, required = false) String previous) {
        return ResponseEntity.ok().header(HttpHeaders.SET_COOKIE, sessions.start(previous).toString()).body(status());
    }

    @GetMapping
    Session status() { return new Session(settings.plaidEnvironment()); }

    @DeleteMapping
    ResponseEntity<Void> signOut(@CookieValue(name = BudgetSessions.COOKIE_NAME, required = false) String token) {
        return ResponseEntity.noContent().header(HttpHeaders.SET_COOKIE, sessions.end(token).toString()).build();
    }

    record Session(String environment) {}
}
