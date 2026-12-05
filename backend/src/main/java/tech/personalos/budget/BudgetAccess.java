package tech.personalos.budget;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

@Configuration(proxyBeanMethods = false)
class BudgetAccess implements WebMvcConfigurer {
    private final BudgetSettings settings;

    BudgetAccess(BudgetSettings settings) { this.settings = settings; }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new HandlerInterceptor() {
            @Override
            public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
                if (!(handler instanceof HandlerMethod method) || method.getBeanType() != BudgetController.class) return true;
                response.setHeader("Cache-Control", "no-store");
                if (!settings.enabled()) {
                    response.setStatus(404);
                    return false;
                }
                String authorization = request.getHeader("Authorization");
                if (authorization == null || !MessageDigest.isEqual(
                        ("Bearer " + settings.apiToken()).getBytes(StandardCharsets.UTF_8),
                        authorization.getBytes(StandardCharsets.UTF_8))) {
                    response.setStatus(401);
                    return false;
                }
                return true;
            }
        });
    }
}
