/** 网关联机浏览器 API，挂在 /admin/remote-browser/api（管理端鉴权门之后）。 */
import express from "express"

import { sendJson } from "../../http/respond.ts"
import type { RemoteBrowserService } from "./remote-browser.service.ts"

function readBody(request: any) {
  const body = request.body
  return body && typeof body === "object" ? body : {}
}

export function createRemoteBrowserController({ service }: { service: RemoteBrowserService }) {
  const router = express.Router()
  router.use(express.json({ limit: "64kb", type: () => true }))

  router.get("/sessions", async (_request: any, response: any) => {
    try {
      const sessions = await service.listSessionsDetailed()
      sendJson(response, 200, { ok: true, sessions })
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error), sessions: [] })
    }
  })

  router.get("/sessions/:port/screenshot", async (request: any, response: any) => {
    try {
      const image = await service.screenshot(request.params.port)
      response.writeHead(200, {
        "content-type": "image/jpeg",
        "content-length": String(image.length),
        "cache-control": "no-store, no-cache, must-revalidate",
      })
      response.end(image)
    } catch (error: any) {
      sendJson(response, 404, { ok: false, error: String(error?.message ?? error) })
    }
  })

  router.post("/sessions/:port/click", async (request: any, response: any) => {
    try {
      const body = readBody(request)
      const result = await service.click(request.params.port, body.x, body.y, body.button)
      sendJson(response, 200, result)
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  router.post("/sessions/:port/type", async (request: any, response: any) => {
    try {
      const body = readBody(request)
      const result = await service.insertText(request.params.port, body.text)
      sendJson(response, 200, result)
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  router.post("/sessions/:port/key", async (request: any, response: any) => {
    try {
      const body = readBody(request)
      const result = await service.pressKey(request.params.port, body.key)
      sendJson(response, 200, result)
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  router.post("/sessions/:port/navigate", async (request: any, response: any) => {
    try {
      const body = readBody(request)
      const result = await service.navigate(request.params.port, body.url)
      sendJson(response, 200, result)
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  router.post("/sessions/:port/scroll", async (request: any, response: any) => {
    try {
      const body = readBody(request)
      const result = await service.scroll(request.params.port, body.deltaY)
      sendJson(response, 200, result)
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  router.post("/sessions/:port/close", async (request: any, response: any) => {
    try {
      const closed = service.closeByPort(request.params.port)
      sendJson(response, 200, { ok: true, closed })
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  return router
}