/** 第三方渠道（FreeCode / WPS 灵犀 / Meoo 秒悟 / 百度搭子）管理接口（/admin/extra/api）。 */

export type ExtraProviderId = "freecode" | "lingxi" | "meoo" | "dumate"

export interface ExtraProviderSummary {
  id: ExtraProviderId
  name: string
  credentialKind: string
  hint: string
  enabled: boolean
  accounts: number
  activeAccounts: number
  models: number
}

export interface ExtraAccount {
  id: string
  label: string
  enabled: boolean
  addedAt: number
  meta: Record<string, any>
  status: {
    ok?: boolean
    error?: string
    checkedAt?: number
    userName?: string
    credits?: number | null
    creditsUnit?: string
    nextExpiryAt?: number | null
    checkin?: { date?: string; ok?: boolean; message?: string; points?: number; at?: number }
  }
  modelsCount: number
}

export interface ExtraModel {
  provider?: string
  id: string
  name: string
  inputModalities?: string[]
}

export interface ExtraFreeCodeLoginState {
  status: "idle" | "waiting" | "success" | "error" | "cancelled"
  userCode?: string
  verificationUriComplete?: string
  expiresAt?: number
  accountId?: string
  error?: string
}

export interface ExtraMeooLoginState {
  status: "idle" | "waiting" | "success" | "error" | "cancelled"
  url?: string
  redirectUri?: string
  expiresAt?: number
  accountId?: string
  error?: string
}

export interface ExtraBrowserLoginState {
  status: "idle" | "waiting" | "success" | "error" | "cancelled"
  provider?: ExtraProviderId
  url?: string
  port?: number
  expiresAt?: number
  accountId?: string
  error?: string
  hint?: string
}

const BASE = "/admin/extra/api"

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(BASE + path, {
    credentials: "same-origin",
    ...init,
    headers: {
      accept: "application/json",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data && (data as { error?: string }).error) || "HTTP " + res.status)
  return data as T
}

export const getExtraProviders = () => request<{ providers: ExtraProviderSummary[] }>("/providers")

export const updateExtraSettings = (id: ExtraProviderId, enabled: boolean) =>
  request<{ ok: boolean; enabled: boolean }>(`/providers/${id}/settings`, {
    method: "PATCH",
    body: JSON.stringify({ enabled }),
  })

export const getExtraAccounts = (id: ExtraProviderId) =>
  request<{ provider: string; accounts: ExtraAccount[]; models: Array<{ id: string; name: string; vision?: boolean }> }>(`/providers/${id}/accounts`)

export const addExtraAccount = (id: ExtraProviderId, credential: string, label = "") =>
  request<{ ok: boolean; account: ExtraAccount }>(`/providers/${id}/accounts`, {
    method: "POST",
    body: JSON.stringify({ credential, label }),
  })

export const deleteExtraAccount = (id: ExtraProviderId, accountId: string) =>
  request<{ ok: boolean }>(`/providers/${id}/accounts/${encodeURIComponent(accountId)}`, { method: "DELETE" })

export const updateExtraAccount = (id: ExtraProviderId, accountId: string, patch: { enabled?: boolean }) =>
  request<{ ok: boolean }>(`/providers/${id}/accounts/${encodeURIComponent(accountId)}`, {
    method: "PUT",
    body: JSON.stringify(patch),
  })

export const refreshExtraAccount = (id: ExtraProviderId, accountId: string) =>
  request<{ ok: boolean; account: ExtraAccount; error?: string }>(`/providers/${id}/accounts/${accountId}/refresh`, { method: "POST", body: "{}" })

export const claimExtraProvider = (id: ExtraProviderId) =>
  request<{ ok: boolean; claimed: number; already: number; failed: number; text?: string; messages?: string[] }>(`/providers/${id}/claim`, {
    method: "POST",
    body: "{}",
  })

export const claimExtraAccount = (id: ExtraProviderId, accountId: string) =>
  request<{ ok: boolean; already?: boolean; points?: number; message?: string }>(`/providers/${id}/accounts/${accountId}/claim`, {
    method: "POST",
    body: "{}",
  })

export const getExtraModels = (id: ExtraProviderId) =>
  request<{ provider: string; name: string; enabled: boolean; models: ExtraModel[] }>(`/providers/${id}/models`)

export const startFreeCodeLogin = (label = "") =>
  request<ExtraFreeCodeLoginState>("/freecode/login/start", { method: "POST", body: JSON.stringify({ label }) })
export const pollFreeCodeLogin = () => request<ExtraFreeCodeLoginState>("/freecode/login/poll")
export const cancelFreeCodeLogin = () => request<ExtraFreeCodeLoginState>("/freecode/login/cancel", { method: "POST", body: "{}" })

export const startMeooLogin = (label = "") =>
  request<ExtraMeooLoginState>("/meoo/login/start", { method: "POST", body: JSON.stringify({ label }) })
export const pollMeooLogin = () => request<ExtraMeooLoginState>("/meoo/login/poll")
export const cancelMeooLogin = () => request<ExtraMeooLoginState>("/meoo/login/cancel", { method: "POST", body: "{}" })

export const startExtraBrowserLogin = (id: ExtraProviderId, label = "") =>
  request<ExtraBrowserLoginState>(`/providers/${id}/browser/login/start`, { method: "POST", body: JSON.stringify({ label }) })
export const pollExtraBrowserLogin = (id: ExtraProviderId) =>
  request<ExtraBrowserLoginState>(`/providers/${id}/browser/login/poll`)
export const cancelExtraBrowserLogin = (id: ExtraProviderId) =>
  request<ExtraBrowserLoginState>(`/providers/${id}/browser/login/cancel`, { method: "POST", body: "{}" })