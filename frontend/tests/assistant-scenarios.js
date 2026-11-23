import { createPinia, setActivePinia } from 'pinia'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import { useConversationsStore } from '../src/stores/conversations'
import ChatMessage from '../src/components/chat/ChatMessage.vue'
import api from '../src/api'

export async function run(assert) {
  setActivePinia(createPinia())
  const store = useConversationsStore()
  localStorage.setItem('authToken', 'test-token')
  api.defaults.adapter = async config => ({ data: { code: 200, data: { clientId: 'assistant-conv', type: 'prompt_assistant', messages: [] } }, status: 200, statusText: 'OK', headers: {}, config })
  const conversation = await store.createConversation('prompt_assistant')
  const exchange = store.addExchange(conversation.id, { prompt: '保留人物，改为海边', type: 'prompt_assistant' })
  assert.equal(exchange.assistantMsg.id, `assistant-${exchange.userMsg.id}`)

  let html = await renderToString(createSSRApp(ChatMessage, { message: exchange.assistantMsg, assistantMode: true }))
  assert.ok(html.includes('正在整理思路'))
  assert.ok(!html.includes('正在认真画'))

  store.updateAssistantMessage(exchange.assistantMsg.id, {
    reply: '保留人物，背景改为海边。', prompt: 'Same person on a beach',
    questions: ['需要夕阳吗？'], negativePrompt: 'blur'
  })
  html = await renderToString(createSSRApp(ChatMessage, { message: exchange.assistantMsg, assistantMode: true }))
  assert.ok(html.includes('Same person on a beach'))
  assert.ok(html.includes('保留人物，背景改为海边。'))
  assert.ok(!html.includes('assistant-loading'), 'completed text reply must not show a spinner or waiting result')
  assert.ok(html.includes('需要夕阳吗？'))

  const chatOnly = { role: 'assistant', status: 'completed', content: '当然，我们聊聊吧。', assistant: { prompt: '', negativePrompt: '', questions: [] } }
  const chatHtml = await renderToString(createSSRApp(ChatMessage, { message: chatOnly, assistantMode: true }))
  assert.ok(chatHtml.includes('当然，我们聊聊吧。'))
  assert.ok(!chatHtml.includes('最终提示词'))
  assert.ok(!chatHtml.includes('反向提示词'))
  assert.ok(!chatHtml.includes('assistant-questions'))

  let synced
  api.defaults.adapter = async config => {
    if (config.url === '/chat/conversations' && config.method === 'post') {
      return { data: { code: 200, data: { clientId: 'assistant-conv', type: 'prompt_assistant', messages: [] } }, status: 200, statusText: 'OK', headers: {}, config }
    }
    const request = JSON.parse(config.data)
    synced = { conversations: [{ clientId: 'assistant-conv', type: 'prompt_assistant', messages: request.messages || [] }], deletedClientIds: [] }
    // Simulate a stale browser sync response during reply completion.
    const stale = structuredClone(synced)
    const message = stale.conversations[0].messages[1]
    message.content = ''
    message.metadata = '{"kind":"prompt_assistant"}'
    message.status = 'processing'
    return { data: { code: 200, data: stale }, status: 200, statusText: 'OK', headers: {}, config }
  }
  assert.equal(await store.syncRemote(), true)
  assert.equal(synced.conversations[0].messages[1].status, 'completed')
  assert.equal(store.activeConversation.messages[1].content, '保留人物，背景改为海边。')
  assert.equal(store.activeConversation.messages[1].status, 'completed')

  // Reload on another device from a real, completed server reply.
  api.defaults.adapter = async config => {
    if (config.url === '/chat/conversations' && config.method === 'post') {
      return { data: { code: 200, data: { clientId: 'assistant-conv', type: 'prompt_assistant', messages: [] } }, status: 200, statusText: 'OK', headers: {}, config }
    }
    return { data: { code: 200, data: synced }, status: 200, statusText: 'OK', headers: {}, config }
  }
  store.resetSession()
  await store.loadRemote()
  const restored = store.activeConversation.messages[1]
  assert.equal(restored.assistant.prompt, 'Same person on a beach')
  assert.equal(restored.status, 'completed')

  store.failAssistantMessage(restored.id, '提示词助手 API 连接超时，请重试')
  html = await renderToString(createSSRApp(ChatMessage, { message: restored, assistantMode: true }))
  assert.ok(html.includes('助手回复失败'))
  assert.ok(html.includes('提示词助手 API 连接超时，请重试'))
  assert.ok(!html.includes('assistant-loading'))
  store.resetSession()
  const attachments = ['data:image/jpeg;base64,YQ==', 'data:image/jpeg;base64,Yg==']
  const attachedConv = await store.createConversation('prompt_assistant')
  const attached = store.addExchange(attachedConv.id, {
    prompt: 'Analyze references', type: 'prompt_assistant', sourceImage: attachments[0], sourceImages: attachments
  })
  let payload
  let remoteImages = []
  api.defaults.adapter = async config => {
    const request = JSON.parse(config.data)
    payload = { conversations: [{ clientId: attachedConv.id, type: 'prompt_assistant', messages: request.messages || [] }], deletedClientIds: [] }
    const response = structuredClone(payload)
    const user = response.conversations[0].messages[0] || (response.conversations[0].messages[0] = { clientId: attached.userMsg.id, role: 'user', content: attached.userMsg.content })
    user.sourceImageUrl = remoteImages[0] || null
    user.sourceImages = remoteImages
    user.sourceImage = remoteImages[0] || null
    user.metadata = JSON.stringify({ kind: 'prompt_assistant', sourceImages: remoteImages })
    payload = response
    return { data: { code: 200, data: response }, status: 200, statusText: 'OK', headers: {}, config }
  }
  await store.syncRemote()
  assert.ok(!JSON.stringify(payload).includes('base64'), 'base64 must not enter chat sync')
  assert.deepEqual([...store.activeConversation.messages[0].sourceImages], attachments, 'empty stale sync preserves local attachments')
  remoteImages = ['sources/assistant/one.jpg', 'sources/assistant/two.jpg']
  store.addExchange(attachedConv.id, { prompt: 'second sync', type: 'prompt_assistant' })
  await store.syncRemote()
  assert.deepEqual([...store.activeConversation.messages[0].sourceImages], remoteImages)
  assert.equal(store.activeConversation.messages[0].sourceImage, remoteImages[0])
  assert.equal(store.activeConversation.messages[0].assistant, undefined, 'user metadata is not an assistant reply')
  await store.syncRemote()
  assert.deepEqual(JSON.parse(payload.conversations[0].messages[0].metadata).sourceImages, remoteImages)
  const durable = structuredClone(payload)
  store.resetSession()
  api.defaults.adapter = async config => ({
    data: { code: 200, data: durable }, status: 200, statusText: 'OK', headers: {}, config
  })
  await store.loadRemote()
  assert.deepEqual([...store.activeConversation.messages[0].sourceImages], remoteImages, 'cross-device multi-image restoration')
  html = await renderToString(createSSRApp(ChatMessage, { message: store.activeConversation.messages[0], assistantMode: true }))
  assert.equal((html.match(/class="source-thumb"/g) || []).length, 2)
  store.resetSession()
  localStorage.removeItem('authToken')
  console.log('PASS: assistant attachments, no base64 sync, stale-sync retention, durable URL replacement and cross-device serialization')
  console.log('PASS: text reply rendering, stable message IDs, completed sync, stale sync protection, cross-device history, explicit failures')
}
