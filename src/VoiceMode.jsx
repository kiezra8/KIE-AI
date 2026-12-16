import { useEffect, useRef, useState } from 'react';
import { Icon, I } from './icons.jsx';
import { Mic, listenOnce, micError, Speaker } from './voice.js';
import { transcribe } from './api.js';
import { ActionButton, splitActions } from './actions.jsx';

// Things speech recognisers "hear" in silence or noise.
const NOISE = /^(thank you\.?|thanks for watching!?|you|bye\.?|\.+|,|okay\.?)$/i;

const LABEL = {
  starting: 'Starting…', listening: 'Listening', hearing: 'Listening', thinking: 'Thinking…',
  speaking: 'Tap to interrupt', paused: 'Paused: tap to continue', tap: 'Tap to start talking', error: '',
};

/**
 * Hands-free voice conversation. You talk, KIE answers out loud, then listens again.
 * onTurn(text, { onText, signal }) sends your words to the chat and resolves with { text, error }.
 */
export default function VoiceMode({ profile, onTurn, onClose }) {
  const [state, setState] = useState('starting');
  const [level, setLevel] = useState(0);
  const [you, setYou] = useState('');
  const [kie, setKie] = useState('');
  const [error, setError] = useState('');
  const r = useRef({}).current; // live handles: mic, speaker, abort controllers

  useEffect(() => {
    let closed = false;
    r.close = () => { closed = true; };
    (async () => {
      try { r.mic = await new Mic().open(); } catch (e) { setError(micError(e)); setState('error'); return; }
      // Started without a tap (KIE opened straight into voice): some browsers keep sound off until one.
      if (closed) { r.mic.close(); return; }
      if (r.mic.ctx.state !== 'running') await Promise.race([r.mic.ctx.resume().catch(() => {}), wait(800)]);
      if (r.mic.ctx.state !== 'running') { setState('tap'); await new Promise((res) => (r.resume = res)); }
      while (!closed) {
        if (r.paused) { await new Promise((res) => (r.resume = res)); continue; }
        // 1. listen
        setState('listening');
        r.listen = new AbortController();
        const blob = await listenOnce(r.mic, { onLevel: setLevel, onSpeech: () => setState('hearing'), signal: r.listen.signal });
        setLevel(0);
        if (!blob || closed) continue;
        // 2. understand
        setState('thinking');
        let text = '';
        try { text = (await transcribe(blob)).trim(); } catch (e) { setError(e.message); await wait(1500); setError(''); continue; }
        if (!text || NOISE.test(text)) continue;
        setYou(text); setKie('');
        // 3. answer and speak
        r.turn = new AbortController();
        const done = new Promise((res) => {
          r.speaker = new Speaker({ style: profile.voiceStyle, voice: profile.voice, onStart: () => setState('speaking'), onDone: res });
        });
        const res = await onTurn(text, {
          signal: r.turn.signal,
          onText: (t) => { setKie(t); r.speaker.feed(t); },
        });
        if (r.turn.signal.aborted) { r.speaker.stop(); continue; }
        if (res.error) { setKie(res.error); r.speaker.end("Sorry, I couldn't get an answer just now."); }
        else { setKie(res.text); r.speaker.end(res.text); }
        await done;
      }
    })();
    // Another app came to the front (a call, TikTok…): stop listening until you tap again.
    const hidden = () => document.hidden && r.pause?.();
    document.addEventListener('visibilitychange', hidden);
    return () => {
      document.removeEventListener('visibilitychange', hidden); r.close(); r.listen?.abort(); r.turn?.abort(); r.speaker?.stop(); r.mic?.close(); r.resume?.();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  r.pause = () => { if (!['paused', 'tap', 'starting', 'error'].includes(state)) togglePause(); };
  function tapOrb() {
    if (state === 'tap') { Speaker.unlock(); r.mic.ctx.resume(); r.resume?.(); r.resume = null; return; }
    if (state === 'speaking' || state === 'thinking') { // interrupt
      r.turn?.abort(); r.speaker?.stop();
    } else if (state === 'paused') {
      r.paused = false; r.resume?.(); r.resume = null;
    }
  }
  function togglePause() {
    if (state === 'paused') return tapOrb();
    r.paused = true; r.turn?.abort(); r.speaker?.stop(); r.listen?.abort(); setState('paused');
  }

  const { actions, rest } = splitActions(kie);
  const scale = state === 'listening' || state === 'hearing' ? 1 + level * 0.35 : 1;
  return (
    <div className="voice-mode">
      <div className="voice-top">
        <span className="voice-badge">🔒 Voice chat · saved on this device</span>
      </div>
      <div className="voice-center">
        <button className={`orb ${state}`} style={{ transform: `scale(${scale})` }} onClick={tapOrb} aria-label={LABEL[state] || 'Voice'}>
          <span className="orb-inner" />
        </button>
        <div className="voice-state">{error || LABEL[state]}</div>
        <div className="voice-captions">
          {you && <p className="cap-you">{you}</p>}
          {rest && <p className="cap-kie">{rest.length > 280 ? '…' + rest.slice(-280) : rest}</p>}
          {/* Pause while you're on the call or in the other app, so KIE doesn't listen in. */}
          {actions.length > 0 && <div className="voice-actions">{actions.map((a) => <ActionButton key={a.href + a.label} href={a.href} onUse={() => state !== 'paused' && togglePause()}>{a.label}</ActionButton>)}</div>}
        </div>
      </div>
      <div className="voice-controls">
        <button className={`round ${state === 'paused' ? 'on' : ''}`} onClick={togglePause} title={state === 'paused' ? 'Continue' : 'Pause'} disabled={['error', 'starting', 'tap'].includes(state)}>
          <Icon d={state === 'paused' ? I.mic : I.micOff} size={24} />
        </button>
        <button className="round end" onClick={onClose} title="End voice chat"><Icon d={I.close} size={24} /></button>
      </div>
    </div>
  );
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
