const { chromium } = require('playwright')
const assert = require('node:assert/strict')

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const user = { id: 7, email: 'perf@qq.com', role: 'USER', remainingCredits: 720 }
    const sync = { conversations: [{ clientId: 'perf-chat', type: 'prompt_assistant', title: '性能验证', createdAt: 1, updatedAt: 2,
      messages: [{ clientId: 'reply', role: 'assistant', content: '已完成', status: 'completed',
        metadata: '{"kind":"prompt_assistant"}', createdAt: 3 }] }], deletedClientIds: [] }
    let historyRequests = 0
    let balanceRequests = 0
    await context.addInitScript(user => {
      localStorage.setItem('authToken', 'perf-test')
      localStorage.setItem('authUser', JSON.stringify(user))
    }, user)
    await page.clock.install()
    await context.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (!url.pathname.startsWith('/api/')) return route.continue()
      let data = []
      if (url.pathname === '/api/auth/me') { balanceRequests++; data = user }
      if (url.pathname === '/api/chat/sync') { historyRequests++; data = sync }
      if (url.pathname === '/api/user/image-models') data = [{ id: 'gpt-image-2', name: 'GPT Image 2' }]
      return route.fulfill({ json: { code: 200, data } })
    })
    await page.goto(process.env.PERFORMANCE_TEST_URL || 'http://127.0.0.1:5186/')
    await page.getByRole('heading', { name: '性能验证' }).waitFor()
    const baseline = { historyRequests, balanceRequests }
    for (let index = 0; index < 12; index++) {
      await page.clock.runFor(5000)
      // Let real network responses complete between simulated timer ticks.
      await new Promise(resolve => setTimeout(resolve, 70))
    }
    assert.equal(historyRequests - baseline.historyRequests, 1, 'idle history fetches once per minute, not fifteen times')
    assert.equal(balanceRequests - baseline.balanceRequests, 1, 'idle credit refresh queries once per minute')
    console.log(`PASS idle 60s: history=${historyRequests - baseline.historyRequests}, balance=${balanceRequests - baseline.balanceRequests} (previous history interval: 15/minute)`)
    const idleCount = historyRequests
    sync.conversations[0].messages[0].status = 'processing'
    await page.evaluate(async () => {
      const { useConversationsStore } = await import('/src/stores/conversations.js')
      const store = useConversationsStore(document.querySelector('#app').__vue_app__.config.globalProperties.$pinia)
      await store.loadRemote()
    })
    for (let index = 0; index < 3; index++) {
      await page.clock.runFor(8000)
      await new Promise(resolve => setTimeout(resolve, 70))
    }
    assert.ok(historyRequests >= idleCount + 3, 'pending tasks continue polling')
    assert.deepEqual(errors, [])
    console.log('PASS: pending tasks continue refreshing; no browser runtime errors')
    await context.close()
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
