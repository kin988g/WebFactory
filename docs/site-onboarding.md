# 每站独立域名与发布

## 下一次开站

1. 一次收齐站名、域名、是否已注册。需要指定联系邮箱时一并收齐，使用公司现有的 `@zebrabros.com` 地址。沿用 `zebrabros` GitHub 组织、公开仓库和 `Zebrabros WebFactory` Cloudflare 账户。每个站点独立填写 `.webfactory/site.json`。
2. 在站点检出里使用 `.\scripts\site-onboard.ps1 plan .webfactory/site.json`。复用已配置的 GitHub App、本机凭据和 `workers.dev` 子域。按计划执行，之后重新生成计划。遇到 `wait-for-delegation` 时给 DNS 留出传播时间，间隔查询。遇到明确的认证或权限错误时，再核对对应凭据和权限。
3. 需要用户购买域名、登录，或授权生产 DNS 变更、删除和迁移时，一次说明当前已知的对象、改动和影响。只有 API 缺少所需操作或确实需要登录时，才打开后台。试点中 DNS 写入令牌可以管理记录，创建 Cloudflare 区域另需 `Zone Write` 权限。出现 `review-hostname` 时，只处理已确认冲突的记录。
4. 计划到达 `publish` 后，通过 `main` 触发 GitHub Actions。以一次成功的发布记录和公网 `/version.json` 对应的提交为上线依据。日常状态只汇报需要决定的事项、实际阻塞和最终验证结果。失败时只读相关步骤的报错和必要上下文。
5. 自定义域名验收通过后，同一发布任务会把站点登记到 Google Search Console 和 Bing Webmaster，并提交 `https://<域名>/sitemap.xml`。登记使用域名属性 `sc-domain:`。它只添加一条 Google 验证 TXT，以及一条指向 `verify.bing.com`、不走代理的 Bing 验证 CNAME；不删除、不改写其他 DNS 记录。生产环境要先放好下面的 Secret。Google 刷新令牌需要 `webmasters` 和 `siteverification` 两个范围，并在对应 Google Cloud 项目里启用 Search Console API 与 Site Verification API。Bing 使用 Webmaster API key。Cloudflare 令牌只需要目标区域的 DNS 读取和写入。缺少其中任何一项时，这次发布记为失败，不能当成已经提交。

开站脚本命令适用于包含开站自动化的检出。

## 试点记录

`gelblasterparts.com` 使用已有域名完成了 Cloudflare 账户迁移、GitHub 仓库转移和 HTTPS 上线。新站用同一组织和 Cloudflare 账户时，可跳过这两项转移。试点验证了从 DNS 迁移到上线的流程，首次购买域名仍按开站计划处理。 [试点发布记录](https://github.com/zebrabros/gelblasterparts/actions/runs/47538994712)
