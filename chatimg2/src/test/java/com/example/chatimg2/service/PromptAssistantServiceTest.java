package com.example.chatimg2.service;

import com.example.chatimg2.dto.AssistantChatRequest;
import com.example.chatimg2.entity.ChatConversation;
import com.example.chatimg2.entity.ChatMessage;
import com.example.chatimg2.entity.UserAccount;
import com.example.chatimg2.repository.ChatConversationRepository;
import com.example.chatimg2.repository.ChatMessageRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.RecordedRequest;
import okhttp3.mockwebserver.Dispatcher;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfSystemProperty;
import io.github.cdimascio.dotenv.Dotenv;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.server.ResponseStatusException;

import java.net.InetSocketAddress;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

class PromptAssistantServiceTest {
    private final ObjectMapper mapper = new ObjectMapper();
    private final List<ChatMessage> messages = new ArrayList<>();
    private final AtomicInteger calls = new AtomicInteger();
    private final ChatConversationRepository conversations = mock(ChatConversationRepository.class);
    private final ChatMessageRepository messageRepository = mock(ChatMessageRepository.class);
    private PromptAssistantService service;
    private MockWebServer server;
    private String answer;
    private JsonNode submitted;
    private int upstreamStatus = 200;
    private Runnable upstreamHook = () -> {};
    private String finishReason = "stop";
    private String reasoning = "";
    private int transientFailures = 0;
    private boolean firstBlank = false;
    private UserAccount user;
    @org.junit.jupiter.api.io.TempDir java.nio.file.Path imageDirectory;

    @BeforeEach
    void setUp() throws Exception {
        server = new MockWebServer();
        answer = mapper.writeValueAsString(java.util.Map.of(
                "reply", "可以，保留人物并把背景改为海边。", "prompt", "Same person on a beach",
                "negativePrompt", "blur", "questions", List.of(), "suggestions", List.of()));
        server.setDispatcher(new Dispatcher() {
            @Override public MockResponse dispatch(RecordedRequest request) {
                try {
                    calls.incrementAndGet();
                    submitted = mapper.readTree(request.getBody().readUtf8());
                    upstreamHook.run();
                    String content = firstBlank && calls.get() == 1 ? "   " : answer;
                    String body = mapper.writeValueAsString(java.util.Map.of("choices", List.of(
                            java.util.Map.of("finish_reason", finishReason, "message", java.util.Map.of("content", content, "reasoning_content", reasoning)))));
                    return new MockResponse().setResponseCode(calls.get() <= transientFailures ? 503 : upstreamStatus).setBody(body);
                } catch (Exception e) { throw new IllegalStateException(e); }
            }
        });
        server.start();
        com.example.chatimg2.config.ImageStorageConfig storage = mock(com.example.chatimg2.config.ImageStorageConfig.class);
        when(storage.getBackupDir()).thenReturn(imageDirectory);
        var history = mock(ChatHistoryService.class);
        var transactions = mock(org.springframework.transaction.PlatformTransactionManager.class);
        when(transactions.getTransaction(any())).thenReturn(new org.springframework.transaction.support.SimpleTransactionStatus());
        when(history.requireConversation(any(), any())).thenAnswer(invocation -> conversations
                .findFirstByUserIdAndClientIdAndDeletedAtIsNull(7, invocation.getArgument(1)).orElseThrow(() -> new ResponseStatusException(org.springframework.http.HttpStatus.NOT_FOUND)));
        service = new PromptAssistantService(conversations, messageRepository, new AssistantImageService(storage), history, transactions);
        ReflectionTestUtils.setField(service, "visionModel", "deepseek-flash");
        ReflectionTestUtils.setField(service, "baseUrl", "http://127.0.0.1:" + server.getPort());
        ReflectionTestUtils.setField(service, "apiKey", "test-key");
        ReflectionTestUtils.setField(service, "model", "deepseek-chat");
        ReflectionTestUtils.setField(service, "connectTimeoutMs", 1000L);
        ReflectionTestUtils.setField(service, "readTimeoutMs", 1000L);
        user = new UserAccount();
        user.setId(7);
        user.setEmail("test@qq.com");
        ChatConversation conversation = new ChatConversation();
        conversation.setId(31);
        conversation.setClientId("conversation-1");
        conversation.setUserId(7);
        when(conversations.findFirstByUserIdAndClientIdAndDeletedAtIsNull(7, "conversation-1"))
                .thenReturn(Optional.of(conversation));
        when(conversations.save(any())).thenAnswer(invocation -> invocation.getArgument(0));
        when(messageRepository.findByConversationId(31)).thenAnswer(invocation -> new ArrayList<>(messages));
        when(messageRepository.save(any())).thenAnswer(invocation -> {
            ChatMessage message = invocation.getArgument(0);
            if (!messages.contains(message)) messages.add(message);
            if (message.getCreatedAt() == null) message.setCreatedAt(LocalDateTime.now());
            if (message.getId() == null) message.setId(messages.size());
            return message;
        });
    }

