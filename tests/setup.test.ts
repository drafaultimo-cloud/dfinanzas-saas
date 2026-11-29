import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSetup, parseAssistantReply, sanitizeHistory, setupProgress, setupSummary, ASSIST_TARGETS } from '../lib/setup';

const empty = { transactions: 0, cards: 0, wallets: 0, loans: 0, budgets: 0, recurring: 0, goals: 0, rules: 0, expectedIncome: false };

test('usuario nuevo: nada hecho, primer paso = cuentas', () => {
  const p = setupProgress(computeSetup(empty));
  assert.equal(p.done, 0);
  assert.equal(p.next?.id, 'accounts');
  assert.equal(p.next?.target, 'card');
});

test('con datos cargados avanza el progreso y el siguiente paso', () => {
  const steps = computeSetup({ ...empty, cards: 1, transactions: 40 });
  const p = setupProgress(steps);
  assert.equal(p.done, 2);
  assert.equal(p.total, 3);
  assert.equal(p.next?.id, 'income');
  assert.equal(p.next?.target, 'income');
});

test('todo lo obligatorio hecho: 100% y sugiere un opcional', () => {
  const p = setupProgress(computeSetup({ ...empty, wallets: 1, transactions: 3, expectedIncome: true }));
  assert.equal(p.pct, 100);
  assert.ok(p.next?.optional);
});

test('resumen para la IA no incluye montos', () => {
  const t = setupSummary(computeSetup({ ...empty, cards: 2 }));
  assert.match(t, /\[hecho\] Cargá tus tarjetas/);
  assert.match(t, /\[falta, opcional\]/);
});

test('parseAssistantReply extrae el destino y lo saca del texto', () => {
  const r = parseAssistantReply('Entrá a Metas y creá una.\n\n[[ir:goals]]');
  assert.equal(r.target, 'goals');
  assert.equal(r.text, 'Entrá a Metas y creá una.');
});

test('parseAssistantReply ignora destinos inventados', () => {
  const r = parseAssistantReply('Probá esto [[ir:hackear]]');
  assert.equal(r.target, null);
  assert.equal(r.text, 'Probá esto');
  assert.ok(ASSIST_TARGETS.includes('import'));
});

test('sanitizeHistory alterna roles, acota y termina en usuario', () => {
  const h = sanitizeHistory([
    { role: 'assistant', content: 'hola' },
    { role: 'user', content: 'a' }, { role: 'user', content: 'b' },
    { role: 'assistant', content: 'c' }, { role: 'user', content: 'd'.repeat(2000) },
    { role: 'system', content: 'x' }, { role: 'assistant', content: '' },
  ]);
  assert.equal(h[0].role, 'user');
  assert.equal(h[h.length - 1].role, 'user');
  assert.equal(h[0].content, 'b');
  assert.equal(h[h.length - 1].content.length, 800);
  assert.deepEqual(sanitizeHistory('nope'), []);
});

