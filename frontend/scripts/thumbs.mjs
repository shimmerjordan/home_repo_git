// npm run thumbs: 重画家具目录里的缩略图 (public/furniture/*.webp)。改了家具模型或者目录之后跑一次。
// 只画几件: npm run thumbs -- bookshelf,desk
// 要有能用显卡的 Chrome; 不在 PATH 里就用环境变量 CHROME 指过去。
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url)), out = join(root, 'public/furniture'), profile = mkdtempSync(join(tmpdir(), 'thumbs-'))
mkdirSync(out, { recursive: true })

let finish, sizes = []
const done = new Promise((r) => { finish = r })
const server = await createServer({
  root, logLevel: 'error', server: { port: 0, host: '127.0.0.1', hmr: false },
  plugins: [{
    name: 'thumbs',
    configureServer(s) { s.middlewares.use('/thumb', (req, res) => {
      const parts = [], key = new URL(req.url, 'http://x').searchParams.get('key')
      req.on('data', (d) => parts.push(d)).on('end', () => {
        res.end()
        if (!key) return finish()
        const data = Buffer.concat(parts)
        writeFileSync(join(out, `${key.replace(/\W/g, '')}.webp`), data)
        sizes.push(data.length)
      })
    }) },
  }],
})
await server.listen()
const url = `http://127.0.0.1:${server.httpServer.address().port}/scripts/thumbs.html${process.argv[2] ? `?only=${process.argv[2]}` : ''}`
const chrome = spawn(process.env.CHROME || 'google-chrome', ['--headless=new', '--no-first-run', '--ignore-gpu-blocklist', '--use-angle=gl-egl', `--user-data-dir=${profile}`, '--window-size=700,560', url], { stdio: 'ignore' })
const late = setTimeout(() => { console.error('两分钟还没画完, 停了'); process.exitCode = 1; finish() }, 120_000)
await done
clearTimeout(late)
chrome.kill()
await server.close()
await new Promise((r) => setTimeout(r, 300))
rmSync(profile, { recursive: true, force: true })
console.log(`${sizes.length} 张, 共 ${Math.round(sizes.reduce((a, b) => a + b, 0) / 1024)} KB → public/furniture`)
process.exit()
