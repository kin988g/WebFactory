# WebFactory

Astro 静态网站的发布模板。GitHub Actions 在 `main` 通过测试与构建后，把同一份构建产物发布到 Cloudflare Workers，并核对线上提交版本。Codex 和 Cursor 共用 [AGENTS.md](AGENTS.md) 和以下命令。

## 本地开发

使用 `.node-version` 中的 Node.js 版本。

```sh
npm ci
npm test
npm run dev
```

按终端显示的地址打开 Astro。要用 Wrangler 验证构建后的静态资源，在两个终端分别启动预览和执行验收。

```sh
npm run build
npm run preview -- --ip 127.0.0.1 --port 8787
```

```sh
npm run verify -- http://127.0.0.1:8787 local
```

## 首次发布

1. 在 Cloudflare 的 Workers 设置中启用账户的 `workers.dev` 子域，核实所用套餐和额度。把 `wrangler.json` 中的 `name` 改为该账户内尚未使用的 Worker 名称。这个名称决定发布目标，首次发布会创建该 Worker。
2. 在 GitHub 仓库 **Settings → Environments** 创建 `production` 环境。为这个环境配置下面一项变量与两项 Secret。仓库设置支持时，把部署分支限制为 `main`，并将 **Test and build** 设为合并前的必需检查。
3. 将代码推送到 `main`，在 **Actions → Website release** 查看结果。成功运行会记录已验证的提交和公网地址。Worker 版本 ID 可在 **Deploy validated site** 日志中查找。

| 类型 | 名称 | 配置值 |
| --- | --- | --- |
| 环境 Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID |
| 环境变量 | `WEBFACTORY_SITE_URL` | `https://<worker>.<账号子域>.workers.dev` |
| 环境 Secret | `CLOUDFLARE_API_TOKEN` | 限定到目标账户、具备 Worker 脚本部署权限的 Token |

账户 ID 和 Token 直接填入 GitHub 环境的 **Environment secrets**。站点地址是公开的，会出现在发布记录中。

PR 只测试、构建和试运行 Wrangler。生产发布会等待同一次运行的构建产物。它在占用发布队列后检查目标提交，跳过已被更新提交取代的旧任务。GitHub 的并发队列可以替换等待中的运行。需要补发时，从 Actions 重跑当前 `main` 提交的运行。

公网验收检查首页的 HTML 响应，以及 `/version.json` 是否返回本次提交。上线后的验收失败会标记工作流失败，此时新版本可能已经接收流量。

## 回滚

确认发布队列没有运行中或等待中的部署，并暂停合并，避免覆盖回滚结果。使用当前账户已授权的 Wrangler 会话，在目标站点检出中执行：

```sh
npm exec -- wrangler deployments list
npm exec -- wrangler rollback "$KNOWN_GOOD_WORKER_VERSION"
npm run verify -- "$SITE_URL" "$KNOWN_GOOD_GIT_SHA"
```

`KNOWN_GOOD_WORKER_VERSION` 是上一次成功验收的 Cloudflare 版本 ID，`KNOWN_GOOD_GIT_SHA` 是同一次运行记录的提交。核对两者属于同一次发布，再确认 Wrangler 的回滚提示。回滚切换线上版本，Git 中的代码仍需通过修复提交恢复常规发布。

## 复制站点

把模板复制到一个新的 GitHub 仓库。调整页面内容、Worker 名称及该仓库的 `production` 设置，然后按相同步骤发布。每个独立站点使用自己的 Worker 目标和部署队列。
