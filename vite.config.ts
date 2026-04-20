import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import type { Plugin, ViteDevServer } from 'vite'
import type { IncomingMessage, ServerResponse } from 'http'

// Proxies blob storage PUT requests server-to-server, bypassing browser CORS.
// The browser cannot PUT directly to Azure Blob Storage SAS URLs from localhost.
function blobUploadProxy(): Plugin {
  return {
    name: 'blob-upload-proxy',
    configureServer(server: ViteDevServer) {
      server.middlewares.use(
        '/api/blob-upload',
        async (req: IncomingMessage, res: ServerResponse) => {
          if (req.method !== 'POST') {
            res.statusCode = 405
            res.end('Method Not Allowed')
            return
          }

          const targetUrl = req.headers['x-blob-url'] as string
          if (!targetUrl) {
            res.statusCode = 400
            res.end('Missing X-Blob-Url header')
            return
          }

          // Blob headers are base64-encoded JSON to avoid header encoding issues
          let blobHeaders: Record<string, string> = {}
          try {
            const raw = req.headers['x-blob-headers'] as string
            if (raw) blobHeaders = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
          } catch { /* use empty headers */ }

          const authHeader = req.headers['x-blob-auth'] as string | undefined
          const contentType = req.headers['content-type'] as string | undefined

          // Read request body
          const chunks: Buffer[] = []
          for await (const chunk of req) chunks.push(chunk as Buffer)
          const body = Buffer.concat(chunks)

          const uploadHeaders: Record<string, string> = { ...blobHeaders }
          if (authHeader) uploadHeaders['Authorization'] = authHeader
          if (contentType) uploadHeaders['Content-Type'] = contentType
          uploadHeaders['Content-Length'] = String(body.length)

          try {
            const response = await fetch(targetUrl, {
              method: 'PUT',
              // @ts-ignore – Node fetch accepts Buffer
              body,
              headers: uploadHeaders,
            })
            res.statusCode = response.status
            res.end(response.ok ? 'OK' : await response.text())
          } catch (err) {
            res.statusCode = 502
            res.end(`Blob upload proxy error: ${String(err)}`)
          }
        }
      )
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), blobUploadProxy()],
  define: {
    global: 'globalThis',
  },
  resolve: {
    alias: {
      path: 'path-browserify',
    },
  },
  optimizeDeps: {
    include: ['@uipath/uipath-typescript'],
  },
  server: {
    port: 5175,
    proxy: {
      '/gouravdemo': {
        target: 'https://staging.uipath.com',
        changeOrigin: true,
        secure: true,
        configure: (proxy) => {
          // http-proxy strips the Authorization header by default when changeOrigin is
          // set. Re-apply it (and the folder ID header) from the original request so
          // that authenticated Orchestrator calls work through the dev-server proxy.
          proxy.on('proxyReq', (proxyReq, req) => {
            const auth = req.headers['authorization'];
            if (auth) proxyReq.setHeader('Authorization', auth as string);

            const folderId = req.headers['x-uipath-organizationunitid'];
            if (folderId) proxyReq.setHeader('X-UIPATH-OrganizationUnitId', folderId as string);
          });
        },
      },
    },
  },
})
