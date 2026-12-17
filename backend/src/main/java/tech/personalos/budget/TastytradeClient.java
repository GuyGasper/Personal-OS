package tech.personalos.budget;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

@Component
class TastytradeClient {
    private final URI base;
    private final String clientSecret;
    private final String refreshToken;
    private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
    private final JsonMapper json = JsonMapper.builder().build();

    @Autowired
    TastytradeClient(BudgetSettings settings, @Value("${budget.tastytrade-client-secret}") String clientSecret,
                     @Value("${budget.tastytrade-refresh-token}") String refreshToken) {
        this(URI.create("production".equals(settings.plaidEnvironment())
                ? "https://api.tastyworks.com" : "https://api.cert.tastyworks.com"), clientSecret, refreshToken);
    }

    TastytradeClient(URI base, String clientSecret, String refreshToken) {
        this.base = base;
        this.clientSecret = clientSecret.strip();
        this.refreshToken = refreshToken.strip();
    }

    boolean configured() { return !clientSecret.isEmpty() && !refreshToken.isEmpty(); }

    List<Balance> balances() {
        if (!configured()) throw new ResponseStatusException(HttpStatus.CONFLICT, "Configure the tastytrade connection first.");
        try {
            String tokenBody = json.writeValueAsString(Map.of("grant_type", "refresh_token", "scope", "read",
                    "client_secret", clientSecret, "refresh_token", refreshToken));
            HttpRequest auth = request("/oauth/token").header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(tokenBody)).build();
            String token = send(auth).path("access_token").asText("");
            if (token.isBlank()) throw unavailable();
            JsonNode items = read("/customers/me/accounts", token).path("items");
            if (!items.isArray()) throw unavailable();
            var balances = new ArrayList<Balance>();
            for (JsonNode item : items) {
                JsonNode account = item.path("account");
                if (account.path("is-closed").asBoolean(false)) continue;
                String number = account.path("account-number").asText();
                if (!number.matches("[A-Za-z0-9_-]{1,40}")) throw unavailable();
                JsonNode balance = read("/accounts/" + number + "/balances?currency=USD", token);
                if (!"USD".equals(balance.path("currency").asText())) throw unavailable();
                String amount = balance.path("net-liquidating-value").asText();
                if (!amount.matches("-?[0-9]{1,15}(\\.[0-9]{1,12})?")) throw unavailable();
                var value = new BigDecimal(amount).setScale(4, RoundingMode.HALF_UP);
                if (value.precision() > 19) throw unavailable();
                String key = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(number.getBytes(StandardCharsets.UTF_8)));
                String nickname = account.path("nickname").asText("").strip().replace("\0", "");
                String name = nickname.isBlank() ? "tastytrade" : nickname;
                balances.add(new Balance(key, name, number.substring(Math.max(0, number.length() - 4)), value));
            }
            return balances;
        } catch (InterruptedException failure) {
            Thread.currentThread().interrupt();
            throw unavailable();
        } catch (Exception failure) {
            // Never return or log credentials, account numbers, or upstream response bodies.
            throw unavailable();
        }
    }

    private HttpRequest.Builder request(String path) {
        return HttpRequest.newBuilder(base.resolve(path)).timeout(Duration.ofSeconds(10))
                .header("User-Agent", "personal-os/1.0").header("Accept", "application/json");
    }

    private JsonNode read(String path, String token) throws Exception {
        return send(request(path).header("Authorization", "Bearer " + token).GET().build()).path("data");
    }

    private JsonNode send(HttpRequest request) throws Exception {
        var response = http.send(request, HttpResponse.BodyHandlers.ofString());
        if (response.statusCode() != 200) throw unavailable();
        return json.readTree(response.body());
    }

    private static ResponseStatusException unavailable() {
        return new ResponseStatusException(HttpStatus.BAD_GATEWAY, "Could not refresh tastytrade balances.");
    }

    record Balance(String key, String name, String mask, BigDecimal value) {}
}
