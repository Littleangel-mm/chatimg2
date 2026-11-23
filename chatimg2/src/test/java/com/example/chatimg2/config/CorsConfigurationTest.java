package com.example.chatimg2.config;

import org.junit.jupiter.api.Test;
import org.springframework.http.HttpHeaders;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.bind.annotation.PatchMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.mock.web.MockServletContext;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.annotation.Import;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

class CorsConfigurationTest {
    @Configuration
    @EnableWebMvc
    @Import({WebConf.class, PatchEndpoint.class})
    static class Config { }

    @RestController
    static class PatchEndpoint {
        @PatchMapping("/api/chat/conversations/test")
        String update() { return "ok"; }
    }

    @Test
    void allowsWebsitePatchPreflightAndActualRequestButRejectsOtherOrigins() throws Exception {
        try (var context = new AnnotationConfigWebApplicationContext()) {
            context.setServletContext(new MockServletContext());
            context.register(Config.class);
            context.refresh();
            MockMvc mvc = MockMvcBuilders.webAppContextSetup(context).build();
            mvc.perform(options("/api/chat/conversations/test")
                            .header(HttpHeaders.ORIGIN, "https://chatimg2.cn")
                            .header(HttpHeaders.ACCESS_CONTROL_REQUEST_METHOD, "PATCH")
                            .header(HttpHeaders.ACCESS_CONTROL_REQUEST_HEADERS, "authorization,content-type"))
                    .andExpect(status().isOk())
                    .andExpect(header().string(HttpHeaders.ACCESS_CONTROL_ALLOW_ORIGIN, "https://chatimg2.cn"))
                    .andExpect(header().string(HttpHeaders.ACCESS_CONTROL_ALLOW_METHODS,
                            org.hamcrest.Matchers.containsString("PATCH")));
            mvc.perform(patch("/api/chat/conversations/test")
                            .header(HttpHeaders.ORIGIN, "https://chatimg2.cn"))
                    .andExpect(status().isOk()).andExpect(content().string("ok"));
            mvc.perform(options("/api/chat/conversations/test")
                            .header(HttpHeaders.ORIGIN, "https://untrusted.example")
                            .header(HttpHeaders.ACCESS_CONTROL_REQUEST_METHOD, "PATCH"))
                    .andExpect(status().isForbidden());
        }
    }
}
