package com.example.chatimg2.service;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.*;
class ImageModelCatalogTest {
 @Test void validatesDefaultsAndExactIds() {
  var catalog = new ImageModelCatalog("gpt-image-2", "gpt-image-2.5-flare");
  assertThat(catalog.resolve(null,"text2img")).isEqualTo("gpt-image-2");
  assertThat(catalog.resolve(null,"img2img")).isEqualTo("gpt-image-2.5-flare");
  for(var item: ImageModelCatalog.models()) assertThat(catalog.resolve(item.id(),"text2img")).isEqualTo(item.id());
  for(String invalid: java.util.List.of("", "gpt-image-evil", " gpt-image-2"))
   assertThatThrownBy(()->catalog.resolve(invalid,"text2img")).isInstanceOf(com.example.chatimg2.exception.BusinessException.class);
  assertThatThrownBy(()->new ImageModelCatalog("evil","gpt-image-2")).isInstanceOf(com.example.chatimg2.exception.BusinessException.class);
 }
}