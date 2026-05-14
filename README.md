# git-cdn

> 基于 Cloudflare Workers 的 GitHub 文件上传接口。把 HTTP `multipart/form-data` 请求转成 GitHub Contents API 调用，可指定仓库 / 路径 / 分支，必要时自动创建仓库，把 GitHub 仓库当作免费的图床 / 静态文件 CDN 使用。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

---

## ⚠️ 安全须知（请务必先读）

本项目暴露的是一个**能写入你 GitHub 仓库**的 HTTP 接口。请在部署前确认以下几点：

1. **强烈建议配置 `AUTH_KEY`**。未配置时接口默认放行，意味着任何拿到你 Worker 域名的人都能通过你的 `GITHUB_TOKEN` 往你的仓库写文件。
2. **`GITHUB_TOKEN` 使用最小权限**。建议使用 [fine-grained PAT](https://github.com/settings/personal-access-tokens)，只勾选目标仓库的 `Contents: Read and write`，不要用全权限的 classic token。
3. **任何敏感值都不要写进 `wrangler.jsonc`**。本地用 `.dev.vars`（已 `.gitignore`），部署用 `wrangler secret put`。
4. 如果对外开放，请考虑在 Cloudflare 控制台为该 Worker 配置 [WAF / Rate Limiting](https://developers.cloudflare.com/waf/rate-limiting-rules/)。

---

## 功能特性

- 单接口 `POST /upload`，`multipart/form-data` 直接传二进制文件
- 默认配置 + 请求参数双层覆盖：`token` / `owner` / `repo` / `path` / `branch` 都可在请求里覆盖默认值
- 文件已存在自动获取 `sha` 并更新（可关闭）
- 仓库不存在可自动创建（用户名下或组织下，公开/私有可选）
- **成功后直接返回 jsDelivr CDN 链接**（按分支 + 按 commit 两种），把 GitHub 仓库当图床/静态资源 CDN 用
- 可选 `AUTH_KEY` 鉴权
- 健康检查接口 `GET /`

---

## 快速开始

### 1. 克隆与安装

```bash
git clone <your-fork-url> git-cdn
cd git-cdn
npm install
```

### 2. 准备本地配置

```bash
cp .dev.vars.example .dev.vars
# 编辑 .dev.vars，填入 GITHUB_TOKEN、AUTH_KEY 等
```

`.dev.vars` 只在 `wrangler dev` 本地开发时生效，已被 `.gitignore` 忽略。

### 3. 本地启动

```bash
npm run dev
# 默认监听 http://localhost:8787
```

### 4. 部署到 Cloudflare

```bash
# 配置敏感值（线上）
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put AUTH_KEY        # 可选但强烈建议

# 部署
npm run deploy
```

非敏感默认值（`GITHUB_OWNER` / `GITHUB_REPO` / `GITHUB_DEFAULT_PATH` / `GITHUB_DEFAULT_BRANCH`）可直接写在 `wrangler.jsonc` 的 `vars` 里。

---

## 配置项

| Key | 类型 | 说明 |
|---|---|---|
| `GITHUB_TOKEN` | secret | **必填**。GitHub Personal Access Token |
| `AUTH_KEY` | secret | 可选。配置后，请求需带 `Authorization: Bearer <AUTH_KEY>` |
| `GITHUB_OWNER` | var | 默认仓库 owner（用户名或组织名） |
| `GITHUB_REPO` | var | 默认仓库名 |
| `GITHUB_DEFAULT_PATH` | var | 默认上传路径（可以是目录，结尾带 `/` 或为空时会用文件名补齐） |
| `GITHUB_DEFAULT_BRANCH` | var | 默认分支，留空则使用仓库默认分支 |

---

## 接口文档

### `POST /upload`

请求 `Content-Type: multipart/form-data`。

| 字段 | 必填 | 说明 |
|---|---|---|
| `file` | ✅ | 要上传的文件（二进制） |
| `token` | | 覆盖 `GITHUB_TOKEN` |
| `owner` | | 覆盖 `GITHUB_OWNER` |
| `repo` | | 覆盖 `GITHUB_REPO` |
| `path` | | 仓库内路径（含文件名）；以 `/` 结尾或为空时会用 `file` 的 filename 补齐 |
| `branch` | | 目标分支，不填使用仓库默认分支 |
| `message` | | commit message，默认 `upload via worker` |
| `overwrite` | | `true` / `false`，默认 `true`。已存在时是否覆盖 |
| `createRepo` | | `true` / `false`，默认 `true`。仓库不存在时是否自动创建 |
| `private` | | `true` / `false`，默认 `true`。自动建仓时的可见性 |
| `isOrg` | | `true` / `false`，默认 `false`。`owner` 是否为组织 |
| `autoRename` | | `true` / `false`，默认 `false`。命中"父路径已是文件"的 409 冲突时，自动给文件名加时间戳后缀重试一次 |

#### 成功响应

```json
{
  "ok": true,
  "createdRepo": false,
  "updated": false,
  "owner": "octocat",
  "repo": "demo",
  "path": "docs/hello.txt",
  "branch": "main",
  "commitSha": "9f1b...c0",
  "links": {
    "raw": "https://raw.githubusercontent.com/octocat/demo/main/docs/hello.txt",
    "jsdelivr": "https://cdn.jsdelivr.net/gh/octocat/demo@main/docs/hello.txt",
    "jsdelivrCommit": "https://cdn.jsdelivr.net/gh/octocat/demo@9f1b...c0/docs/hello.txt",
    "jsdelivrLatest": "https://cdn.jsdelivr.net/gh/octocat/demo/docs/hello.txt",
    "githubBlob": "https://github.com/octocat/demo/blob/main/docs/hello.txt"
  },
  "github": { "...": "GitHub Contents API 原始返回" }
}
```

> **关于 `links`**
>
> - `links.raw`：GitHub 原始内容直链，不走 CDN，受 GitHub 速率限制，**不**适合做静态资源。
> - `links.jsdelivr`：jsDelivr CDN 按分支访问，**分支有新提交时会更新**（CDN 有 12 小时缓存）。适合"一直要最新版"的场景。
> - `links.jsdelivrCommit`：**强烈推荐用于生产**。锁定 commit sha，永久不变，CDN 命中率最高，做版本化静态资源/图床请优先用这个。
> - `links.jsdelivrLatest`：不指定版本，jsDelivr 自动取默认分支最新提交，缓存 12 小时，更新延迟较大。
> - `links.githubBlob`：仓库网页地址，给人看的，不是直链。
>
> ⚠️ **jsDelivr 仅服务公开仓库**。如果仓库是私有的，上面 `jsdelivr*` 链接会返回 403；需要用 `links.raw` + 带 token 的请求。

#### 错误响应

| HTTP | 含义 |
|---|---|
| 400 | 参数缺失或 Content-Type 不对 |
| 401 | `AUTH_KEY` 校验失败 |
| 404 | 仓库不存在且 `createRepo=false` |
| 409 | 文件已存在且 `overwrite=false`，或目标 path 与已有文件冲突（见下） |
| 4xx/5xx | 透传 GitHub 状态码 |

##### 409：path 与已存在文件冲突

GitHub 不允许在「已存在的文件」下面建子目录。例如仓库已有文件 `foo`，再上传 `foo/bar.png` 就会触发：

```json
{
  "error": "path conflicts with an existing file in the repo",
  "reason": "GitHub 不允许在已存在的文件下创建子目录。请换一个 path（避开下面这一段路径），或在请求里加 autoRename=true 让服务自动重命名重试。",
  "conflictAncestor": "foo",
  "attemptedPath": "foo/bar.png",
  "githubMessage": { "...": "GitHub 原始 409 内容" }
}
```

- `conflictAncestor`：路径里实际占位的那段「文件」，调整 `path` 时避开它即可。
- `autoRename=true`：服务会自动给文件名加 ISO 时间戳后缀（如 `bar-2026-05-14T08-30-00-000Z.png`）重试。注意：**真正冲突源是父段而不是文件名**，重试通常仍会失败；想根治请改 `path` 里的目录段。

### `GET /`

健康检查：

```json
{ "ok": true, "service": "git-uploader" }
```

---

## 调用示例

### curl

```bash
curl -X POST https://<your-worker>.workers.dev/upload \
  -H "Authorization: Bearer <AUTH_KEY>" \
  -F "file=@./hello.png" \
  -F "owner=octocat" \
  -F "repo=cdn" \
  -F "path=images/" \
  -F "message=upload hello.png"
```

### JavaScript (浏览器 / Node 18+)

```js
const fd = new FormData();
fd.append("file", fileBlob, "hello.png");
fd.append("path", "images/");

const res = await fetch("https://<your-worker>.workers.dev/upload", {
  method: "POST",
  headers: { Authorization: "Bearer <AUTH_KEY>" },
  body: fd,
});
console.log(await res.json());
```

上传成功后，文件可通过以下方式访问：

```
https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<path>
# 或经 jsDelivr 加速
https://cdn.jsdelivr.net/gh/<owner>/<repo>@<branch>/<path>
```

---

## 已知限制

- **单文件 ≤ ~25MB**：使用 GitHub Contents API，官方建议 < 1MB，硬上限 100MB；Worker 免费版请求体上限 100MB。需要更大文件请改用 Git Data API（blob → tree → commit → ref），目前未实现。
- **并发写同一路径**可能因 `sha` 失效返回 409，重试一次即可。
- **不会自动清洗 `path`**（如 `..`），依赖 GitHub 自身校验。

---

## 开发

```bash
npm run dev          # 本地开发
npm test             # 运行单元测试
npm run cf-typegen   # 修改 wrangler.jsonc 后重新生成 Env 类型
npm run deploy       # 部署
```

---

## License

[MIT](./LICENSE)
