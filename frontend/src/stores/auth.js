import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import api from '../api'

const TOKEN_KEY = 'authToken'
const USER_KEY = 'authUser'

function readUser() {
  try {
    return JSON.parse(localStorage.getItem(USER_KEY) || 'null')
  } catch {
    return null
  }
}

export const useAuthStore = defineStore('auth', () => {
  const token = ref(localStorage.getItem(TOKEN_KEY) || '')
  const user = ref(readUser())
  const loading = ref(false)
  const sendingCode = ref(false)
  let profileRevision = 0

  const isLoggedIn = computed(() => !!token.value && !!user.value)
  const isAdmin = computed(() => user.value?.role === 'ADMIN')
  const isUser = computed(() => user.value?.role === 'USER')

  function applySession(data) {
    profileRevision++
    token.value = data.token || token.value
    const nextUser = {
      id: data.id,
      email: data.email,
      username: data.username,
      avatarPath: data.avatarPath || '',
      role: data.role,
      totalCredits: data.totalCredits,
      usedCredits: data.usedCredits,
      remainingCredits: data.remainingCredits
    }
    if (JSON.stringify(user.value) !== JSON.stringify(nextUser)) user.value = nextUser
    if (data.token) localStorage.setItem(TOKEN_KEY, data.token)
    localStorage.setItem(USER_KEY, JSON.stringify(user.value))
  }

  async function sendCode(email, scene) {
    sendingCode.value = true
    try {
      const { data } = await api.post('/auth/email-code', { email, scene })
      if (data.code !== 200) throw new Error(data.message)
      return data
    } finally {
      sendingCode.value = false
    }
  }

  async function register(email, password, code) {
    loading.value = true
    try {
      const { data } = await api.post('/auth/register', { email, password, code })
      if (data.code !== 200) throw new Error(data.message)
      applySession(data.data)
      return data.data
    } finally {
      loading.value = false
    }
  }

  async function login({ account, code, password }) {
    loading.value = true
    try {
      const { data } = await api.post('/auth/login', { account, code, password })
      if (data.code !== 200) throw new Error(data.message)
      applySession(data.data)
      return data.data
    } finally {
      loading.value = false
    }
  }

  async function fetchMe({ fresh = false } = {}) {
    if (!token.value) return null
    if (fresh) profileRevision++
    const ownerToken = token.value
    const revision = profileRevision
    const { data } = await api.get('/auth/me')
    if (ownerToken !== token.value) return null
    // A balance update or newer session response already superseded this request.
    if (revision !== profileRevision) return user.value
    if (data.code !== 200) {
      if (data.code === 401) {
        await logout()
        return null
      }
      throw new Error(data.message || '账号资料刷新失败')
    }
    applySession(data.data)
    return data.data
  }

  function applyAccountCredits(credits) {
    if (!isUser.value || credits?.userId !== user.value?.id) return false
    const fields = ['totalCredits', 'usedCredits', 'remainingCredits']
    if (fields.some(field => !Number.isFinite(credits[field]) || credits[field] < 0)) return false
    profileRevision++
    user.value = { ...user.value, ...Object.fromEntries(fields.map(field => [field, credits[field]])) }
    localStorage.setItem(USER_KEY, JSON.stringify(user.value))
    return true
  }

  async function logout() {
    profileRevision++
    try {
      if (token.value) await api.post('/auth/logout')
    } catch {
      /* ignore */
    }
    token.value = ''
    user.value = null
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(USER_KEY)
  }

  async function uploadAvatar(file) {
    const ownerToken = token.value
    const form = new FormData()
    form.append('file', file)
    const { data } = await api.post('/auth/profile/avatar', form)
    if (data.code !== 200) throw new Error(data.message || '头像上传失败')
    if (token.value === ownerToken && user.value) {
      profileRevision++
      user.value = { ...user.value, avatarPath: data.data.avatarPath }
      localStorage.setItem(USER_KEY, JSON.stringify(user.value))
    }
    return data.data
  }

  return {
    token,
    user,
    loading,
    sendingCode,
    isLoggedIn,
    isAdmin,
    isUser,
    sendCode,
    register,
    login,
    fetchMe,
    applyAccountCredits,
    uploadAvatar,
    logout
  }
})
