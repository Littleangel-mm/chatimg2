package com.example.chatimg2.service;

import com.example.chatimg2.config.ImageStorageConfig;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.web.server.ResponseStatusException;
import java.nio.file.Path;
import java.nio.file.Files;
import java.util.Base64;
import java.util.List;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;

class AssistantImageServiceTest {
    @TempDir Path root;
    private static final String PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";

    private AssistantImageService service() {
        ImageStorageConfig config = mock(ImageStorageConfig.class);
        when(config.getBackupDir()).thenReturn(root);
        return new AssistantImageService(config);
    }

    @Test
    void validatesCountBase64HeaderMimeAndSize() {
        AssistantImageService service = service();
        service.validate(List.of(PNG));
        for (String value : List.of("data:image/png;base64,!!!!", "data:image/png;base64,AAAA", "data:image/png;base64,", PNG.replace("image/png", "image/jpeg"), "https://localhost/image.png", "data:image/svg+xml;base64,AAAA")) {
            assertThrows(ResponseStatusException.class, () -> service.validate(List.of(value)));
        }
        assertThrows(ResponseStatusException.class, () -> service.validate(List.of(PNG, PNG, PNG, PNG, PNG)));
        String oversized = "data:image/png;base64," + Base64.getEncoder().encodeToString(new byte[AssistantImageService.MAX_IMAGE_BYTES + 1]);
        assertThrows(ResponseStatusException.class, () -> service.validate(List.of(oversized)));
    }

    @Test
    void acceptsJpegAndWebpSignatures() {
        AssistantImageService service = service();
        service.validate(List.of("data:image/jpeg;base64," + Base64.getEncoder().encodeToString(new byte[]{(byte)255, (byte)216, (byte)255, (byte)224})));
        service.validate(List.of("data:image/webp;base64," + Base64.getEncoder().encodeToString(new byte[]{'R','I','F','F',8,0,0,0,'W','E','B','P','V','P','8',' '})));
    }

    @Test
    void storesOnlyInUserDirectoryAndRejectsOtherUsersAndTraversal() throws Exception {
        AssistantImageService service = service();
        String url = service.store(7, List.of(PNG)).get(0);
        assertEquals(PNG, service.inline(7, url));
        assertThrows(ResponseStatusException.class, () -> service.inline(8, url));
        for (String path : List.of("/img/assistant/7/../8/x.png", "file:///etc/passwd", "/img/assistant/7/%2e%2e/secret.png", "https://example.com/x.png")) {
            assertThrows(ResponseStatusException.class, () -> service.inline(7, path));
        }
        Files.delete(root.resolve(url.substring("/img/".length())));
        assertThrows(ResponseStatusException.class, () -> service.inline(7, url));
    }
}
