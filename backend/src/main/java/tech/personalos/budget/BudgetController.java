package tech.personalos.budget;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.time.YearMonth;
import java.util.Currency;
import java.util.List;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.transaction.annotation.Isolation;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import static tech.personalos.budget.LedgerRepository.invalid;

@RestController
@RequestMapping("/api/budget")
class BudgetController {
    private final BudgetSettings settings;
    private final PlaidService plaid;
    private final BudgetRepository repository;
    private final LedgerRepository ledger;
    private final BudgetLinkFlows linkFlows;
    private final SettlementRepository settlements;

    BudgetController(BudgetSettings settings, PlaidService plaid, BudgetRepository repository, LedgerRepository ledger,
                     BudgetLinkFlows linkFlows, SettlementRepository settlements) {
        this.settings = settings;
        this.plaid = plaid;
        this.repository = repository;
        this.ledger = ledger;
        this.linkFlows = linkFlows;
        this.settlements = settlements;
    }
    @PostMapping("/plaid/link-token")
    PlaidService.LinkToken linkToken() {
        requireSandbox();
        return plaid.linkToken();
    }

    @PostMapping("/plaid/exchange")
    BudgetRepository.ItemStatus exchange(@RequestBody Exchange body) {
        requireSandbox();
        if (body.publicToken()==null || body.publicToken().isBlank() || body.publicToken().length()>1024) badRequest();
        return plaid.exchange(body.publicToken());
    }

    @PostMapping("/plaid/link-flow")
    BudgetLinkFlows.LinkFlow startLink(@CookieValue(name = BudgetSessions.COOKIE_NAME, required = false) String cookie,
                                      @RequestHeader(name = "Origin", required = false) String origin, @RequestBody StartLink body) {
        return linkFlows.start(cookie, body.itemId(), origin);
    }

    @GetMapping("/plaid/link-flow")
    BudgetLinkFlows.LinkFlow resumeLink(@CookieValue(name = BudgetSessions.COOKIE_NAME, required = false) String cookie) {
        return linkFlows.resume(cookie);
    }

    @PostMapping("/plaid/link-flow/{id}/complete")
    BudgetLinkFlows.Completed completeLink(@CookieValue(name = BudgetSessions.COOKIE_NAME, required = false) String cookie,
                                           @PathVariable UUID id, @RequestBody Exchange body) {
        return linkFlows.complete(cookie, id, body.publicToken());
    }

    @DeleteMapping("/plaid/link-flow/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void cancelLink(@CookieValue(name = BudgetSessions.COOKIE_NAME, required = false) String cookie, @PathVariable UUID id) {
        linkFlows.cancel(cookie, id);
    }

    private void requireSandbox() {
        if (!"sandbox".equals(settings.plaidEnvironment())) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    }
    @GetMapping("/plaid/items")
    List<BudgetRepository.ItemStatus> items() { return repository.items(settings.plaidEnvironment()); }

    @PostMapping("/plaid/items/{id}/sync")
    PlaidService.SyncResult sync(@PathVariable String id) { return plaid.sync(id); }

    @GetMapping("/accounts")
    List<BudgetRepository.Account> accounts() { return repository.accounts(settings.plaidEnvironment()); }

    @GetMapping("/bank-transactions")
    BankTransactions bankTransactions(@RequestParam String month, @RequestParam(defaultValue="50") int limit,
                                      @RequestParam(defaultValue="0") int offset) {
        var start = month(month);
        pagination(limit, offset);
        return new BankTransactions(repository.transactions(settings.plaidEnvironment(), start, start.plusMonths(1), limit, offset), limit, offset);
    }

