// Builds querycoder.manifest.json: the list of configs and saved queries the UI can open.
// The local server generates it on every request; the copy committed at the repo root
// (examples only) is what the static GitHub Pages site uses.

import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadConfig } from '../core/config.js';

const CONFIG_EXT = /\.(csv|json)$/i;

/**
 * @param {{ root: string, configsDir?: string|null, writable?: boolean }} options
 */
export async function buildManifest({ root, configsDir = null, writable = false }) {
  const sources = [{ dir: path.join(root, 'examples'), urlBase: 'examples', source: 'example' }];
  if (configsDir && (await isDir(configsDir)) && path.resolve(configsDir) !== path.resolve(root, 'examples')) {
    sources.unshift({ dir: configsDir, urlBase: 'configs', source: 'local' });
  }

  const configs = [];
  const queries = [];
  for (const s of sources) {
    for (const file of await listFiles(s.dir, CONFIG_EXT)) {
      const url = `${s.urlBase}/${file}`;
      try {
        const { config, issues } = loadConfig(await readFile(path.join(s.dir, file), 'utf8'), { filename: file });
        configs.push({
          url,
          name: config.name,
          source: s.source,
          fields: config.fields.length,
          errors: issues.filter((i) => i.level === 'error').length,
        });
      } catch (err) {
        configs.push({ url, name: file, source: s.source, fields: 0, errors: 1, loadError: err.message });
      }
    }
    for (const file of await listFiles(path.join(s.dir, 'queries'), /\.json$/i)) {
      const url = `${s.urlBase}/queries/${file}`;
      try {
        const spec = JSON.parse(await readFile(path.join(s.dir, 'queries', file), 'utf8'));
        queries.push({
          url,
          name: typeof spec.name === 'string' ? spec.name : file.replace(/\.json$/i, ''),
          description: typeof spec.description === 'string' ? spec.description : '',
          config: typeof spec.config === 'string' ? path.posix.normalize(path.posix.join(path.posix.dirname(url), spec.config)) : null,
        });
      } catch (err) {
        queries.push({ url, name: file, description: '', config: null, loadError: err.message });
      }
    }
  }
  return { version: 1, writable, configs, queries };
}

async function isDir(p) {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function listFiles(dir, pattern) {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && pattern.test(e.name) && !e.name.startsWith('.'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}
