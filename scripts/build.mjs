import { build } from 'esbuild';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Native distributions target a different package version. Compile the staged
// source so client diagnostics agree with its own manifest and server.
export async function buildThemeClient(root) {
  const file = resolve(root, 'package.json');
  const { name, version } = JSON.parse(await readFile(file, 'utf8'));
  await mkdir(resolve(root, 'lib'), { recursive: true });
  await build({
    entryPoints: [resolve(root, 'src/client/index.jsx')],
    outfile: resolve(root, 'lib/client.js'),
    bundle: true, platform: 'browser', format: 'cjs', target: 'es2022',
    minifySyntax: true, minifyWhitespace: true, keepNames: true,
    external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
    banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;` },
    footer: { js: 'return module.exports;}});' },
    plugins: [{ name: 'client-assets', setup(b) {
      b.onLoad({ filter: /package\.json$/ }, args => args.path === file
        ? { contents: JSON.stringify({ name, version }), loader: 'json' } : undefined);
      b.onLoad({ filter: /\.css$/ }, async args => ({ contents: `export default ${JSON.stringify(await readFile(args.path, 'utf8'))}`, loader: 'js' }));
    } }],
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await buildThemeClient(resolve(import.meta.dirname, '..'));