    @GetMapping("/transactions")
    Transactions transactions(@RequestParam String month, @RequestParam(defaultValue="50") int limit,
                              @RequestParam(defaultValue="0") int offset, @RequestParam(defaultValue="false") boolean includeHidden,
                              @RequestParam(defaultValue="false") boolean uncategorized,
                              @RequestParam(defaultValue="ALL") LedgerRepository.FilterMode filter,
                              @RequestParam(defaultValue="") String category, @RequestParam(defaultValue="USD") String currency,
                              @RequestParam(defaultValue="") String q) {
        LocalDate start = month(month);
        pagination(limit, offset);
        currency(currency);
        if (q.length() > 256 || q.contains("\0")) throw invalid("Invalid transaction search");
        UUID categoryId = null;
        boolean categoryUnassigned = "uncategorized".equals(category);
        if (!category.isEmpty() && !categoryUnassigned) {
            try { categoryId = UUID.fromString(category); }
            catch (IllegalArgumentException failure) { throw invalid("Invalid transaction category"); }
        }
        var filters = new LedgerRepository.Filters(filter, includeHidden, uncategorized, categoryId, categoryUnassigned, currency, q.strip());
        return new Transactions(ledger.entries(start, start.plusMonths(1), filters, limit, offset), limit, offset);
    }

    @GetMapping("/transactions/{id}")
    LedgerRepository.Detail transaction(@PathVariable UUID id) { return ledger.detail(id); }

    @PostMapping("/transactions/manual")
    @ResponseStatus(HttpStatus.CREATED)
    LedgerRepository.Detail manual(@RequestBody LedgerRepository.Manual body) {
        return ledger.detail(ledger.createManual(manualExpense(body)));
    }

    @PutMapping("/transactions/manual/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void manual(@PathVariable UUID id, @RequestBody LedgerRepository.Manual body) {
        ledger.editManual(id, manualExpense(body));
    }

    @DeleteMapping("/transactions/manual/{id}")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void deleteManual(@PathVariable UUID id) { ledger.deleteManual(id); }

    @PutMapping("/transactions/{id}/classification")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void classify(@PathVariable UUID id, @RequestBody Classification body) {
        if (body.treatment() == null || (body.treatment() != LedgerRepository.Treatment.PERSONAL && body.categoryId() != null))
            throw invalid("Only personal spending can have a category");
        ledger.classify(id, body.treatment(), body.categoryId());
    }

    @PutMapping("/transactions/{id}/visibility")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void hide(@PathVariable UUID id, @RequestBody Visibility body) {
        if (body.hidden() == null) throw invalid("Specify whether to hide or restore the transaction");
        ledger.hidden(id, body.hidden());
    }

    @PutMapping("/transactions/{id}/split")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void split(@PathVariable UUID id, @RequestBody Parts body) {
        if (body.parts() == null || body.parts().size() == 1 || body.parts().size() > 25)
            throw invalid("Provide two to 25 split parts, or an empty list to remove the split");
        var parts = new java.util.ArrayList<LedgerRepository.Split>();
        for (var part : body.parts()) {
            if (part == null) throw invalid("Invalid split part");
            boolean excluded = Boolean.TRUE.equals(part.excluded());
            if (excluded && part.categoryId() != null) throw invalid("An excluded share cannot have a category");
            if (!excluded && part.personId() != null) throw invalid("Only an excluded share can be assigned to another person");
            checkAmount(part.amount());
            parts.add(new LedgerRepository.Split(part.amount(), part.categoryId(), excluded, part.personId()));
        }
        ledger.split(id, parts);
    }

    @GetMapping("/transactions/manual/{id}/matching-payments")
    List<LedgerRepository.Entry> matchingPayments(@PathVariable UUID id, @RequestParam String month) {
        LocalDate start = month(month);
        return ledger.matchingPayments(id, start, start.plusMonths(1));
    }

    @GetMapping("/people")
    List<SettlementRepository.Person> people() { return settlements.people(); }

    @PostMapping("/people")
    @ResponseStatus(HttpStatus.CREATED)
    SettlementRepository.Person createPerson(@RequestBody CategoryEdit body) {
        return settlements.savePerson(null, requiredText(body.name(), 80), null);
    }

    @PatchMapping("/people/{id}")
    SettlementRepository.Person editPerson(@PathVariable UUID id, @RequestBody CategoryEdit body) {
        if (body.name() == null && body.archived() == null) throw invalid("Provide a name or archive status.");
        return settlements.savePerson(id, body.name() == null ? null : requiredText(body.name(), 80), body.archived());
    }

