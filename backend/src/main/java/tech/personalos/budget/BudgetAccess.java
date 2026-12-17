package tech.personalos.budget;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import jakarta.servlet.http.Cookie;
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
    private final BudgetSessions sessions;

    BudgetAccess(BudgetSettings settings, BudgetSessions sessions) {
        this.settings = settings;
        this.sessions = sessions;
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        registry.addInterceptor(new HandlerInterceptor() {
            @Override
            public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
                if (!(handler instanceof HandlerMethod method)) return true;
                boolean sessionRoute = method.getBeanType() == BudgetSessionController.class;
                if (!sessionRoute && method.getBeanType() != BudgetController.class && method.getBeanType() != NetWorthController.class)
                    return true;
                response.setHeader("Cache-Control", "no-store");
                if (!settings.enabled()) return reject(response, 404);

                boolean read = "GET".equals(request.getMethod()) || "HEAD".equals(request.getMethod());
                String authorization = request.getHeader("Authorization");
                if (sessionRoute && !read) {
                    if (!sameOriginMutation(request)) return reject(response, 403);
                    return "DELETE".equals(request.getMethod()) || validBearer(authorization) || reject(response, 401);
                }

                if (!sessionRoute && validBearer(authorization)) return true;
                if (!sessions.valid(sessionCookie(request))) return reject(response, 401);
                if (!read && !sameOriginMutation(request)) return reject(response, 403);
                return true;
            }
        });
    }

    private boolean validBearer(String authorization) {
        return authorization != null && MessageDigest.isEqual(("Bearer " + settings.apiToken()).getBytes(StandardCharsets.UTF_8),
                authorization.getBytes(StandardCharsets.UTF_8));
    }

    private static boolean sameOriginMutation(HttpServletRequest request) {
        // The custom header requires a CORS preflight from another origin. Budget routes do not allow CORS.
        String site = request.getHeader("Sec-Fetch-Site");
        return "1".equals(request.getHeader("X-Budget-Request")) && (site == null || "same-origin".equals(site));
    }

    private static String sessionCookie(HttpServletRequest request) {
        if (request.getCookies() == null) return null;
        for (Cookie cookie : request.getCookies()) {
            if (BudgetSessions.COOKIE_NAME.equals(cookie.getName())) return cookie.getValue();
        }
        return null;
    }

    private static boolean reject(HttpServletResponse response, int status) {
        response.setStatus(status);
        return false;
    }
}
