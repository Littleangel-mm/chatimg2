package com.example.chatimg2.dto;

import lombok.Data;

/** Creation requires type; PATCH only changes supplied properties. */
@Data
public class ChatConversationRequest {
    private String type;
    private String title;
    /** Optional idempotency key, never a caller-selected conversation identity. */
    private String clientRequestId;
}
