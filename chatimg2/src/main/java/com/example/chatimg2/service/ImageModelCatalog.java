package com.example.chatimg2.service;

import com.example.chatimg2.exception.BusinessException;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import java.util.List;

@Service
public class ImageModelCatalog {
    public record ImageModel(String id, String name) {}
    private static final List<ImageModel> MODELS = List.of(
            new ImageModel("gpt-image-2", "GPT Image 2"),
            new ImageModel("gpt-image-2.5-flare", "Image 2.5 · Flare"),
            new ImageModel("gpt-image-2.5-sunburst", "Image 2.5 · Sunburst"));
    private final String textDefault;
    private final String editDefault;
    public ImageModelCatalog(@Value("${app.api.model.text2img:gpt-image-2}") String textDefault,
                             @Value("${app.api.model.img2img:gpt-image-2}") String editDefault) {
        this.textDefault = requireAllowed(textDefault);
        this.editDefault = requireAllowed(editDefault);
    }
    public static List<ImageModel> models() { return MODELS; }
    public String resolve(String requested, String type) {
        return requireAllowed(requested == null ? ("img2img".equals(type) ? editDefault : textDefault) : requested);
    }
    public static String requireAllowed(String model) {
        if (MODELS.stream().noneMatch(item -> item.id().equals(model))) {
            throw new BusinessException("IMAGE_MODEL_INVALID", "不支持的图片模型");
        }
        return model;
    }
}