    @AfterEach
    void tearDown() throws Exception { server.shutdown(); }

    @Test
    void naturalChatSupportsReplyOnlyAndPreservesMarkdown() throws Exception {
        answer = mapper.writeValueAsString(java.util.Map.of("reply", "当然可以。\n\n**聊聊你的想法吧。**"));
        AssistantChatRequest request = request("chat-only");
        request.setMessage("我们聊聊天，不要生图，也不要提示词。");
        var response = service.chat(user, request);
        assertEquals("当然可以。\n\n**聊聊你的想法吧。**", response.getReply());
        assertEquals("", response.getPrompt());
        assertEquals("", response.getNegativePrompt());
        assertTrue(response.getQuestions().isEmpty());
        assertTrue(response.getSuggestions().isEmpty());
        assertEquals(response.getReply(), service.chat(user, request).getReply());
        assertEquals(1, calls.get());
        String system = submitted.path("messages").get(0).path("content").asText();
        assertTrue(system.contains("优先尊重用户最新的意图"));
        assertTrue(system.contains("只有用户明确请求生成或优化提示词"));
        assertTrue(system.contains("不想生图"));
        assertTrue(system.contains("不要默认反推生图提示词"));
        assertTrue(system.contains("不要猜测人物身份或模型身份"));
        assertEquals(4096, submitted.path("max_tokens").asInt());
        assertFalse(submitted.has("response_format"));
    }

    @Test
    void plainTextAndOrdinaryJsonRemainVisible() {
        answer = "你好！很高兴和你聊天。";
        assertEquals(answer, service.chat(user, request("hello")).getReply());
        answer = "```json\n{\"status\":\"ok\",\"reply\":\"data\"}\n```";
        assertEquals(answer, service.chat(user, request("json-code")).getReply());
        answer = "[1, 2, 3]";
        assertEquals(answer, service.chat(user, request("array")).getReply());
    }

    @Test
    void fencedLegacyCardRemainsSupported() {
        answer = "```json\n" + answer + "\n```";
        assertEquals("Same person on a beach", service.chat(user, request("fenced")).getPrompt());
    }

    @Test
    void blankThenSuccessDoesNotDuplicateMessages() {
        firstBlank = true;
        var request = request("blank-retry");
        var result = service.chat(user, request);
        assertEquals(2, calls.get());
        assertEquals(2, messages.size());
        assertEquals(result.getReply(), service.chat(user, request).getReply());
        assertEquals(2, calls.get());
    }

    @Test
    void consecutiveBlankAndReasoningOnlyFailAfterTwoRequests() {
        answer = " ";
        reasoning = "secret reasoning";
        var error = assertThrows(ResponseStatusException.class, () -> service.chat(user, request("blank")));
        assertTrue(error.getReason().contains("为空"));
        assertEquals(2, calls.get());
        assertFalse(messages.get(1).getContent().contains(reasoning));
    }

    @Test
    void finishReasonsAndAuthenticationAreNotRetried() {
        finishReason = "length";
        answer = "{\"reply\":\"truncated";
        assertTrue(assertThrows(ResponseStatusException.class, () -> service.chat(user, request("length"))).getReason().contains("长度"));
        assertEquals(1, calls.get());
        finishReason = "content_filter";
        assertTrue(assertThrows(ResponseStatusException.class, () -> service.chat(user, request("filter"))).getReason().contains("过滤"));
        assertEquals(2, calls.get());
        upstreamStatus = 401;
        assertThrows(ResponseStatusException.class, () -> service.chat(user, request("auth")));
        assertEquals(3, calls.get());
    }

