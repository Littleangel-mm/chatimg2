<script setup>
import { ref, onMounted, onUnmounted, onActivated, onDeactivated } from 'vue'
import { useUserStore } from '../stores/user'

const userStore = useUserStore()
const visible = ref(false)
const inputKey = ref('')
const error = ref('')
const success = ref('')
const submitting = ref(false)

onMounted(() => {
  window.addEventListener('open-key-modal', open)
  if (userStore.isActivated) {
    userStore.syncCreditsFromServer()
    return
  }
  open()
})

onUnmounted(() => {
  window.removeEventListener('open-key-modal', open)
})

onActivated(() => window.addEventListener('open-key-modal', open))
onDeactivated(() => {
  window.removeEventListener('open-key-modal', open)
  visible.value = false
  success.value = ''
})

async function open() {
  visible.value = true
  inputKey.value = userStore.keyCode || ''
  error.value = ''
  success.value = ''
  if (userStore.isActivated) {
    await userStore.syncCreditsFromServer()
  }
}

function close() {
  if (!userStore.isActivated || submitting.value) return
  visible.value = false
}

async function submit() {
  if (submitting.value || userStore.activating) return
  if (!inputKey.value.trim()) {
    error.value = '请输入密钥'
    return
  }
  error.value = ''
  submitting.value = true
  try {
    await userStore.activate(inputKey.value.trim())
    success.value = `激活成功，当前剩余 ${userStore.remainingCredits} 积分`
    visible.value = false
    // History loading is independent of a successful credit activation.
    userStore.fetchHistory().catch(() => {})
  } catch (e) {
    error.value = e.response?.data?.message || e.message || '激活失败'
  } finally {
    submitting.value = false
  }
}
</script>

<template>
  <Teleport to="body">
    <div v-if="success" class="activation-notice" role="status">
      {{ success }}
      <button type="button" aria-label="关闭激活提示" @click="success = ''">×</button>
    </div>
    <Transition name="fade">
      <div v-if="visible" class="overlay" @click.self="close">
        <div class="modal card" role="dialog" aria-modal="true" aria-labelledby="key-modal-title">
          <div class="modal-header">
            <h2 id="key-modal-title">激活密钥</h2>
            <p>输入管理员在后台创建/修改的密钥编号（如 IMG2-XXXXXXXX）</p>
          </div>
          <input
            v-model="inputKey"
            type="text"
            placeholder="请输入密钥编号"
            class="key-input"
            :disabled="submitting || userStore.activating"
            @keyup.enter="submit"
          />
          <p v-if="error" class="error" role="alert">{{ error }}</p>
          <button class="btn-primary full" :disabled="submitting || userStore.activating" @click="submit">
            {{ submitting || userStore.activating ? '验证中...' : '激活' }}
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped>
.activation-notice {
  position: fixed;
  top: 20px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 1100;
  display: flex;
  align-items: center;
  gap: 14px;
  width: max-content;
  max-width: calc(100vw - 32px);
  padding: 12px 18px;
  border: 1px solid var(--accent-border);
  border-radius: 12px;
  background: var(--bg-elevated);
  color: var(--accent-hover);
  box-shadow: var(--shadow-lg);
  font-size: 14px;
}
.activation-notice button { background: transparent; color: inherit; font-size: 20px; }

.overlay {
  position: fixed;
  inset: 0;
  background: rgba(70, 45, 50, 0.32);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
  padding: 24px;
}

.modal {
  width: 100%;
  max-width: 420px;
  padding: 32px;
}

.modal-header h2 {
  font-family: var(--font-serif);
  font-size: 28px;
  margin-bottom: 8px;
}

.modal-header p {
  color: var(--text-muted);
  font-size: 14px;
  margin-bottom: 24px;
}

.key-input {
  width: 100%;
  padding: 14px 16px;
  background: var(--bg-input);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  color: var(--text);
  font-size: 15px;
  outline: none;
  margin-bottom: 12px;
}

.key-input:focus {
  border-color: var(--accent);
}

.error {
  color: var(--danger);
  font-size: 13px;
  margin-bottom: 12px;
}

.full {
  width: 100%;
  padding: 14px;
}
</style>
