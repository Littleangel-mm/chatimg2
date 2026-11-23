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
      const requests = []
      let sync = { conversations: [], deletedClientIds: [] }
      let persisted = false
      let fail = true
      let restoreFailed = false
      const user = { id: 7, email: 'test@qq.com', role: 'USER', remainingCredits: 100 }
      await page.addInitScript(user => {
        localStorage.setItem('authToken', 'ui-test')
        localStorage.setItem('authUser', JSON.stringify(user))
      }, user)
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
      await page.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.pathname.startsWith('/img/') || url.hostname === 'xtstuc.dyfl.top') {
          return route.fulfill({ contentType: 'image/png', body: png })
        }
        if (!url.pathname.startsWith('/api/')) return route.continue()
        let data = []
        if (url.pathname === '/api/user/image-models') data = [
          { id: 'gpt-image-2', name: 'GPT Image 2' },
          { id: 'gpt-image-2.5-flare', name: 'Image 2.5 · Flare' },
          { id: 'gpt-image-2.5-sunburst', name: 'Image 2.5 · Sunburst' }
        ]
        if (url.pathname === '/api/auth/me') data = user
        if (url.pathname === '/api/chat/sync') {
          if (request.method() === 'POST') {
            sync = request.postDataJSON()
            assert.ok(!JSON.stringify(sync).includes('base64'), 'chat sync cannot contain base64')
          }
          data = structuredClone(sync)
          if (persisted) {
            for (const conv of data.conversations) {
              for (const message of conv.messages) {
                if (restoreFailed && message.role === 'assistant') {
                  message.content = ''
                  message.status = 'failed'
                  message.errorMessage = 'Restored failure'
                }
                if (message.role !== 'user' || !message.content.includes('参考图')) continue
                message.sourceImageUrl = 'sources/assistant/one.jpg'
                message.metadata = JSON.stringify({ kind: 'prompt_assistant', sourceImages: [
                  'sources/assistant/one.jpg', 'sources/assistant/two.jpg'
                ] })
              }
            }
          }
        }
        if (url.pathname === '/api/chat/assistant/messages') {
          const body = request.postDataJSON()
          assert.equal(Object.hasOwn(body, 'model'), false, 'assistant must never send the image model')
          requests.push(body)
          if (fail) {
            fail = false
            return route.fulfill({ status: 503, json: { code: 503, message: 'Simulated assistant failure' } })
          }
          if (body.sourceImages.length) persisted = true
          data = { reply: 'Reference analysis complete', prompt: 'A detailed portrait' }
        }
        return route.fulfill({ json: { code: 200, data } })
      })
      await page.goto(process.env.TEST_URL || 'http://127.0.0.1:5175')
      if (width < 768) await page.locator('.sidebar-toggle').click()
      await page.getByRole('button', { name: '提示词助手', exact: true }).click()
      const input = page.locator('.upload-row input[type=file]')
      const files = ['first.png', 'second.png'].map(name => ({ name, mimeType: 'image/png', buffer: png }))
      await input.setInputFiles(files)
      await page.waitForFunction(() => document.querySelectorAll('.upload-chip img').length === 2)
      await page.locator('.upload-chip img').first().click()
      await page.locator('.image-lightbox').waitFor()
      await page.getByRole('button', { name: '放大图片', exact: true }).click()
      await page.getByRole('button', { name: '重置缩放' }).filter({ hasText: '150%' }).waitFor()
      assert.equal(await page.locator('.upload-chip img').count(), 2)
      await page.keyboard.press('Escape')
      await page.locator('.image-lightbox').waitFor({ state: 'hidden' })
      await page.locator('.upload-chip .clear').first().click()
      assert.equal(await page.locator('.image-lightbox').count(), 0)
      await page.waitForFunction(() => document.querySelectorAll('.upload-chip img').length === 1)
      // Paste preserves prompt-assistant mode and the text draft.
      await page.locator('textarea.prompt').fill('draft')
      await page.locator('textarea.prompt').evaluate((element, data) => {
        const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0))
        const transfer = new DataTransfer()
        transfer.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }))
        element.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
      }, png.toString('base64'))
      await page.waitForFunction(() => document.querySelectorAll('.upload-chip img').length === 2)
      assert.equal(await page.locator('textarea.prompt').inputValue(), 'draft')
      assert.ok(await page.getByRole('button', { name: '提示词助手', exact: true }).evaluate(el => el.classList.contains('active')))
      // Four-image cap, unsupported MIME and original size guard.
      await input.setInputFiles({ name: 'bad.gif', mimeType: 'image/gif', buffer: png })
      await page.locator('.error').filter({ hasText: 'JPEG' }).waitFor()
      await input.setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(20 * 1024 * 1024 + 1) })
      await page.locator('.error').filter({ hasText: '20MB' }).waitFor()
      await input.setInputFiles([...files, files[0]])
      await page.waitForFunction(() => document.querySelectorAll('.upload-chip img').length === 4)
      await page.locator('.error').filter({ hasText: '4 张' }).waitFor()
      await page.locator('.upload-chip .clear').last().click()
      await page.locator('.upload-chip .clear').last().click()
      await page.locator('textarea.prompt').fill('')
      await page.locator('.send-btn').click()
      await page.locator('.assistant-error').waitFor()
      assert.equal(requests.length, 1)
      assert.equal(requests[0].sourceImages.length, 2)
      assert.ok(requests[0].sourceImages.every(image => image.startsWith('data:image/jpeg;base64,')))
      assert.equal(requests[0].message, '请分析这些参考图片。')
      assert.equal(await page.locator('.source-thumb').count(), 2)
      await page.locator('.source-thumb').last().click()
      await page.locator('.image-lightbox').waitFor()
      await page.getByRole('button', { name: '关闭图片预览' }).click()
      await page.getByRole('button', { name: '重新请求回复' }).click()
      await page.locator('.assistant-advice').filter({ hasText: 'Reference analysis complete' }).waitFor()
      assert.deepEqual(requests[1].sourceImages, requests[0].sourceImages, 'retry preserves all original attachments')
      await page.waitForFunction(() => [...document.querySelectorAll('.source-thumb')].every(img => img.src.includes('/img/sources/assistant/')))
      await page.locator('.source-thumb').first().click()
      await page.locator('.image-lightbox').waitFor()
      await page.keyboard.press('Escape')
      restoreFailed = true
      await page.reload()
      await page.locator('.source-thumb').first().waitFor()
      assert.equal(await page.locator('.source-thumb').count(), 2)
      // Retrying a restored durable attachment downloads the image then sends data URLs.
      await page.locator('.sidebar-wrap').evaluate(el => { el.style.display = 'none' })
      restoreFailed = false
      await page.getByRole('button', { name: '重新请求回复' }).click()
      await page.locator('.assistant-advice').filter({ hasText: 'Reference analysis complete' }).waitFor()
      assert.equal(requests[2].sourceImages.length, 2)
      assert.ok(requests[2].sourceImages.every(image => image.startsWith('data:image/png;base64,')))
      await page.locator('textarea.prompt').fill('Text-only follow-up')
      await page.locator('.send-btn').click()
      await page.waitForFunction(() => document.querySelectorAll('.assistant-advice').length === 2)
      assert.deepEqual(requests.at(-1).sourceImages, [])
      assert.deepEqual(errors, [])
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
      console.log('PASS', width, 'assistant select/paste/delete/limits, image-only send, retry attachments, durable restore, lightbox zoom, text-only follow-up')
      await context.close()
    }
  } finally { await browser.close() }
}
main().catch(error => { console.error(error); process.exitCode = 1 })
