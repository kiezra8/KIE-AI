/* On-phone agent: when KIE runs inside the KIE Android app, it controls the phone directly through
   the app's Accessibility service (window.KIEAndroid), with no PC and no ADB.
   Same behaviour as the PC agent (server/phone.py): read screen → ask the AI for one action → do it. */
(() => {
  const PROMPT = `You are the phone-control agent of KIE, a personal assistant. You operate the user's Android phone one step at a time to accomplish their goal.
Each turn you receive: the goal, your previous steps with their results, the foreground app, and a numbered list of on-screen elements with their center coordinates.

Reply with ONLY one JSON object and nothing else:
{"thought": "<one short sentence>", "action": {...}}

Actions:
{"type":"tap","element":N}                    or {"type":"tap","x":X,"y":Y}
{"type":"long_press","element":N}
{"type":"type","text":"...","element":N,"enter":false}   (element = the text field to focus first; optional)
{"type":"swipe","direction":"up|down|left|right"}        ("up" scrolls to reveal content further down)
{"type":"key","key":"back|home|recents|notifications|quick_settings|enter|delete|volume_up|volume_down|mute|play_pause|next|previous"}
{"type":"open_app","name":"WhatsApp"}          (the app's name as shown on the phone)
{"type":"open_url","url":"https://..."}        (also geo:0,0?q=place for maps)
{"type":"call","number":"+1555..."}
{"type":"sms","number":"+1555...","text":"..."}   (opens the compose screen; tap Send afterwards)
{"type":"alarm","hour":7,"minute":30,"label":"..."}
{"type":"wait","seconds":2}
{"type":"ask_user","question":"..."}           (only for info only the user knows)
{"type":"done","summary":"what you did, or the answer to the user's question"}
{"type":"fail","reason":"why it can't be done"}

Rules:
- Prefer shortcuts (open_app, open_url, alarm, sms, call) over navigating menus by hand.
- Add "risky": true to any action that sends, posts, pays, buys, deletes, calls, changes security settings or can't be undone.
- If the screen did not change after an action, try a different approach. Never repeat the same action more than twice in a row.
- Never guess passwords, PINs, codes or payment details: use ask_user.
- If the goal is a question about the screen (e.g. "what's my last message?"), read the elements and answer with done.
- If the foreground app is ai.kie.app (the KIE assistant itself), don't tap inside it: open the needed app or press home.
- Use done as soon as the goal is achieved. Keep the summary short and natural, since it may be read aloud.`;

  const RISKY = /\b(send|pay|payment|purchase|buy|order|checkout|place order|delete|remove|uninstall|transfer|confirm|post|publish|share|reset|erase|format|sign out|log ?out|subscribe|install|accept|allow|grant|block|report|submit|withdraw|deposit|donate|call)\b/i;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function describeElements(els) {
    if (!els.length) return '(no readable elements: the app may be a game, video or web view)';
    return els.map((e, i) => {
      const b = [`[${i}] ${e.cls}`];
      if (e.text) b.push(`"${e.text}"`);
      if (e.desc && e.desc !== e.text) b.push(`(desc: "${e.desc}")`);
      if (e.id) b.push(`id=${e.id}`);
      const f = [e.click && 'clickable', e.edit && 'editable', e.scroll && 'scrollable', e.focused && 'focused'].filter(Boolean);
      if ('checked' in e) f.push(e.checked ? 'checked' : 'unchecked');
      if (f.length) b.push(f.join(','));
      b.push(`@(${e.x},${e.y})`);
      return b.join(' ');
    }).join('\n');
  }

  function describeAction(a, els) {
    const el = a.element != null ? els[+a.element] : null;
    const target = el ? (el.text || el.desc || el.id || el.cls) : null;
    switch (a.type) {
      case 'tap': return target ? `Tap "${target}"` : `Tap at (${a.x},${a.y})`;
      case 'long_press': return `Long-press "${target || '?'}"`;
      case 'type': return target ? `Type "${a.text}" into "${target}"` : `Type "${a.text}"`;
      case 'swipe': return `Swipe ${a.direction}`;
      case 'key': return `Press ${a.key}`;
      case 'open_app': return `Open ${a.name}`;
      case 'open_url': return `Open ${a.url}`;
      case 'call': return `Call ${a.number}`;
      case 'sms': return `Write SMS to ${a.number}`;
      case 'alarm': return `Set alarm ${a.hour}:${String(a.minute || 0).padStart(2, '0')}`;
      case 'wait': return 'Wait';
      default: return a.type || '?';
    }
  }

  function riskReason(a, els) {
    if (a.type === 'call') return 'This will place a phone call.';
    if (a.risky) return 'The AI flagged this step as hard to undo.';
    if ((a.type === 'tap' || a.type === 'long_press') && a.element != null) {
      const e = els[+a.element];
      if (e && RISKY.test(`${e.text} ${e.desc} ${(e.id || '').replace(/_/g, ' ')}`)) return `This taps "${(e.text || e.desc || e.id).trim()}".`;
    }
    return null;
  }

  function parseJson(text) {
    text = text.replace(/^```(?:json)?|```$/gm, '').trim();
    try { return JSON.parse(text); } catch {}
    const m = text.match(/\{[\s\S]*\}/);
    if (m) { try { return JSON.parse(m[0]); } catch {} }
    return null;
  }

  const A = () => window.KIEAndroid;
  const call = (fn, ...args) => JSON.parse(A()[fn](...args));

  /* Events coming back from the Android app (overlay buttons). */
  const waiters = {};
  window.KIEAndroidEvents = Object.assign(window.KIEAndroidEvents || {}, {
    confirmResult(id, ok) { waiters[id]?.(ok ? 'yes' : 'no'); },
    stop() { current?.stop(); },
  });

  let current = null;

  /* Start a task. llm(messages) → Promise<string>. Returns a run with the same shape as the PC agent. */
  function start(goal, llm, maxSteps = 25) {
    const run = {
      goal, status: 'running', steps: [], pending: null, result: null, stopRequested: false, _resolve: null,
      t0: Date.now(),
      public() { return { goal, status: this.status, steps: this.steps.slice(-30), pending: this.pending, result: this.result }; },
      log(text, kind = 'step') { this.steps.push({ t: (Date.now() - this.t0) / 1000, kind, text }); },
      reply(body) {
        if (!this._resolve) return;
        const r = this._resolve; this._resolve = null;
        r(this.status === 'confirm' ? (body.approve ? 'yes' : 'no') : (String(body.answer || '').trim() || '(no answer)'));
      },
      stop() { this.stopRequested = true; if (this._resolve) { const r = this._resolve; this._resolve = null; r(null); } },
      wait() { return new Promise((res) => { this._resolve = res; }); },
    };
    current = run;
    loop(run, llm, maxSteps).catch((e) => { run.status = 'failed'; run.result = e.message || String(e); run.log(run.result, 'error'); })
      .finally(() => {
        try { A().status(''); A().taskEnded(); } catch {}
        if (run.status !== 'question') try { A().bringToFront(); } catch {}
        if (current === run) current = null;
      });
    return run;
  }

  async function loop(run, llm, maxSteps) {
    if (!A().accessibilityEnabled()) {
      throw new Error('Phone control is off. Open KIE Settings → Phone and turn on the KIE accessibility service.');
    }
    A().taskStarted(run.goal);
    A().sendToBack();                         // step aside so the task starts in the app you were using
    await sleep(900);
    const history = []; let lastSig = null, repeats = 0;
    for (let step = 1; step <= maxSteps; step++) {
      if (run.stopRequested) { run.status = 'stopped'; run.result = 'Stopped.'; return; }
      A().status(`KIE: ${run.goal.slice(0, 40)} · step ${step}`);
      const scr = call('screen');
      if (scr.error) throw new Error(scr.error);
      const els = scr.elements || [];
      const user = `GOAL: ${run.goal}\n\nPREVIOUS STEPS:\n${history.slice(-15).join('\n') || '(none yet)'}\n\n` +
        `FOREGROUND APP: ${scr.app}\n\nSCREEN ELEMENTS:\n${describeElements(els)}\n\nStep ${step} of ${maxSteps}. Reply with one JSON object.`;
      const decision = parseJson(await llm([{ role: 'system', content: PROMPT }, { role: 'user', content: user }]));
      if (run.stopRequested) { run.status = 'stopped'; run.result = 'Stopped.'; return; }
      if (!decision || typeof decision.action !== 'object') {
        history.push(`${step}. (your reply was not valid JSON: reply with ONE JSON object)`);
        run.log("AI reply wasn't valid JSON, retrying…", 'warn'); continue;
      }
      const a = decision.action, thought = String(decision.thought || '').slice(0, 200);

      if (a.type === 'done') { run.status = 'done'; run.result = String(a.summary || 'Done.'); run.log(run.result, 'done'); return; }
      if (a.type === 'fail') { run.status = 'failed'; run.result = String(a.reason || "Couldn't complete the task."); run.log(run.result, 'error'); return; }
      if (a.type === 'ask_user') {
        run.status = 'question'; run.pending = { question: String(a.question || '?') };
        run.log('Question: ' + run.pending.question, 'ask');
        A().status(''); A().bringToFront();
        const ans = await run.wait();
        run.pending = null;
        if (ans == null) { run.status = 'stopped'; run.result = 'Stopped.'; return; }
        run.status = 'running';
        history.push(`${step}. asked user: ${a.question} → user answered: ${ans}`);
        A().sendToBack(); await sleep(900);
        continue;
      }

      const label = describeAction(a, els);
      const sig = JSON.stringify(a);
      repeats = sig === lastSig ? repeats + 1 : 0; lastSig = sig;
      if (repeats >= 2) { history.push(`${step}. ${label} → BLOCKED: you already did this twice; try something else`); run.log(`Skipped repeated action: ${label}`, 'warn'); continue; }

      const mode = localStorage.getItem('kie_phoneConfirm') || 'risky';
      const reason = riskReason(a, els);
      if (mode === 'always' || (mode === 'risky' && reason)) {
        run.status = 'confirm'; run.pending = { action: label, reason: reason || 'You asked to approve every step.', thought };
        run.log(`Waiting for approval: ${label}`, 'ask');
        const id = 'c' + Date.now();
        const answer = await new Promise((res) => {
          waiters[id] = res;                       // overlay on top of the current app…
          run._resolve = res;                      // …or the buttons in the KIE chat
          A().confirm(id, label, run.pending.reason);
        });
        delete waiters[id]; run._resolve = null; run.pending = null;
        try { A().dismissConfirm(); } catch {}
        if (answer == null || run.stopRequested) { run.status = 'stopped'; run.result = 'Stopped.'; return; }
        run.status = 'running';
        if (answer !== 'yes') {
          history.push(`${step}. ${label} → user REJECTED this action. Do not retry it; find another way or finish with done/fail.`);
          run.log(`Rejected: ${label}`, 'warn'); continue;
        }
      }

      run.log(thought ? `${label}  ·  ${thought}` : label);
      const res = call('act', JSON.stringify({ ...a, ...(a.element != null && els[+a.element] ? { x: els[+a.element].x, y: els[+a.element].y } : {}) }));
      const result = res.ok ? res.result : 'ERROR: ' + res.error;
      if (!res.ok) run.log(result, 'warn');
      history.push(`${step}. ${label} → ${result}`);
      await sleep(a.type === 'open_app' || a.type === 'open_url' ? 2000 : 1100);
    }
    run.status = 'failed'; run.result = `Gave up after ${maxSteps} steps.`;
  }

  window.KIEPhoneAgent = { available: () => !!window.KIEAndroid, start };
})();