    @Test
    void malformedEnvelopeIsFormatError() {
        answer = "{\"reply\":\"unfinished";
        var error = assertThrows(ResponseStatusException.class, () -> service.chat(user, request("malformed")));
        assertTrue(error.getReason().contains("格式"));
        assertEquals(1, calls.get());
    }

    @Test
    void temporaryServiceFailureRetriesOnce() {
        transientFailures = 1;
        assertEquals("Same person on a beach", service.chat(user, request("temporary")).getPrompt());
        assertEquals(2, calls.get());
        assertEquals(2, messages.size());
    }

    @Test
    void explicitPromptRequestRetainsLegacyFields() {
        AssistantChatRequest request = request("prompt-request");
        request.setMessage("请生成海边人像提示词");
        var response = service.chat(user, request);
        assertEquals("Same person on a beach", response.getPrompt());
        assertEquals("blur", response.getNegativePrompt());
        assertTrue(response.getQuestions().isEmpty());
    }

    @Test
    void configuredOutputLimitIsBounded() {
        ReflectionTestUtils.setField(service, "maxOutputTokens", 9000);
        service.chat(user, request("limit-high"));
        assertEquals(8192, submitted.path("max_tokens").asInt());
        ReflectionTestUtils.setField(service, "maxOutputTokens", 100);
        service.chat(user, request("limit-low"));
        assertEquals(256, submitted.path("max_tokens").asInt());
        ReflectionTestUtils.setField(service, "maxOutputTokens", 3000);
        service.chat(user, request("limit-configured"));
        assertEquals(3000, submitted.path("max_tokens").asInt());
    }

    @Test
    void pendingPlaceholderMustCallProviderAndUpdateTheSameReply() {
        add("user-1", "user", "把背景改为海边", null);
        add("assistant-user-1", "assistant", "", "processing");

        var response = service.chat(user, request("user-1"));

        assertEquals(1, calls.get(), "pending placeholder is not a cached answer");
        assertEquals("可以，保留人物并把背景改为海边。", response.getReply());
        assertEquals("assistant-user-1", response.getAssistantMessageId());
        assertEquals(2, messages.size(), "reuse placeholder instead of inserting a second reply");
        assertEquals("completed", messages.get(1).getIntent());
        assertNotNull(messages.get(1).getMetadata());
        assertEquals(2, submitted.path("messages").size(), "exclude pending placeholder and duplicate current user input");

        var retried = service.chat(user, request("user-1"));
        assertEquals(response.getReply(), retried.getReply());
        assertEquals(1, calls.get(), "retry must reuse the exact completed answer");
    }

    @Test
    void anotherTurnsCompletedReplyMustNotSatisfyThisRequest() {
        add("user-1", "user", "第一轮", null);
        add("assistant-user-1", "assistant", "", "processing");
        add("user-2", "user", "第二轮", null);
        ChatMessage other = add("assistant-user-2", "assistant", "其他问题的回答", "completed");
        other.setMetadata("{\"prompt\":\"Old complete prompt\"}");

        assertEquals("Same person on a beach", service.chat(user, request("user-1")).getPrompt());
        assertEquals(1, calls.get());
    }

    @Test
    void providerFailureMustPersistFailedStatusInsteadOfLeavingSpinner() {
        upstreamStatus = 503;
        add("user-1", "user", "把背景改为海边", null);
        ChatMessage pending = add("assistant-user-1", "assistant", "", "processing");

        assertThrows(ResponseStatusException.class, () -> service.chat(user, request("user-1")));
        assertEquals("failed", pending.getIntent());
        assertTrue(pending.getContent().contains("助手"));

        upstreamStatus = 200;
        assertEquals("Same person on a beach", service.chat(user, request("user-1")).getPrompt());
        assertEquals("completed", pending.getIntent());
        assertEquals(2, messages.size(), "failed reply can be retried without duplicating messages");
    }

    @Test
    void explicitClientReplyIdMustSurviveHistorySync() {
        add("user-1", "user", "把背景改为海边", null);
        ChatMessage pending = add("random-client-placeholder", "assistant", "", "processing");
        AssistantChatRequest request = request("user-1");
        request.setAssistantMessageId(pending.getClientId());

        var response = service.chat(user, request);

        assertEquals("random-client-placeholder", response.getAssistantMessageId());
        assertEquals(2, messages.size());
        assertEquals("completed", pending.getIntent());
    }

