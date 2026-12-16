import { useMemo } from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/core';
import javascript from 'highlight.js/lib/languages/javascript';
import typescript from 'highlight.js/lib/languages/typescript';
import python from 'highlight.js/lib/languages/python';
import xml from 'highlight.js/lib/languages/xml';
import css from 'highlight.js/lib/languages/css';
import json from 'highlight.js/lib/languages/json';
import bash from 'highlight.js/lib/languages/bash';
import java from 'highlight.js/lib/languages/java';
import kotlin from 'highlight.js/lib/languages/kotlin';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import php from 'highlight.js/lib/languages/php';
import sql from 'highlight.js/lib/languages/sql';
import go from 'highlight.js/lib/languages/go';
import dart from 'highlight.js/lib/languages/dart';
import { CopyButton } from './CopyButton.jsx';
import { ActionButton, actionIcon, fixLinks } from './actions.jsx';

Object.entries({ javascript, typescript, python, xml, css, json, bash, java, kotlin, cpp, csharp, php, sql, go, dart })
  .forEach(([name, lang]) => hljs.registerLanguage(name, lang));
const ALIAS = { js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', html: 'xml', vue: 'xml', sh: 'bash', shell: 'bash', c: 'cpp', 'c++': 'cpp', cs: 'csharp', kt: 'kotlin' };

// Code blocks with coloured code, a header and a copy button, like ChatGPT.
function Code({ className, children, ...rest }) {
  const lang = /language-([\w+#-]+)/.exec(className || '')?.[1]?.toLowerCase();
  const text = String(children).replace(/\n$/, '');
  const html = useMemo(() => {
    const l = ALIAS[lang] || lang;
    try { return l && hljs.getLanguage(l) ? hljs.highlight(text, { language: l, ignoreIllegals: true }).value : null; } catch { return null; }
  }, [text, lang]);
  if (!lang && !text.includes('\n')) return <code className="inline" {...rest}>{children}</code>;
  return (
    <div className="codeblock">
      <div className="codehead"><span>{lang || 'code'}</span><CopyButton text={text} label="Copy code" /></div>
      <pre>{html ? <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} /> : <code>{text}</code>}</pre>
    </div>
  );
}
const md = { code: Code, pre: ({ children }) => <>{children}</>, a: ({ node, ...p }) => (actionIcon(p.href) ? <ActionButton href={p.href}>{p.children}</ActionButton> : <a {...p} target="_blank" rel="noreferrer" />) };
const safeUrl = (url) => (/^(tel|sms):/i.test(url) ? url : defaultUrlTransform(url));

export default function Markdown({ text }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={md} urlTransform={safeUrl}>{fixLinks(text)}</ReactMarkdown>;
}
