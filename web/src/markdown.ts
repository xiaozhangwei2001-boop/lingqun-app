import { Marked } from 'marked';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import sql from 'highlight.js/lib/languages/sql';
import css from 'highlight.js/lib/languages/css';
import xml from 'highlight.js/lib/languages/xml';
import markdown from 'highlight.js/lib/languages/markdown';
import yaml from 'highlight.js/lib/languages/yaml';

hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('json', json);
hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('css', css);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

function escapeHtml(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const renderer = {
  html({ text }: { text: string }) {
    return escapeHtml(text);
  },
  code({ text, lang }: { text: string; lang?: string }) {
    const cleanLang = (lang || '').trim().split(/\s+/)[0].toLowerCase();
    let highlighted: string;
    if (cleanLang && hljs.getLanguage(cleanLang)) {
      highlighted = hljs.highlight(text, { language: cleanLang }).value;
    } else {
      highlighted = escapeHtml(text);
    }
    const label = escapeHtml(cleanLang || 'text');
    const encoded = encodeURIComponent(text);
    return `<div class="wx-code-wrap"><div class="wx-code-header"><span class="wx-code-lang"><span class="wx-code-dots"><i></i><i></i><i></i></span>${label}</span><button type="button" class="wx-code-copy" data-copy-code="${encoded}">复制</button></div><pre><code>${highlighted}</code></pre></div>`;
  },
  link({ href, title, text }: { href: string; title?: string | null; text: string }) {
    const safeHref = /^https?:\/\//i.test(href || '') ? escapeHtml(href) : '#';
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
    return `<a href="${safeHref}" target="_blank" rel="noopener noreferrer"${titleAttr}>${escapeHtml(text || '')}</a>`;
  },
  image({ href, text }: { href: string; text: string }) {
    if (!/^https?:\/\/|^\/api\/v1\/attachments\//i.test(href || '')) return escapeHtml(text || '');
    return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text || '')}" class="max-w-full rounded-lg my-1 cursor-zoom-in" loading="lazy" />`;
  }
};

const md = new Marked({ gfm: true, breaks: true, renderer });

export function renderMessageMarkdown(text: string, mentionNames: string[] = []): string {
  const html = md.parse(String(text || '')) as string;
  if (!mentionNames.length) return html;
  const sorted = [...new Set(mentionNames)].sort((a, b) => b.length - a.length);
  const segments = html.split(/(<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|<[^>]+>)/gi);
  return segments.map((seg, i) => {
    if (i % 2 === 1) return seg; // Keep code blocks & HTML tags untouched
    let out = seg;
    for (const name of sorted) {
      const escaped = escapeHtml(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`(^|[\\s(])(@${escaped})(?=$|[\\s.,!?，。！？:：;；)])`, 'g');
      out = out.replace(regex, '$1<span class="wx-mention-chip">$2</span>');
    }
    return out;
  }).join('');
}
