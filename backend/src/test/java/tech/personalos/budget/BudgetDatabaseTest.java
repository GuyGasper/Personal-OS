package tech.personalos.budget;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.transaction.PlatformTransactionManager;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

@Testcontainers
@SpringBootTest(webEnvironment=SpringBootTest.WebEnvironment.RANDOM_PORT, properties={
        "budget.enabled=true", "budget.api-token=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "budget.encryption-key=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "budget.plaid-client-id=client", "budget.plaid-secret=secret",
        "budget.redirect-uri=https://personal-os.tech/budgeting/plaid/callback"})
class BudgetDatabaseTest {
    @Container
    static final org.testcontainers.postgresql.PostgreSQLContainer database =
            new org.testcontainers.postgresql.PostgreSQLContainer("postgres:16.15-bookworm")
            .withDatabaseName("personal_os").withUsername("postgres").withPassword("test-admin-only")
            .withInitScript("database-test-init.sql");
    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry properties) {
        properties.add("spring.datasource.url",database::getJdbcUrl);
        properties.add("spring.datasource.username",()->"personal_os");
        properties.add("spring.datasource.password",()->"local-personal-os-only");
    }
    @Autowired BudgetRepository repository;
    @Autowired BudgetTokenCipher cipher;
    @Autowired BudgetSettings settings;
    @Autowired JdbcTemplate jdbc;
    @Autowired PlatformTransactionManager transactionManager;
    @Autowired PlaidService service;
    @MockitoBean PlaidClient client;
    @MockitoBean TastytradeClient tastytrade;
    @LocalServerPort int port;
    final JsonMapper json=JsonMapper.builder().build();

    @BeforeEach
    void initialize() {
        jdbc.update("DELETE FROM net_worth_preferences");
        jdbc.update("DELETE FROM net_worth_accounts");
        jdbc.update("DELETE FROM budget_settlement_lines");
        jdbc.update("DELETE FROM budget_settlements");
        jdbc.update("DELETE FROM budget_plaid_link_flows");
        jdbc.update("DELETE FROM budget_sessions");
        jdbc.update("DELETE FROM plaid_items");
        jdbc.update("DELETE FROM budget_ledger_entries");
        jdbc.update("DELETE FROM budget_people");
        jdbc.update("DELETE FROM budget_rules");
        jdbc.update("DELETE FROM budget_categories");
        repository.saveItem("item","sandbox",cipher.encrypt("item","access-private"));
        when(client.call(eq("/accounts/get"),anyMap())).thenReturn(json.readTree("""
                {"accounts":[{"account_id":"account","name":"Checking","type":"depository",
                "mask":"1234","balances":{"current":100.10,"available":null,"iso_currency_code":"USD"}}]}
                """));
    }

    @Test
    void netWorthAcceptsOptionalManualAccountEndingsAndProtectsProviderMasks() throws Exception {
        String path = "/net-worth";
        call(400, "POST", path + "/accounts", "{\"name\":\"Fidelity\",\"liability\":false,\"lastFour\":\"123456789\"}");
        String id = call(201, "POST", path + "/accounts", "{\"name\":\"Fidelity\",\"liability\":false,\"lastFour\":\"0042\"}")
                .path("id").asText();
        assertEquals("0042", call(200, "GET", path, null).path("portfolio").path("accounts").get(0).path("mask").asText());

        String ending = path + "/accounts/" + id + "/account-ending";
        call(400, "PUT", ending, "{\"lastFour\":\"12AB\"}");
        call(204, "PUT", ending, "{\"lastFour\":\"0481\"}");
        assertEquals("0481", call(200, "GET", path, null).path("portfolio").path("accounts").get(0).path("mask").asText());
        call(204, "PUT", ending, "{\"lastFour\":\"\"}");
        assertTrue(call(200, "GET", path, null).path("portfolio").path("accounts").get(0).path("mask").isNull());

        importPage("", "", "", "first");
        var bankAccount = call(200, "GET", path, null).path("portfolio").path("accounts").get(0);
        assertEquals("PLAID", bankAccount.path("source").asText());
        assertEquals("1234", bankAccount.path("mask").asText());
        call(404, "PUT", path + "/accounts/" + bankAccount.path("id").asText() + "/account-ending", "{\"lastFour\":\"9999\"}");
    }

    @Test
    void netWorthKeepsCustomAccountNamesAcrossProviderRefreshes() throws Exception {
        String path = "/net-worth";
        importPage("", "", "", "first");
        when(tastytrade.configured()).thenReturn(true);
        when(tastytrade.balances()).thenReturn(List.of(new TastytradeClient.Balance("brokerage-key", "Brokerage", "9988", new BigDecimal("200.00"))));
        call(204, "POST", path + "/tastytrade/refresh", null);
        String manual = call(201, "POST", path + "/accounts", "{\"name\":\"Investment\",\"liability\":false}").path("id").asText();
        String other = call(201, "POST", path + "/accounts", "{\"name\":\"Other\",\"liability\":false}").path("id").asText();
        var accounts = call(200, "GET", path, null).path("portfolio").path("accounts");
        String brokerage = accounts.get(0).path("id").asText();
        String bank = accounts.get(1).path("id").asText();
        assertEquals("TASTYTRADE", accounts.get(0).path("source").asText());
        assertEquals("PLAID", accounts.get(1).path("source").asText());

        call(204, "PUT", path + "/accounts/" + brokerage + "/name", "{\"name\":\"My Brokerage\"}");
        call(204, "PUT", path + "/accounts/" + bank + "/name", "{\"name\":\"My Checking\"}");
        call(204, "PUT", path + "/accounts/" + manual + "/name", "{\"name\":\"My Investment\"}");
        call(400, "PUT", path + "/accounts/" + bank + "/name", "{\"name\":\"  \"}");
        call(409, "PUT", path + "/accounts/" + other + "/name", "{\"name\":\"my investment\"}");
        importPage("", "", "", "second");
        when(tastytrade.balances()).thenReturn(List.of(new TastytradeClient.Balance("brokerage-key", "Updated provider name", "9988", new BigDecimal("250.00"))));
        call(204, "POST", path + "/tastytrade/refresh", null);
        var updated = call(200, "GET", path, null).path("portfolio");
        var holdings = updated.path("accounts");
        assertEquals("My Brokerage", holdings.get(0).path("name").asText());
        assertEquals(brokerage, holdings.get(0).path("id").asText());
        assertEquals("My Checking", holdings.get(1).path("name").asText());
        assertEquals("1234", holdings.get(1).path("mask").asText());
        assertEquals("My Investment", holdings.get(2).path("name").asText());
        assertEquals(350.10, updated.path("netWorth").asDouble());
    }

    @Test
    void netWorthCanStartHistoryAtTodaysFullBalanceWithoutDeletingValuations() throws Exception {
        String path = "/net-worth";
        LocalDate today = NetWorthRepository.ownerDate(Instant.now());
        LocalDate yesterday = today.minusDays(1);
        String id = call(201, "POST", path + "/accounts", "{\"name\":\"Portfolio\",\"liability\":false}").path("id").asText();
        call(204, "PUT", path + "/accounts/" + id + "/valuation", "{\"date\":\"%s\",\"amount\":\"100\"}".formatted(yesterday));
        Instant lateToday = today.atTime(21, 0).atZone(ZoneId.of("America/Chicago")).toInstant();
        // A previously accepted UTC date can be tomorrow in the owner's local time zone.
        jdbc.update("INSERT INTO net_worth_balances (account_id,balance_date,signed_value,recorded_at) VALUES (?,?,?,?)",
                UUID.fromString(id), today.plusDays(1), new BigDecimal("150.00"), Timestamp.from(lateToday));
        importPage("", "", "", "first");

        var initial = call(200, "GET", path, null).path("portfolio");
        assertEquals(2, initial.path("history").size());
        assertEquals(yesterday.toString(), initial.path("history").get(0).path("date").asText());
        assertEquals(today.toString(), initial.path("history").get(1).path("date").asText());
        call(204, "PUT", path + "/history/start", "{\"date\":\"%s\"}".formatted(today));
        var reset = call(200, "GET", path, null).path("portfolio");
        assertEquals(today.toString(), reset.path("historyStart").asText());
        assertEquals(1, reset.path("history").size());
        assertEquals(today.toString(), reset.path("history").get(0).path("date").asText());
        assertEquals(250.10, reset.path("history").get(0).path("value").asDouble());
        assertEquals(initial.path("netWorth"), reset.path("netWorth"));
        assertEquals(2, jdbc.queryForObject("SELECT count(*) FROM net_worth_balances WHERE account_id=?", Integer.class, UUID.fromString(id)));
        call(204, "PUT", path + "/history/start", "{\"date\":null}");
        assertEquals(initial.path("history"), call(200, "GET", path, null).path("portfolio").path("history"));
    }

    @Test
    void netWorthCombinesUsdBalancesWithDatedManualValuationsAndProtectsOwnerAccess() throws Exception {
        String path = "/net-worth";
        assertEquals(401, requestHeaders("GET", path, Map.of(), null).statusCode());
        var browser = browserHeaders();
        assertEquals(403, requestHeaders("POST", path + "/accounts", Map.of("Cookie", browser.get("Cookie")), "{}").statusCode());
        assertEquals("no-store", requestHeaders("GET", path, browser, null).headers().firstValue("Cache-Control").orElseThrow());
        var today = NetWorthRepository.ownerDate(Instant.now());
        var earlier = today.minusMonths(2);
        jdbc.update("INSERT INTO net_worth_accounts (environment,source,name,liability) VALUES ('production','MANUAL','Production only',false)");
        when(client.call(eq("/accounts/get"), anyMap())).thenReturn(json.readTree("""
                {"accounts":[
                    {"account_id":"checking","name":"Chase Checking","type":"depository","balances":{"current":500.50,"iso_currency_code":"USD"}},
                    {"account_id":"credit","name":"Chase Credit","type":"credit","balances":{"current":75.25,"iso_currency_code":"USD"}},
                    {"account_id":"foreign","name":"Foreign wallet","type":"depository","balances":{"current":900,"iso_currency_code":"CAD"}}
                ]}
                """));
        importPage("", "", "", "first");
        String fidelity = call(201, "POST", path + "/accounts", "{\"name\":\"Fidelity Personal\",\"liability\":false}").path("id").asText();
        String retirement = call(201, "POST", path + "/accounts", "{\"name\":\"Fidelity 401(k)\",\"liability\":false}").path("id").asText();
        call(409, "POST", path + "/accounts", "{\"name\":\"fidelity personal\",\"liability\":false}");
        String personalPath = path + "/accounts/" + fidelity;
        call(204, "PUT", personalPath + "/valuation", "{\"date\":\"%s\",\"amount\":\"200.00\"}".formatted(today));
        call(204, "PUT", personalPath + "/valuation", "{\"date\":\"%s\",\"amount\":\"100.00\"}".formatted(earlier));
        call(204, "PUT", personalPath + "/valuation", "{\"date\":\"%s\",\"amount\":\"120.00\"}".formatted(earlier));
        call(400, "PUT", personalPath + "/valuation", "{\"date\":\"%s\",\"amount\":\"10.001\"}".formatted(today));
        call(400, "PUT", personalPath + "/valuation", "{\"date\":\"%s\",\"amount\":\"10\"}".formatted(today.plusDays(1)));
        call(204, "PUT", path + "/accounts/" + retirement + "/valuation", "{\"date\":\"%s\",\"amount\":\"300\",\"note\":\"Statement\"}".formatted(today));
        when(tastytrade.configured()).thenReturn(true);
        when(tastytrade.balances()).thenReturn(List.of(new TastytradeClient.Balance("test-key", "Individual", "8844", new BigDecimal("1000.12"))));
        call(204, "POST", path + "/tastytrade/refresh", null);
        call(204, "POST", path + "/tastytrade/refresh", null);

        var portfolio = call(200, "GET", path, null).path("portfolio");
        assertEquals(5, portfolio.path("accounts").size());
        assertEquals(2000.62, portfolio.path("assets").asDouble());
        assertEquals(75.25, portfolio.path("liabilities").asDouble());
        assertEquals(1925.37, portfolio.path("netWorth").asDouble());
        var history = portfolio.path("history");
        assertEquals(2, history.size());
        assertEquals(earlier.toString(), history.get(0).path("date").asText());
        assertEquals(120, history.get(0).path("value").asInt());
        assertEquals(1925.37, history.get(1).path("value").asDouble());
        assertFalse(portfolio.toString().contains("test-key"));
        var checking = portfolio.path("accounts").get(0);
        assertEquals("Chase Checking", checking.path("name").asText());
        call(404, "PUT", path + "/accounts/" + checking.path("id").asText() + "/valuation",
                "{\"date\":\"%s\",\"amount\":\"1\"}".formatted(today));
        call(204, "PUT", personalPath + "/inclusion", "{\"included\":false}");
        var excluded = call(200, "GET", path, null).path("portfolio");
        assertEquals(1725.37, excluded.path("netWorth").asDouble());
        assertEquals(1, excluded.path("history").size());
    }

    @Test
    void settlesOnePersonOnceAndLinksTheExactOutgoingBankPayment() throws Exception {
        String sarah = call(201, "POST", "/people", "{\"name\":\"Sarah\"}").path("id").asText();
        String other = call(201, "POST", "/people", "{\"name\":\"Alex\"}").path("id").asText();
        importPage(String.join(",",
                transaction("pet-food", "60", false, "GENERAL_MERCHANDISE", "USD", "2026-12-01"),
                transaction("venmo", "20", false, "GENERAL_MERCHANDISE", "USD", "2026-12-04"),
                transaction("incoming", "-20", false, "TRANSFER_IN", "USD", "2026-12-04")), "", "", "first");
        String food = bankEntryId("pet-food");
        String payment = bankEntryId("venmo");
        call(204, "PUT", "/transactions/" + food + "/split", """
                {"parts":[{"amount":30,"excluded":true,"personId":"%s"},{"amount":30}]}
                """.formatted(sarah));
        String manual = call(201, "POST", "/transactions/manual", """
                {"name":"Household supplies","date":"2026-11-28","amount":50,"currency":"USD","payToId":"%s"}
                """.formatted(sarah)).path("entry").path("id").asText();
        assertEquals(sarah, call(200, "GET", "/transactions/" + manual, null).path("payToId").asText());
        assertEquals(0, call(200, "GET", "/settlements/review/" + other, null).path("lines").size());
        String reviewPath = "/settlements/review/" + sarah;
        call(204, "PUT", "/transactions/" + food + "/visibility", "{\"hidden\":true}");
        var review = call(200, "GET", reviewPath, null);
        assertEquals(2, review.path("lines").size());
        assertEquals(30, review.path("sharedAmount").asInt());
        assertEquals(50, review.path("manualAmount").asInt());
        assertEquals(-20, review.path("netAmount").asInt());
        call(204, "PUT", "/transactions/" + food + "/visibility", "{\"hidden\":false}");
        String saveBody = """
                {"personId":"%s","reviewKey":"%s"}
                """.formatted(sarah, review.path("reviewKey").asText());
        String id = call(201, "POST", "/settlements", saveBody).path("id").asText();
        assertEquals(0, call(200, "GET", reviewPath, null).path("lines").size());
        call(409, "POST", "/settlements", saveBody);
        call(409, "DELETE", "/transactions/manual/" + manual, null);
        call(409, "PUT", "/transactions/" + food + "/split", "{\"parts\":[]}");
        var candidates = call(200, "GET", "/settlements/" + id + "/payments", null);
        assertEquals(1, candidates.size());
        assertEquals(payment, candidates.get(0).path("id").asText());
        String paidPath = "/settlements/" + id + "/paid";
        call(409, "PUT", paidPath, "{\"bankEntryId\":\"" + bankEntryId("incoming") + "\"}");
        assertEquals("PAID", call(200, "PUT", paidPath, "{\"bankEntryId\":null}").path("status").asText());
        call(200, "PUT", paidPath, "{\"bankEntryId\":\"" + payment + "\"}");
        assertEquals("SETTLEMENT", call(200, "GET", "/transactions/" + payment, null).path("entry").path("treatment").asText());
        assertEquals(30, spent());
        assertEquals(50, call(200, "GET", "/summary?month=2026-11", null).path("spent").asInt());
        assertEquals(2, call(200, "GET", "/settlements/" + id, null).path("lines").size());
        assertEquals("PAID", call(200, "GET", "/settlements", null).get(0).path("status").asText());
        call(409, "PUT", "/settlements/" + id + "/cancel", null);
    }

    @Test
    void rejectsAStaleReviewAndReleasesItemsOnlyWhenAnUnpaidSettlementIsCanceled() throws Exception {
        String sarah = call(201, "POST", "/people", "{\"name\":\"Sarah\"}").path("id").asText();
        String manual = """
                {"name":"Supplies","date":"2026-12-01","currency":"USD","amount":%s,"payToId":"%s"}
                """;
        String expense = call(201, "POST", "/transactions/manual", manual.formatted("10", sarah)).path("entry").path("id").asText();
        String reviewPath = "/settlements/review/" + sarah;
        String payload = "{\"personId\":\"" + sarah + "\",\"reviewKey\":\"%s\"}";
        String key = call(200, "GET", reviewPath, null).path("reviewKey").asText();
        call(204, "PUT", "/transactions/manual/" + expense, manual.formatted("12", sarah));
        call(409, "POST", "/settlements", payload.formatted(key));
        call(200, "PATCH", "/people/" + sarah, "{\"archived\":true}");
        call(400, "POST", "/transactions/manual", manual.formatted("10", sarah));
        var review = call(200, "GET", reviewPath, null);
        assertEquals(-12, review.path("netAmount").asInt());
        String id = call(201, "POST", "/settlements", payload.formatted(review.path("reviewKey").asText())).path("id").asText();
        call(204, "PUT", "/settlements/" + id + "/cancel", null);
        assertEquals(-12, call(200, "GET", reviewPath, null).path("netAmount").asInt());
        assertEquals("CANCELED", call(200, "GET", "/settlements/" + id, null).path("settlement").path("status").asText());
    }
    String transaction(String id,String amount,boolean pending,String category,String currency,String date) {
        return """
                {"transaction_id":"%s","account_id":"account","date":"%s","name":"Purchase",
                 "amount":%s,"pending":%s,"iso_currency_code":"%s","personal_finance_category":{"primary":"%s"}}
                """.formatted(id,date,amount,pending,currency,category);
    }
    JsonNode page(String added,String modified,String removed,String cursor,boolean more) {
        return json.readTree("{\"added\":["+added+"],\"modified\":["+modified+"],\"removed\":["+removed+
                "],\"next_cursor\":\""+cursor+"\",\"has_more\":"+more+"}");
    }
    @Test
    void syncReconcilesPendingPostedModifiedAndRemovedWithAnAtomicCursor() {
        when(client.call(eq("/transactions/sync"),anyMap())).thenReturn(
                page(transaction("pending","12.34",true,"FOOD_AND_DRINK","USD","2026-12-01"),"","","c1",false),
                page(transaction("posted","12.34",false,"FOOD_AND_DRINK","USD","2026-12-02"),"",
                        "{\"transaction_id\":\"pending\"}","c2",true),
                page("",transaction("posted","13.01",false,"FOOD_AND_DRINK","USD","2026-12-02"),"","c3",false));
        service.sync("item"); service.sync("item");
        assertEquals("c3",repository.item("item","sandbox").cursor());
        assertEquals(1,jdbc.queryForObject("SELECT count(*) FROM budget_transactions WHERE NOT removed",Integer.class));
        assertEquals("13.0100",jdbc.queryForObject("SELECT amount::text FROM budget_transactions WHERE NOT removed",String.class));
        assertEquals(1,jdbc.queryForObject("SELECT count(*) FROM budget_ledger_entries",Integer.class));
        assertNotNull(repository.items("sandbox").getFirst().lastSuccessAt());
        assertEquals("100.1000",repository.accounts("sandbox").getFirst().currentBalance().toPlainString());
        assertNull(repository.accounts("sandbox").getFirst().availableBalance());
        assertFalse(jdbc.queryForObject("SELECT access_token FROM plaid_items",String.class).contains("access-private"));
    }
    @Test
    void initialEmptyCursorRemainsRetryableUntilPlaidHasTransactions() {
        when(client.call(eq("/transactions/sync"), anyMap())).thenReturn(
                page("", "", "", "", false), page("", "", "", "ready", false));
        assertFalse(service.sync("item").transactionsReady());
        assertNull(repository.item("item", "sandbox").cursor());
        assertTrue(service.sync("item").transactionsReady());
        verify(client, times(2)).call(eq("/transactions/sync"), argThat(request -> !request.containsKey("cursor")));
    }
    @Test
    void failedLaterPageAndMalformedResponsesLeaveThePreviousSnapshotIntact() {
        when(client.call(eq("/transactions/sync"),anyMap()))
                .thenReturn(page(transaction("old","2.50",false,"GENERAL_MERCHANDISE","USD","2026-12-01"),"","","saved",false));
        service.sync("item");
        when(client.call(eq("/transactions/sync"),anyMap())).thenReturn(
                page(transaction("new","9.00",false,"GENERAL_MERCHANDISE","USD","2026-12-01"),"","","staged",true))
                .thenThrow(new PlaidFailure("PLAID_UNAVAILABLE"));
        assertThrows(PlaidFailure.class,()->service.sync("item"));
        assertEquals("saved",repository.item("item","sandbox").cursor());
        assertEquals(List.of("old"),jdbc.queryForList("SELECT id FROM budget_transactions",String.class));
        reset(client);
        when(client.call(eq("/accounts/get"),anyMap())).thenReturn(json.readTree("{\"accounts\":[]}"));
        when(client.call(eq("/transactions/sync"),anyMap())).thenReturn(json.readTree("{\"next_cursor\":\"bad\",\"has_more\":false}"));
        assertThrows(PlaidFailure.class,()->service.sync("item"));
        assertEquals("saved",repository.item("item","sandbox").cursor());
    }
    @Test
    void mutationRestartsAllPagesFromTheOriginalCursor() {
        var cursors=new java.util.ArrayList<Object>();
        when(client.call(eq("/transactions/sync"),anyMap())).thenAnswer(invocation -> {
            Map<String,Object> request=invocation.getArgument(1); cursors.add(request.get("cursor"));
            return switch(cursors.size()) {
                case 1 -> page(transaction("discard","1",false,"FOOD_AND_DRINK","USD","2026-12-01"),"","","staged",true);
                case 2 -> throw new PlaidFailure("TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION");
                default -> page(transaction("keep","2",false,"FOOD_AND_DRINK","USD","2026-12-01"),"","","complete",false);
            };
        });
        service.sync("item");
        assertEquals(java.util.Arrays.asList(null,"staged",null),cursors);
        assertEquals(List.of("keep"),jdbc.queryForList("SELECT id FROM budget_transactions",String.class));
    }
    @Test
    void staleImporterAndConflictingIdsCannotOverwriteAnotherItem() {
        var stale=repository.item("item","sandbox");
        repository.saveItem("item","sandbox",cipher.encrypt("item","replacement"));
        assertThrows(org.springframework.web.server.ResponseStatusException.class,
                ()->repository.apply(stale,List.of(),List.of(),"stale"));
        assertNull(repository.item("item","sandbox").cursor());
        repository.saveItem("other","sandbox",cipher.encrypt("other","other-token"));
        var account=new BudgetRepository.Account("shared","One",null,"depository",null,null,null,"USD",null);
        repository.apply(repository.item("item","sandbox"),List.of(account),List.of(),"first");
        assertThrows(PlaidFailure.class,()->repository.apply(repository.item("other","sandbox"),List.of(account),List.of(),"bad"));
        assertNull(repository.item("other","sandbox").cursor());
    }
    @Test
    void budgetHttpIsPrivateAndComputesExactPostedSpendingPerMonthAndCurrency() throws Exception {
        var values=List.of(
                transaction("debit","25.10",false,"FOOD_AND_DRINK","USD","2026-12-01"),
                transaction("refund","-5.05",false,"FOOD_AND_DRINK","USD","2026-12-02"),
                transaction("pending","50",true,"FOOD_AND_DRINK","USD","2026-12-03"),
                transaction("transfer","200",false,"TRANSFER_OUT","USD","2026-12-04"),
                transaction("income","-1000",false,"INCOME","USD","2026-12-05"),
                transaction("euro","90",false,"FOOD_AND_DRINK","EUR","2026-12-01"),
                transaction("previous","90",false,"FOOD_AND_DRINK","USD","2026-11-30"));
        when(client.call(eq("/transactions/sync"),anyMap())).thenReturn(page(String.join(",",values),"","","done",false));
        service.sync("item");
        assertEquals(401,request("GET","/accounts",null,null).statusCode());
        assertEquals(401,request("POST","/plaid/exchange","wrong","{}").statusCode());
        var response=request("GET","/summary?month=2026-12",bearer(),null);
        assertEquals(200,response.statusCode());
        assertEquals("no-store",response.headers().firstValue("Cache-Control").orElseThrow());
        var summary=json.readTree(response.body());
        assertEquals(20.05,summary.path("spent").asDouble(),0.00001);
        assertEquals(1,summary.path("categories").size());
        assertFalse(request("GET","/plaid/items",bearer(),null).body().contains("access-private"));
        assertFalse(request("GET","/accounts",bearer(),null).body().contains("access-private"));
        var transactions=request("GET","/transactions?month=2026-12&limit=2",bearer(),null);
        assertEquals(2,json.readTree(transactions.body()).path("transactions").size());
        assertEquals(400,request("GET","/summary?month=2026-13",bearer(),null).statusCode());
        assertEquals(400,request("GET","/summary?month=2026-12&currency=bogus",bearer(),null).statusCode());
        assertEquals(400,request("GET","/transactions?month=2026-12&limit=201",bearer(),null).statusCode());
        assertEquals(401, request("GET", "/transactions;ignored=x?month=2026-12", null, null).statusCode());
        for (String amount:List.of("-1","0.00001","1000000000000000")) {
            assertEquals(400, request("POST", "/transactions/manual", bearer(), """
                    {"currency":"USD","amount":%s,"date":"2026-12-01","name":"Invalid"}
                    """.formatted(amount)).statusCode());
        }
    }

    @Test
    void browserSessionsProtectLedgerRulesExpireAndCanBeRevoked() throws Exception {
        jdbc.update("DELETE FROM budget_sessions");
        var browserHeader = Map.of("X-Budget-Request", "1", "Sec-Fetch-Site", "same-origin");
        assertEquals(401, requestHeaders("GET", "/session", Map.of(), null).statusCode());
        assertEquals(401, request("GET", "/session", bearer(), null).statusCode());
        assertEquals(403, request("POST", "/session", bearer(), null).statusCode());
        assertEquals(401, requestHeaders("POST", "/session", browserHeader, null).statusCode());

        var login = requestHeaders("POST", "/session", Map.of("Authorization", bearer(), "X-Budget-Request", "1"), null);
        assertEquals(200, login.statusCode());
        assertEquals("sandbox", json.readTree(login.body()).path("environment").asText());
        assertEquals("no-store", login.headers().firstValue("Cache-Control").orElseThrow());
        String cookie = login.headers().firstValue("Set-Cookie").orElseThrow();
        assertTrue(cookie.startsWith("__Host-personal-os-budget="));
        assertTrue(cookie.contains("Path=/"));
        assertTrue(cookie.contains("Secure"));
        assertTrue(cookie.contains("HttpOnly"));
        assertTrue(cookie.contains("SameSite=Strict"));
        assertFalse(cookie.contains(bearer().substring(7)));
        String browserCookie = cookie.split(";", 2)[0];
        var headers = Map.of("Cookie", browserCookie);
        assertEquals(200, requestHeaders("GET", "/session", headers, null).statusCode());
        assertEquals(200, requestHeaders("GET", "/summary?month=2026-12", headers, null).statusCode());
        assertEquals(403, requestHeaders("POST", "/categories", headers, "{\"name\":\"Blocked\"}").statusCode());
        assertEquals(403, requestHeaders("POST", "/categories",
                Map.of("Cookie", browserCookie, "X-Budget-Request", "1", "Sec-Fetch-Site", "same-site"),
                "{\"name\":\"Blocked\"}").statusCode());
        var logout = requestHeaders("DELETE", "/session", Map.of("Cookie", browserCookie, "X-Budget-Request", "1"), null);
        assertEquals(204, logout.statusCode());
        assertTrue(logout.headers().firstValue("Set-Cookie").orElseThrow().contains("Max-Age=0"));
        assertEquals(401, requestHeaders("GET", "/summary?month=2026-12", headers, null).statusCode());

        var next = requestHeaders("POST", "/session", Map.of("Authorization", bearer(), "X-Budget-Request", "1"), null);
        String nextCookie = next.headers().firstValue("Set-Cookie").orElseThrow().split(";", 2)[0];
        jdbc.update("UPDATE budget_sessions SET expires_at=CURRENT_TIMESTAMP");
        assertEquals(401, requestHeaders("GET", "/transactions?month=2026-12", Map.of("Cookie", nextCookie), null).statusCode());
        assertEquals(200, request("GET", "/transactions?month=2026-12", bearer(), null).statusCode());
    }

    @Test
    void splitManualExpenseAndNetSettlementCountEightyDollarsWithoutEditingBankHistory() throws Exception {
        importPage(transaction("pet-food", "60", false, "GENERAL_MERCHANDISE", "USD", "2026-12-01") + ","
                + transaction("settlement", "20", false, "TRANSFER_OUT", "USD", "2026-12-04"), "", "", "initial");
        String pets = category("Pets");
        String household = category("Household");
        String food = bankEntryId("pet-food");
        String settlement = bankEntryId("settlement");
        assertEquals(400, request("PUT", "/transactions/" + food + "/split", bearer(), """
                {"parts":[{"amount":30,"categoryId":"%s"},{"amount":29,"excluded":true}]}
                """.formatted(pets)).statusCode());
        call(204, "PUT", "/transactions/" + food + "/split", """
                {"parts":[{"amount":"30","categoryId":"%s"},{"amount":"30","excluded":true}]}
                """.formatted(pets));
        String manual = manual("50", household, "2026-12-02");
        call(204, "PUT", "/transactions/" + settlement + "/classification", "{\"treatment\":\"SETTLEMENT\"}");
        assertEquals(80, spent());
        var foodEntry = call(200, "GET", "/transactions/" + food, null).path("entry");
        assertEquals(60, foodEntry.path("amount").asInt());
        assertEquals(30, foodEntry.path("personalAmount").asInt());
        assertEquals(50, call(200, "GET", "/summary?month=2026-12", null).path("excluded").asInt());
        String transactions = "/transactions?month=2026-12";
        assertEquals(2, call(200, "GET", transactions + "&filter=EXCLUDED", null).path("transactions").size());
        assertEquals(food, call(200, "GET", transactions + "&category=" + pets + "&q=pEtS", null)
                .path("transactions").get(0).path("id").asText());
        assertTrue(call(200, "GET", "/transactions/" + manual, null).path("entry").path("accountId").isNull());
        assertEquals(2, call(200, "GET", "/bank-transactions?month=2026-12", null).path("transactions").size());
        call(204, "PUT", "/transactions/" + food + "/visibility", "{\"hidden\":true}");
        assertEquals(50, spent());
        assertEquals(80, call(200, "GET", "/summary?month=2026-12", null).path("excluded").asInt());
        assertEquals(food, call(200, "GET", transactions + "&filter=HIDDEN", null).path("transactions").get(0).path("id").asText());
        assertEquals(0, call(200, "GET", transactions + "&category=" + pets, null).path("transactions").size());
        assertEquals(2, call(200, "GET", "/transactions?month=2026-12", null).path("transactions").size());
        assertEquals(3, call(200, "GET", "/transactions?month=2026-12&includeHidden=true", null).path("transactions").size());
        call(204, "PUT", "/transactions/" + food + "/visibility", "{\"hidden\":false}");
        call(200, "PATCH", "/categories/" + pets, "{\"name\":\"Pet supplies\",\"archived\":true}");
        assertEquals("Pet supplies", call(200, "GET", "/summary?month=2026-12", null).path("categories").get(1).path("name").asText());
        assertEquals(80, spent());
        importPage("", transaction("pet-food", "61", false, "GENERAL_MERCHANDISE", "USD", "2026-12-01"), "", "corrected");
        var corrected = call(200, "GET", "/transactions/" + food, null);
        assertTrue(corrected.path("entry").path("splitNeedsReview").asBoolean());
        assertEquals("61", corrected.path("entry").path("amountDecimal").asText());
        assertEquals("DEFAULT", corrected.path("entry").path("classification").asText());
        assertEquals(pets, corrected.path("splits").get(0).path("categoryId").asText());
        assertEquals("30", corrected.path("splits").get(0).path("amountDecimal").asText());
        assertEquals(50, spent());
        assertEquals(food, call(200, "GET", transactions + "&filter=REVIEW", null).path("transactions").get(0).path("id").asText());
        call(204, "PUT", "/transactions/" + food + "/split", """
                {"parts":[{"amount":"30.5","categoryId":"%s"},{"amount":"30.5","excluded":true}]}
                """.formatted(pets));
        assertEquals("80.5000", call(200, "GET", "/summary?month=2026-12", null).path("spent").decimalValue().setScale(4).toPlainString());
    }

    @Test
    void moneyMovementIncludesTransfersIncomeAndSettlementsBeforePagination() throws Exception {
        importPage(String.join(",",
                transaction("older-income", "-200", false, "INCOME", "USD", "2026-11-30"),
                transaction("investment", "100", false, "TRANSFER_OUT", "USD", "2026-12-03"),
                transaction("venmo", "20", false, "GENERAL_MERCHANDISE", "USD", "2026-12-04"),
                transaction("payroll", "-600", false, "INCOME", "USD", "2026-12-05"),
                transaction("groceries", "40", false, "FOOD_AND_DRINK", "USD", "2026-12-06"),
                transaction("hidden-transfer", "100", false, "TRANSFER_OUT", "USD", "2026-12-07"),
                transaction("pending-income", "-80", true, "INCOME", "USD", "2026-12-08")),
                "", "", "initial");
        String settlement = bankEntryId("venmo");
        call(204, "PUT", "/transactions/" + settlement + "/classification", "{\"treatment\":\"SETTLEMENT\"}");
        call(204, "PUT", "/transactions/" + bankEntryId("hidden-transfer") + "/visibility", "{\"hidden\":true}");
        manual("50", category("Household"), "2026-12-09");

        String filter = "/transactions?month=2026-12&filter=MONEY_MOVEMENT";
        var first = call(200, "GET", filter + "&limit=2", null).path("transactions");
        assertEquals(2, first.size());
        assertEquals(bankEntryId("payroll"), first.get(0).path("id").asText());
        assertEquals(-600, first.get(0).path("amount").asInt());
        assertEquals(settlement, first.get(1).path("id").asText());
        var second = call(200, "GET", filter + "&limit=2&offset=2", null).path("transactions");
        assertEquals(1, second.size());
        assertEquals(bankEntryId("investment"), second.get(0).path("id").asText());
        assertEquals(90, spent());
    }

    @Test
    void overviewReviewCountsTheMonthAndFiltersBeforePagination() throws Exception {
        String groceries = category("Groceries");
        String older = call(201, "POST", "/transactions/manual", """
                {"name":"Corner market 50% off","date":"2026-12-01","amount":3,"currency":"USD"}
                """).path("entry").path("id").asText();
        for (int day = 2; day <= 5; day++) {
            call(201, "POST", "/transactions/manual", """
                    {"name":"Newer market purchase","date":"2026-12-0%d","amount":4,"currency":"USD"}
                    """.formatted(day));
        }
        var review = call(200, "GET", "/summary?month=2026-12", null).path("review");
        assertEquals(5, review.path("count").asInt());
        assertEquals(3, review.path("transactions").size());
        assertEquals("2026-12-05", review.path("transactions").get(0).path("date").asText());
        String transactions = "/transactions?month=2026-12&limit=1";
        assertEquals(older, call(200, "GET", transactions + "&category=uncategorized&q=50%25", null)
                .path("transactions").get(0).path("id").asText());
        assertEquals(0, call(200, "GET", transactions + "&q=not%25present", null).path("transactions").size());
        call(204, "PUT", "/transactions/" + older + "/classification", """
                {"treatment":"PERSONAL","categoryId":"%s"}
                """.formatted(groceries));
        assertEquals(4, call(200, "GET", "/summary?month=2026-12", null).path("review").path("count").asInt());
        assertEquals(0, call(200, "GET", transactions + "&filter=REVIEW&q=50%25", null).path("transactions").size());
    }

    @Test
    void manualMatchUsesPurchaseDateAndSurvivesASubsequentBankSync() throws Exception {
        String household = category("Household");
        String manual = manual("50", household, "2026-11-30");
        importPage(transaction("payment", "50", false, "GENERAL_MERCHANDISE", "USD", "2026-12-04"), "", "", "initial");
        String payment = bankEntryId("payment");
        assertEquals(50, spent());
        String candidates = "/transactions/manual/" + manual + "/matching-payments?month=";
        assertEquals(0, call(200, "GET", candidates + "2026-11", null).size());
        assertEquals(payment, call(200, "GET", candidates + "2026-12", null).get(0).path("id").asText());
        call(204, "PUT", "/transactions/manual/" + manual + "/match", "{\"bankEntryId\":\"" + payment + "\"}");
        assertEquals(0, call(200, "GET", candidates + "2026-12", null).size());
        assertEquals(0, spent());
        assertEquals(50, call(200, "GET", "/summary?month=2026-11", null).path("spent").asInt());
        importPage("", transaction("payment", "50", false, "TRANSFER_OUT", "USD", "2026-12-05"), "", "edited");
        assertEquals(manual, call(200, "GET", "/transactions/" + payment, null).path("entry").path("matchedManualId").asText());
        importPage("", "", "{\"transaction_id\":\"payment\"}", "removed");
        assertTrue(call(200, "GET", "/transactions/" + manual, null).path("entry").path("matchNeedsReview").asBoolean());
        call(204, "DELETE", "/transactions/manual/" + manual + "/match", null);
        assertTrue(call(200, "GET", "/transactions/" + manual, null).path("entry").path("matchedBankId").isNull());
    }

    @Test
    void rulesCanBackfillButNeverOverwriteManualCategoriesOrRunForArchivedCategories() throws Exception {
        importPage(transaction("a", "35", false, "GENERAL_MERCHANDISE", "USD", "2026-12-01") + ","
                + transaction("b", "10", false, "GENERAL_MERCHANDISE", "USD", "2026-12-01"), "", "", "first");
        String food = category("Groceries");
        String household = category("Household");
        String a = bankEntryId("a"), b = bankEntryId("b");
        call(204, "PUT", "/transactions/" + a + "/classification",
                "{\"treatment\":\"PERSONAL\",\"categoryId\":\"" + household + "\"}");
        String rule = "{\"merchant\":\" PURCHASE \",\"categoryId\":\"" + food + "\",\"applyHistory\":true}";
        assertEquals(1, call(200, "POST", "/rules/preview", rule).path("matchedTransactions").asInt());
        assertTrue(call(200, "GET", "/transactions/" + b, null).path("entry").path("categoryId").isNull());
        assertEquals(1, call(200, "PUT", "/rules", rule).path("matchedTransactions").asInt());
        assertEquals(food, call(200, "GET", "/transactions/" + b, null).path("entry").path("categoryId").asText());
        assertEquals(household, call(200, "GET", "/transactions/" + a, null).path("entry").path("categoryId").asText());
        importPage(transaction("c", "9", false, "GENERAL_MERCHANDISE", "USD", "2026-12-02"), "", "", "second");
        assertEquals(food, call(200, "GET", "/transactions/" + bankEntryId("c"), null).path("entry").path("categoryId").asText());
        call(200, "PATCH", "/categories/" + food, "{\"archived\":true}");
        importPage(transaction("d", "5", false, "GENERAL_MERCHANDISE", "USD", "2026-12-03"), "", "", "third");
        assertEquals(1, call(200, "GET", "/transactions?month=2026-12&uncategorized=true", null).path("transactions").size());
    }

    void importPage(String added, String modified, String removed, String cursor) {
        when(client.call(eq("/transactions/sync"), anyMap())).thenReturn(page(added, modified, removed, cursor, false));
        service.sync("item");
    }

    String bankEntryId(String plaidId) {
        return jdbc.queryForObject("SELECT id::text FROM budget_ledger_entries WHERE plaid_id=?", String.class, plaidId);
    }

    String category(String name) throws Exception {
        return call(201, "POST", "/categories", "{\"name\":\"" + name + "\"}").path("id").asText();
    }

    String manual(String amount, String category, String date) throws Exception {
        return call(201, "POST", "/transactions/manual", """
                {"name":"Supplies","currency":"USD","amount":%s,"categoryId":"%s","date":"%s"}
                """.formatted(amount, category, date)).path("entry").path("id").asText();
    }

    int spent() throws Exception { return call(200, "GET", "/summary?month=2026-12", null).path("spent").asInt(); }

    JsonNode call(int status, String method, String path, String body) throws Exception {
        var response = request(method, path, bearer(), body);
        assertEquals(status, response.statusCode(), response.body());
        return status == 204 ? null : json.readTree(response.body());
    }
    @Test
    void createsLinkTokensForServerOwnedIdentityAndPersistsExchangesBeforeSync() {
        when(client.call(eq("/link/token/create"),anyMap())).thenAnswer(i->{
            Map<String,Object> body=i.getArgument(1);
            assertEquals(Map.of("client_user_id","personal-os-owner"),body.get("user"));
            assertEquals(List.of("transactions"),body.get("products"));
            return json.readTree("{\"link_token\":\"link\",\"expiration\":\"2026-12-06T00:00:00Z\"}");
        });
        assertEquals("link",service.linkToken().linkToken());
        when(client.call("/item/public_token/exchange",Map.of("public_token","public")))
                .thenReturn(json.readTree("{\"item_id\":\"new-item\",\"access_token\":\"private\"}"));
        assertEquals("new-item",service.exchange("public").id());
        assertEquals("private",cipher.decrypt("new-item",repository.item("new-item","sandbox").encryptedToken()));
        verify(client,never()).call(eq("/transactions/sync"),anyMap());
    }

    @Test
    void browserCanResumeOnlyItsOwnLinkFlowAndExchangeOnce() throws Exception {
        when(client.call(eq("/link/token/create"), anyMap())).thenReturn(linkReply("link-sandbox-ephemeral"));
        when(client.call("/item/public_token/exchange", Map.of("public_token", "public-sandbox-value")))
                .thenReturn(json.readTree("{\"item_id\":\"new-item\",\"access_token\":\"private-access\"}"));
        var session = browserHeaders();
        var otherSession = browserHeaders();
        assertEquals(401, request("POST", "/plaid/link-flow", bearer(), "{}").statusCode());
        assertEquals(502, requestHeaders("POST", "/plaid/link-flow", Map.of("Cookie", session.get("Cookie"),
                "X-Budget-Request", "1", "Origin", "https://www.personal-os.tech"), "{}").statusCode());
        var created = requestHeaders("POST", "/plaid/link-flow", session, "{}");
        assertEquals(200, created.statusCode(), created.body());
        var flow = json.readTree(created.body());
        assertEquals("link-sandbox-ephemeral", flow.path("linkToken").asText());
        assertNotEquals("link-sandbox-ephemeral", jdbc.queryForObject("SELECT link_token FROM budget_plaid_link_flows", String.class));
        assertEquals(flow, json.readTree(requestHeaders("GET", "/plaid/link-flow", session, null).body()));
        assertEquals(404, requestHeaders("GET", "/plaid/link-flow", otherSession, null).statusCode());
        String complete = "/plaid/link-flow/" + flow.path("id").asText() + "/complete";
        String body = "{\"publicToken\":\"public-sandbox-value\"}";
        assertEquals(404, requestHeaders("POST", complete, otherSession, body).statusCode());
        var result = requestHeaders("POST", complete, session, body);
        assertEquals(200, result.statusCode(), result.body());
        assertEquals("new-item", json.readTree(result.body()).path("itemId").asText());
        assertFalse(result.body().contains("private-access"));
        assertEquals(404, requestHeaders("POST", complete, session, body).statusCode());
        assertEquals(404, requestHeaders("GET", "/plaid/link-flow", session, null).statusCode());
        verify(client, times(1)).call(eq("/item/public_token/exchange"), anyMap());
        verify(client, never()).call(eq("/transactions/sync"), anyMap());
    }

    @Test
    void reconnectUsesTheExistingItemAndPreservesItsCursorAndHistory() throws Exception {
        importPage(transaction("existing", "15", false, "FOOD_AND_DRINK", "USD", "2026-12-01"), "", "", "original-cursor");
        reset(client);
        when(client.call(eq("/accounts/get"), anyMap())).thenThrow(new PlaidFailure("ITEM_LOGIN_REQUIRED"));
        when(client.call(eq("/link/token/create"), anyMap())).thenAnswer(call -> {
            Map<String, Object> request = call.getArgument(1);
            assertEquals("access-private", request.get("access_token"));
            assertFalse(request.containsKey("products"));
            assertEquals("https://personal-os.tech/budgeting/plaid/callback", request.get("redirect_uri"));
            return linkReply("link-sandbox-update");
        });
        when(client.call("/item/get", Map.of("access_token", "access-private")))
                .thenReturn(json.readTree("{\"item\":{\"item_id\":\"item\",\"error\":null}}"));
        var session = browserHeaders();
        assertEquals(502, requestHeaders("POST", "/plaid/items/item/sync", session, null).statusCode());
        assertTrue(repository.items("sandbox").getFirst().reconnectRequired());
        var response = requestHeaders("POST", "/plaid/link-flow", session, "{\"itemId\":\"item\"}");
        assertEquals(200, response.statusCode(), response.body());
        String id = json.readTree(response.body()).path("id").asText();
        var complete = requestHeaders("POST", "/plaid/link-flow/" + id + "/complete", session, "{}");
        assertEquals(200, complete.statusCode(), complete.body());
        assertTrue(json.readTree(complete.body()).path("reconnected").asBoolean());
        assertFalse(repository.items("sandbox").getFirst().reconnectRequired());
        assertEquals("original-cursor", repository.item("item", "sandbox").cursor());
        assertEquals(15, spent());
        verify(client, never()).call(eq("/item/public_token/exchange"), anyMap());
    }

    @Test
    void firstProductionConnectionDoesNotSeeSandboxItemsOrAllowAnotherLiveItem() {
        var liveSettings = new BudgetSettings(true, settings.apiToken(), settings.encryptionKey(), "client", "secret",
                "production", settings.ownerId(), settings.redirectUri());
        var sessions = new BudgetSessions(liveSettings, jdbc, transactionManager);
        var flows = new BudgetLinkFlows(liveSettings, sessions, cipher, new PlaidService(liveSettings, client, repository, cipher), jdbc, transactionManager);
        when(client.call(eq("/link/token/create"), anyMap())).thenReturn(linkReply("link-production-first"));
        when(client.call("/item/public_token/exchange", Map.of("public_token", "public-production-first")))
                .thenReturn(json.readTree("{\"item_id\":\"live-item\",\"access_token\":\"private-production\"}"));
        String session = sessions.start(null).getValue();
        var flow = flows.start(session, null, "https://personal-os.tech");
        flows.complete(session, flow.id(), "public-production-first");
        assertEquals(1, repository.items("sandbox").size());
        assertEquals(1, repository.items("production").size());
        var rejected = assertThrows(org.springframework.web.server.ResponseStatusException.class,
                () -> flows.start(session, null, "https://personal-os.tech"));
        assertEquals(409, rejected.getStatusCode().value());
        verify(client, times(1)).call(eq("/link/token/create"), anyMap());
    }

    private JsonNode linkReply(String token) {
        return json.readTree("{\"link_token\":\"" + token + "\",\"expiration\":\"" + java.time.Instant.now().plusSeconds(600) + "\"}");
    }

    private Map<String, String> browserHeaders() throws Exception {
        var login = requestHeaders("POST", "/session", Map.of("X-Budget-Request", "1", "Authorization", bearer()), null);
        assertEquals(200, login.statusCode());
        String cookie = login.headers().firstValue("Set-Cookie").orElseThrow().split(";", 2)[0];
        return Map.of("Cookie", cookie, "X-Budget-Request", "1", "Origin", "https://personal-os.tech");
    }
    String bearer() { return "Bearer "+"b".repeat(32); }
    HttpResponse<String> request(String method,String path,String token,String body) throws Exception {
        return requestHeaders(method, path, token == null ? Map.of() : Map.of("Authorization",token), body);
    }

    HttpResponse<String> requestHeaders(String method,String path,Map<String,String> headers,String body) throws Exception {
        var builder=HttpRequest.newBuilder(URI.create("http://127.0.0.1:"+port+"/api/budget"+path));
        headers.forEach(builder::header);
        if(body!=null) builder.header("Content-Type","application/json");
        builder.method(method,body==null?HttpRequest.BodyPublishers.noBody():HttpRequest.BodyPublishers.ofString(body));
        return HttpClient.newHttpClient().send(builder.build(),HttpResponse.BodyHandlers.ofString());
    }
}
