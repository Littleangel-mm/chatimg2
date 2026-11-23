import { createServer } from 'vite'
const memory = new Map()
globalThis.localStorage = {
  getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: key => memory.delete(key),
  key: index => [...memory.keys()][index] ?? null,
  get length() { return memory.size }
}
const server = await createServer({ server: { middlewareMode: true } })
try {
  await server.ssrLoadModule('/tests/conversation-authority-scenarios.js')
} finally {
  await server.close()
}
