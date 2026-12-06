package tech.personalos.budget;

import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.springframework.stereotype.Service;
import tools.jackson.databind.JsonNode;
import static tech.personalos.budget.BudgetRepository.*;

@Service
class PlaidService {
    private final BudgetSettings settings;
    private final PlaidClient client;
    private final BudgetRepository repository;
    private final BudgetTokenCipher cipher;
    PlaidService(BudgetSettings settings, PlaidClient client, BudgetRepository repository, BudgetTokenCipher cipher) {
        this.settings=settings; this.client=client; this.repository=repository; this.cipher=cipher;
    }
    LinkToken linkToken() { return linkToken(null); }

    LinkToken linkToken(String itemId) {
        var body = new LinkedHashMap<String, Object>();
        body.put("user", Map.of("client_user_id", settings.ownerId()));
        body.put("client_name", "Personal OS");
        if (itemId == null) body.put("products", List.of("transactions"));
        else body.put("access_token", accessToken(repository.item(itemId, settings.plaidEnvironment())));
        body.put("country_codes", List.of("US")); body.put("language", "en");
        if (!settings.redirectUri().isBlank()) body.put("redirect_uri", settings.redirectUri());
        var result = client.call("/link/token/create", body);
        return new LinkToken(required(result,"link_token"), required(result,"expiration"));
    }
    ItemStatus exchange(String publicToken) {
        var result = client.call("/item/public_token/exchange", Map.of("public_token", publicToken));
        String id = required(result, "item_id"), token = required(result, "access_token");
        // Persist the token before any further network calls. A consumed public token cannot be retried.
        repository.saveItem(id, settings.plaidEnvironment(), cipher.encrypt(id, token));
        return new ItemStatus(id, null, false, false, List.of());
    }

    void confirmReconnect(String id) {
        var item = repository.item(id, settings.plaidEnvironment());
        var result = client.call("/item/get", Map.of("access_token", accessToken(item))).path("item");
        if (!id.equals(required(result, "item_id"))) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
        var error = result.path("error");
        if (!error.isNull() && !error.isMissingNode()) {
            if ("ITEM_LOGIN_REQUIRED".equals(optional(error, "error_code"))) {
                repository.markReconnectRequired(item);
                throw new PlaidFailure("ITEM_LOGIN_REQUIRED");
            }
            throw new PlaidFailure("PLAID_UNAVAILABLE");
        }
        repository.clearReconnectRequired(item);
    }

    private String accessToken(Item item) { return cipher.decrypt(item.id(), item.encryptedToken()); }

    SyncResult sync(String id) {
        Item item = repository.item(id, settings.plaidEnvironment());
        String token = accessToken(item);
        for (int attempt=0; attempt<3; attempt++) {
            try {
                var accountResponse = client.call("/accounts/get", Map.of("access_token", token));
                var accounts = new ArrayList<Account>();
                for (var a : array(accountResponse, "accounts")) {
                    var balances = a.path("balances");
                    accounts.add(new Account(required(a,"account_id"), required(a,"name"), optional(a,"mask"),
                            required(a,"type"), optional(a,"subtype"), decimal(balances,"current",false),
                            decimal(balances,"available",false), optional(balances,"iso_currency_code"),
                            optional(balances,"unofficial_currency_code")));
                }
                String cursor = item.cursor();
                var changes = new ArrayList<Change>();
                for (int page=0; page<100; page++) {
                    var request = new LinkedHashMap<String,Object>();
                    request.put("access_token", token); request.put("count", 500);
                    if (cursor != null) request.put("cursor", cursor);
                    var result = client.call("/transactions/sync", request);
                    for (String field : List.of("added", "modified"))
                        for (var t : array(result, field)) changes.add(new Change(transaction(t), null));
                    for (var t : array(result,"removed")) changes.add(new Change(null,required(t,"transaction_id")));
                    String nextCursor = optional(result, "next_cursor");
                    if (!result.path("has_more").isBoolean()) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
                    boolean hasMore = result.path("has_more").asBoolean();
                    if (nextCursor == null || (nextCursor.isBlank() && (hasMore || item.cursor() != null || !changes.isEmpty()))
                            || (hasMore && nextCursor.equals(cursor))) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
                    cursor = nextCursor.isEmpty() ? null : nextCursor;
                    if (!hasMore) {
                        repository.apply(item, accounts, changes, cursor);
                        return new SyncResult(id, changes.size(), cursor != null);
                    }
                }
                throw new PlaidFailure("PLAID_SYNC_PAGE_LIMIT");
            } catch (PlaidFailure e) {
                if ("ITEM_LOGIN_REQUIRED".equals(e.getMessage())) repository.markReconnectRequired(item);
                if (!e.getMessage().equals("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION") || attempt==2) throw e;
                // Discard every staged page and restart from the original persisted cursor.
            }
        }
        throw new PlaidFailure("PLAID_UNAVAILABLE");
    }
    private BankTransaction transaction(JsonNode t) {
        try {
            String category = optional(t.path("personal_finance_category"), "primary");
            if ("LOAN_PAYMENTS_CREDIT_CARD_PAYMENT".equals(optional(t.path("personal_finance_category"), "detailed")))
                category = "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT";
            if (!t.path("pending").isBoolean()) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
            return new BankTransaction(required(t,"transaction_id"),required(t,"account_id"),
                    LocalDate.parse(required(t,"date")),required(t,"name"),optional(t,"merchant_name"),
                    decimal(t,"amount",true),optional(t,"iso_currency_code"),optional(t,"unofficial_currency_code"),
                    t.path("pending").asBoolean(),category == null ? "UNCATEGORIZED" : category);
        } catch (PlaidFailure e) { throw e;
        } catch (Exception e) { throw new PlaidFailure("PLAID_INVALID_RESPONSE"); }
    }
    private static JsonNode array(JsonNode node, String field) {
        var value = node.path(field);
        if (!value.isArray()) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
        return value;
    }
    private static String required(JsonNode node, String field) {
        String value = optional(node,field);
        if (value == null || value.isBlank()) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
        return value;
    }
    private static String optional(JsonNode node, String field) {
        var value = node.path(field);
        return value.isString() ? value.asText() : null;
    }
    private static BigDecimal decimal(JsonNode node, String field, boolean required) {
        var value = node.path(field);
        if (!required && (value.isNull() || value.isMissingNode())) return null;
        if (!value.isNumber()) throw new PlaidFailure("PLAID_INVALID_RESPONSE");
        try {
            var amount = value.decimalValue();
            if ((long) amount.precision() - amount.scale() > 15 || amount.stripTrailingZeros().scale() > 4)
                throw new ArithmeticException();
            return amount.setScale(4, java.math.RoundingMode.UNNECESSARY);
        } catch (ArithmeticException e) { throw new PlaidFailure("PLAID_INVALID_RESPONSE"); }
    }
    record LinkToken(String linkToken, String expiration) {}
    record SyncResult(String itemId, int changes, boolean transactionsReady) {}
}