    @Test
    void legacyRandomPlaceholderAndEmptyCompletedReplyAreRegenerated() {
        add("user-1", "user", "把背景改为海边", null);
        ChatMessage pending = add("legacy-placeholder", "assistant", "", "completed");

        var response = service.chat(user, request("user-1"));

        assertEquals(1, calls.get());
        assertEquals("legacy-placeholder", response.getAssistantMessageId());
        assertEquals(response.getReply(), pending.getContent());
        assertEquals(2, messages.size());
    }

    @Test
    void nextTurnReceivesPreviousPromptAndCurrentInputExactlyOnce() {
        add("user-0", "user", "做一张人像", null);
        ChatMessage previous = add("assistant-user-0", "assistant", "先保留白色服装", "completed");
        previous.setMetadata("{\"kind\":\"prompt_assistant\",\"prompt\":\"Portrait in white clothes\"}");
        add("user-1", "user", "把背景改为海边", null);
        add("assistant-user-1", "assistant", "", "processing");

        service.chat(user, request("user-1"));

        assertEquals(4, submitted.path("messages").size());
        assertTrue(submitted.path("messages").get(2).path("content").asText().contains("Portrait in white clothes"));
        assertEquals("把背景改为海边", submitted.path("messages").get(3).path("content").asText());
    }

    @Test
    void deletedConversationMustNotBeRecreated() {
        when(conversations.findFirstByUserIdAndClientIdAndDeletedAtIsNull(7, "conversation-1"))
                .thenReturn(Optional.empty());
        when(conversations.findDeletedClientIdsByUserId(7)).thenReturn(List.of("conversation-1"));

        assertThrows(ResponseStatusException.class, () -> service.chat(user, request("user-1")));
        verify(conversations, never()).save(any());
        assertEquals(0, calls.get());
    }

