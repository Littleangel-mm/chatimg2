const { chromium } = require('playwright')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

async function main() {
  const browser = await chromium.launch({ headless: true, channel: 'msedge' })
  const output = path.join(os.tmpdir(), 'chatimg2-profile-ui')
  fs.mkdirSync(output, { recursive: true })
  try {
    for (const width of [1440, 390]) {
      const context = await browser.newContext({ viewport: { width, height: 844 } })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', error => errors.push(error.message))
      const user = { id: 7, email: 'test@qq.com', username: '测试用户', role: 'USER', remainingCredits: 720 }
      const png = Buffer.from(await page.evaluate(async () => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = 128
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = '#f2b8c6'
        ctx.fillRect(0, 0, 128, 128)
        ctx.fillStyle = '#ffffff'
        ctx.font = 'bold 64px sans-serif'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText('U', 64, 69)
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
        return Array.from(new Uint8Array(await blob.arrayBuffer()))
      }))
      let uploadedPath = ''
      let uploads = 0
      let failUpload = false
      await context.addInitScript(user => {
        if (!localStorage.getItem('authToken')) {
          localStorage.setItem('authToken', 'profile-test-token')
          localStorage.setItem('authUser', JSON.stringify(user))
        }
      }, user)
      await context.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.pathname.startsWith('/img/')) return route.fulfill({ contentType: 'image/png', body: png })
        if (!url.pathname.startsWith('/api/')) return route.continue()
        let data = []
        if (url.pathname === '/api/auth/me') data = { ...user, avatarPath: uploadedPath }
        if (url.pathname === '/api/chat/sync') data = { conversations: [], deletedClientIds: [] }
        if (url.pathname === '/api/user/image-models') data = [{ id: 'gpt-image-2', name: 'GPT Image 2' }]
        if (url.pathname === '/api/auth/profile/avatar') {
          uploads++
          assert.equal(request.headers().authorization, 'Bearer profile-test-token')
          assert.ok(request.headers()['content-type'].startsWith('multipart/form-data'))
          assert.ok(request.postDataBuffer().includes(Buffer.from('name="file"')))
          if (failUpload) return route.fulfill({ json: { code: 500, message: '头像保存失败，请稍后重试' } })
          uploadedPath = 'avatars/test-profile.png'
          data = { avatarPath: uploadedPath }
        }
        return route.fulfill({ json: { code: 200, data } })
      })
      await page.goto(process.env.PROFILE_TEST_URL || 'http://127.0.0.1:5186/')
      const trigger = page.getByRole('button', { name: '打开账号菜单' })
      await trigger.click()
      assert.equal(await page.getByRole('dialog').count(), 0)
      assert.equal(await page.locator('.account-list').count(), 0)
      await page.getByRole('button', { name: '个人中心' }).click()
      const dialog = page.getByRole('dialog', { name: '个人中心' })
      await dialog.waitFor()
      await dialog.getByText('test@qq.com', { exact: true }).waitFor()
      await dialog.getByText('720', { exact: true }).waitFor()
      const input = dialog.locator('input[type=file]')
      await input.setInputFiles({ name: 'avatar.svg', mimeType: 'image/svg+xml', buffer: Buffer.from('<svg/>') })
      await dialog.getByRole('alert').filter({ hasText: '请选择 JPG 或 PNG 图片' }).waitFor()
      assert.equal(uploads, 0)
      await input.setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) })
      await dialog.getByRole('alert').filter({ hasText: '头像不能超过 5MB' }).waitFor()
      assert.equal(uploads, 0)
      await input.setInputFiles({ name: 'avatar.png', mimeType: 'image/png', buffer: png })
      await dialog.getByRole('status').filter({ hasText: '头像已更新' }).waitFor()
      await page.waitForFunction(() => JSON.parse(localStorage.getItem('authUser')).avatarPath === 'avatars/test-profile.png')
      assert.equal(await dialog.locator('.profile-avatar img').getAttribute('src'), '/img/avatars/test-profile.png')
      await page.waitForFunction(() => document.querySelector('.profile-panel .profile-avatar img')?.naturalWidth > 0)
      await page.screenshot({ path: path.join(output, `profile-${width}.png`) })
      const bounds = await dialog.boundingBox()
      assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, 'personal center fits viewport')
      assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 844, 'personal center fits height')
      failUpload = true
      await input.setInputFiles({ name: 'again.png', mimeType: 'image/png', buffer: png })
      await dialog.getByRole('alert').filter({ hasText: '头像保存失败' }).waitFor()
      assert.equal(await dialog.locator('.profile-avatar img').getAttribute('src'), '/img/avatars/test-profile.png')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await page.reload()
      await page.locator('.avatar-button img[src="/img/avatars/test-profile.png"]').waitFor()
      await page.goto((process.env.PROFILE_TEST_URL || 'http://127.0.0.1:5186/') + 'video')
      await page.locator('.avatar-button img[src="/img/avatars/test-profile.png"]').waitFor()
      await page.getByRole('button', { name: '打开账号菜单' }).click()
      await page.getByRole('button', { name: '个人中心' }).click()
      await page.getByRole('dialog', { name: '个人中心' }).waitFor()
      assert.deepEqual(errors, [])
      console.log(`PASS ${width}: menu, personal center, file validation, upload, error recovery, refresh persistence, video entry`)
      await context.close()
    }
    console.log('Screenshots:', output)
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
