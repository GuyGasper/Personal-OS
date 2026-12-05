package tech.personalos.budget;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

@ConfigurationProperties("budget")
public record BudgetSettings(@DefaultValue("false") boolean enabled,
        @DefaultValue("") String apiToken, @DefaultValue("") String encryptionKey,
        @DefaultValue("") String plaidClientId, @DefaultValue("") String plaidSecret,
        @DefaultValue("sandbox") String plaidEnvironment,
        @DefaultValue("personal-os-owner") String ownerId,
        @DefaultValue("") String redirectUri) {
    public BudgetSettings {
        if (enabled && (apiToken.length() < 32 || plaidClientId.isBlank() || plaidSecret.isBlank()
                || ownerId.isBlank() || !java.util.Set.of("sandbox", "production").contains(plaidEnvironment)))
            throw new IllegalArgumentException("Invalid budgeting configuration; see the Budgeting API section of the README");
    }
}
