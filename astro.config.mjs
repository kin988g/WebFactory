import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { writeSiteMetadata } from './scripts/site-metadata.mjs';

const readConfig = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'));

export default defineConfig({
  integrations: [{
    name: 'webfactory-site-metadata',
    hooks: {
      'astro:build:done': async ({ dir }) => {
        const [site, wrangler] = await Promise.all([readConfig('site.config.json'), readConfig('wrangler.json')]);
        await writeSiteMetadata(fileURLToPath(dir), site, wrangler, process.env.WEBFACTORY_CUSTOM_DOMAIN);
      },
    },
  }],
});
