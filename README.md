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

Playwright 会自行启动本地 Wrangler 预览。先关闭占用 8787 端口的预览，再测试桌面和手机上的首页及部署版本。

```sh
npm exec -- playwright install --only-shell chromium
npm run build
npm run test:e2e
```

## 站点语言、搜索与统计

每个站点可在 `site.config.json` 设置默认语言和各语言的 URL 前缀。译文页面使用相同的相对路径，例如 `/guide/` 和 `/zh/guide/`，构建时会为已存在的译文生成互相指向的 `hreflang`，有默认语言版本时也会生成 `x-default`。单语言站点可保留空的 `localePrefixes`。

```json
{
  "language": "en",
  "localePrefixes": {
    "en": "/",
    "zh-CN": "/zh/"
  },
  "googleTagId": null
}
```

用站点的 `GTM-...` 容器 ID 启用 Google Tag Manager。保持 `null` 时关闭自动注入。Astro 页面与 `public/` 中带 `<head>` 的 HTML 页面都适用。

构建从 `wrangler.json` 的自定义域名生成首选网址和 `/sitemap.xml`，跳过标记 `noindex` 的页面，并保留已有的首选网址和网站地图。生成网站地图时也会生成开放抓取的基本 `robots.txt`，并写入网站地图地址。各站可用 `public/robots.txt` 定义自己的抓取和 AI 内容使用策略，构建会保留这些规则并补入网站地图地址。仅用 `workers.dev` 预览时，构建跳过这些正式域名相关输出。

有多个自定义域名，或通过 Cloudflare 管理界面绑定域名时，可以在 GitHub 的仓库级 Actions 变量中设置 `WEBFACTORY_CUSTOM_DOMAIN`，让构建和发布验收使用同一个公开主机名。已有仅存于 `production` 环境的同名变量仍可供发布验收使用。

## 首次发布

1. 在 Cloudflare 的 Workers 设置中启用账户的 `workers.dev` 子域，核实所用套餐和额度。把 `wrangler.json` 中的 `name` 改为该账户内尚未使用的 Worker 名称。这个名称决定发布目标，首次发布会创建该 Worker。
2. 在 GitHub 仓库 **Settings → Environments** 创建 `production` 环境。为这个环境配置下面两项 Secret。仓库设置支持时，把部署分支限制为 `main`，并将 **Test and build** 设为合并前的必需检查。
3. 将代码推送到 `main`，在 **Actions → Website release** 查看结果。成功运行的摘要会记录已验证的提交、公网地址和 Cloudflare 版本 ID。

| 类型 | 名称 | 配置值 |
| --- | --- | --- |
| 环境 Secret | `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 账户 ID |
| 环境 Secret | `CLOUDFLARE_API_TOKEN` | 限定到目标账户、具备 Worker 脚本部署权限的 Token |

账户 ID 和 Token 直接填入 GitHub 环境的 **Environment secrets**。工作流会读取目标账户的 Workers 子域，用 Worker 名称生成公开的验收地址。

PR 会运行单元测试、构建、Playwright 和 Wrangler 发布预检。生产发布会等待同一次运行的构建产物。它在占用发布队列后检查目标提交，跳过已被更新提交取代的旧任务。GitHub 的并发队列可以替换等待中的运行。需要补发时，从 Actions 重跑当前 `main` 提交的运行。

公网验收检查首页的 HTML 响应，以及 `/version.json` 是否返回本次提交。上线后的验收失败会标记工作流失败，此时新版本可能已经接收流量。

## 自定义域名

GoDaddy 和 Zoho Mail 的接入、迁移预检、DNS 变更计划和验收见 [域名自动化](docs/domain-automation.md)。

1. 在当前 DNS 服务商导出并保留完整区域记录。将域名添加到 Cloudflare，核对导入记录，尤其是网站记录、Zoho 的 MX、SPF、DKIM、DMARC 和已有的子域委派。保留原权威名称服务器和网站记录用于恢复。
2. 核对 DNSSEC 和注册商处的 DS 记录。如果使用普通的完整迁移且已有 DS，先在注册商停用旧 DNSSEC 并确认旧 DS 已撤下。记录核对完成并取得切换授权后，在 GoDaddy 将域名的名称服务器改为 Cloudflare 分配的两台，等待 Cloudflare 区域激活。若原来启用了 DNSSEC，激活后使用 Cloudflare 的新 DS 恢复 DNSSEC。
3. 确认待绑定主机名现有流量的去向。在 Cloudflare 目标 Worker 的 **Settings → Domains & Routes** 添加 **Custom Domain**。如果 Cloudflare 提示同名 DNS 记录冲突，先核对并备份该记录，再按授权处理。检查 HTTPS 首页及 `/version.json`，并复查邮件相关记录。
4. `wrangler.json` 声明单个 Worker 自定义域名时，生产任务自动选择该域名做验收。通过管理界面绑定的站点可继续用 GitHub `production` 环境变量 `WEBFACTORY_CUSTOM_DOMAIN` 指定验收主机名。此后每次发布和应用回滚都会核对 `workers.dev` 和自定义域名的提交版本。

使用 [开站自动化](docs/site-onboarding.md) 可以审核并应用 DNS 切换计划，在 Wrangler 声明自定义域名，然后通过现有 GitHub 生产发布绑定 Worker。

自定义域名上的 `/version.json` 验收通过后，确认 `/sitemap.xml` 可访问并取得 DNS 变更授权，再在工厂本机运行以下命令。

```powershell
.\scripts\submit-search-engines.ps1 https://example.com
```

`example.com` 使用对外规范主机名。脚本从当前 Windows 用户的 `%LOCALAPPDATA%\WebFactory\credentials` 读取 `GOOGLE_OAUTH_CLIENT_ID`、`GOOGLE_OAUTH_CLIENT_SECRET`、`GOOGLE_OAUTH_REFRESH_TOKEN`、`BING_WEBMASTER_API_KEY` 和 `CLOUDFLARE_DNS_TOKEN`。这些值不写入 GitHub `production`，也不写入网站仓库。GitHub `production` 仍只保存发布 Worker 所需的 Cloudflare 账户 ID 和部署令牌。

脚本登记 Google 域名属性 `sc-domain:` 和 Bing 站点，并向两者提交站点地图。它按需添加域名顶点的 Google TXT 和指向 `verify.bing.com` 的 Bing 验证 CNAME。如果该 CNAME 已指向验证目标但开启了代理，脚本会关闭其代理。若同名 CNAME 指向其他目标，命令会停止并保留原记录。脚本不会删除记录。

## 回滚

暂停合并，避免新的提交随后覆盖回滚结果。在 **Actions → Website release → Run workflow** 选择 `main`，使用发布记录里的值填写：

| 输入 | 值 |
| --- | --- |
| `active_version` | 当前 Cloudflare 版本 ID |
| `target_version` | 要恢复的上一次验收通过的 Cloudflare 版本 ID |
| `target_commit` | 目标版本同一次运行记录的 Git 提交 |

同一发布队列会串行处理部署与回滚。回滚前会检查当前版本和目标版本的提交标记，成功后再从公网核对目标提交。回滚切换线上版本，Git 中的代码仍需通过修复提交恢复常规发布。

## 复制站点

把模板复制到一个新的 GitHub 仓库。每站使用独立域名、Worker 和发布队列，网站联系邮箱统一使用公司现有的 `@zebrabros.com` 地址。按 [开站自动化](docs/site-onboarding.md) 生成并逐步应用计划，可通过 API 切换 GoDaddy 委派并准备该仓库的 `production`，最后推送发布。
