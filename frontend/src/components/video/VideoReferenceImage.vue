<script setup>
import { onUnmounted, ref, useAttrs, watch } from 'vue'
import api from '../../api'
import ImageLightbox from '../ImageLightbox.vue'

defineOptions({ inheritAttrs: false })

const props = defineProps({
  sourceUrl: {
    type: String,
    default: ''
  },
  previewPath: {
    type: String,
    default: ''
  },
  alt: {
    type: String,
    default: ''
  }
})

const attrs = useAttrs()
const displayUrl = ref('')
const previewImage = ref('')
let objectUrl = ''
let loadVersion = 0

function releaseObjectUrl() {
  if (!objectUrl) return
  URL.revokeObjectURL(objectUrl)
  objectUrl = ''
}

function directUrl(value) {
  const url = (value || '').trim()
  if (!url) return ''
  if (/^(data:|blob:)/i.test(url)) return url
  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      if (parsed.pathname.startsWith('/video-media/')) {
        const mediaPath = parsed.pathname.replace(/%40/gi, '@')
        return `${mediaPath}${parsed.search}${parsed.hash}`
      }
    } catch {
      return ''
    }
  }
  if (/^https:\/\//i.test(url)) return url
  if (/^http:\/\//i.test(url)) {
    return window.location.protocol === 'https:' ? '' : url
  }
  const normalized = url.startsWith('/') ? url : `/${url}`
  return normalized.startsWith('/video-media/')
    ? normalized.replace(/%40/gi, '@')
    : normalized
}

async function loadImage() {
  const version = ++loadVersion
  previewImage.value = ''
  releaseObjectUrl()
  displayUrl.value = ''

  if (!props.previewPath) {
    displayUrl.value = directUrl(props.sourceUrl)
    return
  }

  try {
    const response = await api.get(props.previewPath, { responseType: 'blob' })
    const nextObjectUrl = URL.createObjectURL(response.data)
    if (version !== loadVersion) {
      URL.revokeObjectURL(nextObjectUrl)
      return
    }
    objectUrl = nextObjectUrl
    displayUrl.value = nextObjectUrl
  } catch {
    if (version === loadVersion) displayUrl.value = directUrl(props.sourceUrl)
  }
}

watch(() => [props.previewPath, props.sourceUrl], loadImage, { immediate: true })

onUnmounted(() => {
  loadVersion += 1
  releaseObjectUrl()
})
</script>

<template>
  <img
    v-bind="attrs"
    :src="displayUrl || undefined"
    :alt="alt"
    referrerpolicy="no-referrer"
    tabindex="0" role="button"
    style="cursor: zoom-in"
    @click.stop="previewImage = displayUrl"
    @keydown.enter.prevent="previewImage = displayUrl"
  />
  <ImageLightbox :src="previewImage" :alt="alt" @close="previewImage = ''" />
</template>
