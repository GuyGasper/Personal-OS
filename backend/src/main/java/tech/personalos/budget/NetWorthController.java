package tech.personalos.budget;

import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static tech.personalos.budget.LedgerRepository.invalid;

@RestController
@RequestMapping("/api/budget/net-worth")
class NetWorthController {
    private final NetWorthRepository repository;
    private final TastytradeClient tastytrade;

    NetWorthController(NetWorthRepository repository, TastytradeClient tastytrade) {
        this.repository = repository;
        this.tastytrade = tastytrade;
    }

    @GetMapping
    Dashboard dashboard() {
        LocalDate today = NetWorthRepository.ownerDate(Instant.now());
        return new Dashboard(today, tastytrade.configured(), repository.portfolio(today));
    }

    @PutMapping("/history/start")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void setHistoryStart(@RequestBody HistoryStart body) {
        if (body.date() != null && (body.date().getYear() < 1900 || body.date().isAfter(NetWorthRepository.ownerDate(Instant.now()))))
            throw invalid("Choose a history start date on or before today.");
        repository.setHistoryStart(body.date());
    }

    @PostMapping("/accounts")
    @ResponseStatus(HttpStatus.CREATED)
    Created createAccount(@RequestBody ManualAccount body) {
        String name = accountName(body.name());
        if (body.liability() == null) throw invalid("Provide an account type.");
        return new Created(repository.createManual(name, body.liability(), accountEnding(body.lastFour())));
    }

    @PutMapping("/accounts/{id}/name")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void renameAccount(@PathVariable UUID id, @RequestBody AccountName body) {
        repository.renameAccount(id, accountName(body.name()));
    }

    private static String accountName(String value) {
        String name = value == null ? "" : value.strip();
        if (name.isEmpty() || name.length() > 120 || name.indexOf('\0') >= 0) throw invalid("Provide an account name.");
        return name;
    }

    @PutMapping("/accounts/{id}/account-ending")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void updateAccountEnding(@PathVariable UUID id, @RequestBody AccountEnding body) {
        repository.updateManualMask(id, accountEnding(body.lastFour()));
    }

    private static String accountEnding(String value) {
        if (value == null || value.isBlank()) return null;
        if (!value.matches("[0-9]{4}")) throw invalid("Enter exactly four digits or leave the account ending blank.");
        return value;
    }

    @PutMapping("/accounts/{id}/valuation")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void valuation(@PathVariable UUID id, @RequestBody Valuation body) {
        if (body.date() == null || body.date().getYear() < 1900 || body.date().isAfter(NetWorthRepository.ownerDate(Instant.now())))
            throw invalid("Choose a valuation date on or before today.");
        if (body.amount() == null || !body.amount().matches("[0-9]{1,15}(\\.[0-9]{1,2})?"))
            throw invalid("Enter a valid USD amount with up to two decimal places.");
        String note = body.note() == null ? "" : body.note().strip();
        if (note.length() > 500 || note.indexOf('\0') >= 0) throw invalid("Keep notes to 500 characters.");
        repository.saveManual(id, body.date(), new BigDecimal(body.amount()), note.isEmpty() ? null : note);
    }

    @PutMapping("/accounts/{id}/inclusion")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void include(@PathVariable UUID id, @RequestBody Inclusion body) {
        if (body.included() == null) throw invalid("Choose whether to include this account.");
        repository.setIncluded(id, body.included());
    }

    @PostMapping("/tastytrade/refresh")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void refreshTastytrade() {
        Instant observed = Instant.now();
        repository.captureTastytrade(tastytrade.balances(), observed);
    }

    @ExceptionHandler(ResponseStatusException.class)
    ResponseEntity<Problem> requestError(ResponseStatusException failure) {
        return ResponseEntity.status(failure.getStatusCode()).body(new Problem(failure.getReason()));
    }

    record Dashboard(LocalDate today, boolean tastytradeConfigured, NetWorthRepository.Portfolio portfolio) {}
    record HistoryStart(LocalDate date) {}
    record ManualAccount(String name, Boolean liability, String lastFour) {}
    record AccountName(String name) {}
    record AccountEnding(String lastFour) {}
    record Created(UUID id) {}
    record Valuation(LocalDate date, String amount, String note) {}
    record Inclusion(Boolean included) {}
    record Problem(String message) {}
}
