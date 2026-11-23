import assert from 'node:assert/strict'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../src/stores/auth'
import { useUserStore } from '../src/stores/user'
import api from '../src/api'

const owner = { id: 7, email: 'activation@qq.com', username: 'test', role: 'USER',
  totalCredits: 100, usedCredits: 100, remainingCredits: 0, avatarPath: 'avatars/current.png' }
const credits = { userId: 7, totalCredits: 820, usedCredits: 100, remainingCredits: 720 }
function response(config, data, code = 200, message = 'success') {
  return { data: { code, data, message }, status: 200, statusText: 'OK', headers: {}, config }
}
function setup() {
  localStorage.setItem('authToken', 'activation-test-token')
  localStorage.setItem('authUser', JSON.stringify(owner))
  localStorage.setItem('keyCode', 'IMG2-OLD')
  setActivePinia(createPinia())
  return { auth: useAuthStore(), user: useUserStore() }
}
function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const activation = { keyId: 42, keyCode: 'IMG2-NEW', totalCredits: 720, usedCredits: 0, remainingCredits: 720,
  userId: 7, accountCredits: credits }

export async function run() {
  let { auth, user } = setup()
  api.defaults.adapter = async config => response(config, activation)
  await user.activate(' img2-new ')
  assert.equal(user.remainingCredits, 720, 'successful activation must immediately replace stale account balance 0')
  assert.equal(auth.user.totalCredits, 820, 'account totals must not be replaced by one key total')
  assert.equal(auth.user.avatarPath, owner.avatarPath)
  assert.equal(JSON.parse(localStorage.getItem('authUser')).remainingCredits, 720)
  assert.equal(localStorage.getItem('keyCode'), 'IMG2-NEW')
  console.log('PASS: activating from zero updates account credits, sidebar and persisted session immediately')

  // A refresh started before activation may finish after the activation response.
  ;({ auth, user } = setup())
  const oldMe = deferred()
  api.defaults.adapter = config => config.url === '/auth/me' ? oldMe.promise : Promise.resolve(response(config, activation))
  const refreshing = auth.fetchMe()
  await Promise.resolve()
  await user.activate('IMG2-NEW')
  oldMe.resolve(response({}, owner))
  await refreshing
  assert.equal(user.remainingCredits, 720, 'an older /me response must not undo a successful activation')
  console.log('PASS: delayed pre-activation account refresh cannot overwrite the new balance')

  // While a new key is being activated, background refresh must never post the old key.
  ;({ auth, user } = setup())
  const pendingSwitch = deferred()
  const submittedKeys = []
  api.defaults.adapter = config => {
    if (config.url === '/user/activate') {
      submittedKeys.push(JSON.parse(config.data).keyCode)
      return pendingSwitch.promise
    }
    return Promise.resolve(response(config, owner))
  }
  const switchingKey = user.activate('IMG2-NEW')
  await user.syncCreditsFromServer()
  pendingSwitch.resolve(response({}, activation))
  await switchingKey
  assert.deepEqual(submittedKeys, ['IMG2-NEW'])
  assert.equal(user.keyCode, 'IMG2-NEW')
  assert.equal(user.keyId, 42)
  assert.equal(localStorage.getItem('keyCode'), 'IMG2-NEW')
  console.log('PASS: background refresh during key switching never submits or restores the old key')

  const requests = []
  api.defaults.adapter = async config => {
    requests.push(config.url)
    return response(config, { ...owner, ...credits, id: 7 })
  }
  await user.syncCreditsFromServer()
  await user.refreshSession().catch(() => {})
  assert.ok(!requests.includes('/user/activate'), 'normal account refresh must not reactivate the saved old key')
  console.log('PASS: balance refresh only queries the account and never rebinds keys')

  // Older backend versions omit the account snapshot: query /me once before completing activation.
  ;({ auth, user } = setup())
  let meCalls = 0
  api.defaults.adapter = async config => {
    if (config.url === '/auth/me') {
      meCalls++
      return response(config, { ...owner, ...credits, id: 7 })
    }
    return response(config, { ...activation, accountCredits: undefined })
  }
  await user.activate('IMG2-NEW')
  assert.equal(meCalls, 1)
  assert.equal(user.remainingCredits, 720)
  console.log('PASS: older activation response refreshes authoritative account balance')

  api.defaults.adapter = async config => response(config, null, 400, '该密钥已绑定其他账号')
  await assert.rejects(() => user.activate('IMG2-OTHER'), /该密钥已绑定其他账号/)
  assert.equal(user.keyCode, 'IMG2-NEW')
  assert.equal(user.remainingCredits, 720)
  console.log('PASS: rejected activation preserves the current key and account balance')

  // Requests belonging to a logged-out session must not install a new key in another session.
  ;({ auth, user } = setup())
  const pending = deferred()
  api.defaults.adapter = config => config.url === '/user/activate' ? pending.promise : Promise.resolve(response(config, null))
  const switching = user.activate('IMG2-NEW')
  await Promise.resolve()
  auth.token = 'another-token'
  auth.user = { ...owner, id: 8, email: 'another@qq.com' }
  pending.resolve(response({}, activation))
  await assert.rejects(() => switching, /登录状态已变化/)
  assert.equal(user.keyCode, 'IMG2-OLD')
  assert.equal(auth.user.id, 8)
  console.log('PASS: activation responses cannot change another login session')
}
