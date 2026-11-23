package com.example.chatimg2.service;

import org.springframework.transaction.support.TransactionTemplate;
import org.springframework.transaction.PlatformTransactionManager;
import com.example.chatimg2.dto.AssistantChatRequest;
import com.example.chatimg2.dto.AssistantChatResponse;
import com.example.chatimg2.entity.ChatConversation;
import com.example.chatimg2.entity.ChatMessage;
import com.example.chatimg2.entity.UserAccount;
import com.example.chatimg2.repository.ChatConversationRepository;
import com.example.chatimg2.repository.ChatMessageRepository;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import lombok.RequiredArgsConstructor;
import lombok.extern.slf4j.Slf4j;
import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.net.SocketTimeoutException;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.Semaphore;
import java.util.stream.IntStream;
import java.util.Comparator;

@Slf4j
@Service
@RequiredArgsConstructor
public class PromptAssistantService {

    private static final int MAX_MESSAGE_CHARS = 8000;
    private static final int MAX_CONTEXT_MESSAGES = 12;
    private static final MediaType JSON = MediaType.get("application/json; charset=utf-8");

    private final ChatConversationRepository conversationRepository;
    private final ChatMessageRepository messageRepository;
    private final AssistantImageService assistantImages;
    private final ChatHistoryService chatHistoryService;
    private final PlatformTransactionManager transactionManager;
    private final ObjectMapper objectMapper = new ObjectMapper();

    @Value("${app.deepseek.base-url:https://api.deepseek.com}")
    private String baseUrl;

    @Value("${app.deepseek.api-key:}")
    private String apiKey;

    @Value("${app.deepseek.model:deepseek-chat}")
    private String model;

    @Value("${app.deepseek.vision-model:deepseek-flash}")
    private String visionModel;

    @Value("${app.deepseek.connect-timeout-ms:15000}")
    private long connectTimeoutMs;

    @Value("${app.deepseek.read-timeout-ms:120000}")
    private long readTimeoutMs;

    @Value("${app.deepseek.max-output-tokens:4096}")
    private int maxOutputTokens = 4096;

    private volatile OkHttpClient client;
    private final Semaphore capacity = new Semaphore(8);
    private final Semaphore[] conversationGates = IntStream.range(0, 64)
            .mapToObj(index -> new Semaphore(1)).toArray(Semaphore[]::new);

