<script setup>
import { ref, onMounted, onUnmounted, computed, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { useUserStore } from './stores/user'
import { useConversationsStore } from './stores/conversations'
import { useVideosStore } from './stores/videos'
import AppHeader from './components/AppHeader.vue'
import { prefetchRoute } from './utils/prefetch'

const router = useRouter()
const route = useRoute()
const userStore = useUserStore()
const conversationsStore = useConversationsStore()
const videosStore = useVideosStore()
const navigating = ref(false)

const showHeader = computed(() => route.path.startsWith('/admin'))

let removeBefore = null
let removeAfter = null
let sharedStateTimer = null
let sharedStateRefreshing = false
let lastSharedRefresh = Date.now()
let lastCreditRefresh = Date.now()
let disposed = false

function scheduleSharedRefresh() {
  if (disposed) return
  window.clearTimeout(sharedStateTimer)
  const hasPending = conversationsStore.hasProcessingMessages || videosStore.processingTasks.length > 0
  sharedStateTimer = window.setTimeout(refreshSharedState, hasPending ? 8000 : 60000)
}

watch(() => conversationsStore.hasProcessingMessages || videosStore.processingTasks.length > 0,
  scheduleSharedRefresh)

async function refreshSharedState() {
  const isGenerationRoute = route.name === 'home' || route.name === 'video'
  if (sharedStateRefreshing || document.hidden || !isGenerationRoute || !userStore.isActivated) {
    scheduleSharedRefresh()
    return
  }
  if (Date.now() - lastSharedRefresh < 5000) { scheduleSharedRefresh(); return }
  sharedStateRefreshing = true
  lastSharedRefresh = Date.now()
  try {
    if (route.name === 'video') {
      await videosStore.refreshProcessing()
      conversationsStore.syncVideoTasks(videosStore.tasks)
    }
    await conversationsStore.loadRemote()
    if (Date.now() - lastCreditRefresh >= 60000) {
      lastCreditRefresh = Date.now()
      await userStore.syncCreditsFromServer()
    }
  } catch {
    /* The next interval or focus event retries transient failures. */
  } finally {
    sharedStateRefreshing = false
    scheduleSharedRefresh()
  }
}

function onWindowFocus() {
  if (userStore.isActivated) {
    refreshSharedState()
  }
}

function onVisibilityChange() {
  if (!document.hidden) refreshSharedState()
}

onMounted(() => {
  window.addEventListener('focus', onWindowFocus)
  window.addEventListener('online', refreshSharedState)
  document.addEventListener('visibilitychange', onVisibilityChange)
  scheduleSharedRefresh()

  removeBefore = router.beforeEach((to, from, next) => {
    if (to.path !== from.path) navigating.value = true
    prefetchRoute(to.name)
    next()
  })
  removeAfter = router.afterEach(() => {
    navigating.value = false
  })
})

onUnmounted(() => {
  disposed = true
  window.removeEventListener('focus', onWindowFocus)
  window.removeEventListener('online', refreshSharedState)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (sharedStateTimer) window.clearTimeout(sharedStateTimer)
  removeBefore?.()
  removeAfter?.()
})
</script>

<template>
  <div class="app-root" :class="{ 'chat-mode': !showHeader }">
    <div class="nav-bar" :class="{ active: navigating }" />
    <AppHeader v-if="showHeader" />
    <router-view v-slot="{ Component, route: r }">
      <keep-alive :include="['home', 'inspiration', 'video', 'admin-users', 'admin-keys']">
        <component v-if="Component" :is="Component" :key="r.name" class="page-view" />
      </keep-alive>
      <div v-if="!Component" class="page-loading">加载中...</div>
    </router-view>
  </div>
</template>
