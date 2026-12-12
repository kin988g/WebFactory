# Working on WebFactory

The Astro site, Wrangler configuration, and GitHub Actions workflow are shared by Codex and Cursor.

- Use the existing checkout. Read the README for local setup, release verification, and rollback.
- Use the Node.js version in `.node-version`. Run `npm ci`, `npm test`, and `npm run build` before changing the release workflow or site.
- Keep Wrangler as the source of truth for Worker settings. Keep publication and credential handling in the protected GitHub Actions job.
- Store secret values in the GitHub production environment. Never include a token in a commit, example, or log.
- Obtain explicit authorization for production DNS changes, paid resources, resource deletion, and destructive migrations.
- For repeat site launches, start with the [repeat launch checklist](docs/site-onboarding.md#下一次开站). Reuse the configured accounts and credentials, and keep status updates to decisions, blockers, and verified results. After the custom domain is verified, run `scripts/submit-search-engines.ps1` on the factory machine. Google, Bing, and Cloudflare DNS credentials stay in the local credential directory and do not go into GitHub production.
