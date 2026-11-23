<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref } from 'vue'
import { useAuthStore } from '../stores/auth'
import { useUserStore } from '../stores/user'
import UserAvatar from './UserAvatar.vue'

const emit = defineEmits(['open'])
const authStore = useAuthStore()
const userStore = useUserStore()
const root = ref(null)
const trigger = ref(null)
const closeButton = ref(null)
const fileInput = ref(null)
const showMenu = ref(false)
const showProfile = ref(false)
const uploading = ref(false)
const error = ref('')
const notice = ref('')
const profile = computed(() => ({
  name: authStore.user?.username || authStore.user?.email?.split('@')[0] || '未设置',
  email: authStore.user?.email || '未设置',
  role: authStore.isAdmin ? '管理员' : '用户',
  credits: userStore.isActivated ? userStore.remainingCredits : (authStore.user?.remainingCredits ?? 0),
  keyCode: authStore.isAdmin ? '管理员不绑定密钥' : userStore.keyCode || '未激活'
}))

function toggleMenu() {
  showMenu.value = !showMenu.value
  if (showMenu.value) emit('open')
}

async function openProfile() {
  showMenu.value = false
  showProfile.value = true
  error.value = ''
  notice.value = ''
  await nextTick()
  closeButton.value?.focus()
  try {
    await authStore.fetchMe()
  } catch {
    error.value = '资料刷新失败，请稍后重新打开个人中心'
  }
}

function closeProfile() {
  showProfile.value = false
  nextTick(() => trigger.value?.focus())
}

function onOutsideClick(event) {
  if (!root.value?.contains(event.target)) showMenu.value = false
}

function onEscape(event) {
  if (event.key !== 'Escape') return
  if (showProfile.value) closeProfile()
  else if (showMenu.value) {
    showMenu.value = false
    trigger.value?.focus()
  }
}

function trapFocus(event) {
  if (event.key !== 'Tab') return
  const elements = [...event.currentTarget.querySelectorAll('button:not(:disabled), input:not([hidden]):not(:disabled), [href]')]
  const first = elements[0]
  const last = elements.at(-1)
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last?.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first?.focus()
  }
}

async function uploadAvatar(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file || uploading.value) return
  error.value = ''
  notice.value = ''
  if (!['image/jpeg', 'image/png'].includes(file.type)) {
    error.value = '请选择 JPG 或 PNG 图片'
    return
  }
  if (file.size > 5 * 1024 * 1024) {
    error.value = '头像不能超过 5MB'
    return
  }
  uploading.value = true
  try {
    await authStore.uploadAvatar(file)
    notice.value = '头像已更新'
  } catch (err) {
    error.value = err.response?.data?.message || err.message || '头像上传失败，请重试'
  } finally {
    uploading.value = false
  }
}

onMounted(() => {
  document.addEventListener('click', onOutsideClick)
  document.addEventListener('keydown', onEscape)
})
onUnmounted(() => {
  document.removeEventListener('click', onOutsideClick)
  document.removeEventListener('keydown', onEscape)
})
</script>

