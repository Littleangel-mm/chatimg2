import { createServer } from 'vite'

function storage() {
  const memory = new Map()
  return {
    getItem: key => memory.get(key) ?? null,
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: key => memory.delete(key),
    key: index => [...memory.keys()][index] ?? null,
    get length() { return memory.size }
  }
}
globalThis.localStorage = storage()
globalThis.sessionStorage = storage()
const server = await createServer({ server: { middlewareMode: true } })
try {
  const { run } = await server.ssrLoadModule('/tests/refresh-conversation-scenarios.js')
  await run()
} finally { await server.close() }
