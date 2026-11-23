package com.example.chatimg2.controller;

import com.example.chatimg2.entity.UserAccount;
import com.example.chatimg2.repository.GenerationRecordRepository;
import com.example.chatimg2.repository.UserAccountRepository;
import com.example.chatimg2.service.AuthService;
import com.example.chatimg2.service.AsyncGenerationExecutor;
import com.example.chatimg2.service.KeyService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
@Transactional
class MultiImageGenerationTest {
    @Autowired MockMvc mvc;
    @Autowired AuthService auth;
    @Autowired KeyService keys;
    @Autowired UserAccountRepository users;
    @Autowired GenerationRecordRepository records;
    @Autowired ObjectMapper json;
    @Autowired jakarta.persistence.EntityManager entityManager;
    @MockitoBean AsyncGenerationExecutor executor;

    private MockMultipartFile file(String name) {
        return new MockMultipartFile(name, "sample.png", "image/png",
                new byte[]{(byte) 0x89, 0x50, 0x4e, 0x47, 1});
    }

    private UserAccount user() {
        var user = new UserAccount();
        user.setEmail(UUID.randomUUID() + "@qq.com");
        return users.saveAndFlush(user);
    }

    @Test
    void rejectsAnonymousAndInvalidTokenAndInvalidKey() throws Exception {
        long before = records.count();
        for (String token : List.of("", "Bearer invalid")) {
            mvc.perform(multipart("/api/user/generate").file(file("sourceImages")).file(file("sourceImages"))
                    .param("prompt", "combine").header("Authorization", token))
                    .andExpect(jsonPath("$.code").value(401));
        }
        mvc.perform(multipart("/api/user/generate").file(file("sourceImages"))
                .param("prompt", "combine").param("keyCode", "INVALID"))
                .andExpect(jsonPath("$.code").value(401));
        assertThat(records.count()).isEqualTo(before);
    }

