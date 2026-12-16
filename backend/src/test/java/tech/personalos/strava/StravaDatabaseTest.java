package tech.personalos.strava;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Instant;
import java.util.List;
import javax.sql.DataSource;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.postgresql.PostgreSQLContainer;
import tools.jackson.databind.json.JsonMapper;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

@Testcontainers
@SpringBootTest(webEnvironment=SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties={"strava.read-token=rrrrrrrrrrrrrrrrrrrrrrrrrrrrrrrr",
                "STRAVA_WEBHOOK_TOKEN=wwwwwwwwwwwwwwwwwwwwwwwwwwwwwwww", "STRAVA_WEBHOOK_SUBSCRIPTION_ID=17"})
class StravaDatabaseTest {
    @Container
    static final PostgreSQLContainer database = new PostgreSQLContainer("postgres:16.15-bookworm")
            .withDatabaseName("personal_os").withUsername("postgres").withPassword("test-admin-only")
            .withInitScript("database-test-init.sql");
    @DynamicPropertySource
    static void databaseProperties(DynamicPropertyRegistry properties) {
        properties.add("spring.datasource.url", database::getJdbcUrl);
        properties.add("spring.datasource.username", () -> "personal_os");
        properties.add("spring.datasource.password", () -> "local-personal-os-only");
    }
    @Autowired StravaRepository repository;
    @Autowired JdbcTemplate jdbc;
    @Autowired DataSource dataSource;
    @LocalServerPort int port;
    final JsonMapper json = JsonMapper.builder().build();
    final Instant cutoff = Instant.parse("2026-10-29T12:00:00Z");