    public AssistantChatResponse chat(UserAccount user, AssistantChatRequest request) {
        if (request == null) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "消息不能为空");
        String conversationId = normalize(request.getConversationId(), 80, "conversationId");
        Semaphore gate = conversationGates[Math.floorMod((user.getId() + ":" + conversationId).hashCode(), conversationGates.length)];
        if (!gate.tryAcquire()) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "本轮对话正在回复，请稍候");
        }
        try {
            if (!capacity.tryAcquire()) {
                throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "提示词助手繁忙，请稍后重试");
            }
            try {
                return chatOnce(user, request);
            } finally {
                capacity.release();
            }
        } finally {
            gate.release();
        }
    }

    private AssistantChatResponse chatOnce(UserAccount user, AssistantChatRequest request) {
        TransactionTemplate transactions = new TransactionTemplate(transactionManager);
        Turn turn = transactions.execute(status -> prepareTurn(user, request));
        if (turn.cached() != null) return turn.cached();
        return completeTurn(user, turn);
    }

    private record Turn(String conversationId, String clientMessageId, ChatMessage userMessage,
                        ChatMessage assistantMessage, List<ChatMessage> existing, AssistantChatResponse cached) {}

    private void saveReply(UserAccount user, ChatMessage message) {
        new TransactionTemplate(transactionManager).executeWithoutResult(status -> {
            chatHistoryService.lockUserForWrite(user);
            // Do not merge a detached conversation after I/O: deletion may have committed.
            messageRepository.save(message);
        });
    }

    private Turn prepareTurn(UserAccount user, AssistantChatRequest request) {
        String conversationId = normalize(request.getConversationId(), 80, "conversationId");
        String clientMessageId = normalize(request.getClientMessageId(), 120, "clientMessageId");
        chatHistoryService.lockUserForWrite(user);
        assistantImages.validate(request.getSourceImages());
        String messageText = request.getMessage() == null ? "" : request.getMessage().trim();
        if (messageText.length() > MAX_MESSAGE_CHARS) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "message长度超出限制");
        if (apiKey == null || apiKey.isBlank()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "提示词助手尚未配置");
        }

        ChatConversation conversation = chatHistoryService.requireConversation(user, conversationId);

        List<ChatMessage> existing = messageRepository.findByConversationId(conversation.getId()).stream()
                .sorted(Comparator.comparing(ChatMessage::getCreatedAt, Comparator.nullsFirst(Comparator.naturalOrder()))
                        .thenComparing(ChatMessage::getId, Comparator.nullsFirst(Comparator.naturalOrder())))
                .toList();
        ChatMessage previousUserMessage = existing.stream()
                .filter(item -> clientMessageId.equals(item.getClientId()))
                .findFirst().orElse(null);
        String assistantId = request.getAssistantMessageId() == null || request.getAssistantMessageId().isBlank()
                ? "assistant-" + clientMessageId
                : normalize(request.getAssistantMessageId(), 120, "assistantMessageId");
        if (assistantId.length() > 120 || assistantId.equals(clientMessageId)) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "回复消息 ID 无效");
        }
        ChatMessage previousAssistantMessage = existing.stream()
                .filter(item -> assistantId.equals(item.getClientId()))
                .findFirst().orElse(null);
        // Compatibility with the old client, whose placeholder used a random ID.
        if (previousAssistantMessage == null && previousUserMessage != null
                && request.getAssistantMessageId() == null) {
            int index = existing.indexOf(previousUserMessage);
            if (index + 1 < existing.size()) {
                ChatMessage next = existing.get(index + 1);
                if ("assistant".equals(next.getRole()) && next.getGenerationRecordId() == null
                        && next.getVideoTaskCode() == null) {
                    previousAssistantMessage = next;
                }
            }
        }
        if (previousAssistantMessage != null && !"assistant".equals(previousAssistantMessage.getRole())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "回复消息 ID 已被占用");
        }
        if (previousAssistantMessage != null && "completed".equals(previousAssistantMessage.getIntent())
                && previousAssistantMessage.getMetadata() != null && previousAssistantMessage.getMetadata().contains("\"prompt_assistant\"")
                && previousAssistantMessage.getContent() != null && !previousAssistantMessage.getContent().isBlank()) {
            return new Turn(conversationId, clientMessageId, null, null, existing, responseFromStored(conversationId, clientMessageId, previousAssistantMessage));
        }

        if (previousUserMessage != null && !"user".equals(previousUserMessage.getRole())) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "用户消息 ID 已被占用");
        }
        List<String> sourceImages = previousUserMessage == null ? List.of() : storedImages(previousUserMessage);
        boolean storedTurn = previousUserMessage != null && isAssistantUserMessage(previousUserMessage);
        if (!storedTurn) {
            sourceImages = assistantImages.store(user.getId(), request.getSourceImages());
        } else {
            // A retry always uses the original persisted input, not a stale client payload.
            messageText = nullToEmpty(previousUserMessage.getContent());
        }
        if (messageText.isBlank()) {
            if (sourceImages.isEmpty()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "消息不能为空");
            messageText = "请分析这些参考图片。";
        }
        ChatMessage userMessage = previousUserMessage != null ? previousUserMessage : new ChatMessage();
        userMessage.setConversationId(conversation.getId());
        userMessage.setClientId(clientMessageId);
        userMessage.setRole("user");
        userMessage.setContent(messageText);
        userMessage.setIntent("assistant");
        userMessage.setMetadata(objectMapper.valueToTree(Map.of("kind", "prompt_assistant", "sourceImages", sourceImages)).toString());
        userMessage.setSourceImageUrl(sourceImages.isEmpty() ? null : sourceImages.get(0));
        messageRepository.save(userMessage);

        ChatMessage assistantMessage = previousAssistantMessage != null ? previousAssistantMessage : new ChatMessage();
        assistantMessage.setConversationId(conversation.getId());
        if (assistantMessage.getClientId() == null) assistantMessage.setClientId(assistantId);
        assistantMessage.setRole("assistant");
        assistantMessage.setIntent("processing");
        messageRepository.save(assistantMessage);
        assistantMessage.setMetadata("{\"kind\":\"prompt_assistant\"}");
        conversation.setConversationType("prompt_assistant");
        conversation.setUpdatedAt(LocalDateTime.now());
        conversationRepository.save(conversation);
        return new Turn(conversationId, clientMessageId, userMessage, assistantMessage, existing, null);
    }

    private AssistantChatResponse completeTurn(UserAccount user, Turn turn) {
        String conversationId = turn.conversationId();
        String clientMessageId = turn.clientMessageId();
        ChatMessage userMessage = turn.userMessage();
        ChatMessage assistantMessage = turn.assistantMessage();
        List<ChatMessage> existing = turn.existing();
        AssistantChatResponse parsed;
        try {
            List<Map<String, Object>> messages = new ArrayList<>();
            messages.add(Map.of("role", "system", "content", systemPrompt()));
            List<ChatMessage> history = existing.stream()
                    .filter(item -> !clientMessageId.equals(item.getClientId()))
                    .filter(item -> "user".equals(item.getRole()) || "assistant".equals(item.getRole()))
                    .filter(item -> item.getContent() != null && !item.getContent().isBlank())
                    .filter(item -> !"assistant".equals(item.getRole()) || "completed".equals(item.getIntent()))
                    .toList();
            history.stream().skip(Math.max(0, history.size() - MAX_CONTEXT_MESSAGES))
                    .forEach(item -> messages.add(Map.of(
                            "role", item.getRole(),
                            "content", multimodalContent(user, item))));
            messages.add(Map.of("role", "user", "content", multimodalContent(user, userMessage)));

            parsed = parseResult(callDeepSeek(messages));
        } catch (ResponseStatusException e) {
            assistantMessage.setIntent("failed");
            assistantMessage.setContent(e.getReason());
            assistantMessage.setMetadata("{\"kind\":\"prompt_assistant\"}");
            saveReply(user, assistantMessage);
            throw e;
        }
        assistantMessage.setContent(parsed.getReply());
        assistantMessage.setIntent("completed");
        assistantMessage.setMetadata(objectMapper.valueToTree(Map.of(
                "kind", "prompt_assistant",
                "prompt", nullToEmpty(parsed.getPrompt()),
                "negativePrompt", nullToEmpty(parsed.getNegativePrompt()),
                "questions", parsed.getQuestions(),
                "suggestions", parsed.getSuggestions())).toString());
        saveReply(user, assistantMessage);

        parsed.setConversationId(conversationId);
        parsed.setClientMessageId(clientMessageId);
        parsed.setAssistantMessageId(assistantMessage.getClientId());
        parsed.setCreatedAt(toMillis(assistantMessage.getCreatedAt()));
        return parsed;
    }

    private ChatConversation createConversation(UserAccount user, String clientId, String message) {
        ChatConversation conversation = new ChatConversation();
        conversation.setUserId(user.getId());
        conversation.setUserEmail(user.getEmail());
        conversation.setClientId(clientId);
        conversation.setConversationType("prompt_assistant");
        conversation.setTitle(message.length() > 28 ? message.substring(0, 28) + "…" : message);
        return conversation;
    }

    private String callDeepSeek(List<Map<String, Object>> messages) {
        String selectedModel = messages.stream().anyMatch(item -> item.get("content") instanceof List<?>) ? visionModel : model;
        Map<String, Object> body = new LinkedHashMap<>();
        body.put("model", selectedModel);
        body.put("messages", messages);
        body.put("temperature", 0.6);
        body.put("max_tokens", Math.max(256, Math.min(8192, maxOutputTokens)));
        final Request request;
        try {
            request = new Request.Builder().url(baseUrl.replaceAll("/$", "") + "/chat/completions")
                    .header("Authorization", "Bearer " + apiKey.trim())
                    .header("Content-Type", "application/json")
                    .post(RequestBody.create(objectMapper.writeValueAsString(body), JSON)).build();
        } catch (IOException e) {
            throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手请求格式异常");
        }
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(Math.min(120000, Math.max(1, readTimeoutMs)));
        for (int attempt = 1; attempt <= 2; attempt++) {
            long remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
            if (remaining <= 0) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手连接超时");
            okhttp3.Call call = client().newCall(request);
            call.timeout().timeout(Math.min(60000, remaining), TimeUnit.MILLISECONDS);
            try (Response response = call.execute()) {
                if (!response.isSuccessful()) {
                    log.info("DeepSeek model={} attempt={} responseId={} finishReason={} tokens={} contentLength={}", selectedModel, attempt, "", "", 0, 0);
                    if ((response.code() == 429 || response.code() == 503 || response.code() == 502 || response.code() == 504) && attempt < 2) continue;
                    throw new ResponseStatusException(HttpStatus.BAD_GATEWAY,
                            response.code() == 429 || response.code() >= 500 ? "提示词助手服务繁忙，请稍后重试" : "提示词助手服务请求失败");
                }
                JsonNode root;
                try {
                    root = objectMapper.readTree(response.body() == null ? "" : response.body().string());
                } catch (com.fasterxml.jackson.core.JsonProcessingException e) {
                    throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手响应格式异常");
                }
                if (root == null || !root.path("choices").isArray() || root.path("choices").isEmpty()) {
                    throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手响应格式异常");
                }
                JsonNode choice = root.path("choices").path(0);
                String finish = choice.path("finish_reason").asText("");
                JsonNode content = choice.path("message").path("content");
                String text = content.isTextual() ? content.asText() : "";
                log.info("DeepSeek model={} attempt={} responseId={} finishReason={} tokens={} contentLength={}",
                        selectedModel, attempt, safeLogField(root.path("id").asText("")), safeLogField(finish), root.path("usage").path("total_tokens").asInt(0), text.length());
                if ("length".equals(finish)) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手输出长度不足，请重试");
                if ("content_filter".equals(finish)) throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手输出被过滤，请调整请求");
                if ("insufficient_system_resource".equals(finish) || "aborted".equals(finish)) {
                    if (attempt < 2) continue;
                    throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手服务繁忙，请稍后重试");
                }
                if (text.isBlank()) {
                    if (attempt < 2) continue;
                    throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手返回为空，请重试");
                }
                return text;
            } catch (ResponseStatusException e) {
                throw e;
            } catch (IOException e) {
                if (attempt < 2 && (e instanceof SocketTimeoutException || e instanceof java.io.EOFException
                        || e instanceof java.net.SocketException || e instanceof java.io.InterruptedIOException)) continue;
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手连接失败");
            }
        }
        throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手服务繁忙，请稍后重试");
    }

    private String safeLogField(String value) {
        return value.matches("[a-zA-Z0-9_-]{1,100}") ? value : "";
    }

    private AssistantChatResponse parseResult(String content) {
        String candidate = stripJsonFence(content);
        JsonNode result = null;
        try {
            result = objectMapper.readTree(candidate);
        } catch (com.fasterxml.jackson.core.JsonProcessingException ignored) {
            // Ordinary prose and code are valid replies; malformed assistant envelopes are not.
            if (candidate.matches("(?s)^\\s*\\{\\s*\"(?:reply|prompt|negativePrompt|questions|suggestions)\"\\s*:.*")) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手回复格式异常");
            }
        }
        AssistantChatResponse response = new AssistantChatResponse();
        boolean envelope = result != null && result.isObject() && result.has("reply") && isEnvelope(result);
        if (envelope) {
            if (!result.path("reply").isTextual() || result.path("reply").asText().isBlank()) {
                throw new ResponseStatusException(HttpStatus.BAD_GATEWAY, "提示词助手回复格式异常");
            }
            response.setReply(result.path("reply").asText());
            response.setPrompt(text(result, "prompt", ""));
            response.setNegativePrompt(text(result, "negativePrompt", ""));
            response.setQuestions(strings(result.path("questions")));
            response.setSuggestions(strings(result.path("suggestions")));
        } else {
            response.setReply(content);
            response.setPrompt("");
            response.setNegativePrompt("");
            response.setQuestions(List.of());
            response.setSuggestions(List.of());
        }
        return response;
    }

    private boolean isEnvelope(JsonNode result) {
        var fields = result.fieldNames();
        while (fields.hasNext()) {
            if (!List.of("reply", "prompt", "negativePrompt", "questions", "suggestions").contains(fields.next())) return false;
        }
        return true;
    }

    private boolean isAssistantUserMessage(ChatMessage message) {
        if (!"user".equals(message.getRole()) || message.getMetadata() == null) return false;
        try {
            return "prompt_assistant".equals(objectMapper.readTree(message.getMetadata()).path("kind").asText());
        } catch (Exception e) { return false; }
    }

    private List<String> storedImages(ChatMessage message) {
        if (!isAssistantUserMessage(message)) return List.of();
        try {
            List<String> images = strings(objectMapper.readTree(message.getMetadata()).path("sourceImages"));
            if (images.size() > AssistantImageService.MAX_IMAGES) throw new IllegalArgumentException();
            return images;
        } catch (Exception e) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "参考图片记录无效");
        }
    }

    private Object multimodalContent(UserAccount user, ChatMessage message) {
        List<String> images = storedImages(message);
        if (images.isEmpty()) return contextContent(message);
        List<Map<String, Object>> content = new ArrayList<>();
        content.add(Map.of("type", "text", "text", contextContent(message)));
        for (String image : images) {
            content.add(Map.of("type", "image_url", "image_url", Map.of("url", assistantImages.inline(user.getId(), image))));
        }
        return content;
    }

    private String contextContent(ChatMessage message) {
        String content = message.getContent() == null ? "" : message.getContent();
        if (!"assistant".equals(message.getRole()) || message.getMetadata() == null) {
            return content;
        }
        try {
            JsonNode metadata = objectMapper.readTree(message.getMetadata());
            String prompt = text(metadata, "prompt", "");
            String negativePrompt = text(metadata, "negativePrompt", "");
            if (!prompt.isBlank()) content += "\nFinal prompt: " + prompt;
            if (!negativePrompt.isBlank()) content += "\nNegative prompt: " + negativePrompt;
        } catch (Exception ignored) {
        }
        return content;
    }

    private AssistantChatResponse responseFromStored(String conversationId, String clientMessageId, ChatMessage message) {
        AssistantChatResponse response = new AssistantChatResponse();
        response.setConversationId(conversationId);
        response.setClientMessageId(clientMessageId);
        response.setAssistantMessageId(message.getClientId());
        response.setReply(message.getContent());
        try {
            JsonNode metadata = objectMapper.readTree(message.getMetadata() == null ? "{}" : message.getMetadata());
            response.setPrompt(text(metadata, "prompt", ""));
            response.setNegativePrompt(text(metadata, "negativePrompt", ""));
            response.setQuestions(strings(metadata.path("questions")));
            response.setSuggestions(strings(metadata.path("suggestions")));
        } catch (Exception ignored) {
        }
        response.setCreatedAt(toMillis(message.getCreatedAt()));
        return response;
    }

    private String systemPrompt() {
        return "你是一个通用的中文对话助手，可以自然聊天、分析图片、讨论创意和帮助创作。" +
                "理解上下文并优先尊重用户最新的意图和要求；用户只想聊天或不想生图时就正常交流。" +
                "用户提供图片时，根据实际可见内容和用户要求分析，不要默认反推生图提示词；不确定时坦诚说明，不要猜测人物身份或模型身份。" +
                "只有用户明确请求生成或优化提示词时才提供提示词，语言和形式遵循用户要求，negativePrompt 并非必需。" +
                "保持适用的前文约束，同时尊重用户本轮的修改。自然回答，不要套模板或强制追问；只有确有必要时才提出问题或建议。" +
                "普通聊天直接返回自然文本，可包含自然段和 Markdown。仅当用户明确要求可应用提示词时，可以返回 JSON 对象：reply 为必填的自然语言回复；" +
                "prompt、negativePrompt 为可省略的字符串，questions、suggestions 为可省略的字符串数组，默认均为空。";
    }

    private OkHttpClient client() {
        if (client == null) {
            synchronized (this) {
                if (client == null) {
                    client = new OkHttpClient.Builder()
                            .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
                            .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
                            .callTimeout(readTimeoutMs + connectTimeoutMs, TimeUnit.MILLISECONDS)
                            .retryOnConnectionFailure(false)
                            .build();
                }
            }
        }
        return client;
    }

    private String normalize(String value, int maxLength, String field) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.isBlank()) throw new ResponseStatusException(HttpStatus.BAD_REQUEST, field + "不能为空");
        if (normalized.length() > maxLength) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, field + "长度超出限制");
        }
        return normalized;
    }

    private String text(JsonNode node, String field, String fallback) {
        JsonNode value = node.path(field);
        return value.isTextual() ? value.asText() : fallback;
    }

    private List<String> strings(JsonNode node) {
        List<String> values = new ArrayList<>();
        if (node != null && node.isArray()) node.forEach(item -> { if (item.isTextual() && !item.asText().isBlank()) values.add(item.asText()); });
        return values;
    }

    private String stripJsonFence(String value) {
        String normalized = value.trim();
        if (normalized.startsWith("```")) {
            normalized = normalized.replaceFirst("^```(?:json)?\\s*", "").replaceFirst("\\s*```$", "");
        }
        return normalized;
    }

    private String nullToEmpty(String value) { return value == null ? "" : value; }

    private Long toMillis(LocalDateTime time) {
        return time == null ? null : time.atZone(ZoneId.systemDefault()).toInstant().toEpochMilli();
    }
}