    @Test
    void persistsBothReferencesAndChargesOnceAndPreventsOtherUserReading() throws Exception {
        var owner = user();
        String token = auth.createUserSession(owner).getToken();
        String message = UUID.randomUUID().toString();
        var response = mvc.perform(multipart("/api/user/generate")
                .file(file("sourceImages")).file(file("sourceImages"))
                .param("prompt", "combine").param("clientMessageId", message).param("model", "gpt-image-2.5-sunburst")
                .header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(200))
                .andExpect(jsonPath("$.data.sourceImagePaths.length()").value(2))
                .andReturn();
        int id = json.readTree(response.getResponse().getContentAsString()).path("data").path("id").asInt();
        records.flush();
        entityManager.clear();
        var saved = records.findById(id).orElseThrow();
        assertThat(saved.getSourceImagePaths()).hasSize(2);
        assertThat(saved.getModel()).isEqualTo("gpt-image-2.5-sunburst");
        org.mockito.Mockito.verify(executor).runGeneration(
                org.mockito.ArgumentMatchers.eq(id), org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.isNull(), org.mockito.ArgumentMatchers.eq(owner.getId()),
                org.mockito.ArgumentMatchers.eq("combine"), org.mockito.ArgumentMatchers.eq("img2img"),
                org.mockito.ArgumentMatchers.anyString(), org.mockito.ArgumentMatchers.anyString(),
                org.mockito.ArgumentMatchers.eq("gpt-image-2.5-sunburst"));
        assertThat(saved.getSourceImagePath()).isEqualTo(saved.getSourceImagePaths().get(0));
        var chat = Map.of("conversations", List.of(Map.of(
                "clientId", "multi-chat", "type", "img2img", "title", "combine",
                "createdAt", System.currentTimeMillis(), "updatedAt", System.currentTimeMillis(),
                "messages", List.of(
                    Map.of("clientId", "input", "role", "user", "content", "combine", "createdAt", System.currentTimeMillis()),
                    Map.of("clientId", message, "role", "assistant", "recordId", id, "createdAt", System.currentTimeMillis() + 1)))));
        var created = mvc.perform(post("/api/chat/conversations").header("Authorization", "Bearer " + token)
                .contentType("application/json").content("{\"type\":\"img2img\",\"title\":\"combine\"}"))
                .andExpect(status().isOk()).andReturn();
        String conversationId = json.readTree(created.getResponse().getContentAsString()).path("data").path("clientId").asText();
        var conversation = json.valueToTree(chat).path("conversations").get(0);
        mvc.perform(post("/api/chat/conversations/" + conversationId + "/messages")
                .header("Authorization", "Bearer " + token)
                .contentType("application/json").content(json.writeValueAsString(conversation)))
                .andExpect(jsonPath("$.code").value(200));
        mvc.perform(get("/api/chat/sync").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.conversations[0].messages[1].recordSourceImagePaths.length()").value(2));
        mvc.perform(multipart("/api/user/generate").file(file("sourceImages")).file(file("sourceImages"))
                .param("prompt", "combine").param("clientMessageId", message).param("model", "gpt-image-2.5-flare")
                .header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.id").value(id))
                .andExpect(jsonPath("$.data.model").value("gpt-image-2.5-sunburst"));
        assertThat(users.findById(owner.getId()).orElseThrow().getUsedCredits()).isEqualTo(20);
        String other = auth.createUserSession(user()).getToken();
        mvc.perform(get("/api/user/generate/" + id).header("Authorization", "Bearer " + other))
                .andExpect(jsonPath("$.code").value(400))
                .andExpect(jsonPath("$.data").isEmpty());
    }

    @Test
    void validKeySupportsMultipleFiles() throws Exception {
        var key = keys.createKey(100);
        mvc.perform(multipart("/api/user/generate").file(file("sourceImages")).file(file("sourceImages"))
                .param("prompt", "combine").param("keyCode", key.getKeyCode()))
                .andExpect(jsonPath("$.code").value(200))
                .andExpect(jsonPath("$.data.sourceImagePaths.length()").value(2));
    }

    @Test
    void acceptsFourImagesAndRejectsOversizedImage() throws Exception {
        String token = auth.createUserSession(user()).getToken();
        mvc.perform(multipart("/api/user/generate")
                .file(file("sourceImages")).file(file("sourceImages"))
                .file(file("sourceImages")).file(file("sourceImages"))
                .param("prompt", "combine").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.sourceImagePaths.length()").value(4));
        var oversized = new MockMultipartFile("sourceImages", "large.png", "image/png", new byte[]{1}) {
            @Override public long getSize() { return 20L * 1024 * 1024 + 1; }
        };
        mvc.perform(multipart("/api/user/generate").file(oversized)
                .param("prompt", "combine").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(400));
    }

    @Test
    void rejectsExcessOrEmptyOrInvalidSecondImageWithoutCharging() throws Exception {
        var owner = user();
        String token = auth.createUserSession(owner).getToken();
        var excessive = multipart("/api/user/generate");
        excessive.param("prompt", "combine").header("Authorization", "Bearer " + token);
        for (int i = 0; i < 5; i++) excessive.file(file("sourceImages"));
        mvc.perform(excessive).andExpect(jsonPath("$.code").value(400));
        mvc.perform(multipart("/api/user/generate").param("prompt", "combine")
                .header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(400));
        mvc.perform(multipart("/api/user/generate").file(file("sourceImages"))
                .file(new MockMultipartFile("sourceImages", "bad.png", "image/png", new byte[]{1, 2, 3}))
                .param("prompt", "combine").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(400));
        assertThat(users.findById(owner.getId()).orElseThrow().getUsedCredits()).isZero();
    }

    @Test
    void supportsJsonMultipleAndLegacySingle() throws Exception {
        String token = auth.createUserSession(user()).getToken();
        String image = "iVBORwE=";
        for (var payload : List.of(
                Map.of("prompt", "combine", "type", "img2img", "sourceImages", List.of(image, image), "model", "gpt-image-2.5-flare"),
                Map.of("prompt", "edit", "type", "img2img", "sourceImage", image))) {
            mvc.perform(post("/api/user/generate").contentType("application/json")
                    .header("Authorization", "Bearer " + token).content(json.writeValueAsString(payload)))
                    .andExpect(jsonPath("$.code").value(200))
                    .andExpect(jsonPath("$.data.model").value(payload.containsKey("model") ? payload.get("model") : "gpt-image-2"));
        }
    }
    @Test
    void invalidModelsDoNotChargeAndCatalogRequiresAuthentication() throws Exception {
        var owner = user(); String token = auth.createUserSession(owner).getToken();
        long before = records.count();
        mvc.perform(post("/api/user/generate").contentType("application/json")
                .header("Authorization", "Bearer " + token)
                .content(json.writeValueAsString(Map.of("prompt", "test", "type", "img2img", "sourceImage", "invalid", "model", "gpt-image-evil"))))
                .andExpect(jsonPath("$.code").value(400));
        mvc.perform(multipart("/api/user/generate").file(file("sourceImage"))
                .param("prompt", "test").param("model", "gpt-image-evil")
                .header("Authorization", "Bearer " + token)).andExpect(jsonPath("$.code").value(400));
        assertThat(records.count()).isEqualTo(before);
        assertThat(users.findById(owner.getId()).orElseThrow().getUsedCredits()).isZero();
        mvc.perform(get("/api/user/image-models")).andExpect(jsonPath("$.code").value(401));
        mvc.perform(get("/api/user/image-models").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.length()").value(3))
                .andExpect(jsonPath("$.data[1].id").value("gpt-image-2.5-flare"));
        mvc.perform(get("/api/user/image-models").param("keyCode", keys.createKey(100).getKeyCode()))
                .andExpect(jsonPath("$.code").value(200));
        mvc.perform(post("/api/user/generate").contentType("application/json")
                .header("Authorization", "Bearer " + token).content(json.writeValueAsString(Map.of("prompt", "legacy"))))
                .andExpect(jsonPath("$.data.model").value("gpt-image-2"));
    }
}