    @BeforeEach
    void clear() {
        jdbc.update("DELETE FROM strava_activities");
        jdbc.update("DELETE FROM strava_sync_state");
        jdbc.update("DELETE FROM strava_shoes");
        repository.initialize(42);
    }
    StravaRepository.Activity activity(long id, String name, String date) {
        return new StravaRepository.Activity(id, 42, name, "Run", Instant.parse(date),
                5000, 1500, 1550, 10, null, null, 3.3);
    }
    @Test
    void atomicallyUpsertsAndReconcilesDeletedActivitiesOnlyInCompletedInterval() {
        var old = activity(1, "Old", "2020-01-01T12:00:00Z");
        var recent = activity(2, "Recent", "2026-10-15T12:00:00Z");
        repository.snapshot(List.of(old, recent), null, cutoff, cutoff, true);
        repository.snapshot(List.of(activity(2, "Renamed", "2026-10-15T12:00:00Z")),
                cutoff.minusSeconds(30 * 86400), cutoff, cutoff.plusSeconds(1), false);
        assertEquals(2, repository.count());
        assertEquals("Renamed", repository.activities(1, 0).getFirst().name());
        assertEquals(1, repository.activities(1, 1).getFirst().id());
        repository.snapshot(List.of(), cutoff.minusSeconds(30 * 86400), cutoff, cutoff.plusSeconds(2), false);
        assertEquals(1, repository.count());
        repository.snapshot(List.of(), null, cutoff, cutoff.plusSeconds(3), true);
        assertEquals(0, repository.count());
        assertEquals(cutoff, repository.state().lastFullSyncAt());
    }
    @Test
    void failureOnLaterPageRetainsTheLastGoodSnapshotAndNewRefreshToken() throws Exception {
        repository.snapshot(List.of(activity(1, "Cached", "2026-10-01T12:00:00Z")), null, cutoff, cutoff, true);
        jdbc.update("UPDATE strava_sync_state SET last_full_sync_at=NULL");
        var settings = StravaSyncTest.settings(2);
        var cipher = new TokenCipher(settings);
        var client = mock(StravaClient.class);
        when(client.refresh("seed-refresh")).thenReturn(json.readTree("""
                {"access_token":"access","refresh_token":"new-refresh","expires_at":9999999999}
                """));
        when(client.athlete("access")).thenReturn(json.readTree("{\"id\":42}"));
        var page = json.readTree("[" + String.join(",", java.util.Collections.nCopies(200, StravaSyncTest.activity(2))) + "]");
        when(client.activities(eq("access"), isNull(), any(), eq(1))).thenReturn(page);
        when(client.activities(eq("access"), isNull(), any(), eq(2))).thenThrow(new StravaFailure("RATE_LIMITED"));
        assertThrows(StravaFailure.class, () -> new StravaSync(settings, repository, client, cipher, dataSource).run());
        assertEquals(1, repository.count());
        assertEquals("Cached", repository.activities(50, 0).getFirst().name());
        assertEquals("new-refresh", cipher.decrypt(repository.state().refreshToken()));
        assertEquals(cutoff, repository.state().lastSuccessAt());
        assertEquals("RATE_LIMITED", repository.state().lastError());
        // Verify the session lock was released even on failure.
        try (var connection = dataSource.getConnection(); var statement = connection.createStatement()) {
            try (var result = statement.executeQuery("SELECT pg_try_advisory_lock(1937011318, 1)")) {
                assertTrue(result.next());
                assertTrue(result.getBoolean(1));
            }
            statement.execute("SELECT pg_advisory_unlock(1937011318, 1)");
        }
    }
    @Test
    void revokedConnectionCannotBeRepopulatedByAnInFlightImport() {
        repository.snapshot(List.of(activity(1, "Cached", "2026-10-01T12:00:00Z")), null, cutoff, cutoff, true);
        repository.tokens("encrypted-access", "encrypted-refresh", cutoff);
        repository.revoke();
        assertEquals(0, repository.count());
        assertNull(repository.state().refreshToken());
        assertThrows(StravaFailure.class, () -> repository.snapshot(
                List.of(activity(2, "Late", "2026-10-02T12:00:00Z")), null, cutoff, cutoff, true));
        assertThrows(StravaFailure.class, () -> repository.tokens("late", "late", cutoff));
    }
    HttpResponse<String> request(String path, String token, String body) throws Exception {
        var builder = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path));
        if (token != null) builder.header("Authorization", token);
        if (body != null) builder.header("Content-Type", "application/json").POST(HttpRequest.BodyPublishers.ofString(body));
        return HttpClient.newHttpClient().send(builder.build(), HttpResponse.BodyHandlers.ofString());
    }
    @Test
    void servesOnlyDatabaseDataAndNeverSerializesCredentials() throws Exception {
        repository.snapshot(List.of(activity(1, "Cached", "2026-10-01T12:00:00Z")), null, cutoff, cutoff, true);
        repository.tokens("secret-access", "secret-refresh", cutoff);
        assertEquals(401, request("/api/strava/activities", null, null).statusCode());
        String bearer = "Bearer " + "r".repeat(32);
        var activities = request("/api/strava/activities?limit=1", bearer, null);
        assertEquals(200, activities.statusCode());
        assertEquals("no-store", activities.headers().firstValue("Cache-Control").orElseThrow());
        assertEquals("Cached", json.readTree(activities.body()).path("activities").get(0).path("name").asText());
        assertFalse(request("/api/strava/sync", bearer, null).body().contains("secret-"));
        assertEquals(400, request("/api/strava/activities?limit=201", bearer, null).statusCode());
        assertEquals(400, request("/api/strava/activities?offset=-1", bearer, null).statusCode());
    }
    @Test
    void publicMileageReadsOnlyRunningDistancesInsideTheLocalWindow() throws Exception {
        var zone = java.time.ZoneId.of("America/Chicago");
        var start = java.time.LocalDate.of(2025, 11, 3);
        var end = java.time.LocalDate.of(2026, 11, 2);
        var boundary = Instant.parse("2026-11-03T06:00:00Z");
        repository.snapshot(List.of(
                activity(1, "Private run name", "2025-11-03T06:00:00Z"),
                activity(2, "Too early", "2025-11-03T05:59:59Z"),
                activity(3, "Too late", "2026-11-03T06:00:00Z"),
                new StravaRepository.Activity(4, 42, "Private ride", "Ride", Instant.parse("2026-11-02T12:00:00Z"),
                        99999, 1000, 1000, 0, null, null, null),
                new StravaRepository.Activity(5, 42, "Private trail", "TrailRun", Instant.parse("2026-11-02T12:00:00Z"),
                        1609.344, 1000, 1000, 0, null, null, null),
                new StravaRepository.Activity(6, 42, "Private virtual", "VirtualRun", Instant.parse("2026-11-02T13:00:00Z"),
                        3218.688, 1000, 1000, 0, null, null, null)), null, boundary, boundary, true);
        var runs = repository.runningDistances(start.atStartOfDay(zone).toInstant(), end.plusDays(1).atStartOfDay(zone).toInstant());
        assertEquals(3, runs.size());
        var mileage = RunningController.summarize(runs, zone, start, end);
        assertEquals(5000, mileage.days().getFirst().distanceMeters());
        assertEquals(4828.032, mileage.days().getLast().distanceMeters(), 0.0001);

        var response = request("/api/running/mileage?timezone=America%2FChicago", null, null);
        assertEquals(200, response.statusCode());
        var body = json.readTree(response.body());
        assertEquals(365, body.path("days").size());
        assertEquals(4, body.size());
        assertEquals(2, body.path("days").get(0).size());
        assertFalse(response.body().contains("Private"));
        assertFalse(response.body().contains("athleteId"));
        assertFalse(response.body().contains("heartrate"));
        assertFalse(response.body().contains("token"));
        assertEquals(401, request("/api/strava/activities", null, null).statusCode());
        assertEquals(401, request("/api/strava/sync", null, null).statusCode());
        assertEquals(400, request("/api/running/mileage?timezone=invalid", null, null).statusCode());
        var custom = request("/api/running/mileage?timezone=America%2FChicago&startDate=2026-11-01&endDate=2026-11-02", null, null);
        assertEquals(200, custom.statusCode());
        var selected = json.readTree(custom.body());
        assertEquals(2, selected.path("days").size());
        assertEquals(0, selected.path("days").get(0).path("distanceMeters").asDouble());
        assertEquals(4828.032, selected.path("days").get(1).path("distanceMeters").asDouble(), 0.0001);
        for (var query : List.of("startDate=2026-11-01", "startDate=2026-11-02&endDate=2026-11-01",
                "startDate=2026-02-30&endDate=2026-03-01", "startDate=1900-01-01&endDate=2026-11-02"))
            assertEquals(400, request("/api/running/mileage?" + query, null, null).statusCode());
    }
    @Test
    void runsTheActualNonWebJobAndReturnsAfterClosingItsContext() throws Exception {
        var server = com.sun.net.httpserver.HttpServer.create(new java.net.InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/token", exchange -> {
            byte[] body = "{\"access_token\":\"access\",\"refresh_token\":\"rotated\",\"expires_at\":9999999999}".getBytes();
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.createContext("/athlete", exchange -> {
            byte[] body = "{\"id\":42}".getBytes();
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.createContext("/athlete/activities", exchange -> {
            byte[] body = ("[" + StravaSyncTest.activity(1) + "]").getBytes();
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        server.start();
        try {
            String base = "http://127.0.0.1:" + server.getAddress().getPort();
            assertTimeoutPreemptively(java.time.Duration.ofSeconds(30), () -> tech.personalos.PersonalOsApplication.main(new String[]{
                    "--spring.profiles.active=strava-sync",
                    "--spring.datasource.url=" + database.getJdbcUrl(),
                    "--spring.datasource.username=personal_os", "--spring.datasource.password=local-personal-os-only",
                    "--strava.athlete-id=42", "--strava.client-id=client", "--strava.client-secret=test",
                    "--strava.refresh-token=seed-refresh", "--strava.token-encryption-key=" + StravaSyncTest.settings(2).tokenEncryptionKey(),
                    "--strava.api-base-url=" + base, "--strava.token-url=" + base + "/token"}));
            assertEquals(1, repository.count());
            assertNotNull(repository.state().lastFullSyncAt());
            assertEquals("rotated", new TokenCipher(StravaSyncTest.settings(2)).decrypt(repository.state().refreshToken()));
        } finally { server.stop(0); }
    }

    @Test
    void webhookAuthenticatesAndImmediatelyPurgesOnDeauthorization() throws Exception {
        String path = "/api/strava/webhook/" + "w".repeat(32);
        String event = """
                {"subscription_id":17,"owner_id":42,"object_type":"athlete","updates":{"authorized":"false"}}
                """;
        assertEquals(404, request("/api/strava/webhook/wrong", null, event).statusCode());
        assertEquals(403, request(path, null, event.replace("17", "18")).statusCode());
        assertFalse(repository.state().authorizationRequired());
        assertEquals(200, request(path + "?hub.mode=subscribe&hub.verify_token=" + "w".repeat(32) + "&hub.challenge=test",
                null, null).statusCode());
        repository.snapshot(List.of(activity(1, "Cached", "2026-10-01T12:00:00Z")), null, cutoff, cutoff, true);
        assertEquals(200, request(path, null, event).statusCode());
        assertTrue(repository.state().authorizationRequired());
        assertEquals(0, repository.count());
    }
    @Test
    void shoeImportsReplaceTheActiveListRetainLastGoodDataOnFailureAndPurgeOnRevocation() throws Exception {
        var initial = request("/api/running/shoes", null, null);
        assertEquals(200, initial.statusCode());
        assertEquals("not_synced", json.readTree(initial.body()).path("status").asText());
        repository.shoeSnapshot(List.of(new StravaRepository.Shoe("g1", "Daily", 160934.4, true),
                new StravaRepository.Shoe("g2", "Tempo", 250000, false),
                new StravaRepository.Shoe("g3", "Long", 640000, false),
                new StravaRepository.Shoe("g4", "Retiring", 700000, false)), cutoff);
        repository.shoeSnapshot(repository.shoes().stream().filter(shoe -> !shoe.id().equals("g4")).toList(), cutoff.plusSeconds(1));
        assertEquals(3, repository.shoes().size());
        var response = request("/api/running/shoes", null, null);
        var body = json.readTree(response.body());
        assertEquals("ready", body.path("status").asText());
        assertEquals(3, body.path("shoes").size());
        assertEquals("Daily", body.path("shoes").get(0).path("name").asText());
        assertEquals(160934.4, body.path("shoes").get(0).path("distanceMeters").asDouble());
        assertFalse(response.body().contains("athleteId"));
        assertFalse(response.body().contains("token"));
        assertEquals("no-store", response.headers().firstValue("Cache-Control").orElseThrow());
        repository.shoeFailure("PROFILE_SCOPE_REQUIRED");
        assertEquals("profile_access_required", json.readTree(request("/api/running/shoes", null, null).body()).path("status").asText());
        assertEquals(3, repository.shoes().size());
        assertEquals(cutoff.plusSeconds(1), repository.shoeStatus().updatedAt());
        assertThrows(Exception.class, () -> repository.shoeSnapshot(List.of(
                new StravaRepository.Shoe("g1", "First", 10, false), new StravaRepository.Shoe("g1", "Duplicate", 20, false)), cutoff.plusSeconds(2)));
        assertEquals(3, repository.shoes().size());
        repository.shoeSnapshot(List.of(), cutoff.plusSeconds(3));
        assertEquals(0, repository.shoes().size());
        repository.shoeSnapshot(List.of(new StravaRepository.Shoe("g1", "Daily", 160934.4, true)), cutoff.plusSeconds(4));
        repository.revoke();
        assertEquals(0, repository.shoes().size());
        assertEquals("authorization_required", json.readTree(request("/api/running/shoes", null, null).body()).path("status").asText());
        assertThrows(StravaFailure.class, () -> repository.shoeSnapshot(List.of(new StravaRepository.Shoe("g1", "Late", 20, false)), cutoff));
    }
}
