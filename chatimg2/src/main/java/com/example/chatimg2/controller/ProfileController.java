package com.example.chatimg2.controller;

import com.example.chatimg2.dto.ApiResponse;
import com.example.chatimg2.service.AuthService;
import com.example.chatimg2.service.ProfileService;
import jakarta.servlet.http.HttpServletRequest;
import lombok.RequiredArgsConstructor;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.multipart.MultipartFile;

import java.io.IOException;
import java.util.Map;

@RestController
@RequestMapping("/api/auth/profile")
@RequiredArgsConstructor
public class ProfileController {
    private final AuthService authService;
    private final ProfileService profileService;

    @PostMapping(value = "/avatar", consumes = "multipart/form-data")
    public ApiResponse<Map<String, String>> uploadAvatar(@RequestParam("file") MultipartFile file,
                                                       HttpServletRequest request) {
        var principal = authService.current(request);
        if (principal.isEmpty()) return ApiResponse.error(401, "请先登录");
        if (!principal.get().isUser()) return ApiResponse.error(403, "请使用用户账号上传头像");
        try {
            String path = profileService.uploadAvatar(principal.get().user().getId(), file);
            return ApiResponse.success("头像已更新", Map.of("avatarPath", path));
        } catch (IllegalArgumentException e) {
            return ApiResponse.error(400, e.getMessage());
        } catch (IOException e) {
            return ApiResponse.error(500, "头像保存失败，请稍后重试");
        }
    }
}
