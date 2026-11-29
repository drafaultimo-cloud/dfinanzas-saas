'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SupabaseClient } from '@supabase/supabase-js';
import { MessageCircle, X, Send, Check, ChevronDown, ChevronUp, Sparkles } from 'lucide-react';
import { AssistTarget, ChatMsg, SetupInput, TARGET_LABEL, computeSetup, setupProgress, setupSummary } from '@/lib/setup';

interface Props {
  supabase: SupabaseClient;
  userId: string;
  counts: Pick<SetupInput, 'transactions' | 'cards' | 'wallets' | 'loans'>;
  screen: string;
  authFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onGo: (t: AssistTarget) => void;
}

interface Bubble extends ChatMsg { target?: AssistTarget | null; error?: boolean }

const OPEN_KEY = 'drm-assistant-greeted';
const INCOME_KEY = 'drm-expected-income';
const SUGGESTIONS = ['¿Qué me falta configurar?', '¿Cómo importo el resumen de mi tarjeta?', '¿Para qué sirven las reglas?'];

async function countRows(supabase: SupabaseClient, table: string, userId: string): Promise<number> {
  try {
    const { count, error } = await supabase.from(table).select('id', { count: 'exact', head: true }).eq('user_id', userId);
    return error ? 0 : count || 0;
  } catch { return 0; }
}

function hasExpectedIncome(): boolean {
  try {
    const v = JSON.parse(localStorage.getItem(INCOME_KEY) || 'null');
    return !!v && Number(v.amount) > 0;
  } catch { return false; }
}

