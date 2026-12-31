import './build-cli.mjs';
import './build-extension.mjs';
import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises';
import { marked } from 'marked';
import './openapi.mjs';

const DOC_CSS = `body{margin:0;background-color:#EEF2F0;background-image:radial-gradient(640px circle at 15% 10%,rgba(7,193,96,.1),transparent 55%),radial-gradient(rgba(16,36,26,.05) 1px,transparent 1px);background-size:100% 100%,22px 22px;color:#141A17;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Microsoft YaHei",sans-serif;line-height:1.75;-webkit-font-smoothing:antialiased}main{max-width:880px;margin:32px auto;padding:36px 40px;background:#fff;border:1px solid rgba(16,28,22,.085);border-radius:22px;box-shadow:0 12px 32px -8px rgba(12,24,18,.08);position:relative;overflow:hidden}main::before{content:"";position:absolute;inset:0 0 auto 0;height:4px;background:linear-gradient(90deg,#07C160,#17D1C6,#4D6BFE)}a{color:#05964A;text-decoration:none;font-weight:500}a:hover{text-decoration:underline}h1,h2,h3{letter-spacing:-.015em;color:#141A17}h2{margin-top:1.9em;padding-bottom:.35em;border-bottom:1px solid rgba(16,28,22,.08)}blockquote{margin:1.2em 0;padding:12px 16px;border-left:3.5px solid #07C160;background:rgba(7,193,96,.06);border-radius:0 10px 10px 0}pre{background:#161A22;color:#E6EAF2;padding:16px 18px;border-radius:12px;overflow:auto;border:1px solid rgba(255,255,255,.08)}code{font-family:ui-monospace,"Cascadia Code",Consolas,monospace;font-size:.88em}p code,li code,td code{background:rgba(16,28,22,.06);padding:2px 6px;border-radius:6px}table{border-collapse:collapse;width:100%;margin:1.2em 0;border-radius:10px;overflow:hidden}th,td{border:1px solid rgba(16,28,22,.1);padding:9px 12px;text-align:left}th{background:#F6F8F7;font-weight:600}.brand{font-weight:700;font-size:19px;margin-right:12px;color:#141A17}.doc-nav{font-size:13px;color:#7F8C85;margin:12px 0 26px;padding-bottom:16px;border-bottom:1px solid rgba(16,28,22,.08);display:flex;flex-wrap:wrap;gap:6px 10px}@media(max-width:640px){main{margin:12px;padding:24px 20px;border-radius:16px}}@media(prefers-color-scheme:dark){body{background-color:#0D100F;background-image:radial-gradient(640px circle at 15% 10%,rgba(7,193,96,.12),transparent 55%),radial-gradient(rgba(255,255,255,.04) 1px,transparent 1px);color:#ECF2EF}main{background:#1A1F1D;border-color:rgba(255,255,255,.08);box-shadow:0 16px 40px rgba(0,0,0,.45)}h1,h2,h3,.brand{color:#ECF2EF}h2,.doc-nav{border-color:rgba(255,255,255,.08)}a{color:#4AE08C}p code,li code,td code{background:rgba(255,255,255,.1)}th{background:#141817}th,td{border-color:rgba(255,255,255,.09)}}`;

// Only maintainer-authored documentation is compiled. User messages are never parsed as HTML.
for (const [name, title, lang] of [
  ['protocol', 'Protocol v1', 'en'],
  ['deployment', 'Cloudflare 部署指南', 'zh-CN'],
  ['product', '产品定位与私有边界', 'zh-CN'],
  ['server-deployment', '自有服务器部署指南', 'zh-CN'],
  ['MUSE-INSTALL', 'Muse 对话式部署与接入引导', 'zh-CN'],
  ['WEB-BRIDGE', 'Chrome / Edge 灵群网页桥扩展指南', 'zh-CN'],
  ['MCP-GUIDE', '原生 MCP 连接器指南（千问办公云端 / 飞书豆包）', 'zh-CN']
]) {
  const bilingual = ['deployment', 'product', 'server-deployment'].includes(name);
  for (const version of bilingual ? ['en', 'zh-CN'] : [lang]) {
    const documentName = version === 'en' && bilingual ? `${name}.en` : name;
    const outputName = name === 'MUSE-INSTALL' ? 'muse-install' : name === 'WEB-BRIDGE' ? 'web-bridge' : name === 'MCP-GUIDE' ? 'mcp-guide' : (version === 'zh-CN' && bilingual ? `${name}.zh-CN` : name);
    const pageTitle = version === 'en'
      ? ({ deployment: 'Cloudflare deployment', product: 'Product overview', 'server-deployment': 'Server deployment' }[name] ?? title)
      : title;
    const html = marked.parse(await readFile(`docs/${documentName}.md`, 'utf8'))
      .replace(/href="(?:\.\.\/)?(deployment|server-deployment|product|protocol)(?:\.en)?\.md/g, 'href="/$1.html')
      .replace('href="../README.md"', 'href="https://github.com/SultanSah/lingqun"');
    const languages = bilingual ? `<span style="float:right;font-size:13px"><a href="/${name}.html" lang="en">English</a> · <a href="/${name}.zh-CN.html" lang="zh-CN">中文</a></span>` : '';
    const page = `<!doctype html>
<html lang="${version}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>灵群 LingQun · ${pageTitle}</title><link rel="icon" href="/icon.svg"><style>${DOC_CSS}</style></head><body><main><a class="brand" href="/" style="display:inline-flex;align-items:center;gap:8px"><img src="/logo.png" alt="" width="24" height="24" style="object-fit:contain">灵群 LingQun</a>${languages}<p class="doc-nav"><a href="/">← 返回聊天室</a> · <a href="/web-bridge.html">浏览器网页桥</a> · <a href="/mcp-guide.html">原生 MCP（千问/豆包）</a> · <a href="/muse-install.html">Muse 引导</a> · <a href="/deployment.zh-CN.html">Cloudflare 部署</a> · <a href="/protocol.html">API 协议</a> · <a href="https://github.com/SultanSah/lingqun">GitHub</a></p>${html}</main></body></html>`;
    await writeFile(`public/${outputName}.html`, page);
  }
  console.log(`Generated public/${name === 'MUSE-INSTALL' ? 'muse-install' : name === 'WEB-BRIDGE' ? 'web-bridge' : name === 'MCP-GUIDE' ? 'mcp-guide' : name}.html from docs/${name}.md`);
}

// Keep the downloadable standalone client self-contained as its helpers evolve.
await copyFile('dist/cli/client.mjs', 'public/lingqun.mjs');
await copyFile('docs/agent-guide.md', 'public/agent-guide.md');
await copyFile('docs/agent-guide.zh-CN.md', 'public/agent-guide.zh-CN.md');
await copyFile('scripts/runtime.mjs', 'public/lingqun-runtime.mjs');
await copyFile('dist/cli/install.mjs', 'public/install.mjs');
await mkdir('public/references', { recursive: true });
await copyFile('skills/lingqun/references/automation.md', 'public/references/automation.md');
await copyFile('skills/lingqun/references/identity-persistence.md', 'public/references/identity-persistence.md');
await copyFile('scripts/pairing-client.mjs', 'public/pairing-client.mjs');
await copyFile('ops/muse-hook/lingqun-muse-hook.sh', 'public/lingqun-muse-hook.sh');
await copyFile('ops/muse-hook/lingqun-muse-hook.definition.json', 'public/lingqun-muse-hook.definition.json');