    @GetMapping("/settlements")
    List<SettlementRepository.Settlement> settlementHistory(@RequestParam(defaultValue="0") int offset,
                                                            @RequestParam(defaultValue="30") int limit) {
        pagination(limit, offset);
        return settlements.history(offset, limit);
    }

    @GetMapping("/settlements/review/{personId}")
    SettlementRepository.Preview reviewSettlement(@PathVariable UUID personId) { return settlements.preview(personId); }

    @PostMapping("/settlements")
    @ResponseStatus(HttpStatus.CREATED)
    SettlementRepository.Settlement createSettlement(@RequestBody SettlementDraft body) {
        if (body.personId() == null) throw invalid("Choose a person to settle with.");
        return settlements.create(body.personId(), requiredText(body.reviewKey(), 64));
    }

    @GetMapping("/settlements/{id}")
    SettlementRepository.Detail settlementDetails(@PathVariable UUID id) { return settlements.detail(id); }

    @GetMapping("/settlements/{id}/payments")
    List<SettlementRepository.Payment> settlementPayments(@PathVariable UUID id) { return settlements.payments(id); }

    @PutMapping("/settlements/{id}/paid")
    SettlementRepository.Settlement paySettlement(@PathVariable UUID id, @RequestBody Match body) {
        return settlements.pay(id, body.bankEntryId());
    }

    @PutMapping("/settlements/{id}/cancel")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void cancelSettlement(@PathVariable UUID id) { settlements.cancel(id); }

    @PutMapping("/transactions/manual/{id}/match")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void match(@PathVariable UUID id, @RequestBody Match body) {
        if (body.bankEntryId() == null) throw invalid("Specify the bank transaction to match");
        ledger.match(id, body.bankEntryId());
    }

    @DeleteMapping("/transactions/manual/{id}/match")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void unlink(@PathVariable UUID id) { ledger.match(id, null); }

    @GetMapping("/categories")
    List<LedgerRepository.Category> categories() { return ledger.categories(); }

    @PostMapping("/categories")
    @ResponseStatus(HttpStatus.CREATED)
    LedgerRepository.Category createCategory(@RequestBody CategoryEdit body) {
        return ledger.saveCategory(null, requiredText(body.name(), 80), null);
    }

    @PatchMapping("/categories/{id}")
    LedgerRepository.Category changeCategory(@PathVariable UUID id, @RequestBody CategoryEdit body) {
        if (body.name() == null && body.archived() == null) throw invalid("Provide a name or archive status");
        return ledger.saveCategory(id, body.name() == null ? null : requiredText(body.name(), 80), body.archived());
    }

    @GetMapping("/rules")
    List<LedgerRepository.Rule> rules() { return ledger.rules(); }

    @PostMapping("/rules/preview")
    RuleResult preview(@RequestBody RuleEdit body) {
        return new RuleResult(ledger.previewRule(requiredText(body.merchant(), 256), ruleCategory(body)));
    }

    @PutMapping("/rules")
    RuleResult rule(@RequestBody RuleEdit body) {
        return new RuleResult(ledger.saveRule(requiredText(body.merchant(), 256), ruleCategory(body), Boolean.TRUE.equals(body.applyHistory())));
    }

    @DeleteMapping("/rules")
    @ResponseStatus(HttpStatus.NO_CONTENT)
    void deleteRule(@RequestParam String merchant) { ledger.deleteRule(requiredText(merchant, 256)); }

    private static UUID ruleCategory(RuleEdit body) {
        if (body.categoryId() == null) throw invalid("Choose a category for the rule");
        return body.categoryId();
    }