    @Test
    @EnabledIfSystemProperty(named = "assistant.live", matches = "true")
    void configuredProviderReturnsARealReply() {
        // Explicit opt-in only; regular tests never read credentials or call a paid API.
        Dotenv env = Dotenv.configure().directory("src/env").ignoreIfMalformed().load();
        ReflectionTestUtils.setField(service, "apiKey", env.get("DEEPSEEK_API_KEY"));
        ReflectionTestUtils.setField(service, "baseUrl", env.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com"));
        ReflectionTestUtils.setField(service, "model", env.get("DEEPSEEK_MODEL", "deepseek-chat"));
        ReflectionTestUtils.setField(service, "connectTimeoutMs", 10000L);
        ReflectionTestUtils.setField(service, "readTimeoutMs", 35000L);
        AssistantChatRequest request = request("user-live-probe");
        request.setMessage("请用一句中文告诉我，你能帮我优化画面提示词吗？暂时不需要给出提示词。");

        var response = service.chat(user, request);

        assertNotNull(response.getReply());
        assertFalse(response.getReply().isBlank());
        assertEquals("completed", messages.get(messages.size() - 1).getIntent());
        System.out.println("DeepSeek live Java verification: completed reply received and saved");
    }

    private static final String PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";

    @Test
    void imagesArePersistedAndSentAsInlineVisionContent() throws Exception {
        AssistantChatRequest request = request("image-1");
        request.setMessage("");
        request.setSourceImages(List.of(PNG, PNG));
        service.chat(user, request);
        assertEquals("deepseek-flash", submitted.path("model").asText());
        JsonNode content = submitted.path("messages").get(1).path("content");
        assertEquals(3, content.size());
        assertEquals("text", content.get(0).path("type").asText());
        assertEquals("请分析这些参考图片。", content.get(0).path("text").asText());
        assertEquals(PNG, content.get(1).path("image_url").path("url").asText());
        ChatMessage stored = messages.get(0);
        JsonNode metadata = mapper.readTree(stored.getMetadata());
        assertEquals("prompt_assistant", metadata.path("kind").asText());
        assertEquals(2, metadata.path("sourceImages").size());
        assertTrue(stored.getSourceImageUrl().startsWith("/img/assistant/7/"));
        assertEquals(stored.getSourceImageUrl(), metadata.path("sourceImages").get(0).asText());
        assertFalse(stored.getMetadata().contains("base64"));
        try (var files = java.nio.file.Files.list(imageDirectory.resolve("assistant/7"))) {
            assertEquals(2, files.count());
        }
        service.chat(user, request);
        assertEquals(1, calls.get());
    }

    @Test
    void failedTurnCanRetryFromPersistedImagesWithoutUploadingAgain() {
        AssistantChatRequest request = request("image-failed");
        request.setSourceImages(List.of(PNG));
        upstreamStatus = 503;
        assertThrows(ResponseStatusException.class, () -> service.chat(user, request));
        String original = messages.get(0).getMetadata();
        request.setSourceImages(null);
        request.setMessage(null);
        upstreamStatus = 200;
        service.chat(user, request);
        assertEquals(original, messages.get(0).getMetadata());
        assertEquals("deepseek-flash", submitted.path("model").asText());
        assertEquals(PNG, submitted.path("messages").get(1).path("content").get(1).path("image_url").path("url").asText());
        assertEquals(2, messages.size());
    }

    @Test
    void nextTextTurnReusesHistoricalImagesAndVisionModel() {
        AssistantChatRequest first = request("image-first");
        first.setSourceImages(List.of(PNG));
        service.chat(user, first);
        service.chat(user, request("next-text"));
        assertEquals("deepseek-flash", submitted.path("model").asText());
        assertEquals(PNG, submitted.path("messages").get(1).path("content").get(1).path("image_url").path("url").asText());
        assertTrue(submitted.path("messages").get(3).path("content").isTextual());
    }

    @Test
    void plainTextStillUsesOriginalModel() {
        service.chat(user, request("text"));
        assertEquals("deepseek-chat", submitted.path("model").asText());
        assertTrue(submitted.path("messages").get(1).path("content").isTextual());
    }

    @Test
    void crossUserOrExternalHistoricalImageReferencesAreNeverFetched() {
        for (String source : List.of("/img/assistant/8/00000000-0000-0000-0000-000000000000.png", "https://localhost/private", "/img/assistant/7/../8/secret.png")) {
            messages.clear();
            ChatMessage history = add("foreign", "user", "参考图片", "assistant");
            history.setMetadata(mapper.valueToTree(java.util.Map.of("kind", "prompt_assistant", "sourceImages", List.of(source))).toString());
            assertThrows(ResponseStatusException.class, () -> service.chat(user, request("current")));
        }
        assertEquals(0, calls.get());
    }

    @Test
    void deletionDuringProviderCallDoesNotReviveOrTouchConversation() {
        ChatConversation conversation = conversations.findFirstByUserIdAndClientIdAndDeletedAtIsNull(7, "conversation-1").orElseThrow();
        LocalDateTime deletionTime = LocalDateTime.now().minusMinutes(1);
        upstreamHook = () -> {
            conversation.setDeletedAt(deletionTime);
            conversation.setUpdatedAt(deletionTime);
        };
        service.chat(user, request("late-reply"));
        assertEquals(deletionTime, conversation.getDeletedAt());
        assertEquals(deletionTime, conversation.getUpdatedAt());
        verify(conversations, times(1)).save(any());
        assertEquals("completed", messages.get(1).getIntent());
    }

    @Test
    void unknownConversationCannotBeCreatedByAssistant() {
        when(conversations.findFirstByUserIdAndClientIdAndDeletedAtIsNull(7, "conversation-1")).thenReturn(Optional.empty());
        assertThrows(ResponseStatusException.class, () -> service.chat(user, request("unknown")));
        verify(conversations, never()).save(any());
        verify(messageRepository, never()).save(any());
        assertEquals(0, calls.get());
    }


    private AssistantChatRequest request(String id) {
        AssistantChatRequest request = new AssistantChatRequest();
        request.setConversationId("conversation-1");
        request.setClientMessageId(id);
        request.setMessage("把背景改为海边");
        return request;
    }

    private ChatMessage add(String id, String role, String content, String status) {
        ChatMessage message = new ChatMessage();
        message.setId(messages.size() + 1);
        message.setConversationId(31);
        message.setClientId(id);
        message.setRole(role);
        message.setContent(content);
        message.setIntent(status);
        message.setCreatedAt(LocalDateTime.now().minusSeconds(10).plusNanos(messages.size()));
        messages.add(message);
        return message;
    }
}
