import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Serves the Vercel functions in api/ during `npm run dev`, with env from .env.local.
const API_ROUTES = ['contact', 'outreach', 'outreach-cron', 'jobs', 'jobs-cron']

const devApi = (): Plugin => ({
  name: 'dev-api',
  configureServer(server) {
    Object.assign(process.env, loadEnv(server.config.mode, process.cwd(), ''))
    for (const route of API_ROUTES) {
      server.middlewares.use(`/api/${route}`, async (req, res, next) => {
        // connect matches prefixes, so /api/outreach would also catch /api/outreach-cron.
        if (req.url && req.url !== '/' && !req.url.startsWith('/?')) return next()
        try {
          const { default: handler } = await server.ssrLoadModule(`/api/${route}.js`)
          await handler(req, res)
        } catch (err) {
          server.config.logger.error(`[api/${route}] ${err}`)
          res.statusCode = 500
          res.end(JSON.stringify({ ok: false, error: 'Server error' }))
        }
      })
    }
  },
})

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    tailwindcss(),
    react(),
    devApi(),
  ],
})
