import { useState } from 'react';
import { Icon, I } from './icons.jsx';

export function CopyButton({ text, label = 'Copy' }) {
  const [done, setDone] = useState(false);
  return (
    <button className="icon-btn small" title={label} onClick={() => {
      navigator.clipboard?.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500);
    }}><Icon d={done ? I.check : I.copy} size={16} /></button>
  );
}
