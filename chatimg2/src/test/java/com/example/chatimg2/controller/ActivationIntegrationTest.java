package com.example.chatimg2.controller;

import com.example.chatimg2.entity.UserAccount;
import com.example.chatimg2.repository.ActivationKeyRepository;
import com.example.chatimg2.repository.UserAccountRepository;
import com.example.chatimg2.service.AsyncGenerationExecutor;
import com.example.chatimg2.service.AuthService;
import com.example.chatimg2.service.KeyService;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MockMvc;

import java.util.UUID;

import static org.junit.jupiter.api.Assertions.*;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.*;

@SpringBootTest
@AutoConfigureMockMvc
class ActivationIntegrationTest {
    @Autowired MockMvc mvc;
    @Autowired ObjectMapper json;
    @Autowired UserAccountRepository users;
    @Autowired ActivationKeyRepository keys;
    @Autowired KeyService keyService;
    @Autowired AuthService auth;
    @MockitoBean AsyncGenerationExecutor generationExecutor;

    private UserAccount exhaustedUser() {
        var user = new UserAccount();
        user.setEmail(UUID.randomUUID() + "@qq.com");
        user.setTotalCredits(100);
        user.setUsedCredits(100);
        return users.saveAndFlush(user);
    }

    private String activate(String token, String code) throws Exception {
        return mvc.perform(post("/api/user/activate").header("Authorization", "Bearer " + token)
                        .contentType(MediaType.APPLICATION_JSON).content("{\"keyCode\":\"" + code + "\"}"))
                .andExpect(status().isOk()).andReturn().getResponse().getContentAsString();
    }

    @Test
    void previouslyUsedStandaloneKeyGrantsOnlyItsRemainingCredits() throws Exception {
        var user = exhaustedUser();
        var key = keyService.createKey(1000);
        key.setUsedCredits(300);
        keys.saveAndFlush(key);
        var response = json.readTree(activate(auth.createUserSession(user).getToken(), key.getKeyCode()));
        assertEquals(700, response.at("/data/accountCredits/remainingCredits").asInt());
    }

    @Test
    void historicalUsageFromDeletedKeysDoesNotConsumeANewKey() throws Exception {
        var user = exhaustedUser();
        user.setTotalCredits(100);
        user.setUsedCredits(12020);
        user = users.saveAndFlush(user);
        var token = auth.createUserSession(user).getToken();
        var key = keyService.createKey(9999);
        var response = json.readTree(activate(token, key.getKeyCode()));
        assertEquals(9999, response.at("/data/accountCredits/remainingCredits").asInt());
        assertEquals(0, keys.findById(key.getId()).orElseThrow().getUsedCredits());
        mvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.remainingCredits").value(9999));
        assertEquals(12020, users.findById(user.getId()).orElseThrow().getUsedCredits());
    }

    @Test
    void deletingASpentKeyDoesNotRemoveTheAllowanceAlreadyConsumed() throws Exception {
        var user = exhaustedUser();
        var token = auth.createUserSession(user).getToken();
        var oldKey = keyService.createKey(12000);
        activate(token, oldKey.getKeyCode());
        var stored = users.findById(user.getId()).orElseThrow();
        stored.setUsedCredits(12100);
        users.saveAndFlush(stored);
        keyService.syncUserCredits(stored);
        keyService.deleteKey(oldKey.getId());
        var nextKey = keyService.createKey(9999);
        var response = json.readTree(activate(token, nextKey.getKeyCode()));
        assertEquals(9999, response.at("/data/accountCredits/remainingCredits").asInt());
        mvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.remainingCredits").value(9999));
    }

    @Test
    void switchingFromZeroReturnsAccountBalanceAndDoesNotCreditSameKeyTwice() throws Exception {
        var user = exhaustedUser();
        var token = auth.createUserSession(user).getToken();
        var key = keyService.createKey(720);
        for (int i = 0; i < 2; i++) {
            var response = json.readTree(activate(token, key.getKeyCode().toLowerCase()));
            assertEquals(200, response.path("code").asInt());
            var balance = response.path("data").path("accountCredits");
            assertEquals(user.getId().intValue(), balance.path("userId").asInt());
            assertEquals(820, balance.path("totalCredits").asInt());
            assertEquals(100, balance.path("usedCredits").asInt());
            assertEquals(720, balance.path("remainingCredits").asInt());
        }
        assertEquals(720, users.findById(user.getId()).orElseThrow().getRemainingCredits());
        mvc.perform(get("/api/auth/me").header("Authorization", "Bearer " + token))
                .andExpect(jsonPath("$.data.remainingCredits").value(720));
    }

    @Test
    void newKeyAddsToAccountWhileKeepingExistingUsageAndBoundKeys() throws Exception {
        var user = exhaustedUser();
        var token = auth.createUserSession(user).getToken();
        var first = keyService.createKey(200);
        activate(token, first.getKeyCode());
        var stored = users.findById(user.getId()).orElseThrow();
        stored.setUsedCredits(300);
        users.saveAndFlush(stored);
        var second = keyService.createKey(500);
        var response = json.readTree(activate(token, second.getKeyCode()));
        assertEquals(200, response.path("code").asInt());
        assertEquals(800, response.at("/data/accountCredits/totalCredits").asInt());
        assertEquals(300, response.at("/data/accountCredits/usedCredits").asInt());
        assertEquals(500, response.at("/data/accountCredits/remainingCredits").asInt());
        assertEquals(2, keys.findAllByUserIdOrderByCreatedAtDesc(user.getId()).size());
    }

    @Test
    void keyBoundElsewhereReturnsBusinessMessageAndDoesNotChangeOtherAccount() throws Exception {
        var owner = exhaustedUser();
        var other = exhaustedUser();
        var key = keyService.createKey(720);
        activate(auth.createUserSession(owner).getToken(), key.getKeyCode());
        var response = json.readTree(activate(auth.createUserSession(other).getToken(), key.getKeyCode()));
        assertEquals(400, response.path("code").asInt());
        assertEquals("该密钥已绑定其他账号", response.path("message").asText());
        assertEquals(0, users.findById(other.getId()).orElseThrow().getRemainingCredits());
        assertEquals(owner.getId(), keys.findById(key.getId()).orElseThrow().getUserId());
    }

    @Test
    void expiredSessionAndDisabledKeyNeverReportSuccessfulActivation() throws Exception {
        var key = keyService.createKey(720);
        var expired = json.readTree(activate("expired-token", key.getKeyCode()));
        assertEquals(401, expired.path("code").asInt());
        assertNull(keys.findById(key.getId()).orElseThrow().getUserId());
        key.setStatus((short) 0);
        keys.saveAndFlush(key);
        var disabled = json.readTree(activate(auth.createUserSession(exhaustedUser()).getToken(), key.getKeyCode()));
        assertEquals(401, disabled.path("code").asInt());
    }
}
