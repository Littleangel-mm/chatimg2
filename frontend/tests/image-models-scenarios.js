import { createPinia, setActivePinia } from 'pinia'
import { useUserStore } from '../src/stores/user'
import api from '../src/api'
import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import ChatMain from '../src/components/chat/ChatMain.vue'
import { useConversationsStore } from '../src/stores/conversations'
export async function run(assert) {
 setActivePinia(createPinia())
 const store = useUserStore()
 const ids = ['gpt-image-2', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst']
 const models = ids.map(id => ({ id, name: id }))
 let list = models, listCode = 200, mode = '', requests = [], original, calls = 0
 api.defaults.adapter = async config => {
  let data = []
  if (config.url === '/user/image-models') {
   calls++
   assert.equal(config.headers.Authorization, 'Bearer mock-token')
   return { data: { code: listCode, data: list }, status: 200, headers: {}, config }
  }
  if (config.url === '/chat/sync') data = { conversations: [], deletedClientIds: [] }
  if (config.url === '/user/generate') {
   const multipart = config.data instanceof FormData
   const body = multipart ? Object.fromEntries(config.data) : JSON.parse(config.data)
   requests.push({ body, multipart, requestId: config.headers['X-Request-ID'] })
   if (mode === 'retry' && requests.length === 1) {
    original.model = ids[2]
    throw new Error('mock network failure')
   }
   if (mode === 'fallback' && multipart) {
    const error = new Error('multipart unsupported')
    error.response = { status: 415 }
    throw error
   }
   data = { id: 100, clientMessageId: body.clientMessageId, status: 'completed' }
  }
  return { data: { code: 200, data }, status: 200, headers: {}, config }
 }
 localStorage.setItem('authToken', 'mock-token')
 assert.deepEqual(store.imageModels.map(m => m.id), [ids[0]])
 await assert.rejects(store.generate({ prompt: 'cat', type: 'text2img', model: ids[1] }))
 assert.equal(requests.length, 0)
 await Promise.all([store.fetchImageModels(), store.fetchImageModels()])
 assert.equal(calls, 1)
 assert.deepEqual(store.imageModels.map(m => m.name), ['GPT Image 2', 'Image 2.5 · Flare', 'Image 2.5 · Sunburst'])
 for (const model of ids.slice(1)) {
  requests = []
  await store.generate({ prompt: 'cat', type: 'text2img', model, clientMessageId: 'json-' + model })
  assert.equal(requests[0].body.model, model)
  assert.equal(requests[0].multipart, false)
  requests = []
  await store.generate({ prompt: 'edit', type: 'img2img', model, sourceImages: ['data:image/png;base64,YQ=='], clientMessageId: 'edit-' + model })
  assert.equal(requests[0].body.model, model)
  assert.equal(requests[0].multipart, true)
  assert.ok(requests[0].body.sourceImage instanceof File)
  mode = 'fallback'
  requests = []
  await store.generate({ prompt: 'edit', type: 'img2img', model, sourceImages: ['data:image/png;base64,YQ==', 'data:image/png;base64,Yg=='], clientMessageId: 'fallback-' + model })
  assert.equal(requests.length, 2)
  assert.equal(requests[0].multipart, true)
  assert.equal(requests[1].multipart, false)
  assert.ok(requests.every(r => r.body.model === model))
  assert.equal(requests[1].body.sourceImages.length, 2)
  assert.equal(requests[0].requestId, requests[1].requestId)
  mode = ''
 }
 requests = []
 await store.generate({ prompt: 'default', type: 'text2img' })
 assert.equal(requests[0].body.model, ids[0])
 mode = 'retry'; requests = []
 original = { prompt: 'stable', type: 'text2img', model: ids[1], clientMessageId: 'retry' }
 await store.generate(original)
 assert.equal(original.model, ids[2])
 assert.equal(requests.length, 2)
 assert.ok(requests.every(r => r.body.model === ids[1]))
 mode = ''
 for (const invalid of [null, [], {}, [{ id: 'unknown', name: 'Unknown' }], [models[0], { id: ids[1], name: '' }], [models[0], models[0]], [models[1]], [models[0], null]]) {
  list = invalid
  assert.equal(await store.fetchImageModels(), false)
  assert.ok(store.imageModelsError)
  assert.deepEqual(store.imageModels.map(m => m.id), [ids[0]])
  await assert.rejects(store.generate({ prompt: 'blocked', type: 'text2img', model: ids[1] }))
 }
 listCode = 503; list = models
 assert.equal(await store.fetchImageModels(), false)
 listCode = 200
 assert.equal(await store.fetchImageModels(), true)
 assert.equal(store.imageModelsError, '')
 const conversations = useConversationsStore()
 conversations.conversations = [{ id: 'model-ui', type: 'text2img', messages: [] }]
 conversations.activeId = 'model-ui'
 let html = await renderToString(createSSRApp(ChatMain))
 assert.ok(html.includes('Image 2.5 · Flare'))
 assert.ok(html.includes('Image 2.5 · Sunburst'))
 assert.match(html, /value="gpt-image-2"[^>]* selected/)
 list = null
 await store.fetchImageModels()
 html = await renderToString(createSSRApp(ChatMain))
 assert.ok(html.includes('role="alert"'))
 assert.ok(html.includes('重试加载模型'))
 assert.ok(!html.includes('gpt-image-2.5-flare'))
 conversations.conversations[0].type = 'prompt_assistant'
 html = await renderToString(createSSRApp(ChatMain))
 assert.ok(!html.includes('model-select'))
 assert.ok(!html.includes('重试加载模型'))
 localStorage.removeItem('authToken')
 console.log('PASS: both model JSON/multipart/fallback payloads, default, retry snapshot, authenticated/deduplicated model list, invalid responses and recovery')
}
