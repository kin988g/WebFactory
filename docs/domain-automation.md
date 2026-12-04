# GoDaddy 与 Zoho Mail 接入

## Codex 和 Cursor

- 仓库已配置 GoDaddy 公共 MCP，可查询域名可用性和名称建议。现有域名的 DNS 和名称服务器使用下文的账户 API 或管理界面。
- 用有域管理权限的账户登录 [Zoho MCP](https://mcp.zoho.com/)，创建个人服务并选择 **Zoho Mail**。如果工具列表提供邮件域详情，选择取得域详情的只读工具，核对实际授权。也可以按下文直接使用官方邮件域 API。
- 将 Zoho 生成的连接信息放入客户端的本机用户级配置。Codex 使用用户级 `~/.codex/config.toml` 的 `[mcp_servers.zoho_mail]`，Cursor 使用用户级 `~/.cursor/mcp.json` 的 `mcpServers.zohoMail`。使用 Zoho 界面提供的 URL 和认证方式。个人 MCP URL 可能包含凭证，放在本机配置中并限制文件访问权限。保存后确认客户端列出了刚授权的只读工具。

## 迁移前的只读预检

通过本机安全环境变量或云环境的 Secret 设置提供凭证。

| 设置 | 用途 |
| --- | --- |
| `GODADDY_API_KEY`、`GODADDY_API_SECRET` | 目标 GoDaddy 账户的 Production API 密钥。通过实际请求确认该账户具有域名和 DNS 读取资格。 |
| `ZOHO_MAIL_ORG_ID` | Zoho Mail 管理员所属组织 ID。 |
| `ZOHO_MAIL_ACCESS_TOKEN` | 通过该组织管理员授权获取、具有 `ZohoMail.organization.domains.READ` 范围的 OAuth access token。 |
| `ZOHO_MAIL_API_HOST` | Zoho Mail 数据中心对应的 API 主机名。默认 `mail.zoho.com`。 |

```sh
npm run domain:inventory -- example.com
```

如果使用云环境，需要允许访问 `api.godaddy.com`、对应的 Zoho Mail API 主机和所用的 DNS 解析服务。WebFactory 的网站发布凭证继续由 GitHub 的 `production` 环境管理。

命令读取 GoDaddy 的注册名称服务器和 DNS 记录、Zoho 的邮件域校验状态及 DKIM selector，以及解析器看到的 NS。输出写入 Git 忽略的 `.webfactory/domain-inventory/`。部分来源失败时会保留已获得的数据，并返回非零退出码。凭证留在环境变量中，备份只包含迁移相关信息。

正式切换前，核对 DNS 记录的来源确实是当前权威服务商，并检查注册商的 DNSSEC/DS、域名转发和其他控制台设置。GoDaddy 账户 API 返回的记录不一定涵盖这些设置。Zoho 的域状态与 DNS 记录一起用于迁移前后复核。

## 切换

根据预检结果先整理 Cloudflare 目标区和记录差异，再取得对实际名称服务器及网站记录变更的确认。账户 API 受限时，在 GoDaddy 管理界面导出 DNS 并完成批准后的切换。Cloudflare 激活后绑定 Worker 的自定义域名，按 [发布说明](../README.md#自定义域名) 验收公网版本。

[GoDaddy Domains API](https://developer.godaddy.com/doc/endpoint/domains) · [Zoho Mail 官方域管理规范](https://github.com/zoho/zohomail-oas/blob/main/v1/domains.json) · [Zoho Mail 官方 MCP 配置](https://github.com/zoho/zohomail-oas/blob/main/v1/config.json)
