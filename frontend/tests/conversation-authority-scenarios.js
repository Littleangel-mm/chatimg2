import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { useConversationsStore } from '../src/stores/conversations'
import api from '../src/api'

function response(data, config) {
  return { data: { code: 200, data }, status: 200, statusText: 'OK', headers: {}, config }
}

export async function run() {
  setActivePinia(createPinia())
  const store = useConversationsStore()
  localStorage.setItem('authToken', 'account-a')
  localStorage.setItem('conversations_account-a', JSON.stringify([{ id: 'legacy' }]))
  let calls = []
  api.defaults.adapter = async config => {
    calls.push(config)
    if (config.url === '/chat/sync') return response({ conversations: [], deletedClientIds: [] }, config)
    throw new Error(`unexpected ${config.method} ${config.url}`)
  }
  await store.loadRemote()
  assert.equal(store.conversations.length, 0, '旧 localStorage 不应恢复')
  assert.equal(calls.some(c => String(c.data || '').includes('legacy')), false, '旧 localStorage 不应上传')

  const empty = await store.loadRemote()
  assert.equal(empty, true)
  assert.equal(store.conversations.length, 0, '空远程列表应保持空，不自动创建')

  let createMode = 'ok'
  api.defaults.adapter = async config => {
    calls.push(config)
    if (config.url === '/chat/conversations' && config.method === 'post') {
      if (createMode === 'fail') return { data: { code: 500, message: '拒绝创建' }, status: 500, config }
      return response({ clientId: 'remote-1', type: JSON.parse(config.data).type, title: '新会话', messages: [] }, config)
    }
    if (config.url === '/chat/sync') return response({ conversations: [], deletedClientIds: [] }, config)
    throw new Error(`unexpected ${config.method} ${config.url}`)
  }
  const created = await store.createConversation('prompt_assistant')
  assert.equal(created.id, 'remote-1', '显式创建成功应返回远程会话')
  createMode = 'fail'
  assert.equal(await store.createConversation('text2img'), null, '显式创建失败应返回 null')
  assert.equal(store.conversations.length, 1)

  let deleteResolve
  api.defaults.adapter = async config => {
    if (config.url === '/chat/conversations' && config.method === 'post') return response({ clientId: 'remote-1', type: 'prompt_assistant', messages: [] }, config)
    if (config.method === 'delete') return new Promise(resolve => { deleteResolve = () => resolve(response(null, config)) })
    if (config.url === '/chat/sync') return response({ conversations: [{ clientId: 'remote-1', type: 'prompt_assistant', messages: [] }] }, config)
    throw new Error(`unexpected ${config.method} ${config.url}`)
  }
  const deleting = store.deleteConversation('remote-1')
  assert.equal(store.conversations.length, 0, '删除请求期间应隐藏会话')
  await store.loadRemote()
  assert.equal(store.conversations.length, 0, '删除期间迟到同步不得复活会话')
  deleteResolve()
  assert.equal(await deleting, true)
  assert.equal(store.conversations.length, 0)

  api.defaults.adapter = async config => {
    if (config.url === '/chat/conversations' && config.method === 'post') return response({ clientId: 'remote-2', type: 'prompt_assistant', messages: [] }, config)
    if (config.method === 'delete') return { data: { code: 500, message: '删除失败' }, status: 500, config }
    if (config.url === '/chat/sync') return response({ conversations: [{ clientId: 'remote-2', type: 'prompt_assistant', messages: [] }] }, config)
    throw new Error(`unexpected ${config.method} ${config.url}`)
  }
  const recreated = await store.createConversation('prompt_assistant')
  assert.ok(recreated)
  assert.equal(await store.deleteConversation(recreated.id), false)
  assert.ok(store.conversations.some(c => c.id === recreated.id), '删除失败不得移除会话')

  store.bindKeyCode('account-b')
  assert.equal(store.conversations.length, 0, '切换账号应隔离旧账号会话')
  assert.equal(localStorage.getItem('conversations_account-a'), null, '切换账号应清理旧本地会话')
  store.addExchange = store.addExchange
  assert.equal(store.syncFromHistoryRecords([{ id: 1, prompt: 'history', status: 'completed' }]), undefined)
  assert.equal(store.conversations.length, 0, '生成历史同步不得创建会话')

  localStorage.removeItem('authToken')
  console.log('PASS: conversation authority, empty remote state, explicit create/delete failures, stale delete responses, account isolation, history isolation')
}

await run()
