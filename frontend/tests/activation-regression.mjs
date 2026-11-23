import { createServer } from 'vite'
const memory = new Map()
globalThis.localStorage = {
  getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, String(value)),
  removeItem: key => memory.delete(key),
  key: index => [...memory.keys()][index] ?? null,
  get length() { return memory.size }
}
globalThis.sessionStorage = globalThis.localStorage
const server = await createServer({ server: { middlewareMode: true } })
try {
  const { run } = await server.ssrLoadModule('/tests/activation-scenarios.js')
  await run()
} finally { await server.close() }
