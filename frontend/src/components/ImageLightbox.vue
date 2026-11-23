<script setup>
import { onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  src: { type: String, default: '' },
  alt: { type: String, default: '图片预览' }
})

const emit = defineEmits(['close'])
const zoom = ref(1)
const imageEl = ref(null)
const imageSize = ref({ width: 0, height: 0 })

function measureImage() {
  if (zoom.value !== 1 || !imageEl.value) return
  imageSize.value = { width: imageEl.value.clientWidth, height: imageEl.value.clientHeight }
}

function changeZoom(delta) {
  if (zoom.value === 1) measureImage()
  zoom.value = Math.max(1, Math.min(5, Math.round((zoom.value + delta) * 100) / 100))
}

function close() {
  emit('close')
}

function onKeydown(event) {
  if (event.key === 'Escape') close()
}

watch(
  () => props.src,
  (src) => {
    zoom.value = 1
    imageSize.value = { width: 0, height: 0 }
    document.body.style.overflow = src ? 'hidden' : ''
    if (src) {
      window.addEventListener('keydown', onKeydown)
    } else {
      window.removeEventListener('keydown', onKeydown)
    }
  }
)

onBeforeUnmount(() => {
  document.body.style.overflow = ''
  window.removeEventListener('keydown', onKeydown)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="lightbox-fade">
      <div
        v-if="src"
        class="image-lightbox"
        role="dialog"
        aria-modal="true"
        :aria-label="alt"
        @click="close"
      >
        <button class="image-lightbox-close" type="button" aria-label="关闭图片预览" @click.stop="close">
          &times;
        </button>
        <div class="image-lightbox-tools" @click.stop>
          <button type="button" aria-label="缩小图片" :disabled="zoom <= 1" @click="changeZoom(-0.5)">−</button>
          <button type="button" aria-label="重置缩放" @click="zoom = 1">{{ Math.round(zoom * 100) }}%</button>
          <button type="button" aria-label="放大图片" :disabled="zoom >= 5" @click="changeZoom(0.5)">+</button>
          <a :href="src" target="_blank" rel="noopener noreferrer">查看原图</a>
        </div>
        <div class="image-lightbox-viewport" @wheel.ctrl.prevent="changeZoom($event.deltaY < 0 ? 0.25 : -0.25)">
          <img ref="imageEl" :src="src" :alt="alt"
            :style="zoom > 1 ? { width: imageSize.width * zoom + 'px', height: imageSize.height * zoom + 'px', maxWidth: 'none', maxHeight: 'none' } : {}"
            @load="measureImage" @click.stop @dblclick.stop="zoom > 1 ? zoom = 1 : changeZoom(1)" />
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.image-lightbox {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 56px 24px 24px;
  background: rgba(20, 16, 18, 0.82);
  backdrop-filter: blur(4px);
}

.image-lightbox-viewport {
  width: 100%;
  height: 100%;
  overflow: auto;
  display: flex;
  align-items: safe center;
  justify-content: safe center;
}

.image-lightbox-tools {
  position: fixed;
  z-index: 1;
  top: 14px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  color: #fff;
}
.image-lightbox-tools button, .image-lightbox-tools a {
  padding: 7px 10px;
  background: rgba(20, 16, 18, 0.8);
  color: #fff;
  border: 1px solid rgba(255, 255, 255, 0.36);
  border-radius: 8px;
  white-space: nowrap;
}
.image-lightbox-tools button:disabled { opacity: 0.4; }

.image-lightbox img {
  flex-shrink: 0;
  display: block;
  width: auto;
  height: auto;
  max-width: min(94vw, 1440px);
  max-height: calc(100vh - 80px);
  object-fit: contain;
  border-radius: 6px;
  box-shadow: 0 18px 56px rgba(0, 0, 0, 0.42);
}

.image-lightbox-close {
  position: fixed;
  top: 18px;
  right: 22px;
  width: 38px;
  height: 38px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid rgba(255, 255, 255, 0.36);
  border-radius: 50%;
  background: rgba(20, 16, 18, 0.7);
  color: #fff;
  font-size: 28px;
  line-height: 1;
  cursor: pointer;
}

.image-lightbox-close:hover {
  background: rgba(20, 16, 18, 0.92);
}

.lightbox-fade-enter-active,
.lightbox-fade-leave-active {
  transition: opacity 0.16s ease;
}

.lightbox-fade-enter-from,
.lightbox-fade-leave-to {
  opacity: 0;
}

@media (max-width: 640px) {
  .image-lightbox {
    padding: 52px 12px 12px;
  }

  .image-lightbox img {
    max-width: calc(100vw - 24px);
    max-height: calc(100vh - 64px);
  }

  .image-lightbox-close {
    top: 10px;
    right: 12px;
  }
}
</style>
