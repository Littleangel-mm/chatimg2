package com.example.chatimg2.controller;

import com.example.chatimg2.config.ImageStorageConfig;
import com.example.chatimg2.entity.UserAccount;
import com.example.chatimg2.repository.UserAccountRepository;
import com.example.chatimg2.service.AsyncGenerationExecutor;
import com.example.chatimg2.service.AuthService;
import com.example.chatimg2.service.ProfileService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import javax.imageio.ImageIO;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
class ProfileIntegrationTest {
    @TempDir static Path imageRoot;
    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired UserAccountRepository users;
    @Autowired AuthService auth;
    @Autowired ProfileService profiles;
    @Autowired PlatformTransactionManager transactions;
    @Autowired ImageStorageConfig storage;
    @MockitoBean AsyncGenerationExecutor generationExecutor;

    @DynamicPropertySource
    static void storageProperties(DynamicPropertyRegistry properties) {
        properties.add("app.image.backup-path", () -> imageRoot.toString());
    }

    private UserAccount user() {
        var user = new UserAccount();
        user.setEmail(UUID.randomUUID() + "@qq.com");
        return users.saveAndFlush(user);
    }

    private MockMultipartFile png() throws Exception {
        var bytes = new ByteArrayOutputStream();
        ImageIO.write(new BufferedImage(40, 20, BufferedImage.TYPE_INT_RGB), "png", bytes);
        return new MockMultipartFile("file", "../../avatar.png", "image/png", bytes.toByteArray());
    }

    private String upload(String token) throws Exception {
        var response = mvc.perform(multipart("/api/auth/profile/avatar").file(png())
                        .header("Authorization", "Bearer " + token))
                .andExpect(status().isOk()).andExpect(jsonPath("$.code").value(200))
                .andReturn().getResponse().getContentAsString();
        return json.readTree(response).path("data").path("avatarPath").asText();
    }

    @Test
    void uploadPersistsOnlyPathAndSurvivesANewSession() throws Exception {
        var user = user();
        var session = auth.createUserSession(user);
        String path = upload(session.getToken());
        assertTrue(path.matches("avatars/[a-f0-9-]{36}\\.png"));
        assertEquals(path, users.findById(user.getId()).orElseThrow().getAvatarPath());
        var image = ImageIO.read(imageRoot.resolve(path).toFile());
        assertEquals(256, image.getWidth());
        assertEquals(256, image.getHeight());
        mvc.perform(get("/img/" + path)).andExpect(status().isOk())
                .andExpect(content().contentType("image/png"));
        var newSession = auth.createUserSession(users.findById(user.getId()).orElseThrow());
        assertEquals(path, newSession.getAvatarPath());
        mvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + newSession.getToken()))
                .andExpect(jsonPath("$.data.avatarPath").value(path));
    }

    @Test
    void replacingAvatarCleansUpOldFileAfterCommitAndPreservesCredits() throws Exception {
        var user = user();
        user.setTotalCredits(720);
        user.setUsedCredits(30);
        users.saveAndFlush(user);
        String token = auth.createUserSession(user).getToken();
        String previous = upload(token);
        String current = upload(token);
        assertFalse(Files.exists(imageRoot.resolve(previous)));
        assertTrue(Files.exists(imageRoot.resolve(current)));
        var stored = users.findById(user.getId()).orElseThrow();
        assertEquals(720, stored.getTotalCredits());
        assertEquals(30, stored.getUsedCredits());
    }

    @Test
    void unauthenticatedUploadAndInvalidImagesLeaveProfileUntouched() throws Exception {
        mvc.perform(multipart("/api/auth/profile/avatar").file(png()))
                .andExpect(jsonPath("$.code").value(401));
        var user = user();
        String token = auth.createUserSession(user).getToken();
        var fake = new MockMultipartFile("file", "fake.png", "image/png", "<svg>not a png</svg>".getBytes());
        mvc.perform(multipart("/api/auth/profile/avatar").file(fake).header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(400));
        var large = new MockMultipartFile("file", "large.png", "image/png", new byte[5 * 1024 * 1024 + 1]);
        mvc.perform(multipart("/api/auth/profile/avatar").file(large).header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(400));
        assertNull(users.findById(user.getId()).orElseThrow().getAvatarPath());
    }

    @Test
    void avatarOwnerComesFromTheSessionEvenIfAnotherUserIdIsSubmitted() throws Exception {
        var owner = user();
        var other = user();
        String token = auth.createUserSession(owner).getToken();
        mvc.perform(multipart("/api/auth/profile/avatar").file(png()).param("userId", other.getId().toString())
                        .header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.code").value(200));
        assertNotNull(users.findById(owner.getId()).orElseThrow().getAvatarPath());
        assertNull(users.findById(other.getId()).orElseThrow().getAvatarPath());
    }

    @Test
    void transactionRollbackPreservesOldAvatarAndRemovesNewFile() throws Exception {
        var user = user();
        String oldPath = upload(auth.createUserSession(user).getToken());
        var file = png();
        String newPath = new TransactionTemplate(transactions).execute(status -> {
            try {
                String path = profiles.uploadAvatar(user.getId(), file);
                status.setRollbackOnly();
                return path;
            } catch (Exception e) { throw new RuntimeException(e); }
        });
        assertEquals(oldPath, users.findById(user.getId()).orElseThrow().getAvatarPath());
        assertTrue(Files.exists(imageRoot.resolve(oldPath)));
        assertFalse(Files.exists(imageRoot.resolve(newPath)));
    }
}