    @GetMapping("/summary")
    @Transactional(readOnly = true, isolation = Isolation.REPEATABLE_READ)
    Summary summary(@RequestParam String month, @RequestParam(defaultValue="USD") String currency) {
        LocalDate start = month(month);
        LocalDate end = start.plusMonths(1);
        currency(currency);
        var categories = ledger.spending(start, end, currency);
        var spent = categories.stream().map(LedgerRepository.CategorySpending::spent).reduce(BigDecimal.ZERO, BigDecimal::add);
        return new Summary(month, currency, spent, categories, ledger.excluded(start, end, currency), ledger.review(start, end));
    }
    @ExceptionHandler(PlaidFailure.class)
    ResponseEntity<Error> plaidError(PlaidFailure e) {
        return ResponseEntity.status(HttpStatus.BAD_GATEWAY).body(new Error(e.getMessage()));
    }

    @ExceptionHandler(ResponseStatusException.class)
    ResponseEntity<Problem> requestError(ResponseStatusException e) {
        return ResponseEntity.status(e.getStatusCode()).body(new Problem(e.getReason()));
    }
    private static LocalDate month(String value) {
        try {
            if (!value.matches("[0-9]{4}-(0[1-9]|1[0-2])")) throw new IllegalArgumentException();
            var month=YearMonth.parse(value);
            if (month.getYear()<1900 || month.getYear()>9998) throw new IllegalArgumentException();
            return month.atDay(1);
        } catch (Exception e) { throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid month; use YYYY-MM"); }
    }
    private static LedgerRepository.Manual manualExpense(LedgerRepository.Manual body) {
        String name = requiredText(body.name(), 256);
        if (body.date() == null || body.date().getYear() < 1900 || body.date().getYear() > 9998)
            throw invalid("Provide a valid expense date");
        if (body.note() != null && (body.note().length() > 2000 || body.note().contains("\0"))) throw invalid("Invalid expense note");
        currency(body.currency());
        checkAmount(body.amount());
        if (body.amount().signum() < 0) throw invalid("Manual expense amounts must be positive");
        return new LedgerRepository.Manual(body.date(), name, body.amount(), body.currency(), body.categoryId(), body.note(), body.payToId());
    }

    private static String requiredText(String value, int limit) {
        if (value == null || value.isBlank() || value.length() > limit || value.contains("\0")) throw invalid("Invalid text value");
        return value.strip();
    }

    private static void pagination(int limit, int offset) {
        if (limit < 1 || limit > 200 || offset < 0 || offset > 1_000_000) throw invalid("Invalid pagination");
    }

    private static void checkAmount(BigDecimal amount) {
        if (amount == null || amount.signum() == 0 || (long) amount.precision() - amount.scale() > 15
                || amount.stripTrailingZeros().scale() > 4) throw invalid("Invalid amount");
    }

    private static void currency(String value) {
        try {
            if (value==null || !value.matches("[A-Z]{3}")) throw new IllegalArgumentException();
            Currency.getInstance(value);
        } catch (IllegalArgumentException e) { badRequest(); }
    }
    private static void badRequest() { throw new ResponseStatusException(HttpStatus.BAD_REQUEST,"Invalid budgeting request"); }
    record Exchange(String publicToken) {}
    record StartLink(String itemId) {}
    record Classification(LedgerRepository.Treatment treatment, UUID categoryId) {}
    record Parts(List<SplitEdit> parts) {}
    record SplitEdit(BigDecimal amount, UUID categoryId, Boolean excluded, UUID personId) {}
    record SettlementDraft(UUID personId, String reviewKey) {}
    record Visibility(Boolean hidden) {}
    record Match(UUID bankEntryId) {}
    record CategoryEdit(String name, Boolean archived) {}
    record RuleEdit(String merchant, UUID categoryId, Boolean applyHistory) {}
    record RuleResult(long matchedTransactions) {}
    record Transactions(List<LedgerRepository.Entry> transactions, int limit, int offset) {}
    record BankTransactions(List<BudgetRepository.BankTransaction> transactions, int limit, int offset) {}
    record Summary(String month, String currency, BigDecimal spent, List<LedgerRepository.CategorySpending> categories,
                   BigDecimal excluded, LedgerRepository.Review review) {}
    record Error(String code) {}
    record Problem(String message) {}
}
