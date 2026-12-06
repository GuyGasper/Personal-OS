package tech.personalos.budget;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

@Component
class PlaidClient {
    private final BudgetSettings settings;
    private final URI base;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
    private final JsonMapper json = JsonMapper.builder()
            .enable(tools.jackson.databind.DeserializationFeature.USE_BIG_DECIMAL_FOR_FLOATS).build();
    @org.springframework.beans.factory.annotation.Autowired
    PlaidClient(BudgetSettings settings) {
        this(settings, URI.create("https://" + settings.plaidEnvironment() + ".plaid.com"));
    }
    // Package-private injection for local protocol tests; never configurable from an HTTP request.
    PlaidClient(BudgetSettings settings, URI base) { this.settings = settings; this.base = base; }

    JsonNode call(String path, Map<String, ?> payload) {
        var body = new LinkedHashMap<String, Object>(payload);
        body.put("client_id", settings.plaidClientId()); body.put("secret", settings.plaidSecret());
        try {
            var request = HttpRequest.newBuilder(base.resolve(path)).timeout(Duration.ofSeconds(30))
                    .header("Content-Type", "application/json").header("Plaid-Version", "2020-09-14")
                    .POST(HttpRequest.BodyPublishers.ofString(json.writeValueAsString(body))).build();
            var response = http.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() != 200) {
                String code = "PLAID_UNAVAILABLE";
                try {
                    String upstream = json.readTree(response.body()).path("error_code").asText();
                    if (java.util.Set.of("ITEM_LOGIN_REQUIRED", "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
                            "PRODUCT_NOT_READY", "RATE_LIMIT_EXCEEDED", "INVALID_PUBLIC_TOKEN",
                            "INVALID_API_KEYS", "UNAUTHORIZED_ENVIRONMENT").contains(upstream)) code = upstream;
                } catch (Exception ignored) { /* Never include Plaid response bodies or secrets in errors. */ }
                throw new PlaidFailure(code);
            }
            return json.readTree(response.body());
        } catch (PlaidFailure e) { throw e;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt(); throw new PlaidFailure("PLAID_INTERRUPTED");
        } catch (Exception e) { throw new PlaidFailure("PLAID_UNAVAILABLE"); }
    }
}

class PlaidFailure extends RuntimeException {
    PlaidFailure(String code) { super(code); }
}
