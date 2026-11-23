package com.example.chatimg2.service;

import com.example.chatimg2.config.ImageStorageConfig;
import lombok.RequiredArgsConstructor;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Only this upload boundary can create image references consumed by the assistant. */
@Service
@RequiredArgsConstructor
public class AssistantImageService {
    static final int MAX_IMAGES = 4;
    static final int MAX_IMAGE_BYTES = 5 * 1024 * 1024;
    private static final Pattern DATA_URL = Pattern.compile("^data:(image/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]*={0,2})$");
    private final ImageStorageConfig storageConfig;

    public void validate(List<String> sourceImages) {
        if (sourceImages == null) return;
        if (sourceImages.size() > MAX_IMAGES) throw invalid("每次最多上传4张参考图片");
        for (String source : sourceImages) decode(source);
    }

    public List<String> store(Integer userId, List<String> sourceImages) {
        validate(sourceImages);
        if (sourceImages == null || sourceImages.isEmpty()) return List.of();
        List<Path> written = new ArrayList<>();
        try {
            Path root = userDirectory(userId);
            Files.createDirectories(root);
            requireRealDirectory(root);
            List<String> urls = new ArrayList<>();
            for (String source : sourceImages) {
                byte[] bytes = decode(source);
                String filename = UUID.randomUUID() + "." + ImageContentSupport.extension(ImageContentSupport.detectMediaType(bytes));
                Path file = root.resolve(filename);
                Files.write(file, bytes, StandardOpenOption.CREATE_NEW);
                written.add(file);
                urls.add(prefix(userId) + filename);
            }
            return List.copyOf(urls);
        } catch (IOException e) {
            for (Path file : written) {
                try { Files.deleteIfExists(file); } catch (IOException ignored) { }
            }
            throw new ResponseStatusException(HttpStatus.INTERNAL_SERVER_ERROR, "参考图片保存失败");
        }
    }

    public String inline(Integer userId, String url) {
        // No URL fetching, URL decoding, arbitrary relative paths, or cross-user references.
        String prefix = prefix(userId);
        if (url == null || !url.startsWith(prefix)
                || !url.substring(prefix.length()).matches("[a-f0-9-]{36}\\.(?:jpg|png|webp)")) {
            throw invalid("参考图片引用无效，请重新上传");
        }
        try {
            Path root = userDirectory(userId);
            requireRealDirectory(root);
            Path file = root.resolve(url.substring(prefix.length()));
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                    || !file.toRealPath().getParent().equals(root) || Files.size(file) > MAX_IMAGE_BYTES) {
                throw invalid("参考图片不可用，请重新上传");
            }
            byte[] bytes = Files.readAllBytes(file);
            String type = ImageContentSupport.detectMediaType(bytes);
            if (type == null) throw invalid("参考图片格式无效");
            return "data:" + type + ";base64," + Base64.getEncoder().encodeToString(bytes);
        } catch (IOException e) {
            throw invalid("参考图片不可用，请重新上传");
        }
    }

    private Path userDirectory(Integer userId) throws IOException {
        if (userId == null || userId <= 0) throw invalid("用户无效");
        Path backup = storageConfig.getBackupDir().toRealPath();
        return backup.resolve("assistant").resolve(userId.toString());
    }

    private void requireRealDirectory(Path root) throws IOException {
        if (!root.toRealPath().equals(root)) throw new IOException("Symbolic image directory is not allowed");
    }

    private String prefix(Integer userId) { return "/img/assistant/" + userId + "/"; }

    private byte[] decode(String source) {
        if (source == null || source.length() > ((MAX_IMAGE_BYTES + 2L) / 3L) * 4L + 40L) {
            throw invalid("单张参考图片不能超过5MB");
        }
        Matcher matcher = DATA_URL.matcher(source);
        if (!matcher.matches()) throw invalid("参考图片必须是JPEG、PNG或WebP base64图片");
        byte[] bytes;
        try {
            bytes = Base64.getDecoder().decode(matcher.group(2));
        } catch (IllegalArgumentException e) {
            throw invalid("参考图片base64无效");
        }
        if (bytes.length == 0 || bytes.length > MAX_IMAGE_BYTES) throw invalid("单张参考图片不能超过5MB");
        String type = ImageContentSupport.detectMediaType(bytes);
        boolean fullHeader = switch (matcher.group(1)) {
            case "image/png" -> bytes.length >= 8 && bytes[4] == 13 && bytes[5] == 10 && bytes[6] == 26 && bytes[7] == 10;
            case "image/jpeg" -> bytes.length >= 3 && (bytes[2] & 0xff) == 0xff;
            case "image/webp" -> bytes.length >= 16 && bytes[12] == 'V' && bytes[13] == 'P' && bytes[14] == '8';
            default -> false;
        };
        if (!matcher.group(1).equals(type) || !fullHeader) throw invalid("参考图片真实格式与声明不符");
        return bytes;
    }

    private ResponseStatusException invalid(String reason) {
        return new ResponseStatusException(HttpStatus.BAD_REQUEST, reason);
    }
}