export default function AssistantWidget({ supabase, userId, counts, screen, authFetch, onGo }: Props) {
  const [open, setOpen] = useState(false);
  const [showList, setShowList] = useState(true);
  const [extra, setExtra] = useState({ budgets: 0, recurring: 0, goals: 0, rules: 0, expectedIncome: false });
  const [msgs, setMsgs] = useState<Bubble[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [pulse, setPulse] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);

  // Cada vez que se abre, se vuelve a mirar qué cargó el usuario.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    (async () => {
      const [budgets, recurring, goals, rules] = await Promise.all(
        ['budgets', 'recurring_items', 'savings_goals', 'category_rules'].map(t => countRows(supabase, t, userId))
      );
      if (alive) setExtra({ budgets, recurring, goals, rules, expectedIncome: hasExpectedIncome() });
    })();
    return () => { alive = false; };
  }, [open, supabase, userId, counts.transactions, counts.cards, counts.wallets, counts.loans]);

  // Llama la atención una sola vez en la vida de la cuenta, si todavía falta configurar.
  useEffect(() => {
    try { if (localStorage.getItem(OPEN_KEY) !== '1') setPulse(true); } catch {}
  }, []);

  const steps = useMemo(() => computeSetup({ ...counts, ...extra }), [counts, extra]);
  const prog = useMemo(() => setupProgress(steps), [steps]);

  useEffect(() => { endRef.current?.scrollIntoView({ block: 'end' }); }, [msgs, busy, open]);

  function toggle() {
    setOpen(o => !o);
    if (pulse) { setPulse(false); try { localStorage.setItem(OPEN_KEY, '1'); } catch {} }
  }

  function go(t: AssistTarget) {
    setOpen(false);
    onGo(t);
  }

  async function send(text: string) {
    const q = text.trim();
    if (!q || busy) return;
    const next: Bubble[] = [...msgs, { role: 'user', content: q }];
    setMsgs(next);
    setInput('');
    setBusy(true);
    try {
      const res = await authFetch('/api/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: next.filter(m => !m.error).map(m => ({ role: m.role, content: m.content })),
          setup: setupSummary(steps),
          screen,
        }),
      });
      const raw = await res.text();
      let data: any = {};
      try { data = JSON.parse(raw); } catch {}
      if (!res.ok) throw new Error(data.error || `Error ${res.status}. Probá de nuevo en un rato.`);
      setMsgs(m => [...m, { role: 'assistant', content: String(data.reply || ''), target: data.target || null }]);
    } catch (e: any) {
      setMsgs(m => [...m, { role: 'assistant', content: e?.message || 'No pude responder ahora. Probá de nuevo.', error: true }]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {!open && (
        <button
          onClick={toggle}
          aria-label="Abrir asistente"
          data-testid="assistant-fab"
          className="fixed bottom-4 right-4 z-40 flex items-center gap-2 bg-[#0B192C] text-[#00D7FF] font-bold text-xs pl-3 pr-4 py-3 rounded-full shadow-lg border border-slate-700 hover:bg-[#132238] cursor-pointer"
        >
          <span className="relative">
            <MessageCircle className="w-5 h-5" />
            {pulse && <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-rose-500 animate-pulse" />}
          </span>
          Asistente
          {prog.done < prog.total && <span className="bg-white/10 rounded-full px-1.5 py-0.5 text-[10px] text-white">{prog.done}/{prog.total}</span>}
        </button>
      )}

      {open && (
        <div
          role="dialog"
          aria-label="Asistente DRM-IA"
          data-testid="assistant-panel"
          className="fixed z-50 bottom-0 right-0 sm:bottom-4 sm:right-4 w-full sm:w-[380px] h-[85vh] sm:h-[600px] max-h-[100dvh] bg-white sm:rounded-2xl rounded-t-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden"
        >
          <div className="bg-gradient-to-r from-[#0B192C] to-[#132238] text-white px-4 py-3 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-8 h-8 rounded-xl bg-[#00D7FF]/10 text-[#00D7FF] flex items-center justify-center shrink-0"><Sparkles className="w-4 h-4" /></div>
              <div className="min-w-0">
                <p className="text-sm font-bold leading-tight">Asistente DRM-IA</p>
                <p className="text-[11px] text-slate-300 leading-tight">Te guío y respondo tus dudas</p>
              </div>
            </div>
            <button onClick={toggle} aria-label="Cerrar" className="text-slate-300 hover:text-white cursor-pointer"><X className="w-5 h-5" /></button>
          </div>

          {/* Checklist */}
          <div className="border-b border-slate-100 bg-slate-50">
            <button onClick={() => setShowList(s => !s)} className="w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left cursor-pointer">
              <div className="flex-1 min-w-0">
                <p className="text-xs font-bold text-slate-800">
                  {prog.done >= prog.total ? '¡Configuración completa!' : `Tu configuración · ${prog.done} de ${prog.total}`}
                </p>
                <div className="mt-1.5 h-1.5 bg-slate-200 rounded-full overflow-hidden">
                  <div className="h-full bg-emerald-500 transition-all" style={{ width: `${prog.pct}%` }} />
                </div>
              </div>
              {showList ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
            </button>
            {showList && (
              <ul className="px-3 pb-3 space-y-1.5 max-h-48 overflow-y-auto" data-testid="assistant-checklist">
                {[...steps].sort((a, b) => Number(a.done) - Number(b.done)).map(s => (
                  <li key={s.id} className={`flex items-start gap-2 rounded-xl border p-2 text-xs ${s.done ? 'bg-white border-slate-100' : 'bg-white border-indigo-100'}`}>
                    <span className={`mt-0.5 w-4 h-4 rounded-full flex items-center justify-center shrink-0 ${s.done ? 'bg-emerald-500 text-white' : 'border-2 border-slate-300'}`}>
                      {s.done && <Check className="w-3 h-3" />}
                    </span>
                    <div className="flex-1 min-w-0">
                      <p className={`font-semibold ${s.done ? 'text-slate-400 line-through' : 'text-slate-800'}`}>
                        {s.title}{s.optional && !s.done && <span className="ml-1 text-[10px] font-normal text-slate-400">(opcional)</span>}
                      </p>
                      {!s.done && <p className="text-[11px] text-slate-500 mt-0.5">{s.hint}</p>}
                    </div>
                    {!s.done && (
                      <button onClick={() => go(s.target)} className="shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold px-2.5 py-1 rounded-lg cursor-pointer">
                        {s.cta}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Conversación */}
          <div className="flex-1 overflow-y-auto px-4 py-3 space-y-3 text-xs" data-testid="assistant-messages">
            {msgs.length === 0 && (
              <div className="space-y-2">
                <div className="bg-slate-100 text-slate-700 rounded-2xl rounded-tl-sm p-3 leading-relaxed">
                  ¡Hola! Soy tu guía en la app. {prog.next ? <>Te sugiero empezar por <strong>{prog.next.title.toLowerCase()}</strong>.</> : 'Ya tenés lo principal configurado.'} También podés preguntarme lo que quieras sobre cómo usarla.
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {SUGGESTIONS.map(s => (
                    <button key={s} onClick={() => send(s)} className="bg-white border border-indigo-200 text-indigo-700 hover:bg-indigo-50 rounded-full px-3 py-1.5 cursor-pointer">{s}</button>
                  ))}
                </div>
              </div>
            )}
            {msgs.map((m, i) => (
              <div key={i} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
                <div className={`max-w-[88%] rounded-2xl p-3 leading-relaxed whitespace-pre-wrap ${m.role === 'user' ? 'bg-indigo-600 text-white rounded-tr-sm' : m.error ? 'bg-rose-50 text-rose-800 border border-rose-200 rounded-tl-sm' : 'bg-slate-100 text-slate-800 rounded-tl-sm'}`}>
                  {m.content}
                  {m.target && (
                    <button onClick={() => go(m.target!)} className="mt-2 block bg-[#0B192C] text-[#00D7FF] font-bold px-3 py-1.5 rounded-lg cursor-pointer">
                      {TARGET_LABEL[m.target]} →
                    </button>
                  )}
                </div>
              </div>
            ))}
            {busy && <div className="flex justify-start"><div className="bg-slate-100 text-slate-500 rounded-2xl rounded-tl-sm p-3 animate-pulse">Pensando…</div></div>}
            <div ref={endRef} />
          </div>

          <form onSubmit={e => { e.preventDefault(); void send(input); }} className="border-t border-slate-100 p-3 flex gap-2 bg-white">
            <input
              value={input}
              onChange={e => setInput(e.target.value)}
              maxLength={500}
              placeholder="Preguntame lo que necesites…"
              aria-label="Tu consulta"
              className="flex-1 text-xs border border-slate-200 rounded-xl px-3 py-2.5 outline-none focus:border-indigo-400"
            />
            <button type="submit" disabled={busy || !input.trim()} aria-label="Enviar" className="bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 text-white rounded-xl px-3 cursor-pointer">
              <Send className="w-4 h-4" />
            </button>
          </form>
        </div>
      )}
    </>
  );
}
