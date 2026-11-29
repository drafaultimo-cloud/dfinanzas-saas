// Lógica pura del asistente de configuración: qué le falta al usuario y a dónde llevarlo.
// Sin dependencias de React ni de Supabase, para poder probarla con node.

/** Lugares de la app a los que el asistente puede llevar al usuario. */
export type AssistTarget =
  | 'import' | 'card' | 'wallet' | 'loan' | 'add' | 'history'
  | 'budgets' | 'dues' | 'recurring' | 'goals' | 'rules' | 'income' | 'sharing';

export const ASSIST_TARGETS: readonly AssistTarget[] = [
  'import', 'card', 'wallet', 'loan', 'add', 'history',
  'budgets', 'dues', 'recurring', 'goals', 'rules', 'income', 'sharing',
];

export const TARGET_LABEL: Record<AssistTarget, string> = {
  import: 'Importar un resumen',
  card: 'Agregar una tarjeta',
  wallet: 'Agregar una billetera o cuenta',
  loan: 'Agregar un préstamo',
  add: 'Cargar un movimiento',
  history: 'Ver el historial',
  budgets: 'Ir a Presupuestos',
  dues: 'Ir a Vencimientos',
  recurring: 'Ir a Recurrentes',
  goals: 'Ir a Metas',
  rules: 'Ir a Reglas',
  income: 'Cargar mi ingreso esperado',
  sharing: 'Ir a Compartir',
};

export interface SetupInput {
  transactions: number;
  cards: number;
  wallets: number;   // billeteras + efectivo
  loans: number;     // préstamos e hipotecarios
  budgets: number;
  recurring: number;
  goals: number;
  rules: number;
  expectedIncome: boolean;
}

export interface SetupStep {
  id: string;
  title: string;
  hint: string;
  done: boolean;
  /** true = no es obligatorio para usar la app */
  optional: boolean;
  target: AssistTarget;
  cta: string;
}

export function computeSetup(i: SetupInput): SetupStep[] {
  const steps: SetupStep[] = [
    {
      id: 'accounts', title: 'Cargá tus tarjetas o cuentas',
      hint: 'Tarjetas de crédito y billeteras (Mercado Pago, banco, efectivo): sirven para saber cuánto debés y cuánto tenés.',
      done: i.cards + i.wallets > 0, optional: false, target: i.cards === 0 ? 'card' : 'wallet', cta: 'Agregar tarjeta',
    },
    {
      id: 'movements', title: 'Traé tus movimientos',
      hint: 'Importá el resumen de tu tarjeta (PDF o foto) o cargá un gasto a mano.',
      done: i.transactions > 0, optional: false, target: 'import', cta: 'Importar resumen',
    },
    {
      id: 'income', title: 'Contanos tu ingreso del mes',
      hint: 'Con tu ingreso esperado calculamos cuánto podés gastar por día y cuándo te cae el sueldo.',
      done: i.expectedIncome, optional: false, target: 'income', cta: 'Cargar ingreso',
    },
    {
      id: 'dues', title: 'Marcá cuándo vencen tus pagos',
      hint: 'Poné el día de vencimiento de tarjetas, préstamos y pagos fijos para que te avisemos a tiempo.',
      done: i.recurring + i.loans > 0, optional: true, target: 'recurring', cta: 'Cargar pagos fijos',
    },
    {
      id: 'budgets', title: 'Armá un presupuesto',
      hint: 'Un tope por rubro (comida, transporte…) y la app te avisa antes de pasarte.',
      done: i.budgets > 0, optional: true, target: 'budgets', cta: 'Crear presupuesto',
    },
    {
      id: 'goals', title: 'Creá una meta de ahorro',
      hint: 'Un objetivo con monto y fecha, y te decimos cuánto separar por mes.',
      done: i.goals > 0, optional: true, target: 'goals', cta: 'Crear meta',
    },
    {
      id: 'rules', title: 'Enseñale a la app tus rubros',
      hint: 'Con una regla, «Coto» siempre va a Supermercado. Ahorra clasificar a mano.',
      done: i.rules > 0, optional: true, target: 'rules', cta: 'Crear regla',
    },
  ];
  return steps;
}

export function setupProgress(steps: SetupStep[]): { done: number; total: number; pct: number; next: SetupStep | null } {
  const required = steps.filter(s => !s.optional);
  const doneReq = required.filter(s => s.done).length;
  const next = steps.find(s => !s.done && !s.optional) || steps.find(s => !s.done) || null;
  return { done: doneReq, total: required.length, pct: required.length ? Math.round((doneReq / required.length) * 100) : 100, next };
}

/** Resumen en texto de lo que falta, para dárselo a la IA como contexto (sin montos ni datos personales). */
export function setupSummary(steps: SetupStep[]): string {
  return steps.map(s => `- [${s.done ? 'hecho' : 'falta'}${s.optional ? ', opcional' : ''}] ${s.title} (destino: ${s.target})`).join('\n');
}

export interface ParsedReply { text: string; target: AssistTarget | null }

/** Separa el texto de la IA de la marca [[ir:destino]]. Ignora destinos que no existen. */
export function parseAssistantReply(raw: string): ParsedReply {
  const m = /\[\[\s*ir\s*:\s*([a-z_]+)\s*\]\]/i.exec(raw || '');
  const cand = m ? (m[1].toLowerCase() as AssistTarget) : null;
  const target = cand && (ASSIST_TARGETS as readonly string[]).includes(cand) ? cand : null;
  const text = (raw || '').replace(/\[\[[^\]]*\]\]/g, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text, target };
}

export interface ChatMsg { role: 'user' | 'assistant'; content: string }

/** Deja el historial listo para la API: alterna roles, empieza por el usuario, acota largo y cantidad. */
export function sanitizeHistory(input: unknown, maxMsgs = 10, maxChars = 800): ChatMsg[] {
  const arr = Array.isArray(input) ? input : [];
  const clean: ChatMsg[] = [];
  for (const m of arr) {
    const role = m?.role === 'assistant' ? 'assistant' : m?.role === 'user' ? 'user' : null;
    const content = typeof m?.content === 'string' ? m.content.trim().slice(0, maxChars) : '';
    if (!role || !content) continue;
    if (clean.length && clean[clean.length - 1].role === role) clean[clean.length - 1].content = content;
    else clean.push({ role, content });
  }
  let out = clean.slice(-maxMsgs);
  while (out.length && out[0].role !== 'user') out = out.slice(1);
  // la API exige que el último sea del usuario
  while (out.length && out[out.length - 1].role !== 'user') out = out.slice(0, -1);
  return out;
}
