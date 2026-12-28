/** 第三方渠道（WPS 灵犀 / Meoo / 百度搭子 / FreeCode）管理 API，挂在 /admin/extra/api。 */
import express from "express"

import { sendJson } from "../../http/respond.ts"
import type { ExtraChannelsService, ExtraProviderId } from "./extra-channels.service.ts"

const VALID = new Set(["freecode", "lingxi", "meoo", "dumate"])

export function createExtraChannelsController({ service }: { service: ExtraChannelsService }) {
  const router = express.Router()
  router.use(express.json({ limit: "256kb", type: () => true }))

  const providerOf = (request: any): ExtraProviderId | null => {
    const id = String(request.params.id ?? "") as ExtraProviderId
    return VALID.has(id) ? id : null
  }
  const fail = (response: any, error: any, status = 400) => {
    sendJson(response, status, { error: String(error?.message ?? error) })
  }

  router.get("/providers", async (_request, response) => {
    try {
      sendJson(response, 200, { providers: await service.providers() })
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.get("/providers/:id/settings", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.settings(id))
    } catch (error) {
      fail(response, error)
    }
  })

  router.patch("/providers/:id/settings", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    if (typeof request.body?.enabled !== "boolean") return sendJson(response, 400, { error: "enabled 必须是布尔值" })
    try {
      sendJson(response, 200, await service.setEnabled(id, request.body.enabled))
    } catch (error) {
      fail(response, error)
    }
  })

  router.get("/providers/:id/accounts", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.listAccounts(id))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/providers/:id/accounts", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    if (id === "freecode") return sendJson(response, 400, { error: "FreeCode 请点击「设备码登录」" })
    try {
      sendJson(response, 200, await service.addAccount(id, {
        credential: request.body?.credential,
        label: request.body?.label,
        deviceId: request.body?.deviceId,
        clientVersion: request.body?.clientVersion,
      }))
    } catch (error) {
      fail(response, error)
    }
  })

  router.delete("/providers/:id/accounts/:accountId", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.removeAccount(id, String(request.params.accountId ?? "")))
    } catch (error) {
      fail(response, error)
    }
  })

  router.put("/providers/:id/accounts/:accountId", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    if (typeof request.body?.enabled !== "boolean") return sendJson(response, 400, { error: "enabled 必须是布尔值" })
    try {
      sendJson(response, 200, await service.setAccountEnabled(id, String(request.params.accountId ?? ""), request.body.enabled))
    } catch (error) {
      fail(response, error)
    }
  })

  router.post("/providers/:id/accounts/:accountId/refresh", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.refreshAccount(id, String(request.params.accountId ?? "")))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/providers/:id/accounts/:accountId/claim", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.claimOne(id, String(request.params.accountId ?? "")))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/providers/:id/claim", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.claimProvider(id))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.get("/providers/:id/models", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.listModels(id))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/freecode/login/start", async (request, response) => {
    try {
      sendJson(response, 200, await service.startFreeCodeLogin(String(request.body?.label ?? "")))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.get("/freecode/login/poll", async (_request, response) => {
    try {
      sendJson(response, 200, service.freeCodeLoginState())
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/freecode/login/cancel", async (_request, response) => {
    try {
      sendJson(response, 200, service.cancelFreeCodeLogin())
    } catch (error) {
      fail(response, error)
    }
  })

  router.post("/meoo/login/start", async (request, response) => {
    try {
      const host = String(request.headers.host ?? "")
      const origin = /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host) ? `http://${host}` : ""
      sendJson(response, 200, service.startMeooLogin(String(request.body?.label ?? ""), origin))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.get("/meoo/login/poll", (_request, response) => {
    try {
      sendJson(response, 200, service.meooLoginState())
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/meoo/login/cancel", (_request, response) => {
    try {
      sendJson(response, 200, service.cancelMeooLogin())
    } catch (error) {
      fail(response, error)
    }
  })

  // 联机浏览器登录（WPS 灵犀 / 百度搭子 / Meoo）：自动弹服务端登录窗口，登录完成后自动取 Cookie 绑号。
  router.post("/providers/:id/browser/login/start", async (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, await service.startExtraBrowserLogin(id, String(request.body?.label ?? "")))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.get("/providers/:id/browser/login/poll", (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, service.extraBrowserLoginState(id))
    } catch (error) {
      fail(response, error, 502)
    }
  })

  router.post("/providers/:id/browser/login/cancel", (request, response) => {
    const id = providerOf(request)
    if (!id) return sendJson(response, 404, { error: "未知渠道" })
    try {
      sendJson(response, 200, service.cancelExtraBrowserLogin(id))
    } catch (error) {
      fail(response, error)
    }
  })

  router.get("/checkin/status", async (_request, response) => {
    try {
      sendJson(response, 200, await service.checkinStatus())
    } catch (error) {
      fail(response, error, 502)
    }
  })

  return { router }
}