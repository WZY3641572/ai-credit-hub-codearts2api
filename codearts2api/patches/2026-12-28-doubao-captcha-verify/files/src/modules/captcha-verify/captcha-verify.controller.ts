/** 人机验证自动通过服务 API，挂在 /admin/captcha-verify/api。 */
import express from "express"

import { sendJson } from "../../http/respond.ts"
import type { CaptchaVerifyService, SolveCaptchaRequest } from "./captcha-verify.service.ts"

export function createCaptchaVerifyController({ service }: { service: CaptchaVerifyService }) {
  const router = express.Router()
  router.use(express.json({ limit: "64kb", type: () => true }))

  router.post("/solve", async (request: any, response: any) => {
    try {
      const result = await service.solve((request.body ?? {}) as SolveCaptchaRequest)
      sendJson(response, 200, result)
    } catch (error: any) {
      sendJson(response, 200, { ok: false, error: String(error?.message ?? error) })
    }
  })

  return router
}