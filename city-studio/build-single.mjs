// 城镇生成器（City Studio）· 单文件构建脚本
// 读取 city-studio/src/ 下的源码，内联为根目录 index.html
// 不读取 / 不引用 /workspace/ 下的等高线工坊任何文件
import { readFile, writeFile, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SRC = join(__dirname, 'src');
const OUT = join(__dirname, 'index.html');

const SCRIPTS = ['history.js', 'terrain.js', 'city.js', 'layers.js', 'app.js'];

async function main() {
  const html = await readFile(join(SRC, 'index.html'), 'utf8');
  const css = await readFile(join(SRC, 'style.css'), 'utf8');

  const scripts = await Promise.all(
    SCRIPTS.map(async n => ({ name: n, body: await readFile(join(SRC, n), 'utf8') }))
  );

  let out = html
    .replace(/<link rel="stylesheet" href="style\.css\?v=\d+"\s*\/>/,
             `<style>\n${css}\n</style>`);

  for (const s of scripts) {
    const re = new RegExp(`<script src="${s.name.replace('.', '\\.')}\\?v=\\d+"><\\/script>`);
    out = out.replace(re, `<script>\n/* ==== ${s.name} ==== */\n${s.body}\n</script>`);
  }

  out = out.replace(/\?v=\d+/g, '');
  await writeFile(OUT, out);
  const sz = (await stat(OUT)).size;
  console.log(`✓ 写入 ${OUT}  尺寸 ${(sz / 1024).toFixed(1)} KB`);
}

main().catch(e => { console.error(e); process.exit(1); });
