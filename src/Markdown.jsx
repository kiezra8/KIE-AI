import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CopyButton } from './CopyButton.jsx';

// Code blocks with a header and copy button, like ChatGPT.
function Code({ className, children, ...rest }) {
  const lang = /language-(\w+)/.exec(className || '')?.[1];
  const text = String(children).replace(/\n$/, '');
  if (!lang && !text.includes('\n')) return <code className="inline" {...rest}>{children}</code>;
  return (
    <div className="codeblock">
      <div className="codehead"><span>{lang || 'code'}</span><CopyButton text={text} label="Copy code" /></div>
      <pre><code>{text}</code></pre>
    </div>
  );
}
const md = { code: Code, pre: ({ children }) => <>{children}</>, a: (p) => <a {...p} target="_blank" rel="noreferrer" /> };


export default function Markdown({ text }) {
  return <ReactMarkdown remarkPlugins={[remarkGfm]} components={md}>{text}</ReactMarkdown>;
}
