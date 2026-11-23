package com.example.chatimg2.service;

import com.example.chatimg2.config.ImageStorageConfig;
import com.example.chatimg2.repository.UserAccountRepository;
import lombok.RequiredArgsConstructor;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionSynchronization;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import org.springframework.web.multipart.MultipartFile;

import javax.imageio.ImageIO;
import javax.imageio.ImageReader;
import java.awt.Graphics2D;
import java.awt.RenderingHints;
import java.awt.image.BufferedImage;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Locale;
import java.util.UUID;

@Service
@RequiredArgsConstructor
public class ProfileService {
    private static final long MAX_BYTES = 5 * 1024 * 1024;
    private static final long MAX_PIXELS = 16_000_000;
    private final UserAccountRepository userRepository;
    private final ImageStorageConfig storageConfig;

    @Transactional
    public String uploadAvatar(Integer userId, MultipartFile file) throws IOException {
        if (file == null || file.isEmpty()) throw new IllegalArgumentException("请选择头像图片");
        if (file.getSize() > MAX_BYTES) throw new IllegalArgumentException("头像不能超过 5MB");
        BufferedImage avatar;
        try {
            avatar = readAvatar(file.getBytes());
        } catch (IOException e) {
            throw new IllegalArgumentException("图片已损坏，请重新选择 JPG 或 PNG 图片", e);
        }
        // Lock the current row so updating an avatar preserves concurrent credit changes.
        var user = userRepository.findByIdForUpdate(userId)
                .orElseThrow(() -> new IllegalArgumentException("用户不存在"));
        Path directory = storageConfig.getBackupDir().resolve("avatars");
        Files.createDirectories(directory);
        String name = UUID.randomUUID() + ".png";
        Path target = directory.resolve(name);
        String previous = user.getAvatarPath();
        try {
            if (!ImageIO.write(avatar, "png", target.toFile())) throw new IOException("Avatar encoder unavailable");
            user.setAvatarPath("avatars/" + name);
            userRepository.saveAndFlush(user);
        } catch (IOException | RuntimeException e) {
            Files.deleteIfExists(target);
            throw e;
        }
        // Remove the old file only after the database has committed the new path.
        TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
            @Override
            public void afterCompletion(int status) {
                if (status != STATUS_COMMITTED) {
                    deleteQuietly(target);
                } else if (previous != null && previous.matches("avatars/[a-f0-9-]{36}\\.png")) {
                    deleteQuietly(storageConfig.getBackupDir().resolve(previous));
                }
            }
        });
        return user.getAvatarPath();
    }

    private BufferedImage readAvatar(byte[] bytes) throws IOException {
        try (var input = ImageIO.createImageInputStream(new ByteArrayInputStream(bytes))) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw new IllegalArgumentException("请上传有效的 JPG 或 PNG 图片");
            ImageReader reader = readers.next();
            try {
                String format = reader.getFormatName().toLowerCase(Locale.ROOT);
                if (!format.equals("jpeg") && !format.equals("png")) {
                    throw new IllegalArgumentException("仅支持 JPG、PNG 头像");
                }
                reader.setInput(input, true, true);
                int width = reader.getWidth(0);
                int height = reader.getHeight(0);
                if (width <= 0 || height <= 0 || (long) width * height > MAX_PIXELS) {
                    throw new IllegalArgumentException("头像分辨率过大，请使用不超过 1600 万像素的图片");
                }
                BufferedImage source = reader.read(0);
                int side = Math.min(width, height);
                BufferedImage result = new BufferedImage(256, 256, BufferedImage.TYPE_INT_ARGB);
                Graphics2D graphics = result.createGraphics();
                try {
                    graphics.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
                    int x = (width - side) / 2;
                    int y = (height - side) / 2;
                    graphics.drawImage(source, 0, 0, 256, 256, x, y, x + side, y + side, null);
                } finally {
                    graphics.dispose();
                }
                return result;
            } finally {
                reader.dispose();
            }
        }
    }

    private void deleteQuietly(Path path) {
        try {
            Files.deleteIfExists(path);
        } catch (IOException ignored) {
            // An orphaned file must not undo an already committed profile update.
        }
    }
}
