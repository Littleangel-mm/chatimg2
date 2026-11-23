import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import api from '../api'
import { getImageUrl } from '../api'
import { friendlyGenerationError, resolveGenerationStatus } from '../utils/generation'
import { isAssistantReply, messageStatus } from '../utils/assistant'

function isVideoType(type) {
  return type === 'text2video' || type === 'image2video'
}

function isAssistantType(type) {
  return type === 'prompt_assistant'
}

function generationArea(type) {
  return isVideoType(type) ? 'video' : 'image'
}

function normalizeConversationType(type) {
  if (type === 'img2img' || isVideoType(type) || isAssistantType(type)) return type
  return 'text2img'
}

function parseMetadata(value) {
  if (value && typeof value === 'object') return value
  try { return JSON.parse(value || 'null') } catch { return null }
}

function sourceImages(message) {
  const images = Array.isArray(message?.sourceImages)
    ? message.sourceImages.filter(value => typeof value === 'string' && value)
    : []
  if (images.length) return images
  const metadataImages = parseMetadata(message?.metadata)?.sourceImages
  if (Array.isArray(metadataImages) && metadataImages.length) return metadataImages.filter(value => typeof value === 'string' && value)
  const first = message?.sourceImage || message?.sourceImageUrl
  return first ? [first] : []
}

function mergeSourceImages(primary, secondary) {
  const primaryImages = sourceImages(primary)
  const secondaryImages = sourceImages(secondary)
  // Prefer a complete durable server list to local data URLs, but never lose attachments
  // when an older sync response contains only the first image or none.
  if (secondaryImages.length > primaryImages.length) return secondaryImages
  if (secondaryImages.length === primaryImages.length &&
      primaryImages.some(image => image.startsWith('data:')) &&
      secondaryImages.every(image => !image.startsWith('data:'))) return secondaryImages
  return primaryImages
}

function metadataForSync(message) {
  const metadata = { ...(parseMetadata(message.metadata) || {}), ...(message.assistant || {}) }
  const images = sourceImages(message).filter(image => !/^(data:|blob:)/i.test(image))
  delete metadata.sourceImages
  if (images.length) metadata.sourceImages = images
  return Object.keys(metadata).length ? JSON.stringify(metadata) : null
}

function recordIdEquals(a, b) {
  return Number(a) === Number(b)
}

function recordForMessage(record, status, errorMessage) {
  return {
    ...record,
    status,
    errorMessage: status === 'completed' ? null : errorMessage
  }
}

function messageStatusForSync(msg) {
  if (msg?.role !== 'assistant') return null
  if (msg.videoTask) return msg.videoTask.status || msg.status || null
  return messageStatus(msg)
}

function messageErrorForSync(msg) {
  const status = messageStatusForSync(msg)
  if (status === 'completed') return null
  return msg.errorMessage || msg.record?.errorMessage || null
}

function recordCreatedTime(record) {
  const time = new Date(record?.createdAt || 0).getTime()
  return Number.isFinite(time) ? time : 0
}

function recordChangedForMessage(msg, record, nextStatus, nextErrorMessage) {
  const current = msg.record || {}
  return !recordIdEquals(msg.recordId || current.id, record.id) ||
    resolveGenerationStatus(msg.record || { status: msg.status }) !== nextStatus ||
    (current.imagePath || '') !== (record.imagePath || '') ||
    !!current.remoteImageAvailable !== !!record.remoteImageAvailable ||
    !!current.recoverable !== !!record.recoverable ||
    (current.sourceImagePath || '') !== (record.sourceImagePath || '') ||
    JSON.stringify(current.sourceImagePaths || []) !== JSON.stringify(record.sourceImagePaths || []) ||
    (msg.errorMessage || '') !== (nextErrorMessage || '')
}

function recordMatchesConversation(record, conv, userMsg = null) {
  if (isVideoType(conv?.type)) return false
  const type = record?.generationType === 'img2img' ? 'img2img' : 'text2img'
  const expectedType = userMsg?.sourceImage ? 'img2img' : (conv?.type || 'text2img')
  return type === expectedType
}

function recordMatchesClientMessage(record, msg) {
  return !!record?.clientMessageId && !!msg?.id && record.clientMessageId === msg.id
}

function isNearMessageTime(record, msg, userMsg) {
  const recordTime = recordCreatedTime(record)
  if (!recordTime) return false
  const start = Number(userMsg?.createdAt || msg?.createdAt || 0)
  if (!start) return false
  return recordTime >= start - 60 * 1000 && recordTime <= start + 6 * 60 * 60 * 1000
}

function sourceImageLooksSame(record, userMsg) {
  const current = userMsg?.sourceImage || ''
  const source = record?.sourceImagePath || ''
  if (!current || current.startsWith('data:') || !source) return true
  return current === source
}

