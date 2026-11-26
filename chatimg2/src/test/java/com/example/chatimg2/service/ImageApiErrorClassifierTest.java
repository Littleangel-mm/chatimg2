package com.example.chatimg2.service;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ImageApiErrorClassifierTest {

    private final ObjectMapper objectMapper = new ObjectMapper();

    @Test
    void temporaryChannelShortageIsRetryable() {
        var details = parse("""
                {"error":{"code":"model_not_found","type":"new_api_error",
                "message":"No available channel for model gpt-image-2"}}
                """);

        assertTrue(ImageApiErrorClassifier.isModelNotFound(details));
        assertTrue(ImageApiErrorClassifier.isRetryable(503, details));
        assertEquals("生图服务暂时繁忙，请稍后重试",
                ImageApiErrorClassifier.userMessage(503, details));
    }

    @Test
    void actualMissingModelIsNotRetryable() {
        var details = parse("""
                {"error":{"code":"model_not_found","type":"invalid_request_error",
                "message":"The requested model does not exist"}}
                """);

        assertTrue(ImageApiErrorClassifier.isModelNotFound(details));
        assertFalse(ImageApiErrorClassifier.isRetryable(404, details));
    }

    @Test
    void upstreamFailuresAndRateLimitsAreRetryable() {
        var upstream = parse("""
                {"error":{"code":"upstream_error","type":"upstream_error",
                "message":"Upstream request failed"}}
                """);
        var rateLimit = parse("""
                {"error":{"code":"rate_limit_exceeded","type":"rate_limit_error",
                "message":"Too many requests"}}
                """);

        assertTrue(ImageApiErrorClassifier.isRetryable(502, upstream));
        assertTrue(ImageApiErrorClassifier.isRetryable(429, rateLimit));
    }

    @Test
    void contentPolicyErrorsAreNotRetryable() {
        var details = parse("""
                {"error":{"code":"content_policy_violation","type":"image_generation_user_error",
                "message":"请调整图片内容后重试"}}
                """);

        assertTrue(ImageApiErrorClassifier.isContentPolicyError(details));
        assertFalse(ImageApiErrorClassifier.isRetryable(500, details));
    }

    @Test
    void onlyExplicitSizeErrorsUseTheNextSizeOption() {
        var sizeError = parse("""
                {"error":{"code":"invalid_parameter","type":"invalid_request_error",
                "message":"Invalid size, must be one of the supported dimensions"}}
                """);
        var promptError = parse("""
                {"error":{"code":"invalid_parameter","type":"invalid_request_error",
                "message":"Invalid prompt"}}
                """);

        assertTrue(ImageApiErrorClassifier.isSizeError(400, sizeError));
        assertFalse(ImageApiErrorClassifier.isSizeError(400, promptError));
    }

    private ImageApiErrorClassifier.ApiErrorDetails parse(String body) {
        return ImageApiErrorClassifier.parse(objectMapper, body);
    }

    @Test
    void disabledGenerationGroupExplainsThePermissionProblem() {
        var details = parse("""
                {"error":{"type":"permission_error","message":"Image generation is not enabled for this group"}}
                """);
        assertFalse(ImageApiErrorClassifier.isRetryable(403, details));
        assertEquals("生图服务当前密钥分组未开通生图权限，请联系管理员",
                ImageApiErrorClassifier.userMessage(403, details));
    }

    @Test
    void upstreamQuotaIsDistinctFromWebsiteCredits() {
        var details = parse("""
                {"error":{"code":"insufficient_quota","message":"Insufficient quota"}}
                """);
        assertFalse(ImageApiErrorClassifier.isRetryable(429, details));
        assertEquals("生图服务上游额度不足，请联系管理员", ImageApiErrorClassifier.userMessage(429, details));
    }
}
