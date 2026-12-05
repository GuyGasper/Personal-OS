package tech.personalos.budget;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.Map;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;

class PlaidClientTest {
    static BudgetSettings settings() {
        return new BudgetSettings(true,"b".repeat(32),Base64.getEncoder().encodeToString(new byte[32]),
                "client","secret","sandbox","owner", "");
    }
    @Test
    void postsCredentialsInJsonAndSanitizesErrors() throws Exception {
        var server=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
        var captured=new AtomicReference<String>();
        server.createContext("/link/token/create", e -> {
            captured.set(new String(e.getRequestBody().readAllBytes(),StandardCharsets.UTF_8));
            byte[] body="{\"link_token\":\"link-test\"}".getBytes(StandardCharsets.UTF_8);
            e.sendResponseHeaders(200,body.length); e.getResponseBody().write(body); e.close();
        });
        server.createContext("/error", e -> {
            byte[] body="{\"error_code\":\"ITEM_LOGIN_REQUIRED\",\"error_message\":\"private bank details\"}".getBytes();
            e.sendResponseHeaders(400,body.length); e.getResponseBody().write(body); e.close();
        });
        server.createContext("/unknown", e -> {
            byte[] body="{\"error_code\":\"secret-access-token\"}".getBytes();
            e.sendResponseHeaders(500,body.length); e.getResponseBody().write(body); e.close();
        });
        server.start();
        try {
            var client=new PlaidClient(settings(),URI.create("http://127.0.0.1:"+server.getAddress().getPort()));
            assertEquals("link-test",client.call("/link/token/create",Map.of("test","a&b")).path("link_token").asText());
            var request=JsonMapper.builder().build().readTree(captured.get());
            assertEquals("client",request.path("client_id").asText());
            assertEquals("secret",request.path("secret").asText());
            assertEquals("a&b",request.path("test").asText());
            assertEquals("ITEM_LOGIN_REQUIRED",assertThrows(PlaidFailure.class,()->client.call("/error",Map.of())).getMessage());
            assertEquals("PLAID_UNAVAILABLE",assertThrows(PlaidFailure.class,()->client.call("/unknown",Map.of())).getMessage());
        } finally { server.stop(0); }
    }
    @Test
    void encryptsWithRandomNoncesAndAuthenticatesTheItem() {
        var cipher=new BudgetTokenCipher(settings());
        String first=cipher.encrypt("item","access-secret"),second=cipher.encrypt("item","access-secret");
        assertNotEquals(first,second);
        assertFalse(first.contains("access-secret"));
        assertEquals("access-secret",cipher.decrypt("item",first));
        assertThrows(IllegalStateException.class,()->cipher.decrypt("other-item",first));
        assertThrows(IllegalStateException.class,()->cipher.decrypt("item","broken"));
    }
    @Test
    void invalidEnabledConfigurationFailsClosed() {
        assertThrows(IllegalArgumentException.class,()->new BudgetSettings(true,"short","","client","secret","sandbox","owner",""));
        assertThrows(IllegalArgumentException.class,()->new BudgetTokenCipher(new BudgetSettings(true,"x".repeat(32),
                "invalid","client","secret","sandbox","owner","")));
    }
}
