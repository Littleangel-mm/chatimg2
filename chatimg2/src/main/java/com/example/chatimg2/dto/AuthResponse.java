package com.example.chatimg2.dto;

import lombok.AllArgsConstructor;
import lombok.Data;

@Data
@AllArgsConstructor
public class AuthResponse {
    private String token;
    private Integer id;
    private String email;
    private String username;
    private String role;
    private Integer totalCredits;
    private Integer usedCredits;
    private Integer remainingCredits;
    private String avatarPath;

    public AuthResponse(String token, Integer id, String email, String username, String role,
                        Integer totalCredits, Integer usedCredits, Integer remainingCredits) {
        this(token, id, email, username, role, totalCredits, usedCredits, remainingCredits, null);
    }
}