function canRecoverRecordForMessage(record, conv, msg, userMsg) {
  if (isAssistantReply(msg) || conv?.type === 'prompt_assistant') return false
  if (recordMatchesClientMessage(record, msg)) return true
  if (msg?.recordId || msg?.record?.id || record?.clientMessageId) return false
  return record?.prompt === userMsg?.content &&
    recordMatchesConversation(record, conv, userMsg) &&
    sourceImageLooksSame(record, userMsg) &&
    isNearMessageTime(record, msg, userMsg)
}

function hasAuthToken() {
  return !!localStorage.getItem('authToken')
}

function uid() {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function touchConversation(conversation) {
  const previous = Number(conversation?.updatedAt || 0)
  conversation.updatedAt = Math.max(Date.now(), previous + 1)
}

function defaultTitle(prompt, type) {
  const text = (prompt || '').trim()
  if (text) return text.length > 28 ? `${text.slice(0, 28)}…` : text
  if (type === 'image2video') return '图生视频对话'
  if (type === 'text2video') return '文生视频对话'
  if (type === 'prompt_assistant') return '提示词助手'
  return type === 'img2img' ? '图生图对话' : '文生图对话'
}

export const useConversationsStore = defineStore('conversations', () => {
  const conversations = ref([])
  const activeId = ref(null)
  const sidebarOpen = ref(true)
  const boundKeyCode = ref('')
  const pendingPrompt = ref('')
  const deletedConversationIds = ref(new Set())
  const pendingMessages = new Map()
  const pendingDeletes = new Set()
  const lastError = ref('')
  let ownerEpoch = 0
  let mutationGeneration = 0
  let remoteLoading = false
  let remoteSyncing = false
  let pendingRemoteSync = false
  let remoteSyncTimer = null
  let remoteLoadPromise = null
  let restoringSelection = false
  const lastActiveByArea = {
    image: null,
    video: null
  }
  const pendingDeleteRequests = new Map()

  // Store navigation only. Conversation contents and deletion status come from the server.
  function selectionKey() {
    return boundKeyCode.value ? `chat-selection:${boundKeyCode.value}` : null
  }

  function saveSelection() {
    if (restoringSelection) return
    try {
      const key = selectionKey()
      if (key) sessionStorage.setItem(key, JSON.stringify({ activeId: activeId.value, ...lastActiveByArea }))
    } catch { /* Storage may be disabled; in-memory selection still works. */ }
  }

  function restoreSelection() {
    try {
      const selection = JSON.parse(sessionStorage.getItem(selectionKey()) || 'null')
      activeId.value = typeof selection?.activeId === 'string' ? selection.activeId : null
      lastActiveByArea.image = typeof selection?.image === 'string' ? selection.image : null
      lastActiveByArea.video = typeof selection?.video === 'string' ? selection.video : null
    } catch { /* Ignore malformed navigation state. */ }
  }

  watch(activeId, saveSelection, { flush: 'sync' })

  const activeConversation = computed(() =>
    conversations.value.find(c => c.id === activeId.value) ?? null
  )

  const sortedConversations = computed(() =>
    [...conversations.value].sort((a, b) => b.updatedAt - a.updatedAt)
  )

  const hasProcessingMessages = computed(() => conversations.value.some(conv =>
    (conv.messages || []).some(msg => msg.role === 'assistant' &&
      (msg.videoTask ? msg.videoTask.status === 'processing' && msg.videoTask.detailStatus !== 'submission_unknown'
        : messageStatus(msg) === 'processing'))
  ))

  function persist() {
    scheduleRemoteSync()
  }

  function bindKeyCode(keyCode) {
    const normalized = (keyCode || '').trim().toUpperCase()
    if (boundKeyCode.value === normalized) return
    restoringSelection = true
    ownerEpoch += 1
    remoteLoadPromise = null
    remoteLoading = false
    boundKeyCode.value = normalized
    const staleKeys = []
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index)
      if (key?.startsWith('conversations_')) staleKeys.push(key)
    }
    staleKeys.forEach(key => localStorage.removeItem(key))
    conversations.value = []
    activeId.value = null
    lastActiveByArea.image = null
    lastActiveByArea.video = null
    restoreSelection()
    restoringSelection = false
    deletedConversationIds.value = new Set()
    pendingMessages.clear()
    pendingDeletes.clear()
    lastError.value = ''
  }

  function resetSession() {
    clearTimeout(remoteSyncTimer)
    remoteSyncTimer = null
    pendingRemoteSync = false
    conversations.value = []
    activeId.value = null
    lastActiveByArea.image = null
    lastActiveByArea.video = null
    boundKeyCode.value = ''
    pendingPrompt.value = ''
    deletedConversationIds.value = new Set()
    pendingMessages.clear()
    pendingDeletes.clear()
    ownerEpoch += 1
    remoteLoadPromise = null
    remoteLoading = false
    lastError.value = ''
  }

  function materializeRemoteConversation(conv) {
    const materialized = {
      id: conv.clientId || uid(),
      title: conv.title || defaultTitle('', conv.type),
      type: normalizeConversationType(conv.type),
      createdAt: conv.createdAt || Date.now(),
      updatedAt: conv.updatedAt || Date.now(),
      messages: (conv.messages || []).map(msg => ({
        id: msg.clientId || uid(),
        role: msg.role,
        content: msg.content || '',
        sourceImage: sourceImages(msg)[0] || null,
        sourceImages: sourceImages(msg),
        recordId: msg.recordId || null,
        record: msg.recordId ? {
          id: msg.recordId,
          status: msg.status,
          imagePath: msg.recordImagePath || null,
          sourceImagePath: msg.recordSourceImagePath || null,
          sourceImagePaths: msg.recordSourceImagePaths || [],
          remoteImageAvailable: !!msg.recordRemoteImageAvailable,
          taskCode: msg.recordTaskCode || null,
          generationType: msg.recordGenerationType || null,
          recoverable: !!msg.recordRecoverable,
          errorMessage: msg.errorMessage || null
        } : null,
        videoTaskCode: msg.videoTaskCode || msg.videoTask?.taskCode || null,
        videoTask: msg.videoTask || null,
        metadata: msg.metadata || null,
        status: msg.status || null,
        errorMessage: msg.errorMessage ? friendlyGenerationError(msg.errorMessage) : null,
        createdAt: msg.createdAt || Date.now()
      })).map(message => {
        if (message.metadata) {
          if (message.role === 'assistant') message.assistant = parseMetadata(message.metadata)
        }
        if (conv.type === 'prompt_assistant' && message.role === 'assistant' && !message.record) {
          message.assistant ||= { kind: 'prompt_assistant' }
        }
        return message
      })
    }
    for (let index = 1; index < materialized.messages.length; index++) {
      const message = materialized.messages[index]
      const previous = materialized.messages[index - 1]
      if (message.role === 'assistant' && previous.role === 'user') {
        const images = message.record?.sourceImagePaths?.length
          ? message.record.sourceImagePaths : (message.record?.sourceImagePath ? [message.record.sourceImagePath] : [])
        if (images.length) {
          previous.sourceImage = images[0]
          previous.sourceImages = images
        }
      }
    }
    return materialized
  }

  function mergeMessage(localMsg, remoteMsg) {
    if (!localMsg) return remoteMsg
    if (!remoteMsg) return localMsg
    const localStatus = messageStatus(localMsg)
    const remoteStatus = messageStatus(remoteMsg)
    if ((localStatus === 'completed' || localStatus === 'failed') && remoteStatus === 'processing') {
      const merged = {
        ...remoteMsg,
        ...localMsg,
        sourceImage: localMsg.sourceImage || remoteMsg.sourceImage || null,
        record: localMsg.record || remoteMsg.record || null,
        videoTask: localMsg.videoTask || remoteMsg.videoTask || null
      }
      merged.sourceImages = mergeSourceImages(localMsg, remoteMsg)
      merged.sourceImage = merged.sourceImages[0] || null
      return merged
    }
    const remoteHasResult = remoteStatus === 'completed' || remoteStatus === 'failed' || !!remoteMsg.recordId
    if (remoteHasResult || localStatus !== 'processing') {
      const merged = {
        ...localMsg,
        ...remoteMsg,
        sourceImage: remoteMsg.sourceImage || localMsg.sourceImage || null,
        record: remoteMsg.record || localMsg.record || null,
        videoTask: remoteMsg.videoTask || localMsg.videoTask || null
      }
      merged.sourceImages = mergeSourceImages(remoteMsg, localMsg)
      merged.sourceImage = merged.sourceImages[0] || null
      return merged
    }
    const merged = {
      ...remoteMsg,
      ...localMsg,
      sourceImage: localMsg.sourceImage || remoteMsg.sourceImage || null,
      record: localMsg.record || remoteMsg.record || null,
      videoTask: localMsg.videoTask || remoteMsg.videoTask || null
    }
    merged.sourceImages = mergeSourceImages(localMsg, remoteMsg)
    merged.sourceImage = merged.sourceImages[0] || null
    return merged
  }

  function mergeMessages(localMessages = [], remoteMessages = []) {
    const localById = new Map(localMessages.map(msg => [msg.id, msg]))
    const remoteIds = new Set(remoteMessages.map(msg => msg.id))
    const merged = remoteMessages.map(remoteMsg => mergeMessage(localById.get(remoteMsg.id), remoteMsg))
    for (const localMsg of localMessages) {
      if (!remoteIds.has(localMsg.id)) merged.push(localMsg)
    }
    return merged.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
  }

  function mergeConversation(localConv, remoteConv) {
    if (!localConv) return remoteConv
    const localIsNewer = (localConv.updatedAt || 0) >= (remoteConv.updatedAt || 0)
    return {
      ...(localIsNewer ? remoteConv : localConv),
      ...(localIsNewer ? localConv : remoteConv),
      messages: mergeMessages(localConv.messages || [], remoteConv.messages || [])
    }
  }

  function applyRemotePayload(payload, epoch = ownerEpoch) {
    if (epoch !== ownerEpoch) return false
    const remoteConversations = Array.isArray(payload?.conversations) ? payload.conversations : []
    const serverIds = new Set(remoteConversations.map(conv => conv.clientId).filter(Boolean))
    deletedConversationIds.value = new Set([...deletedConversationIds.value, ...(payload?.deletedClientIds || []), ...pendingDeletes].filter(Boolean))
    const localById = new Map(conversations.value.map(conv => [conv.id, conv]))
    const nextConversations = remoteConversations.map(conv => {
      const remote = materializeRemoteConversation(conv)
      const local = localById.get(remote.id)
      const next = pendingMessages.has(remote.id) ? mergeConversation(local, remote) : remote
      // Retain Vue object identity for unchanged messages and their images.
      return local && JSON.stringify(local) === JSON.stringify(next) ? local : next
    }).filter(conv => !deletedConversationIds.value.has(conv.id) && !pendingDeletes.has(conv.id))
    nextConversations.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    if (nextConversations.length !== conversations.value.length ||
        nextConversations.some((conv, index) => conv !== conversations.value[index])) {
      conversations.value = nextConversations
    }
    activeId.value = conversations.value.some(conv => conv.id === activeId.value)
      ? activeId.value : conversations.value[0]?.id || null
    for (const area of ['image', 'video']) {
      if (!conversations.value.some(conv => conv.id === lastActiveByArea[area] && generationArea(conv.type) === area)) {
        lastActiveByArea[area] = null
      }
    }
    if (activeConversation.value) lastActiveByArea[generationArea(activeConversation.value.type)] = activeId.value
    saveSelection()
    return true
  }

  function scheduleRemoteSync() {
    if (!hasAuthToken()) return
    clearTimeout(remoteSyncTimer)
    remoteSyncTimer = setTimeout(() => syncRemote().catch(() => false), 500)
  }

  function toRemoteMessage(msg) {
    return { clientId: msg.id, role: msg.role, content: msg.content || '',
      sourceImage: msg.sourceImage && !msg.sourceImage.startsWith('data:') ? msg.sourceImage : null,
      recordId: msg.recordId || msg.record?.id || null, videoTaskCode: msg.videoTaskCode || msg.videoTask?.taskCode || null,
      status: messageStatusForSync(msg), errorMessage: messageErrorForSync(msg), metadata: metadataForSync(msg), createdAt: msg.createdAt }
  }

  async function syncRemote() {
    if (!hasAuthToken()) return false
    if (remoteLoading || remoteSyncing) { pendingRemoteSync = true; return false }
    remoteSyncing = true
    const epoch = ownerEpoch
    try {
      for (const [id, messages] of [...pendingMessages]) {
        if (epoch !== ownerEpoch) return false
        const { data } = await api.post(`/chat/conversations/${encodeURIComponent(id)}/messages`, { messages: messages.map(toRemoteMessage) })
        if (data.code !== 200) throw new Error(data.message || '会话消息保存失败')
        applyRemotePayload(data.data, epoch)
        pendingMessages.delete(id)
        if (epoch === ownerEpoch) lastError.value = ''
      }
      return true
    } catch (error) {
      if (epoch === ownerEpoch) lastError.value = error?.response?.data?.message || error.message || '会话同步失败'
      return false
    } finally { remoteSyncing = false; if (pendingRemoteSync) { pendingRemoteSync = false; scheduleRemoteSync() } }
  }

  function loadRemote() {
    if (!hasAuthToken() || remoteSyncing) return Promise.resolve(false)
    if (remoteLoadPromise) return remoteLoadPromise
    const epoch = ownerEpoch
    remoteLoading = true
    const operation = (async () => { try {
      const { data } = await api.get('/chat/sync')
      if (epoch !== ownerEpoch || data.code !== 200) return false
      const result = applyRemotePayload(data.data, epoch)
      if (epoch === ownerEpoch) lastError.value = ''
      return result
    } catch (error) {
      if (epoch === ownerEpoch) lastError.value = error?.response?.data?.message || error.message || '会话加载失败'
      return false
    } finally {
      if (epoch === ownerEpoch) {
        remoteLoading = false
        remoteLoadPromise = null
        if (pendingRemoteSync) { pendingRemoteSync = false; scheduleRemoteSync() }
      }
    } })()
    remoteLoadPromise = operation
    return operation
  }

  async function createConversation(type = 'text2img') {
    const normalizedType = normalizeConversationType(type)
    if (!hasAuthToken()) return null
    const epoch = ownerEpoch
    const generation = ++mutationGeneration
    try {
      const { data } = await api.post('/chat/conversations', { type: normalizedType, clientRequestId: uid() })
      if (epoch !== ownerEpoch || generation !== mutationGeneration || data.code !== 200 || !data.data?.clientId) return null
      const conv = materializeRemoteConversation(data.data)
      conversations.value = [conv, ...conversations.value.filter(item => item.id !== conv.id)]
      activeId.value = conv.id
      lastActiveByArea[generationArea(conv.type)] = conv.id
      saveSelection()
      return conv
    } catch (error) { lastError.value = error?.response?.data?.message || error.message || '新建对话失败'; return null }
  }

  function selectConversation(id) {
    const conv = conversations.value.find(c => c.id === id)
    if (!conv) return null
    activeId.value = id
    lastActiveByArea[generationArea(conv.type)] = id
    saveSelection()
    return conv
  }

  async function activateGenerationArea(area = 'image', { createIfMissing = true } = {}) {
    const epoch = ownerEpoch
    if (!conversations.value.length || remoteLoadPromise) {
      const loaded = await loadRemote()
      if (!loaded || epoch !== ownerEpoch) return null
    }
    const targetArea = area === 'video' ? 'video' : 'image'
    const current = activeConversation.value
    if (current && generationArea(current.type) === targetArea) return current
    const remembered = lastActiveByArea[targetArea]
      ? conversations.value.find(conv => conv.id === lastActiveByArea[targetArea]) : null
    const target = remembered || sortedConversations.value.find(conv => generationArea(conv.type) === targetArea)
    if (target) return selectConversation(target.id)
    return createIfMissing ? createConversation(targetArea === 'video' ? 'text2video' : 'text2img') : null
  }

  async function renameConversation(id, title) {
    const conv = conversations.value.find(c => c.id === id)
    const next = (title || '').trim()
    if (!conv || !next || !hasAuthToken()) return false
    const epoch = ownerEpoch
    try {
      const { data } = await api.patch(`/chat/conversations/${encodeURIComponent(id)}`, { title: next })
      if (epoch !== ownerEpoch || data.code !== 200) throw new Error(data.message || '重命名失败')
      applyRemotePayload(data.data, epoch); lastError.value = ''; return true
    } catch (error) {
      if (epoch === ownerEpoch) lastError.value = error?.response?.data?.message || error.message || '重命名失败'
      return false }
  }

  async function setConversationType(id, type) {
    const conv = conversations.value.find(c => c.id === id)
    const nextType = normalizeConversationType(type)
    if (!conv || !hasAuthToken()) return null
    if (conv.type === nextType) return conv
    const epoch = ownerEpoch
    try {
      const { data } = await api.patch(`/chat/conversations/${encodeURIComponent(id)}`, { type: nextType })
      if (epoch !== ownerEpoch || data.code !== 200) throw new Error(data.message || '切换类型失败')
      applyRemotePayload(data.data, epoch)
      lastError.value = ''
      return conversations.value.find(item => item.id === id) || null
    } catch (error) {
      if (epoch === ownerEpoch) lastError.value = error?.response?.data?.message || error.message || '切换类型失败'
      return null }
  }

  async function deleteConversation(id) {
    if (!id || !hasAuthToken() || pendingDeletes.has(id)) return false
    const epoch = ownerEpoch
    pendingDeletes.add(id)
    const previousConversations = conversations.value
    const previousActiveId = activeId.value
    conversations.value = conversations.value.filter(c => c.id !== id)
    deletedConversationIds.value = new Set([...deletedConversationIds.value, id])
    if (activeId.value === id) activeId.value = conversations.value[0]?.id ?? null
    try {
      const { data } = await api.delete(`/chat/conversations/${encodeURIComponent(id)}`)
      if (epoch !== ownerEpoch || data.code !== 200) throw new Error(data.message || '删除失败')
      deletedConversationIds.value.add(id)
      return true
    } catch (error) {
      lastError.value = error?.response?.data?.message || error.message || '删除失败'
      if (epoch === ownerEpoch) {
        deletedConversationIds.value.delete(id)
        conversations.value = previousConversations
        activeId.value = previousActiveId
      }
      return false
    } finally { pendingDeletes.delete(id) }
  }

  async function flushPendingDeletes() { return true }

  async function ensureActive(type = 'text2img') {
    if (activeId.value && conversations.value.some(c => c.id === activeId.value)) return activeConversation.value
    return createConversation(type)
  }

  function addExchange(conversationId, { prompt, sourceImage, sourceImages: inputImages, type }) {
    const conv = conversations.value.find(c => c.id === conversationId)
    if (!conv) return null
    const now = Date.now()

    const userMsg = {
      id: uid(),
      role: 'user',
      content: prompt,
      ...(type === 'prompt_assistant' ? { metadata: JSON.stringify({ kind: 'prompt_assistant' }) } : {}),
      sourceImage: sourceImage || null,
      sourceImages: Array.isArray(inputImages) ? inputImages.filter(Boolean) : (sourceImage ? [sourceImage] : []),
      createdAt: now
    }
    const assistantMsg = {
      id: type === 'prompt_assistant' ? `assistant-${userMsg.id}` : uid(),
      role: 'assistant',
      ...(type === 'prompt_assistant' ? { assistant: { kind: 'prompt_assistant' } } : {}),
      recordId: null,
      record: null,
      status: 'processing',
      errorMessage: null,
      createdAt: now + 1
    }

    conv.messages.push(userMsg, assistantMsg)
    pendingMessages.set(conv.id, [...(conv.messages || [])])
    if (conv.messages.length === 2) {
      conv.title = defaultTitle(prompt, type || conv.type)
    }
    touchConversation(conv)
    persist()
    if (hasAuthToken()) {
      api.patch(`/chat/conversations/${encodeURIComponent(conv.id)}`, { title: conv.title }).catch(error => {
        lastError.value = error?.response?.data?.message || error.message || '会话标题保存失败'
      })
    }
    return { userMsg, assistantMsg }
  }

  function updateAssistantMessage(messageId, result) {
    if (!messageId || !result) return false
    for (const conv of conversations.value) {
      const message = (conv.messages || []).find(item => item.id === messageId && item.role === 'assistant')
      if (!message) continue
      message.content = result.reply || ''
      message.assistant = {
        kind: 'prompt_assistant',
        prompt: result.prompt || '',
        negativePrompt: result.negativePrompt || '',
        questions: Array.isArray(result.questions) ? result.questions : [],
        suggestions: Array.isArray(result.suggestions) ? result.suggestions : []
      }
      message.status = 'completed'
      message.errorMessage = null
      touchConversation(conv)
      persist()
      return true
    }
    return false
  }

  function syncRecord(record) {
    if (!record?.id) return
    let changed = false

    for (const conv of conversations.value) {
      let matched = false
      for (const msg of conv.messages) {
        if (msg.role !== 'assistant') continue
        if (recordIdEquals(msg.recordId, record.id) || recordIdEquals(msg.record?.id, record.id)) {
          const nextStatus = resolveGenerationStatus(record)
          const nextErrorMessage = nextStatus === 'completed'
            ? null
            : (record.errorMessage ? friendlyGenerationError(record.errorMessage, record) : null)
          if (recordChangedForMessage(msg, record, nextStatus, nextErrorMessage)) {
            msg.recordId = record.id
            msg.record = recordForMessage(record, nextStatus, nextErrorMessage)
            msg.status = nextStatus
            msg.errorMessage = nextErrorMessage
            if (attachSourceImagePath(conv, msg, record)) {
              changed = true
            }
            changed = true
          }
          matched = true
        }
      }

      if (!matched) {
        const pending = findAssistantForRecordClientMessage(conv, record) || findPendingAssistantForRecord(conv, record)
        if (pending) {
          pending.recordId = record.id
          pending.status = resolveGenerationStatus(record)
          pending.errorMessage = pending.status === 'completed'
            ? null
            : (record.errorMessage ? friendlyGenerationError(record.errorMessage, record) : null)
          pending.record = recordForMessage(record, pending.status, pending.errorMessage)
          attachSourceImagePath(conv, pending, record)
          changed = true
        }
      }
    }

    if (changed) persist()
  }

  function findAssistantForRecordClientMessage(conv, record) {
    if (!record?.clientMessageId) return null
    return (conv.messages || []).find(msg =>
      msg.role === 'assistant' && msg.id === record.clientMessageId
    ) || null
  }

  function findPendingAssistantForRecord(conv, record) {
    const pending = [...(conv.messages || [])].reverse().find(msg => {
      if (msg.role !== 'assistant' || msg.recordId || msg.record?.id) return false
      const status = resolveGenerationStatus(msg.record || { status: msg.status })
      if (status !== 'processing') return false

      const userMsg = previousUserMessage(conv, msg)
      if (!userMsg) return false
      return canRecoverRecordForMessage(record, conv, msg, userMsg)
    })
    if (pending) return pending

    return null
  }

  function previousUserMessage(conv, assistantMsg) {
    const index = conv.messages.findIndex(msg => msg.id === assistantMsg.id)
    if (index <= 0) return null
    const userMsg = conv.messages[index - 1]
    return userMsg?.role === 'user' ? userMsg : null
  }

  function attachVideoInputAssets(conv, assistantMsg, task) {
    const images = (task?.inputAssets || [])
      .filter(asset => asset?.mediaType === 'IMAGE' && asset?.sourceUrl)
      .sort((left, right) => Number(left.sortOrder || 0) - Number(right.sortOrder || 0))
      .map(asset => asset.sourceUrl)
    if (!images.length) return false
    const userMsg = previousUserMessage(conv, assistantMsg)
    if (!userMsg) return false
    const current = sourceImages(userMsg)
    if (JSON.stringify(current) === JSON.stringify(images)) return false
    userMsg.sourceImage = images[0]
    userMsg.sourceImages = images
    return true
  }

  function attachSourceImagePath(conv, assistantMsg, record) {
    const images = record?.sourceImagePaths?.length
      ? record.sourceImagePaths : (record?.sourceImagePath ? [record.sourceImagePath] : [])
    if (!images.length) return false
    const userMsg = previousUserMessage(conv, assistantMsg)
    if (!userMsg) return false
    if (JSON.stringify(sourceImages(userMsg)) === JSON.stringify(images)) return false
    userMsg.sourceImage = images[0]
    userMsg.sourceImages = images
    return true
  }

  function messageSourceImageForAssistant(conv, assistantMsg) {
    return previousUserMessage(conv, assistantMsg)?.sourceImage || ''
  }

  function attachRecordToMessage(messageId, record) {
    if (!messageId || !record?.id) return false

    const conv = conversations.value.find(c =>
      c.messages.some(m => m.id === messageId)
    )
    if (!conv) return false

    const msg = conv.messages.find(m => m.id === messageId && m.role === 'assistant')
    if (!msg) return false

    msg.recordId = record.id
    msg.status = resolveGenerationStatus(record)
    msg.errorMessage = msg.status === 'completed'
      ? null
      : (record.errorMessage ? friendlyGenerationError(record.errorMessage, record) : null)
    msg.record = recordForMessage(record, msg.status, msg.errorMessage)
    attachSourceImagePath(conv, msg, record)
    persist()
    return true
  }

  function attachVideoTaskToMessage(messageId, task) {
    if (!messageId || !task?.taskCode) return false
    const conv = conversations.value.find(c => c.messages.some(message => message.id === messageId))
    if (!conv) return false
    const message = conv.messages.find(item => item.id === messageId && item.role === 'assistant')
    if (!message) return false
    message.videoTaskCode = task.taskCode
    message.videoTask = task
    message.status = task.status || 'processing'
    message.errorMessage = task.status === 'failed' ? (task.errorMessage || '视频生成失败') : null
    attachVideoInputAssets(conv, message, task)
    touchConversation(conv)
    persist()
    return true
  }

  function syncVideoTask(task) {
    if (!task?.taskCode) return false
    let changed = false
    for (const conv of conversations.value) {
      let conversationChanged = false
      for (const message of conv.messages || []) {
        if (message.role !== 'assistant') continue
        const matchesCode = message.videoTaskCode === task.taskCode || message.videoTask?.taskCode === task.taskCode
        const matchesClient = !message.videoTaskCode && task.clientMessageId && message.id === task.clientMessageId
        if (!matchesCode && !matchesClient) continue
        const previous = message.videoTask || {}
        const nextError = task.status === 'failed' ? (task.errorMessage || '视频生成失败') : null
        const inputsChanged = attachVideoInputAssets(conv, message, task)
        if (previous.status !== task.status || previous.detailStatus !== task.detailStatus ||
            JSON.stringify(previous.inputAssets || []) !== JSON.stringify(task.inputAssets || []) ||
            JSON.stringify(previous.results || []) !== JSON.stringify(task.results || []) ||
            (message.errorMessage || null) !== nextError || inputsChanged) {
          message.videoTaskCode = task.taskCode
          message.videoTask = task
          message.status = task.status || 'processing'
          message.errorMessage = nextError
          changed = true
          conversationChanged = true
        }
      }
      if (conversationChanged) touchConversation(conv)
    }
    if (changed) persist()
    return changed
  }

  function syncVideoTasks(tasks) {
    let changed = false
    for (const task of tasks || []) {
      if (!task?.taskCode) continue
      for (const conv of conversations.value) {
        let conversationChanged = false
        for (const message of conv.messages || []) {
          if (message.role !== 'assistant') continue
          const matchesCode = message.videoTaskCode === task.taskCode || message.videoTask?.taskCode === task.taskCode
          const matchesClient = !message.videoTaskCode && task.clientMessageId && message.id === task.clientMessageId
          if (!matchesCode && !matchesClient) continue
          const previous = message.videoTask || {}
          const nextError = task.status === 'failed' ? (task.errorMessage || '视频生成失败') : null
          const inputsChanged = attachVideoInputAssets(conv, message, task)
          if (previous.status !== task.status || previous.detailStatus !== task.detailStatus ||
              JSON.stringify(previous.inputAssets || []) !== JSON.stringify(task.inputAssets || []) ||
              JSON.stringify(previous.results || []) !== JSON.stringify(task.results || []) ||
              (message.errorMessage || null) !== nextError || inputsChanged) {
            message.videoTaskCode = task.taskCode
            message.videoTask = task
            message.status = task.status || 'processing'
            message.errorMessage = nextError
            changed = true
            conversationChanged = true
          }
        }
        if (conversationChanged) touchConversation(conv)
      }
    }
    if (changed) persist()
    return changed
  }

  function failAssistantForRecord(recordId, errorMessage) {
    errorMessage = friendlyGenerationError(errorMessage)
    let changed = false
    for (const conv of conversations.value) {
      for (const msg of conv.messages) {
        if (msg.role !== 'assistant') continue
        if (!recordIdEquals(msg.recordId, recordId) && !recordIdEquals(msg.record?.id, recordId)) continue
        if (resolveGenerationStatus(msg.record || { status: msg.status }) === 'completed') continue
        msg.status = 'failed'
        msg.errorMessage = errorMessage || '生成失败'
        changed = true
      }
    }
    if (changed) persist()
  }

  function syncFromHistoryRecords(records) {
    if (!records?.length) return
    const byId = new Map(records.map(record => [Number(record.id), record]))
    const usedIds = new Set()
    let changed = false

    for (const conv of conversations.value) {
      for (const msg of conv.messages) {
        if (msg.role !== 'assistant') continue
        const id = msg.recordId || msg.record?.id
        if (id != null) usedIds.add(Number(id))
        if (id == null) continue
        const latest = byId.get(Number(id))
        if (!latest) continue

        const nextStatus = resolveGenerationStatus(latest)
        const prevStatus = resolveGenerationStatus(msg.record || { status: msg.status })
        const imageChanged = latest.imagePath !== msg.record?.imagePath ||
          !!latest.remoteImageAvailable !== !!msg.record?.remoteImageAvailable
        const sourceMissing = !!latest.sourceImagePath && !messageSourceImageForAssistant(conv, msg)
        if (nextStatus !== prevStatus || imageChanged || sourceMissing) {
          msg.recordId = latest.id
          msg.status = nextStatus
          msg.errorMessage = nextStatus === 'completed'
            ? null
            : (latest.errorMessage ? friendlyGenerationError(latest.errorMessage, latest) : null)
          msg.record = recordForMessage(latest, nextStatus, msg.errorMessage)
          attachSourceImagePath(conv, msg, latest)
          changed = true
        }
      }

      for (let i = 0; i < conv.messages.length; i++) {
        const msg = conv.messages[i]
        if (msg.role !== 'assistant') continue

        const currentStatus = resolveGenerationStatus(msg.record || { status: msg.status })
        const needsRecovered = currentStatus === 'processing' ||
          !(msg.record?.imagePath || msg.record?.imageUrl || msg.record?.remoteImageAvailable)
        if (!needsRecovered) continue
        if (msg.recordId || msg.record?.id) continue

        const userMsg = conv.messages[i - 1]
        if (!userMsg || userMsg.role !== 'user') continue

        const candidates = records
          .filter(record =>
            record?.id != null &&
            canRecoverRecordForMessage(record, conv, msg, userMsg) &&
            resolveGenerationStatus(record) === 'completed' &&
            !!(record.imagePath || record.imageUrl || record.remoteImageAvailable)
          )
          .sort((a, b) =>
            Math.abs(recordCreatedTime(a) - msg.createdAt) -
            Math.abs(recordCreatedTime(b) - msg.createdAt)
          )

        const latest = candidates[0]
        if (!latest) continue

        msg.recordId = latest.id
        msg.status = resolveGenerationStatus(latest)
        msg.errorMessage = msg.status === 'completed'
          ? null
          : (latest.errorMessage ? friendlyGenerationError(latest.errorMessage, latest) : null)
        msg.record = recordForMessage(latest, msg.status, msg.errorMessage)
        attachSourceImagePath(conv, msg, latest)
        usedIds.add(Number(latest.id))
        changed = true
      }
    }

    if (changed) persist()
  }

  function failLatestAssistant(errorMessage) {
    errorMessage = friendlyGenerationError(errorMessage)
    const conv = activeConversation.value
    if (!conv) return
    const pending = [...conv.messages].reverse().find(
      m => m.role === 'assistant' && m.status === 'processing'
    )
    if (!pending) return
    pending.status = 'failed'
    pending.errorMessage = errorMessage || '生成失败'
    persist()
  }

  function failAssistantMessage(messageId, errorMessage) {
    if (!messageId) return false
    for (const conv of conversations.value) {
      const message = (conv.messages || []).find(item => item.id === messageId && item.role === 'assistant')
      if (!message) continue
      message.status = 'failed'
      message.errorMessage = isAssistantReply(message)
        ? (errorMessage || '助手回复失败，请重试')
        : (friendlyGenerationError(errorMessage) || '生成失败')
      touchConversation(conv)
      persist()
      return true
    }
    return false
  }

  function imageUrlForMessage(msg) {
    if (!msg?.record) return ''
    return getImageUrl(msg.record)
  }

  function setPendingPrompt(text) {
    pendingPrompt.value = text || ''
  }

  function consumePendingPrompt() {
    const text = pendingPrompt.value
    pendingPrompt.value = ''
    return text
  }

  return {
    conversations,
    activeId,
    sidebarOpen,
    pendingPrompt,
    lastError,
    activeConversation,
    hasProcessingMessages,
    sortedConversations,
    bindKeyCode,
    resetSession,
    createConversation,
    selectConversation,
    activateGenerationArea,
    renameConversation,
    setConversationType,
    deleteConversation,
    flushPendingDeletes,
    ensureActive,
    addExchange,
    updateAssistantMessage,
    syncRecord,
    attachRecordToMessage,
    attachVideoTaskToMessage,
    failLatestAssistant,
    failAssistantMessage,
    failAssistantForRecord,
    syncFromHistoryRecords,
    syncVideoTask,
    syncVideoTasks,
    imageUrlForMessage,
    setPendingPrompt,
    consumePendingPrompt,
    loadRemote,
    syncRemote
  }
})
