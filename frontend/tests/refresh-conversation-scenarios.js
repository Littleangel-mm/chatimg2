import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { useConversationsStore } from '../src/stores/conversations'
import { useUserStore } from '../src/stores/user'
import api from '../src/api'

const owner = 'refresh@qq.com'
const entries = [
  { clientId: 'newest-image', type: 'text2img', updatedAt: 30, messages: [] },
  { clientId: 'current-assistant', type: 'prompt_assistant', updatedAt: 20, messages: [] },
  { clientId: 'current-video', type: 'image2video', updatedAt: 10, messages: [] }
]
function response(data, config) {
  return { data: { code: 200, data }, status: 200, statusText: 'OK', headers: {}, config }
}
function newStore(account = owner) {
  setActivePinia(createPinia())
  const store = useConversationsStore()
  store.bindKeyCode(account)
  return store
}

export async function run() {
  localStorage.setItem('authToken', 'test-token')
  localStorage.setItem('authUser', JSON.stringify({ id: 7, email: owner, role: 'USER' }))
  const calls = []
  let payload = { conversations: entries, deletedClientIds: [] }
  api.defaults.adapter = async config => {
    calls.push(config)
    if (config.url === '/chat/sync') return response(payload, config)
    if (config.url === '/auth/me') return response({ id: 7, email: owner, role: 'USER' }, config)
    if (config.url === '/user/history') return response([], config)
    if (config.url === '/chat/conversations') return response({ clientId: 'explicit-new', type: 'text2img', messages: [] }, config)
    throw new Error(`Unexpected request: ${config.method} ${config.url}`)
  }
  let store = newStore()
  await store.loadRemote()
  // Real server snapshots always contain creation times. Preserve identity for
  // unchanged snapshots so refreshing does not rebuild completed message trees.
  payload = { conversations: entries.map(entry => ({ ...entry, createdAt: 1 })), deletedClientIds: [] }
  await store.loadRemote()
  const unchangedList = store.conversations
  const unchangedConversation = store.conversations[0]
  await store.loadRemote()
  assert.equal(store.conversations, unchangedList, 'unchanged history must not replace the reactive list')
  assert.equal(store.conversations[0], unchangedConversation, 'unchanged conversations retain identity')
  store.selectConversation('current-assistant')

  // New Pinia simulates a full reload: only browser navigation survives.
  for (let index = 0; index < 3; index++) {
    store = newStore()
    const user = useUserStore()
    const initialMeCalls = calls.filter(item => item.url === '/auth/me').length
    const firstInit = user.initSession()
    await Promise.all([firstInit, user.initSession()])
    assert.equal(calls.filter(item => item.url === '/auth/me').length - initialMeCalls, 1,
      'concurrent mounts must share initialization requests')
    await store.activateGenerationArea('image', { createIfMissing: false })
    assert.equal(store.activeId, 'current-assistant', 'refresh restores the selected older conversation')
  }
  assert.equal(calls.filter(item => item.url === '/chat/conversations').length, 0)
  store.selectConversation('current-video')
  store = newStore()
  await store.activateGenerationArea('video', { createIfMissing: false })
  assert.equal(store.activeId, 'current-video', 'video page also restores its selection')

  // Remote loading and area activation must join the same in-flight request.
  store = newStore()
  let release
  api.defaults.adapter = config => {
    calls.push(config)
    return new Promise(resolve => { release = () => resolve(response(payload, config)) })
  }
  const loading = store.loadRemote()
  const restoring = store.activateGenerationArea('video', { createIfMissing: false })
  await new Promise(resolve => setTimeout(resolve, 0))
  release()
  assert.equal(await loading, true)
  assert.equal((await restoring).id, 'current-video')
  assert.equal(calls.filter(item => item.url === '/chat/conversations').length, 0)

  api.defaults.adapter = async config => response(payload, config)
  payload = { conversations: [], deletedClientIds: entries.map(item => item.clientId) }
  await store.loadRemote()
  assert.equal(await store.activateGenerationArea('image', { createIfMissing: false }), null)
  assert.equal(store.activeId, null, 'deleted selection must not resurrect from browser storage')

  store = newStore('other@qq.com')
  assert.equal(store.activeId, null, 'another account must not inherit selected conversation')
  api.defaults.adapter = async () => { throw new Error('offline') }
  assert.equal(await store.activateGenerationArea('image'), null, 'load failure must not create a conversation')
  assert.equal(store.conversations.length, 0)
  store.resetSession()
  localStorage.removeItem('authToken')
  console.log('PASS: repeated refresh preserves current image/assistant/video selection; initialization and loads are shared; empty, deleted, failed and other-account state never creates a conversation')
}