<template>
  <div ref="root" class="account-menu">
    <button ref="trigger" class="avatar-button" type="button" aria-label="打开账号菜单"
      :aria-expanded="showMenu" @click="toggleMenu">
      <UserAvatar />
    </button>
    <div v-if="showMenu" class="account-dropdown">
      <button type="button" @click="openProfile">个人中心 <span aria-hidden="true">›</span></button>
    </div>
    <Teleport to="body">
      <div v-if="showProfile" class="profile-overlay" @click.self="closeProfile">
        <section class="profile-panel" role="dialog" aria-modal="true" aria-labelledby="profile-title" @keydown="trapFocus">
          <header class="profile-heading">
            <h2 id="profile-title">个人中心</h2>
            <button ref="closeButton" class="close-button" type="button" aria-label="关闭个人中心" @click="closeProfile">×</button>
          </header>
          <div class="profile-top">
            <UserAvatar :size="80" />
            <div class="profile-identity">
              <strong>{{ profile.name }}</strong>
              <button v-if="authStore.isUser" type="button" class="upload-button" :disabled="uploading" @click="fileInput?.click()">
                {{ uploading ? '上传中…' : '上传头像' }}
              </button>
              <input ref="fileInput" type="file" accept="image/jpeg,image/png" hidden :disabled="uploading" @change="uploadAvatar" />
              <p v-if="authStore.isUser" class="upload-hint">JPG / PNG，最大 5MB，图片将居中裁剪</p>
            </div>
          </div>
          <p v-if="error" class="profile-error" role="alert">{{ error }}</p>
          <p v-if="notice" class="profile-notice" role="status">{{ notice }}</p>
          <dl class="profile-details">
            <div><dt>邮箱</dt><dd>{{ profile.email }}</dd></div>
            <div><dt>身份</dt><dd>{{ profile.role }}</dd></div>
            <div><dt>积分</dt><dd>{{ profile.credits }}</dd></div>
            <div><dt>密钥</dt><dd>{{ profile.keyCode }}</dd></div>
          </dl>
        </section>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.account-menu { position: relative; display: flex; flex-shrink: 0; }
.avatar-button { display: flex; padding: 0; border: 1px solid var(--accent-border); border-radius: 50%; background: transparent; box-shadow: var(--shadow-sm); }
.avatar-button:hover { box-shadow: 0 0 0 3px var(--accent-soft); }
.account-dropdown { position: absolute; top: calc(100% + 10px); right: 0; z-index: 30; width: 170px; padding: 6px; background: var(--bg-elevated); border: 1px solid var(--border); border-radius: 12px; box-shadow: var(--shadow-lg); }
.account-dropdown button { display: flex; justify-content: space-between; width: 100%; padding: 12px; border-radius: 8px; color: var(--text); background: transparent; text-align: left; }
.account-dropdown button:hover { background: var(--accent-soft); }
.profile-overlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(54, 31, 37, 0.25); }
.profile-panel { box-sizing: border-box; width: min(460px, 100%); max-height: calc(100dvh - 32px); overflow-y: auto; padding: 24px; border: 1px solid var(--border); border-radius: 20px; background: var(--bg-elevated, #fffaf8); box-shadow: var(--shadow-lg); color: var(--text); }
.profile-heading { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; }
.profile-heading h2 { font-size: 20px; color: var(--text-strong); }
.close-button { width: 36px; height: 36px; border-radius: 50%; font-size: 24px; color: var(--text-muted); background: var(--accent-soft); }
.profile-top { display: flex; align-items: center; gap: 16px; margin-bottom: 24px; }
.profile-identity { display: flex; flex-direction: column; align-items: flex-start; gap: 8px; min-width: 0; }
.profile-identity strong { max-width: 100%; overflow-wrap: anywhere; }
.upload-button { padding: 7px 14px; border: 1px solid var(--accent-border); border-radius: 8px; color: var(--accent-hover); background: var(--accent-soft); }
.upload-button:disabled { opacity: 0.6; cursor: wait; }
.upload-hint { font-size: 12px; line-height: 1.5; color: var(--text-muted); }
.profile-details { display: grid; gap: 16px; }
.profile-details div { display: grid; grid-template-columns: 56px minmax(0, 1fr); gap: 12px; align-items: start; }
.profile-details dt { font-size: 13px; color: var(--text-muted); }
.profile-details dd { margin: 0; font-size: 14px; overflow-wrap: anywhere; }
.profile-error, .profile-notice { margin-bottom: 16px; font-size: 13px; line-height: 1.5; }
.profile-error { color: var(--danger, #b83045); }
.profile-notice { color: var(--accent-hover); }
@media (max-width: 480px) { .profile-panel { padding: 20px; } .profile-top { gap: 12px; } }
</style>
