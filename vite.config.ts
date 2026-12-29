import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { readFile } from 'node:fs/promises'

export default defineConfig(({ mode }) => {
  const replay = mode === 'replay'
  return {
    root: replay ? 'web' : 'console',
    base: './',
    publicDir: false,
    envDir: false,
    plugins: [
      viteSingleFile(),
      {
        name: 'local-replay-preview',
        apply: 'serve',
        configureServer(server) {
          if (replay) return
          server.middlewares.use('/replay.html', async (_req, res) => {
            res.setHeader('Content-Type', 'text/html; charset=utf-8')
            try {
              res.end(await readFile(new URL('./dist/replay.html', import.meta.url)))
            } catch {
              res.statusCode = 503
              res.end('请先运行 pnpm run build 生成回放页面。')
            }
          })
        },
      },
    ],
    build: {
      outDir: replay ? '../dist' : '../dist/' + (mode === 'offline' ? 'offline' : 'local'),
      emptyOutDir: true,
      target: 'es2022',
      modulePreload: false,
      sourcemap: false,
    },
  }
})
