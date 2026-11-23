const { chromium } = require('playwright')
const assert = require('node:assert/strict')

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' })
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 900 } })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      const account = { id: 7, email: 'activation@qq.com', role: 'USER', totalCredits: 100, usedCredits: 100, remainingCredits: 0 }
      let balance = { ...account }
      let activations = 0
      let rejectActivation = false
      let failHistory = false
      await context.addInitScript(account => {
        if (!localStorage.getItem('authToken')) {
          localStorage.setItem('authToken', 'activation-ui-test')
          localStorage.setItem('authUser', JSON.stringify(account))
          localStorage.setItem('keyCode', 'IMG2-OLD')
        }
      }, account)
      await context.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (!url.pathname.startsWith('/api/')) return route.continue()
        let data = []
        if (url.pathname === '/api/auth/me') data = { ...balance }
        if (url.pathname === '/api/chat/sync') data = { conversations: [], deletedClientIds: [] }
        if (url.pathname === '/api/user/image-models') data = [{ id: 'gpt-image-2', name: 'GPT Image 2' }]
        if (url.pathname === '/api/user/history' && failHistory) return route.fulfill({ status: 503, json: { code: 503 } })
        if (url.pathname === '/api/user/activate') {
          activations++
          assert.equal(request.headers().authorization, 'Bearer activation-ui-test')
          if (rejectActivation) return route.fulfill({ json: { code: 400, message: '该密钥已绑定其他账号' } })
          assert.equal(request.postDataJSON().keyCode, 'IMG2-NEW')
          balance = { ...account, totalCredits: 820, usedCredits: 100, remainingCredits: 720 }
          data = { keyId: 42, keyCode: 'IMG2-NEW', totalCredits: 720, usedCredits: 0, remainingCredits: 720,
            accountCredits: { userId: account.id, totalCredits: 820, usedCredits: 100, remainingCredits: 720 } }
        }
        return route.fulfill({ json: { code: 200, data } })
      })
      const base = process.env.ACTIVATION_TEST_URL || 'http://127.0.0.1:5186/'
      await page.goto(base)
      await page.locator('.credits').filter({ hasText: '0 积分' }).waitFor()
      assert.equal(activations, 0, 'mount must not reactivate the old key')
      // Open the same modal event used by the sidebar on either responsive layout.
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-key-modal')))
      let modal = page.getByRole('dialog', { name: '激活密钥' })
      await modal.waitFor()
      await modal.getByPlaceholder('请输入密钥编号').fill('img2-new')
      failHistory = true
      await modal.getByRole('button', { name: '激活', exact: true }).click()
      await page.getByRole('status').filter({ hasText: '激活成功，当前剩余 720 积分' }).waitFor()
      await modal.waitFor({ state: 'hidden' })
      await page.locator('.credits').filter({ hasText: '720 积分' }).waitFor()
      assert.equal(activations, 1, 'activation and background refresh must not submit twice')
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('authUser')).remainingCredits), 720)
      failHistory = false
      await page.reload()
      await page.locator('.credits').filter({ hasText: '720 积分' }).waitFor()
      assert.equal(activations, 1, 'refresh only queries account credits')

      // Visit the video page through the SPA so the home page remains cached.
      await page.locator('.new-btn.video').evaluate(button => button.click())
      await page.waitForURL('**/video')
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-key-modal')))
      modal = page.getByRole('dialog', { name: '激活密钥' })
      assert.equal(await modal.count(), 1, 'cached home and video pages must not open duplicate key dialogs')
      rejectActivation = true
      await modal.getByPlaceholder('请输入密钥编号').fill('IMG2-OTHER')
      await modal.getByRole('button', { name: '激活', exact: true }).click()
      await modal.getByRole('alert').filter({ hasText: '该密钥已绑定其他账号' }).waitFor()
      assert.equal(await page.evaluate(() => localStorage.getItem('keyCode')), 'IMG2-NEW')
      assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('authUser')).remainingCredits), 720)
      assert.deepEqual(errors, [])
      console.log(`PASS ${width}: zero-to-720 activation, success notice, history failure independence, refresh persistence, single cached-page modal, rejected key preserves balance`)
      await context.close()
    }
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
