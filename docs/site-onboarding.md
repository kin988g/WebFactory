# 每站独立域名与发布

## 下一次开站

1. 一次收齐站名、域名、是否已注册。需要指定联系邮箱时一并收齐，使用公司现有的 `@zebrabros.com` 地址。沿用 `zebrabros` GitHub 组织、公开仓库和 `Zebrabros WebFactory` Cloudflare 账户。每个站点独立填写 `.webfactory/site.json`。
   有多语言或统计需求时，在新站的 `site.config.json` 填写语言路径和该站的 GTM 容器 ID。发布流程会自动生成首选网址和网站地图，并运行桌面和移动端 Playwright 检查。[配置说明](../README.md#站点语言搜索与统计)
   导入知识库或图片素材时，先在本地核对公开版、图片许可及署名。将待核素材留在本地预览中，只把已确认可公开的文件上传到公开仓库，包括上传供后续提交引用的 Git 对象。
2. 在站点检出里使用 `.\scripts\site-onboard.ps1 plan .webfactory/site.json`。复用已配置的 GitHub App、本机凭据和 `workers.dev` 子域。按计划执行，之后重新生成计划。遇到 `wait-for-delegation` 时给 DNS 留出传播时间，间隔查询。遇到明确的认证或权限错误时，再核对对应凭据和权限。
3. 需要用户购买域名、登录，或授权生产 DNS 变更、删除和迁移时，一次说明当前已知的对象、改动和影响。只有 API 缺少所需操作或确实需要登录时，才打开后台。试点中 DNS 写入令牌可以管理记录，创建 Cloudflare 区域另需 `Zone Write` 权限。出现 `review-hostname` 时，只处理已确认冲突的记录。
4. 计划到达 `publish` 后，通过 `main` 触发 GitHub Actions。以一次成功的发布记录和公网 `/version.json` 对应的提交为上线依据。日常状态只汇报需要决定的事项、实际阻塞和最终验证结果。失败时只读相关步骤的报错和必要上下文。
5. 自定义域名验收通过后，确认站点地图可访问，且 DNS 授权涵盖 Google 验证 TXT 和 Bing 验证 CNAME（包括按需关闭该 CNAME 的代理）。在工厂本机运行 `.\scripts\submit-search-engines.ps1 https://<域名>`，向 Google Search Console 与 Bing Webmaster 提交 `https://<域名>/sitemap.xml`。Google、Bing 和 Cloudflare DNS 凭据保留在本机 `%LOCALAPPDATA%\WebFactory\credentials`，不进入 GitHub `production` 或网站仓库。详见[自定义域名](../README.md#自定义域名)。

## 站点配置

在站点的本地检出运行开站命令。每站指定一个注册域名和独立 Worker。开站命令会拒绝公司的 `zebrabros.com`、其子域及模板 Worker `webfactory`。

在该站的 `.webfactory/site.json` 写入站点配置。`repository` 指向站点的独立仓库，默认分支为 `main`。配置 GitHub App 时，开站命令也可为该 App 所在组织创建公开仓库。省略 `repository` 可沿用原有的手动发布配置。`hostname` 可省略，默认使用域名根部。`records` 可选，格式见 [域名自动化](domain-automation.md)。

```json
{
  "domain": "example.com",
  "repository": "example/example-store",
  "worker": "example-store",
  "hostname": "www.example.com"
}
```

在受控的开站会话中，通过密钥管理工具注入以下环境变量。授权覆盖的账户和仓库可用于后续开站。

| 变量 | 用途 |
| --- | --- |
| `GODADDY_PAT` | 读取域名和旧 DNS，提交已批准的名称服务器切换。使用 `domains.domain:read` 和 `domains.nameserver:update`。指定了仓库且已核验 Cloudflare 权威委派的站点，可省略此令牌。 |
| `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_DNS_TOKEN` | 查询与管理目标 Cloudflare 区域和 DNS，并检查 Worker 名称。DNS 写入及区域创建需要对应写权限。 |
| `WEBFACTORY_GITHUB_APP_CONFIG` | 可选。指向通用的 GitHub App 本机配置。在当前工作目录未设置变量时使用 `.webfactory/github-app.json`。 |
| `WEBFACTORY_GITHUB_TOKEN` | 可选。显式使用独立令牌为现有仓库配置 `production`，例如 GitHub App 安装组织以外的试点仓库。需要目标仓库的 `Administration: write` 和 `Environments: write`。 |
| `CLOUDFLARE_PROVISIONING_TOKEN` | 仅在需要签发部署令牌时使用。授予目标账户的 `Account API Tokens: Write`，保存在开站会话的密钥管理工具中。 |

部署令牌由 Cloudflare 为本站签发。Worker 脚本写权限作用于所选账户，核对并修改路由的权限作用于本站区域。脚本用 GitHub 环境公钥加密后写入 `production`，并保留已有密钥。只有发布任务使用站点部署令牌。使用独立的 Cloudflare 部署账户可把 Worker 脚本写权限与其他业务隔离。

在 Windows 上，`scripts/site-onboard.ps1` 会用当前 Windows 用户解锁 `%LOCALAPPDATA%\WebFactory\credentials` 中同名的 `.dpapi` 文件。它也会读取本机 `.webfactory/cloudflare-account.json` 的 `accountId`，以及同目录的 GitHub App 配置。运行环境已设置的变量优先。

开站入口沿用 Windows 为 API 请求配置的通用 HTTPS 代理。运行环境已显式配置 `HTTPS_PROXY` 或 `NO_PROXY` 时，以该配置为准。

```powershell
.\scripts\site-onboard.ps1 verify-cloudflare
.\scripts\site-onboard.ps1 verify-godaddy example.com
.\scripts\site-onboard.ps1 plan .webfactory/site.json
```

`verify-cloudflare` 只读取令牌状态、区域和 Worker 权限，以及账户的 `workers.dev` 子域。新账户可在 Cloudflare 的 **Workers & Pages** 页面设置该子域。
`verify-godaddy` 读取所选域名的登记状态和名称服务器。要切换生产域名，先生成并批准该站点的委派计划。

## GitHub App

在新站组织安装该 App，给它 `Administration`、`Contents`、`Environments` 和 `Workflows` 的写权限。将下载的私钥存放在本机受保护的目录里，配置文件只填写组织名、数字 ID 和私钥绝对路径。

```json
{
  "organization": "example-sites",
  "appId": 12345,
  "installationId": 67890,
  "privateKeyPath": "C:/Users/YourUser/AppData/Local/WebFactory/credentials/github-app.pem"
}
```

`node scripts/github-app.mjs` 可核验安装和授权。开站时，脚本用本机私钥签名，向 GitHub 换取短期安装令牌，并把仓库操作限制在已核验的组织内。多个站点检出可通过 `WEBFACTORY_GITHUB_APP_CONFIG` 共用同一份本机配置。 [GitHub App 安装认证](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)

## 开站计划

```sh
npm run site:onboard -- plan .webfactory/site.json
npm run site:onboard -- apply .webfactory/site.json --confirm <planId>
```

每次 `apply` 重新生成计划，仅执行与批准的 `planId` 对应的一步。成功后再运行 `plan` 查看下一步。需要确认的线上操作遵循仓库的 [AGENTS.md](../AGENTS.md)。

| 计划动作 | 流程 |
| --- | --- |
| `register-domain` | 返回 GoDaddy 可用性和首年及续费参考价。选择域名、确认价格和注册条款后，在 GoDaddy 完成购买，再重新生成计划。已在账户中登记的域名直接进入准备步骤。 |
| `create-zone` | 为仍使用 GoDaddy 名称服务器的域名，在指定 Cloudflare 账户创建待激活区域。若域名已委派到外部且目标账户没有对应区域，则先返回 `review-delegation`。 |
| `stage-dns` | 把旧区中的 A、AAAA、CNAME、MX、TXT 和所需新记录预置到 Cloudflare。脚本会显示冲突或需人工复核的类型。切换前另行核对注册商转发及其他控制台设置。 |
| `delegate` | 核对目标区记录和公开委派、检查旧 DS 后，保存旧记录及名称服务器的本地备份，再请求 GoDaddy 切换名称服务器。等待注册商处理及 Cloudflare 激活。 |
| `create-repository` | 在已核验的 GitHub App 组织中创建计划指定的公开仓库，使用组织默认分支。开站的默认分支应为 `main`。 |
| `configure-production` | 通过 GitHub API 配置仅允许 `main` 发布的 `production`，补齐账户 ID 和站点部署令牌。若已有不同的发布规则，则显示 `review-production` 供人工核对。 |
| `configure-worker` | 生成本站的 Wrangler Worker 名称和 `custom_domain` 路由。若目标主机名仍有业务或停放记录，计划会显示冲突，供确认后处理。 |
| `publish` | 推送到 `main`。CI 部署 Worker 并绑定域名，校验 `workers.dev` 和该域名的 `/version.json`。 |

GitHub 写入失败后，在同一检出重新生成计划并应用。脚本会重用 `.webfactory/production` 中为目标环境加密的待写入数据，写入成功后清理。如果进程在保存密文前中断，脚本会提示核对 Cloudflare 中同名的 `WebFactory deploy` 令牌。若异常退出留下 `.lock` 目录，确认没有开站进程运行后再清理空目录并重试。

## 公司邮箱

新站统一使用公司现有的 `@zebrabros.com` 邮箱。网站联系信息和表单收件人使用公司指定的现有邮箱地址。新站域名只需配置网站所用的 DNS 记录，Zoho 邮箱和邮件 DNS 记录统一由公司域名提供。

`gelblasterparts.com` 使用已有域名完成了 Cloudflare 账户迁移、GitHub 仓库转移和 HTTPS 上线。新站用同一组织和 Cloudflare 账户时，可跳过这两项转移。试点验证了从 DNS 迁移到上线的流程，首次购买域名仍按开站计划处理。 [试点发布记录](https://github.com/zebrabros/gelblasterparts/actions/runs/47538994712)

[GoDaddy 域名 API](https://developer.godaddy.com/en/docs/references/rest/domains/v3) · [Cloudflare 全量 DNS 接入](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/) · [Cloudflare API 签发令牌](https://developers.cloudflare.com/fundamentals/api/how-to/create-via-api/) · [GitHub 环境密钥 API](https://docs.github.com/en/rest/actions/secrets#create-or-update-an-environment-secret)
