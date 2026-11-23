<script setup>
import { computed, ref, watch } from 'vue'
import { useAuthStore } from '../stores/auth'
import { normalizeImageUrl } from '../api'

const props = defineProps({ size: { type: Number, default: 40 } })
const authStore = useAuthStore()
const failed = ref(false)
const imageUrl = computed(() => normalizeImageUrl(authStore.user?.avatarPath))
const initials = computed(() => {
  const name = authStore.user?.username || authStore.user?.email || 'U'
  return name.trim().charAt(0).toUpperCase() || 'U'
})
watch(imageUrl, () => { failed.value = false })
</script>

<template>
  <span class="profile-avatar" :style="{ width: `${props.size}px`, height: `${props.size}px` }">
    <img v-if="imageUrl && !failed" :src="imageUrl" alt="用户头像" @error="failed = true" />
    <span v-else>{{ initials }}</span>
  </span>
</template>

<style scoped>
.profile-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  border-radius: 50%;
  overflow: hidden;
  background: var(--accent-soft);
  color: var(--accent-hover);
  font-weight: 700;
}
.profile-avatar img { width: 100%; height: 100%; object-fit: cover; }
</style>
