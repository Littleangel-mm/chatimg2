package com.example.chatimg2.service;

import com.example.chatimg2.dto.ChatConversationDto;
import com.example.chatimg2.dto.ChatConversationRequest;
import com.example.chatimg2.entity.UserAccount;
import com.example.chatimg2.repository.ChatConversationRepository;
import com.example.chatimg2.repository.UserAccountRepository;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.web.server.ResponseStatusException;

import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static org.junit.jupiter.api.Assertions.*;

/** Real H2 transactions verify the same user-row lock used on PostgreSQL. */
@SpringBootTest
class ChatAuthorityIntegrationTest {
    @Autowired ChatHistoryService history;
    @Autowired UserAccountRepository users;
    @Autowired ChatConversationRepository conversations;
    @MockitoBean AsyncGenerationExecutor generationExecutor;

    private UserAccount user() {
        var user = new UserAccount();
        user.setEmail(UUID.randomUUID() + "@qq.com");
        return users.saveAndFlush(user);
    }

    private ChatConversationRequest request(String key) {
        var request = new ChatConversationRequest();
        request.setType("prompt_assistant");
        request.setClientRequestId(key);
        return request;
    }

    @Test
    void simultaneousCreateRetriesReturnOneServerIdentity() throws Exception {
        var user = user();
        var start = new CountDownLatch(1);
        var pool = Executors.newFixedThreadPool(2);
        try {
            var first = pool.submit(() -> { start.await(); return history.create(user, request("same-key")); });
            var second = pool.submit(() -> { start.await(); return history.create(user, request("same-key")); });
            start.countDown();
            var a = first.get(10, TimeUnit.SECONDS);
            var b = second.get(10, TimeUnit.SECONDS);
            assertEquals(a.getClientId(), b.getClientId());
            assertEquals(1, conversations.findAllByUserIdAndClientId(user.getId(), a.getClientId()).size());
            assertNotNull(UUID.fromString(a.getClientId()));
        } finally { pool.shutdownNow(); }
    }

    @Test
    void deletionPermanentlyRejectsCreateReplayAndMessageWrites() {
        var user = user();
        var created = history.create(user, request("deleted-key"));
        history.softDelete(user, created.getClientId());
        var stored = conversations.findByUserIdAndClientId(user.getId(), created.getClientId()).orElseThrow();
        assertEquals(410, assertThrows(ResponseStatusException.class,
                () -> history.create(user, request("deleted-key"))).getStatusCode().value());
        assertEquals(404, assertThrows(ResponseStatusException.class,
                () -> history.messages(user, created.getClientId(), new ChatConversationDto())).getStatusCode().value());
        var after = conversations.findById(stored.getId()).orElseThrow();
        assertEquals(stored.getDeletedAt(), after.getDeletedAt());
        assertEquals(stored.getUpdatedAt(), after.getUpdatedAt());
        assertTrue(history.load(user).getConversations().isEmpty());
        assertTrue(history.load(user).getDeletedClientIds().contains(created.getClientId()));
    }

    @Test
    void anotherUserCannotPatchOrAppendToAnExistingConversation() {
        var owner = user();
        var other = user();
        var created = history.create(owner, request("owner"));
        assertEquals(404, assertThrows(ResponseStatusException.class,
                () -> history.update(other, created.getClientId(), request(null))).getStatusCode().value());
        assertEquals(404, assertThrows(ResponseStatusException.class,
                () -> history.messages(other, created.getClientId(), new ChatConversationDto())).getStatusCode().value());
        assertEquals(1, history.load(owner).getConversations().size());
        assertTrue(history.load(other).getConversations().isEmpty());
    }
}
