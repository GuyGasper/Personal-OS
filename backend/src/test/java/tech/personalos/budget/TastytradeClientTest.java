package tech.personalos.budget;

import com.sun.net.httpserver.HttpServer;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import org.junit.jupiter.api.Test;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;

class TastytradeClientTest {
    @Test
    void refreshesReadOnlyTokenAndUsesNetLiquidatingValueWithoutExposingProviderId() throws Exception {
        var calls = new ConcurrentHashMap<String, String>();
        var replies = Map.of(
                "/oauth/token", "{\"access_token\":\"test-access\"}",
                "/customers/me/accounts", """
                        {"data":{"items":[{"account":{"account-number":"TT002344","nickname":"Investing"}},
                        {"account":{"account-number":"CLOSED01","is-closed":true}}]}}
                        """,
                "/accounts/TT002344/balances?currency=USD", """
                        {"data":{"currency":"USD","cash-balance":"12.00","net-liquidating-value":"450.1234"}}
                        """);
        var server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            try (exchange) {
                String path = exchange.getRequestURI().toString();
                var headers = exchange.getRequestHeaders();
                String call = exchange.getRequestMethod() + " " + path;
                calls.put(call, new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
                if (!"personal-os/1.0".equals(headers.getFirst("User-Agent"))
                        || (!"/oauth/token".equals(path) && !"Bearer test-access".equals(headers.getFirst("Authorization")))
                        || !replies.containsKey(path)) {
                    exchange.sendResponseHeaders(400, -1);
                    return;
                }
                byte[] body = replies.get(path).getBytes(StandardCharsets.UTF_8);
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
        });
        server.start();
        try {
            var uri = URI.create("http://127.0.0.1:" + server.getAddress().getPort());
            var client = new TastytradeClient(uri, "fixture-secret", "fixture-refresh");
            var balances = client.balances();
            assertEquals(1, balances.size());
            assertEquals(new BigDecimal("450.1234"), balances.getFirst().value());
            assertEquals("2344", balances.getFirst().mask());
            assertEquals("Investing", balances.getFirst().name());
            assertNotEquals("TT002344", balances.getFirst().key());
            assertEquals(3, calls.size());
            var grant = JsonMapper.builder().build().readTree(calls.get("POST /oauth/token"));
            assertEquals("read", grant.path("scope").asText());
            assertEquals("refresh_token", grant.path("grant_type").asText());
            assertEquals("fixture-refresh", grant.path("refresh_token").asText());
            assertFalse(new TastytradeClient(uri, "", "").configured());
            assertThrows(ResponseStatusException.class, () -> new TastytradeClient(uri, "", "").balances());
        } finally {
            server.stop(0);
        }
    }
}
