// Optional dev-only Playwright. Keep it out of the desktop build and downloads.
const { describe, before, after, test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

function browserSuite(name, define) {
  const core = process.env.PLAYWRIGHT_CORE || 'playwright-core'
  if (!process.env.PLAYWRIGHT_CORE) {
    try { require.resolve(core) } catch {
      test(name, {skip: 'Install playwright-core and Chromium or set PLAYWRIGHT_CORE'})
      return
    }
  }
  describe(name, () => {
    let browser
    before(async () => { browser = await require(core).chromium.launch() })
    after(async () => { await browser?.close() })
    define((title, run) => test(title, async t => {
      const page = await browser.newPage()
      page.setDefaultTimeout(5000)
      const errors = [], requests = []
      page.on('pageerror', error => errors.push(error.message))
      t.after(async () => {
        await page.close()
        assert.deepEqual(errors, [])
        assert.deepEqual(requests, [])
      })
      await page.route('**/*', route => {
        const url = route.request().url()
        if (url === 'http://studio.test/') {
          return route.fulfill({contentType:'text/html', body:
            '<!doctype html><main id="root" style="height:420px;width:620px"></main>'})
        }
        if (/^http:\/\/studio\.test\/(editor|preview|logcat)\.(js|css)$/.test(url)) {
          return route.fulfill({contentType:url.endsWith('.css') ? 'text/css' : 'text/javascript',
            path:path.join(require('./session.cjs').app, 'web', new URL(url).pathname.slice(1))})
        }
        requests.push(url)
        return route.abort()
      })
      await page.goto('http://studio.test/')
      await run(page, t)
    }))
  })
}

module.exports = {browserSuite}
