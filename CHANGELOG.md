# 版本记录

## 0.1.0

- 加入 Astro 静态站点、Wrangler 配置和 GitHub Actions 发布工作流。
- 加入首页及部署版本验收，并覆盖旧版本、错误响应和错误内容类型。
- 记录首次部署、回滚与第二站点接入流程。
- 将 Cloudflare 账户 ID 和 Token 一同限定在发布步骤，从 GitHub 环境 Secret 读取。
- 自动发现账户的 Workers 子域并记录每次验收通过的 Cloudflare 版本 ID。
- 支持从 GitHub Actions 手动回滚到指定版本，并在回滚后验收公网版本。
- 支持在发布和回滚后验收自定义域名，并记录 DNS 迁移与域名绑定步骤。
- 接入 GoDaddy 公共 MCP，记录 Zoho Mail 官方 MCP 的本机配置，并加入域名迁移只读预检。
