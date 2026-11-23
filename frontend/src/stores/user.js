import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '../api'
import { useConversationsStore } from './conversations'
import { useAuthStore } from './auth'
import { resolveGenerationStatus } from '../utils/generation'
import { dataUrlToFile } from '../utils/image'

export const DEFAULT_IMAGE_MODEL = 'gpt-image-2'
const IMAGE_MODEL_LABELS = {
  'gpt-image-2': 'GPT Image 2',
  'gpt-image-2.5-flare': 'Image 2.5 · Flare',
  'gpt-image-2.5-sunburst': 'Image 2.5 · Sunburst'
}
const CACHE_KEY = 'userCache'
const GENERATION_SUBMIT_ATTEMPTS = 3
const GENERATION_RETRY_DELAY_MS = 800
let historyFetchPromise = null
let historyFetchOwner = null

function readCache() {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null')
  } catch {
    return null
  }
}

function writeCache(data) {
  localStorage.setItem(CACHE_KEY, JSON.stringify({ ...data, updatedAt: Date.now() }))
}

function isInvalidKeyError(e) {
  const status = e.response?.status
  const msg = e.response?.data?.message || e.message || ''
  return status === 401 || msg.includes('无效') || msg.includes('禁用') || msg.includes('不存在')
}

export const useUserStore = defineStore('user', () => {
  const cached = readCache()
  const keyCode = ref(localStorage.getItem('keyCode') || '')
  const keyId = ref(cached?.keyId ?? null)
  const totalCredits = ref(cached?.totalCredits ?? 0)
  const usedCredits = ref(cached?.usedCredits ?? 0)
  const history = ref(cached?.history ?? [])
  const activating = ref(false)
  const generating = ref(false)
  const refreshing = ref(false)
  const syncingCredits = ref(false)
  const pendingGenerations = new Map()
  const imageModels = ref([{ id: DEFAULT_IMAGE_MODEL, name: IMAGE_MODEL_LABELS[DEFAULT_IMAGE_MODEL] }])
  const imageModelsLoading = ref(false)
  const imageModelsError = ref('')
  let imageModelsPromise = null
  let sessionInitPromise = null
  let creditSyncPromise = null

  function fetchImageModels() {
    if (imageModelsPromise) return imageModelsPromise
    imageModelsLoading.value = true
    imageModelsError.value = ''
    imageModelsPromise = (async () => {
      try {
        const { data } = await api.get('/user/image-models')
        const entries = data.data
        if (data.code !== 200 || !Array.isArray(entries) || !entries.length ||
            entries.some(item => !item || !Object.hasOwn(IMAGE_MODEL_LABELS, item.id) ||
              typeof item.name !== 'string' || !item.name.trim()) ||
            new Set(entries.map(item => item.id)).size !== entries.length ||
            !entries.some(item => item.id === DEFAULT_IMAGE_MODEL)) {
          throw new Error('模型列表返回无效')
        }
        imageModels.value = entries.map(item => ({ id: item.id, name: IMAGE_MODEL_LABELS[item.id] }))
        return true
      } catch {
        imageModels.value = [{ id: DEFAULT_IMAGE_MODEL, name: IMAGE_MODEL_LABELS[DEFAULT_IMAGE_MODEL] }]
        imageModelsError.value = '图片模型列表加载失败，暂仅支持 GPT Image 2，请重试'
        return false
      } finally {
        imageModelsLoading.value = false
        imageModelsPromise = null
      }
    })()
    return imageModelsPromise
  }

  function isImageModelAvailable(model) {
    return model === DEFAULT_IMAGE_MODEL || (!imageModelsLoading.value &&
      !imageModelsError.value && imageModels.value.some(item => item.id === model))
  }

  const remainingCredits = computed(() => {
    const authStore = useAuthStore()
    if (authStore.isUser && authStore.user?.remainingCredits != null) {
      return authStore.user.remainingCredits
    }
    const remaining = totalCredits.value - usedCredits.value
    return Number.isFinite(remaining) ? Math.max(0, remaining) : 0
  })
  const isActivated = computed(() => {
    const authStore = useAuthStore()
    return !!keyCode.value || authStore.isUser
  })
  const isBusy = computed(() => activating.value || generating.value)

  function persist() {
    if (!keyCode.value) return
    writeCache({
      keyId: keyId.value,
      totalCredits: totalCredits.value,
      usedCredits: usedCredits.value,
      history: history.value
    })
  }

  function hydrateFromCache() {
    const cache = readCache()
    if (!cache || !keyCode.value) return false
    keyId.value = cache.keyId
    totalCredits.value = cache.totalCredits ?? 0
    usedCredits.value = cache.usedCredits ?? 0
    history.value = cache.history ?? []
    return true
  }

  function applyActivationData(data) {
    if (!data) return
    keyId.value = data.keyId ?? keyId.value
    if (data.totalCredits != null) totalCredits.value = data.totalCredits
    if (data.usedCredits != null) usedCredits.value = data.usedCredits
    if (data.remainingCredits != null && data.totalCredits == null) {
      totalCredits.value = usedCredits.value + data.remainingCredits
    }
    persist()
  }

  function upsertHistoryRecord(record) {
    const idx = history.value.findIndex(item => item.id === record.id)
    if (idx >= 0) {
      history.value[idx] = record
    } else {
      history.value.unshift(record)
    }
    persist()
    try {
      useConversationsStore().syncRecord(record)
    } catch {
      /* store may not be ready during init */
    }
  }

  async function activate(code) {
    if (activating.value) throw new Error('密钥正在激活，请稍候')
    const authStore = useAuthStore()
    const ownerToken = authStore.token
    const normalized = code.trim().toUpperCase()
    activating.value = true
    try {
      const { data } = await api.post('/user/activate', { keyCode: normalized })
      if (data.code !== 200) throw new Error(data.message)
      if (ownerToken !== authStore.token) throw new Error('登录状态已变化，请重新激活密钥')
      if (data.data?.keyCode && data.data.keyCode.trim().toUpperCase() !== normalized) {
        throw new Error('返回的密钥与提交内容不一致，请重新激活')
      }
      if (authStore.isUser) {
        // Account balance includes all bound keys; one key's balance is not the account balance.
        if (!authStore.applyAccountCredits(data.data?.accountCredits)) {
          // Compatibility with backend versions that only return the activated key.
          const account = await authStore.fetchMe({ fresh: true })
          if (ownerToken !== authStore.token || !account) throw new Error('登录状态已变化，请重新激活密钥')
          if (!Number.isFinite(account.remainingCredits)) throw new Error('账号积分刷新失败，请重试')
        }
      }
      keyCode.value = normalized
      localStorage.setItem('keyCode', normalized)
      applyActivationData(data.data)
      useConversationsStore().bindKeyCode(useAuthStore().user?.email || normalized)
      return data.data
    } finally {
      activating.value = false
    }
  }

  async function fetchHistory() {
    const owner = historyOwner()
    if (!owner) return
    if (historyFetchPromise && historyFetchOwner === owner) return historyFetchPromise
    const request = loadHistory(owner)
    historyFetchPromise = request
    historyFetchOwner = owner
    try {
      return await request
    } finally {
      if (historyFetchPromise === request) {
        historyFetchPromise = null
        historyFetchOwner = null
      }
    }
  }

  function historyOwner() {
    const authStore = useAuthStore()
    if (authStore.isUser) return `user:${authStore.user?.id || authStore.user?.email}`
    return keyCode.value ? `key:${keyCode.value}` : ''
  }

  async function loadHistory(expectedOwner) {
    const authStore = useAuthStore()
    const params = keyCode.value ? { keyCode: keyCode.value } : undefined
    const { data } = await api.get('/user/history', { params })
    if (data.code === 200 && historyOwner() === expectedOwner) {
      history.value = data.data || []
      persist()
      try {
        const convStore = useConversationsStore()
        const ownerKey = authStore.user?.email || keyCode.value
        convStore.bindKeyCode(ownerKey)
        await convStore.loadRemote().catch(() => false)
        convStore.syncFromHistoryRecords(history.value)
      } catch {
        /* ignore */
      }
    }
  }

  function syncCreditsFromServer() {
    if (creditSyncPromise) return creditSyncPromise
    creditSyncPromise = refreshCredits().finally(() => { creditSyncPromise = null })
    return creditSyncPromise
  }

  async function refreshCredits() {
    const authStore = useAuthStore()
    syncingCredits.value = true
    try {
      if (authStore.isUser) return !!(await authStore.fetchMe())
      if (!keyCode.value) return false
      const expectedKey = keyCode.value
      const { data } = await api.post('/user/activate', { keyCode: expectedKey.trim().toUpperCase() })
      if (data.code !== 200) throw new Error(data.message)
      if (authStore.isUser || keyCode.value !== expectedKey || activating.value) return false
      applyActivationData(data.data)
      return true
    } catch (e) {
      if (!authStore.isUser && !activating.value && isInvalidKeyError(e)) {
        logout()
      }
      return false
    } finally {
      syncingCredits.value = false
    }
  }

  async function refreshSession() {
    const authStore = useAuthStore()
    if (authStore.isUser) {
      await authStore.fetchMe()
      await fetchHistory()
      return
    }
    if (!keyCode.value) return
    refreshing.value = true
    try {
      await activate(keyCode.value)
      await fetchHistory()
    } catch (e) {
      if (isInvalidKeyError(e)) {
        logout()
        throw new Error('密钥无效或已禁用，请重新激活')
      }
      throw e
    } finally {
      refreshing.value = false
    }
  }

  function initSession() {
    if (sessionInitPromise) return sessionInitPromise
    const authStore = useAuthStore()
    const ownerKey = authStore.user?.email || keyCode.value
    if (ownerKey) useConversationsStore().bindKeyCode(ownerKey)
    if (authStore.isUser) {
      sessionInitPromise = syncCreditsFromServer()
        .then(() => fetchHistory())
        .catch(() => fetchHistory().catch(() => {}))
        .finally(() => { sessionInitPromise = null })
      return sessionInitPromise
    }
    if (!keyCode.value) return Promise.resolve(false)
    sessionInitPromise = (async () => {
      hydrateFromCache()
      try {
        useConversationsStore().bindKeyCode(authStore.user?.email || keyCode.value)
      } catch {
        /* ignore */
      }
      const ok = await syncCreditsFromServer().catch(() => false)
      if (ok) await fetchHistory().catch(() => {})
      return ok
    })().finally(() => {
      sessionInitPromise = null
    })
    return sessionInitPromise
  }

  function generationRetryable(error) {
    if (error?.retryable === false) return false
    const status = Number(error?.response?.status)
    return !error?.response || status === 408 || status === 429 || status >= 500
  }

  function retryDelay(ms) {
    return new Promise(resolve => window.setTimeout(resolve, ms))
  }

  async function reconcileGeneration(clientMessageId) {
    if (!clientMessageId) return null
    await fetchHistory().catch(() => {})
    return history.value.find(record => record.clientMessageId === clientMessageId) || null
  }

  async function postGeneration(requestFactory, clientMessageId) {
    let lastError
    for (let attempt = 1; attempt <= GENERATION_SUBMIT_ATTEMPTS; attempt += 1) {
      try {
        const response = await requestFactory()
        const { data } = response
        if (data.code !== 200) {
          const error = new Error(data.message || '生成任务提交失败')
          error.retryable = false
          throw error
        }
        return data.data
      } catch (error) {
        lastError = error
        if (!generationRetryable(error)) break
        const recovered = await reconcileGeneration(clientMessageId)
        if (recovered) return recovered
        if (attempt < GENERATION_SUBMIT_ATTEMPTS) {
          await retryDelay(GENERATION_RETRY_DELAY_MS * attempt)
        }
      }
    }
    const recovered = await reconcileGeneration(clientMessageId)
    if (recovered) return recovered
    const error = new Error(lastError?.response?.data?.message || lastError?.message || '提交请求未被后端确认，请检查网络后重试')
    error.cause = lastError
    throw error
  }

  async function generateWithRetry({ prompt, type, sourceImage, sourceImages, clientMessageId, model = DEFAULT_IMAGE_MODEL }) {
    if (!isImageModelAvailable(model)) throw new Error('所选图片模型不可用，请重新加载模型列表')
    const images = Array.isArray(sourceImages) ? sourceImages : (sourceImage ? [sourceImage] : [])
    if (type === 'img2img' && (images.length === 0 || images.length > 4)) {
      throw new Error('请选择 1 至 4 张参考图')
    }
    const payload = { keyCode: keyCode.value, prompt, type, model, sourceImages: images, clientMessageId }
    const headers = clientMessageId ? { 'X-Request-ID': clientMessageId } : undefined
    let record
    if (type === 'img2img' && images.length) {
      const sourceFiles = images.map((image, index) => dataUrlToFile(image, 'source-' + index))
      try {
        record = await postGeneration(() => {
          const form = new FormData()
          form.append('prompt', prompt)
          form.append('type', type)
          form.append('model', model)
          if (keyCode.value) form.append('keyCode', keyCode.value)
          if (clientMessageId) form.append('clientMessageId', clientMessageId)
          for (const sourceFile of sourceFiles) {
            form.append(sourceFiles.length === 1 ? 'sourceImage' : 'sourceImages',
              sourceFile, sourceFile.name || 'source.jpg')
          }
          return api.post('/user/generate', form, { headers })
        }, clientMessageId)
      } catch (error) {
        const status = Number(error?.cause?.response?.status || error?.response?.status)
        if (![404, 405, 415].includes(status)) throw error
        record = await postGeneration(() => api.post('/user/generate', payload, { headers }), clientMessageId)
      }
    } else {
      record = await postGeneration(() => api.post('/user/generate', payload, { headers }), clientMessageId)
    }

    upsertHistoryRecord(record)
    applyLocalGenerationCharge(record)
    generating.value = false
    await syncCreditsFromServer()
    return record
  }

  function generate(request) {
    const key = request.clientMessageId || ''
    if (key && pendingGenerations.has(key)) return pendingGenerations.get(key)
    generating.value = true
    const operation = generateWithRetry(request)
      .catch(async error => {
        await Promise.all([
          syncCreditsFromServer().catch(() => {}),
          fetchHistory().catch(() => {})
        ])
        throw error
      })
      .finally(() => {
        if (key) pendingGenerations.delete(key)
        generating.value = pendingGenerations.size > 0
      })
    if (key) pendingGenerations.set(key, operation)
    return operation
  }

  function applyLocalGenerationCharge(record) {
    const cost = Number(record?.creditsCost || 20)
    if (!Number.isFinite(cost) || cost <= 0 || resolveGenerationStatus(record) !== 'processing') {
      return
    }
    const authStore = useAuthStore()
    if (authStore.isUser && authStore.user) {
      const used = Number(authStore.user.usedCredits || 0) + cost
      const total = Number(authStore.user.totalCredits || 0)
      authStore.applyAccountCredits({
        userId: authStore.user.id,
        totalCredits: total,
        usedCredits: used,
        remainingCredits: Math.max(0, total - used)
      })
      return
    }
    usedCredits.value += cost
    persist()
  }

  function logout() {
    keyCode.value = ''
    keyId.value = null
    totalCredits.value = 0
    usedCredits.value = 0
    history.value = []
    localStorage.removeItem('keyCode')
    localStorage.removeItem(CACHE_KEY)
    try {
      useConversationsStore().resetSession()
    } catch {
      /* ignore */
    }
  }

  return {
    keyCode, keyId, totalCredits, usedCredits, history,
    activating, generating, refreshing, syncingCredits,
    remainingCredits, isActivated, isBusy,
    imageModels, imageModelsLoading, imageModelsError, fetchImageModels, isImageModelAvailable,
    activate, fetchHistory, refreshSession, initSession,
    syncCreditsFromServer, generate, logout, hydrateFromCache
  }
})
