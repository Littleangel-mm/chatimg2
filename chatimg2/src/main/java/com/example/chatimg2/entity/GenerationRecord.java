package com.example.chatimg2.entity;

import com.fasterxml.jackson.annotation.JsonIgnore;
import com.fasterxml.jackson.annotation.JsonProperty;
import jakarta.persistence.*;
import lombok.Data;
import java.time.LocalDateTime;

@Data
@Entity
@Table(name = "generation_records")
public class GenerationRecord {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Integer id;

    @Column(name = "key_id")
    private Integer keyId;

    @Column(name = "user_id")
    private Integer userId;

    @Column(name = "user_email", length = 120)
    private String userEmail;

    @Column(name = "task_code", nullable = false, unique = true, length = 32)
    private String taskCode;

    @Column(nullable = false, columnDefinition = "TEXT")
    private String prompt;

    /** 图片相对路径（仅存文件名，如 TASK-20260621-XXX.png），前端拼接 /img/ 展示 */
    @Column(name = "image_url", length = 500)
    private String imagePath;

    /** API 返回的远程结果地址，仅供后端补偿下载，不对前端暴露临时签名地址。 */
    @JsonIgnore
    @Column(name = "remote_image_url", columnDefinition = "TEXT")
    private String remoteImageUrl;

    @JsonProperty("remoteImageAvailable")
    public boolean isRemoteImageAvailable() {
        return remoteImageUrl != null && !remoteImageUrl.isBlank();
    }

    @JsonProperty("recoverable")
    public boolean isRecoverable() {
        if ("processing".equals(status)) {
            return true;
        }
        return "failed".equals(status)
                && errorMessage != null
                && errorMessage.contains("生成任务中断")
                && errorMessage.contains("已退回积分");
    }

    @Column(name = "generation_type", length = 20)
    private String generationType = "text2img";

    @Column(length = 80)
    private String model;

    @Column(name = "source_image_path", length = 500)
    private String sourceImagePath;

    @Column(name = "source_image_paths", columnDefinition = "TEXT")
    @Convert(converter = StringListConverter.class)
    private java.util.List<String> sourceImagePaths = java.util.List.of();

    @Column(name = "client_message_id", length = 120)
    private String clientMessageId;

    @Column(name = "credits_cost", nullable = false)
    private Integer creditsCost = 20;

    @Column(length = 20)
    private String status = "processing";

    @Column(name = "error_message", columnDefinition = "TEXT")
    private String errorMessage;

    @Column(name = "created_at")
    private LocalDateTime createdAt;

    @PrePersist
    protected void onCreate() {
        createdAt = LocalDateTime.now();
    }
}
