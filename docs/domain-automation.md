# GoDaddy 与 Zoho Mail 接入

新站统一使用公司现有邮箱，开站范围见 [每站独立域名与发布](site-onboarding.md#公司邮箱)。本页记录域名迁移和已有或另行开通的邮件域所需的操作。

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

## 预览、应用和验收 DNS 记录

在 Zoho Mail 管理台的域名页面取得该域名的所有权验证记录和邮件配置。使用页面给出的数据中心、MX 优先级、SPF 内容及 DKIM selector 和公钥。已有 DMARC 策略时将其一并纳入核对。域名所有权验证和邮件投递可分两次配置，先发布验证记录，再配置已准备好接收邮件的域。

将所需记录保存到 Git 忽略的 `.webfactory/` 下。以下值演示格式，实际配置应使用管理台给出的完整记录。

```json
{
  "domain": "example.com",
  "provider": "godaddy",
  "records": [
    { "name": "@", "type": "TXT", "content": "zoho-verification=copy-from-admin-console" },
    { "name": "@", "type": "MX", "content": "mx1.example.net", "priority": 10 },
    { "name": "@", "type": "TXT", "content": "v=spf1 include:mail.example.net -all" },
    { "name": "mail._domainkey.example.com", "type": "TXT", "content": "v=DKIM1; p=copy-the-public-key" }
  ]
}
```

将 `provider` 设为 `godaddy` 或 `cloudflare`。记录名称使用 `@` 或区内的完整名称。支持 A、AAAA、CNAME、MX 和 TXT，默认 TTL 为 600 秒。Cloudflare 地址和别名以 DNS-only 方式创建。

| 提供商 | 本机会话配置 |
| --- | --- |
| GoDaddy | `GODADDY_PAT`，用于读取注册信息和 DNS 区域。应用时需有目标区域的写权限。 |
| Cloudflare | `CLOUDFLARE_DNS_TOKEN`，用于读取目标区域和 DNS。应用时需有目标区域的 `DNS Write` 权限。`CLOUDFLARE_ACCOUNT_ID` 可用于限定账户。 |

```sh
npm run domain:dns -- plan .webfactory/mail-dns.json
npm run domain:dns -- apply .webfactory/mail-dns.json --confirm <planId>
npm run domain:dns -- verify .webfactory/mail-dns.json
npm run domain:dns -- verify .webfactory/mail-dns.json --zoho
```

先查看计划中的 `target`、`present`、`add` 和 `conflicts`。取得对相应线上变更的授权后，使用该次 `planId` 执行 `apply`。脚本重新读取区域及名称服务器，并在配置、相关记录或委派状态与批准时不一致时停止。记录已存在时跳过，遇到已有 CNAME、子域委派或不同的邮件策略时报告冲突。出现中断时重新运行 `plan`，即可看到已写入的记录和剩余变更。

`verify` 从公网解析所需记录，并核对配置中每一组 MX 的目标和优先级。它可以独立运行。迁移时可在配置中填写 `nameservers` 数组，使用目标服务商分配的名称服务器。这样即使旧区域仍在返回相同记录，验收也会检查委派是否切换。加上 `--zoho` 时使用预检的 Zoho 只读凭证，同时验收该域名的所有权和配置中列出的 MX、SPF、DKIM 状态。DNS 记录生效后，在 Zoho 管理台完成相应验证和启用操作。

## 切换权威服务商

先导出完整 GoDaddy 区域文件，逐项核对 Cloudflare 目标区。`provider` 设为 `cloudflare` 时，可以在待激活的全量区域里预置记录。对照预检确认旧名称服务器仍在服务、Cloudflare 目标区记录齐全，检查 DNSSEC/DS 后再申请对名称服务器切换的授权。批准后在 GoDaddy 管理界面完成切换，等 Cloudflare 激活后用 `verify` 核对公开记录，随后按 [发布说明](../README.md#自定义域名) 绑定 Worker 并验收公网版本。

[GoDaddy Domains API](https://developer.godaddy.com/doc/endpoint/domains) · [Cloudflare DNS API](https://developers.cloudflare.com/api/resources/dns/) · [Zoho Mail 官方域管理规范](https://github.com/zoho/zohomail-oas/blob/main/v1/domains.json) · [Zoho Mail 官方 MCP 配置](https://github.com/zoho/zohomail-oas/blob/main/v1/config.json)
