// Saldo de tarjeta de crédito y planes de cuotas sin interés (Plan Z). Lógica pura.

export type CardLike = {
  id: string;
  balance_ars?: number | string | null;
  credit_limit?: number | string | null;
  balance_date?: string | null;
  last_statement_close?: string | null;
  closing_day?: number | string | null;
};
export type PayTx = {
  type?: string;
  operation_type?: string;
  currency?: string | null;
  amount?: number | string;
  date?: string | null;
  credit_card_id?: string | null;
  transfer_account?: string | null;
  loan_id?: string | null;
};
export type CardPlan = {
  id: string;
  credit_card_id: string;
  label?: string | null;
  total_amount: number | string;
  payments: number | string;
  first_due: string; // YYYY-MM-DD
};

/** Saldo cargado (el del último resumen o el que escribiste a mano). */
export const statedBalanceArs = (c: CardLike): number => Number(c.balance_ars ?? c.credit_limit ?? 0);

/** Desde cuándo valen los pagos: la fecha del saldo, o el cierre del último resumen. Vacío = no se descuenta. */
export const baseDate = (c: CardLike, today: string = localIso(new Date())): string =>
  c.balance_date || c.last_statement_close || previousClose(c.closing_day, today);

const localIso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Último día de cierre ya pasado (hoy o antes) según el "día de cierre" de la tarjeta. Vacío si no se cargó. */
export function previousClose(closingDay: number | string | null | undefined, today: string): string {
  const d = Number(closingDay);
  if (!d || d < 1 || d > 31) return '';
  const [y, m, td] = today.split('-').map(Number);
  let yy = y, mm = m;                                   // mes 1-12
  const clamp = (yr: number, mo: number) => Math.min(d, new Date(Date.UTC(yr, mo, 0)).getUTCDate());
  if (clamp(yy, mm) > td) { mm -= 1; if (mm === 0) { mm = 12; yy -= 1; } }
  return `${yy}-${String(mm).padStart(2, '0')}-${String(clamp(yy, mm)).padStart(2, '0')}`;
}

/**
 * Pagos hechos DESDE OTRA cuenta (billetera, caja de ahorro…) hacia esta tarjeta, posteriores a la fecha base.
 * Solo cuenta el lado de la cuenta que paga: el movimiento "espejo" dentro de la tarjeta no se suma dos veces.
 */
export function paymentsToCard(card: CardLike, txs: PayTx[], today?: string): PayTx[] {
  const base = baseDate(card, today);
  if (!base) return [];
  const key = `card:${card.id}`;
  return txs.filter(t =>
    t.transfer_account === key &&
    !t.credit_card_id &&                       // salió de una cuenta que no es esta tarjeta
    t.type === 'expense' &&
    (t.operation_type === 'payment' || t.operation_type === 'transfer') &&
    (t.currency || 'ARS') === 'ARS' &&
    !!t.date && t.date > base
  );
}

/**
 * Pagos hacia esta tarjeta que NO se descuentan, con el motivo: no hay fecha base, o son de fecha igual o anterior
 * a ella (pagaban el resumen anterior). Sirve para explicarle al usuario por qué la deuda no bajó.
 */
export function ignoredPayments(card: CardLike, txs: PayTx[], today?: string): { payments: PayTx[]; total: number; base: string } {
  const base = baseDate(card, today);
  const key = `card:${card.id}`;
  const payments = txs.filter(t =>
    t.transfer_account === key && !t.credit_card_id && t.type === 'expense' &&
    (t.operation_type === 'payment' || t.operation_type === 'transfer') &&
    (t.currency || 'ARS') === 'ARS' && !!t.date && (!base || t.date <= base)
  );
  return { payments, total: Math.round(payments.reduce((a, t) => a + Number(t.amount || 0), 0) * 100) / 100, base };
}

export const paidSinceBase = (card: CardLike, txs: PayTx[], today?: string): number =>
  Math.round(paymentsToCard(card, txs, today).reduce((a, t) => a + Number(t.amount || 0), 0) * 100) / 100;

/** Lo que queda por pagar: saldo cargado menos los pagos posteriores. Negativo = saldo a favor. */
export const outstandingArs = (card: CardLike, txs: PayTx[], today?: string): number =>
  Math.round((statedBalanceArs(card) - paidSinceBase(card, txs, today)) * 100) / 100;

// ---- Plan Z ----

export const addMonths = (iso: string, n: number): string => {
  const [y, m, d] = iso.split('-').map(Number);
  const total = (m - 1) + n;
  const yy = y + Math.floor(total / 12);
  const mm = ((total % 12) + 12) % 12;
  const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  return `${yy}-${String(mm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
};

export interface PlanInstallment { n: number; due: string; amount: number; pending: boolean; }

/** Cuotas del plan con su vencimiento; la última absorbe los centavos del redondeo. */
export function planSchedule(plan: CardPlan, today: string): PlanInstallment[] {
  const n = Math.max(1, Math.round(Number(plan.payments) || 1));
  const total = Number(plan.total_amount) || 0;
  const each = Math.floor((total / n) * 100) / 100;
  return Array.from({ length: n }, (_, i) => ({
    n: i + 1,
    due: addMonths(plan.first_due, i),
    amount: i === n - 1 ? Math.round((total - each * (n - 1)) * 100) / 100 : each,
    pending: addMonths(plan.first_due, i) >= today,
  }));
}

export const planPendingArs = (plan: CardPlan, today: string): number =>
  Math.round(planSchedule(plan, today).filter(i => i.pending).reduce((a, i) => a + i.amount, 0) * 100) / 100;

export const nextInstallment = (plan: CardPlan, today: string): PlanInstallment | null =>
  planSchedule(plan, today).find(i => i.pending) || null;

export const cardPlansPending = (cardId: string, plans: CardPlan[], today: string): number =>
  Math.round(plans.filter(p => p.credit_card_id === cardId).reduce((a, p) => a + planPendingArs(p, today), 0) * 100) / 100;
