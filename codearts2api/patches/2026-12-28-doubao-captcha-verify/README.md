# 2026-12-28 豆包渠道人机验证自动通过（语义拖拽验证码）

当豆包渠道在正常调用中触发人机验证时，自动复用当前账号 Cookie 在容器内的 Chromium 中打开豆包网页端，调用网关视觉模型识别「3x3 图片语义拖拽」验证码并完成拖拽提交；通过后立即重发原请求，并在日志中完整记录「检测 → 自动通过 → 原请求恢复 / 失败回退」。

## 触发条件

豆包适配器解析到上游 SSE 帧满足：

- `error_code === 710022004`（原实现当作普通限流冷却 5 分钟）；
- `extra.decision` 解析后 `type === "verify"`（例如 `subtype: "semantic_reasoning"`、`verify_scene: "doubao_message_web"`）。

旧逻辑会把这类帧按限流失败处理并切换候选，实际是账号/IP 侧的人机验证；通过验证后账号状态即解除，原账号 Cookie 可以直接重试成功。

## 内容

- `files/src/modules/captcha-verify/captcha-verify.service.ts`
  - `CaptchaVerifyService`：按账号串行加锁，读取该账号凭据（兼容历史「Copy as cURL」脏 Cookie 并自动清洗回写），启动独立临时 profile 的 Chromium（随机 CDP 端口、`DISPLAY` 默认 `:99`），注入 Cookie 打开 `https://www.doubao.com/chat/`，点击输入框发送「你好」触发验证弹窗。
  - 通过 OOPIF iframe 的 CDP target 读取验证码标题、9 个 `<canvas>` 与 `.drag-area` 坐标；对弹窗区域截图（2x）后调用本机网关视觉模型（默认优先 `aggregate/deepseek-v4-flash-vision-exp`，可配置 fallback），解析 JSON 中的匹配格 `[row,col]`。
  - 用顶层页面 `Input.dispatchMouseEvent` 把匹配图片分步拖入 `.drag-area`，校验计数后点击 `.vc-captcha-verify-pb` 提交，轮询 iframe target 消失即判定通过；每轮先点 `.vc-captcha-refresh` 刷新以重置超时窗口，默认最多 2 轮。
  - 整个过程记录 `[captcha-verify]` 日志，并追加 `/data/captcha-verify-log.jsonl`（不含 Cookie/密钥）。
- `files/src/modules/captcha-verify/captcha-verify.controller.ts`
  - `POST /admin/captcha-verify/api/solve`（受管理鉴权保护，Bearer 管理密钥）：请求体 `{ provider: "doubao", accountId, credentialRef, challenge }`，返回 `{ ok, rule, cells, attempts, elapsedMs, error? }`。
- `files/docker/patch-doubao-captcha-verify.mjs`
  - 上游 `doubao-adapter.js`：新增 `doubaoVerifyChallengeOf(data)` 识别 verify 决策帧；在正常帧遍历前拦截，调用本地验证码服务（测试时也支持通过 `options.captchaSolver` 注入 mock）；通过后重建请求体（新的 `unique_key` / `local_message_id`）重发一次；失败仍走原错误/冷却路径。`registerDoubaoLlm` 注入 `info` 日志函数。
  - 上游 `index.js`：豆包 `slots` 补 `credentialRef: entry.credentialRef`，供验证码服务定位并清洗凭据。
- `patch_doubao_captcha_verify.mjs`
  - 在 `src/modules/captcha-verify/` 复制服务与控制器、复制 Docker 构建期补丁；在 `src/server.ts` 注册服务、挂载 `/admin/captcha-verify/api`（同时加入 `protectedApi` 前缀）；在 `Dockerfile` 的 2026-12-25 豆包会话复用补丁之后插入新的 `RUN node docker/patch-doubao-captcha-verify.mjs ...` 并断言两处补丁生效。

## 日志示例

成功：

```text
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 检测到人机验证 code=710022004 scene=doubao_message_web subtype=semantic_reasoning
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 开始自动通过人机验证 scene=doubao_message_web subtype=semantic_reasoning
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 验证通过 rule="可以用于照明的物品" cells=[2,2],[3,1] attempts=1 elapsed=14600ms
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 验证通过，重发原请求
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 原请求已恢复
```

失败（不阻断原错误路径）：

```text
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 检测到人机验证 ...
[captcha-verify] provider=doubao account=doubao-xxxxxxxx 自动通过未成功：<原因>，回退上游失败处理
```

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DOUBAO_VERIFY_CHROMIUM` | `DSH_DOUBAO_BROWSER_PATH` 或 `/usr/bin/chromium` | 验证码浏览器可执行文件 |
| `C2A_CAPTCHA_GATEWAY_URL` | `http://127.0.0.1:${PORT:-8080}` | 视觉模型调用的本机网关地址 |
| `C2A_CAPTCHA_VISION_MODELS` | `aggregate/deepseek-v4-flash-vision-exp,dumate/qwen2.5-vl-32b-instruct,doubao/seed-2-2-preview` | 逗号分隔的视觉模型候选（必须不依赖可能正被验证码卡住的同一豆包账号） |
| `C2A_CAPTCHA_MAX_ATTEMPTS` | `2` | 每轮验证码最多刷新重试次数（1~3） |
| `C2A_CAPTCHA_VERIFY_TIMEOUT_MS` | `180000` | 适配器调用验证码服务的超时时间 |

## 使用

确认已应用 r9 及之前的全部补丁后：

```bash
cd codearts2api/patches/2026-12-28-doubao-captcha-verify
node patch_doubao_captcha_verify.mjs <codearts2api-friend 根目录>
cd <codearts2api-friend 根目录>
docker build -t codearts2api:friend-merged-r10 .
```

镜像已内置 Chromium / Xvfb（entrypoint 自动启动 `Xvfb :99` 并导出 `DISPLAY=:99`），部署时保留原有 `DSH_DOUBAO_BROWSER_PATH=/usr/bin/chromium` 等环境变量。

## 验证建议

1. 路由鉴权：未带管理密钥 `POST /admin/captcha-verify/api/solve` 返回 `401`；`provider != doubao` 返回 `{ok:false,skipped:true}`。
2. 适配器识别：对包含 `710022004 + extra.decision.type=verify` 的帧，`doubaoVerifyChallengeOf()` 返回 `{code, scene, subtype, from, logId}`；普通 `710022002` 或非 `verify` 决策返回 `undefined`。
3. 真实/冒烟：对当前未被要求验证的账号调用 `/solve` 会在约 18 秒内完成浏览器加载、发送消息、等待验证码超时并返回 `ok:false`，日志中可见完整的 start/failed 与 `/data/captcha-verify-log.jsonl` 记录；真正触发验证码时日志应出现「验证通过 → 重发原请求 → 原请求已恢复」。

> 注意：验证码必须实时完成（刷新后约 10~20 秒内），依赖容器内 Chromium 与 Xvfb 正常运行；如果凭据已失效或账号被要求重新登录，服务会明确返回失败并回退原有错误处理，不会影响其他渠道。