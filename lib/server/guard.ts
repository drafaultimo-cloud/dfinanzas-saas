import { NextRequest, NextResponse } from 'next/server';
import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import { AccessState, computeAccess } from '../access';
import { isAdminEmail } from '../access';
import { AI_MONTHLY_LIMITS, QUOTA_LABEL, QuotaKind } from '../config';

export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024; // Vercel limita el body a ~4,5 MB

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function handleError(error: unknown, logLabel: string) {
  if (error instanceof ApiError) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  console.error(logLabel, error);
  const msg = error instanceof Error ? error.message : 'Error interno';
  return NextResponse.json({ error: msg }, { status: 500 });
}

function env(name: string): string {
  return process.env[name] || '';
}

function extraAdmins(): string[] {
  return env('ADMIN_EMAILS').split(',').map(s => s.trim()).filter(Boolean);
}

/** Cliente con clave de servicio (omite RLS). SOLO en el servidor. */
export function getAdminClient(): SupabaseClient | null {
  const url = env('NEXT_PUBLIC_SUPABASE_URL');
  const key = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !key) return null;
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export function requireAdminClient(): SupabaseClient {
  const c = getAdminClient();
  if (!c) {
    throw new ApiError(500, 'Falta configurar SUPABASE_SERVICE_ROLE_KEY en el servidor.');
  }
  return c;
}

// ---- Rate limit en memoria (mejor esfuerzo: por instancia serverless) ----
const buckets = new Map<string, number[]>();
export function rateLimit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const arr = (buckets.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) {
    throw new ApiError(429, 'Demasiadas solicitudes. Esperá unos minutos e intentá de nuevo.');
  }
  arr.push(now);
  buckets.set(key, arr);
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) if (!v.some(t => now - t < windowMs)) buckets.delete(k);
  }
}

async function getUserFromRequest(req: NextRequest): Promise<{ user: User; token: string }> {
  const header = req.headers.get('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw new ApiError(401, 'Iniciá sesión para usar esta función.');

  const url = env('NEXT_PUBLIC_SUPABASE_URL');
  const anon = env('NEXT_PUBLIC_SUPABASE_ANON_KEY');
  if (!url || !anon) throw new ApiError(500, 'Falta configurar Supabase en el servidor.');

  const client = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) throw new ApiError(401, 'Sesión inválida o vencida. Volvé a iniciar sesión.');
  return { user: data.user, token };
}

export async function loadAccess(user: User): Promise<AccessState | null> {
  const admin = getAdminClient();
  if (!admin) return null;
  const { data, error } = await admin
    .from('payment_receipts')
    .select('created_at, ai_status, admin_status, plan, ai_notes')
    .eq('user_id', user.id);
  if (error) throw new ApiError(500, 'No se pudo verificar tu suscripción.');
  return computeAccess({
    email: user.email,
    createdAt: user.created_at,
    receipts: data || [],
    extraAdmins: extraAdmins(),
  });
}

type GuardOpts = {
  /** exige prueba/plan activo (default true) */
  needAccess?: boolean;
  /** exige plan Pro o prueba (funciones con IA) */
  needPro?: boolean;
  rateKey?: string;
  rateMax?: number;
  rateWindowMs?: number;
  /** tope mensual persistente (en base de datos); si falta, solo rige el límite por ráfaga */
  quota?: QuotaKind;
};

const monthKey = () => new Date().toISOString().slice(0, 7);

/**
 * Cuenta un uso en la base (atómico). Si ya llegó al tope mensual, corta con 429.
 * Si todavía no se corrió la migración 012, no bloquea (queda registrado en el log del servidor).
 */
async function consumeQuota(userId: string, kind: QuotaKind, limit: number) {
  const admin = getAdminClient();
  if (!admin) return { release: async () => {} };
  const month = monthKey();
  const { data, error } = await admin.rpc('consume_ai_quota', { p_user: userId, p_kind: kind, p_month: month, p_limit: limit });
  if (error) {
    console.error('consume_ai_quota falló (¿falta la migración 012?):', error.message);
    return { release: async () => {} };
  }
  const row = Array.isArray(data) ? data[0] : data;
  if (row && row.allowed === false) {
    throw new ApiError(429, `Llegaste al límite de este mes (${limit}) de ${QUOTA_LABEL[kind]}. Se renueva el día 1. Si lo necesitás antes, escribinos por el chat.`);
  }
  return {
    release: async () => {
      await admin.rpc('release_ai_quota', { p_user: userId, p_kind: kind, p_month: month });
    },
  };
}

/** Autentica la request y valida suscripción + límite de uso. */
export async function requireUser(req: NextRequest, opts: GuardOpts = {}) {
  const { needAccess = true, needPro = false } = opts;
  const { user } = await getUserFromRequest(req);

  rateLimit(
    `${opts.rateKey || 'ai'}:${user.id}`,
    opts.rateMax ?? 20,
    opts.rateWindowMs ?? 10 * 60 * 1000
  );

  let access: AccessState | null = null;
  if (needAccess || needPro) {
    access = await loadAccess(user);
    if (!access) {
      // Sin clave de servicio no se puede verificar el plan: en producción se bloquea.
      if (process.env.NODE_ENV === 'production') {
        throw new ApiError(500, 'Falta configurar SUPABASE_SERVICE_ROLE_KEY en el servidor.');
      }
    } else {
      if (access.status === 'expired') {
        throw new ApiError(402, 'Tu prueba gratis terminó. Activá un plan para continuar.');
      }
      if (needPro && access.plan !== 'pro') {
        throw new ApiError(403, 'Esta función es parte del Plan Pro IA.');
      }
    }
  }
  // Tope mensual persistente (el admin no tiene tope).
  let release: () => Promise<void> = async () => {};
  if (opts.quota && access?.status !== 'admin') {
    const tier = access?.status === 'paid' ? 'paid' : 'trial';
    const q = await consumeQuota(user.id, opts.quota, AI_MONTHLY_LIMITS[tier][opts.quota]);
    release = q.release;
  }
  return { user, access, release };
}

export async function requireAdmin(req: NextRequest) {
  const { user } = await getUserFromRequest(req);
  if (!isAdminEmail(user.email, extraAdmins())) {
    throw new ApiError(403, 'No autorizado.');
  }
  return { user };
}

// ---- Validación de archivos y respuestas de IA ----
export async function readUpload(
  file: File | null,
  allowed: RegExp,
  maxBytes = MAX_UPLOAD_BYTES
): Promise<{ buffer: Buffer; mimeType: string }> {
  if (!file) throw new ApiError(400, 'No se envió ningún archivo.');
  if (file.size > maxBytes) {
    throw new ApiError(
      413,
      `El archivo pesa ${(file.size / 1024 / 1024).toFixed(1)} MB y el máximo es ${(maxBytes / 1024 / 1024).toFixed(0)} MB. Comprimilo o subí solo las páginas necesarias.`
    );
  }
  const mimeType = file.type || '';
  if (!allowed.test(mimeType)) {
    throw new ApiError(415, 'Tipo de archivo no permitido. Usá una imagen (JPG/PNG/WebP) o un PDF.');
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  return { buffer, mimeType };
}

export function parseModelJson<T = any>(text: string | undefined): T {
  const clean = (text || '').replace(/```json/gi, '').replace(/```/g, '').trim();
  if (!clean) throw new ApiError(502, 'La IA no devolvió datos. Reintentá.');
  try {
    return JSON.parse(clean) as T;
  } catch {
    throw new ApiError(
      502,
      'La IA devolvió una respuesta incompleta (el extracto puede ser demasiado largo). Probá con menos páginas.'
    );
  }
}

export const IMAGE_OR_PDF = /^(image\/(jpeg|png|webp|heic|heif)|application\/pdf)$/i;


// ---- Llamadas a IA (solo Claude / Anthropic) ----
// Modelo principal y, opcionalmente, uno más rápido para extraer datos de archivos (resúmenes, tickets, comprobantes).
// Las rutas tienen un tope de 60 s en Vercel, por eso conviene un modelo rápido para importar resúmenes largos.
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || process.env.CLAUDE_FALLBACK_MODEL || 'claude-sonnet-5-5';
const CLAUDE_FAST_MODEL = process.env.CLAUDE_FAST_MODEL || CLAUDE_MODEL;

const isTransient = (e: any) => {
  const text = `${e?.status ?? ''} ${e?.code ?? ''} ${e?.message ?? ''}`.toLowerCase();
  return /\b(429|500|502|503|504|529)\b|unavailable|overloaded|high demand|rate_limit|deadline|timeout|fetch failed/.test(text);
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Pasa los tipos del esquema a minúsculas (JSON Schema estándar): "OBJECT" -> "object". */
function normalizeSchema(node: any): any {
  if (Array.isArray(node)) return node.map(normalizeSchema);
  if (node && typeof node === 'object') {
    const out: any = {};
    for (const [k, v] of Object.entries(node)) out[k] = k === 'type' && typeof v === 'string' ? v.toLowerCase() : normalizeSchema(v);
    return out;
  }
  return node;
}

export type AIParams = {
  /** Texto, o partes { text } / { inlineData: { mimeType, data } } (imagen o PDF en base64). */
  contents: any;
  /** Instrucciones de sistema (rol y reglas del asistente). */
  system?: string;
  /** Conversación previa (alterna usuario/asistente); `contents` es el último mensaje del usuario. */
  history?: { role: 'user' | 'assistant'; content: string }[];
  /** true = tarea de extracción de datos: usa el modelo rápido si está configurado. */
  fast?: boolean;
  config?: { responseSchema?: any; responseMimeType?: string; maxOutputTokens?: number; temperature?: number };
};

/** Verifica que el servidor tenga la clave de Anthropic. */
export function requireAI() {
  if (!env('ANTHROPIC_API_KEY')) throw new ApiError(500, 'Falta configurar ANTHROPIC_API_KEY en el servidor.');
}

async function callClaude(params: AIParams, timeoutMs: number): Promise<{ text: string }> {
  const apiKey = env('ANTHROPIC_API_KEY');
  if (!apiKey) throw new Error('ANTHROPIC_API_KEY no configurada');

  const parts: any[] = Array.isArray(params.contents) ? params.contents : [params.contents];
  const content: any[] = [];
  for (const p of parts) {
    if (typeof p === 'string') content.push({ type: 'text', text: p });
    else if (p?.text) content.push({ type: 'text', text: String(p.text) });
    else if (p?.inlineData) {
      const { mimeType, data } = p.inlineData;
      content.push(
        mimeType === 'application/pdf'
          ? { type: 'document', source: { type: 'base64', media_type: mimeType, data } }
          : { type: 'image', source: { type: 'base64', media_type: mimeType, data } }
      );
    }
  }

  const cfg = params.config || {};
  if (cfg.responseSchema) {
    content.push({
      type: 'text',
      text: 'Respondé ÚNICAMENTE con un JSON válido (sin texto extra ni bloques de código) que cumpla este esquema:\n' +
        JSON.stringify(normalizeSchema(cfg.responseSchema)),
    });
  } else if (cfg.responseMimeType === 'application/json') {
    content.push({ type: 'text', text: 'Respondé ÚNICAMENTE con el JSON pedido, sin texto extra ni bloques de código.' });
  }

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: params.fast ? CLAUDE_FAST_MODEL : CLAUDE_MODEL,
      max_tokens: Math.min(Number(cfg.maxOutputTokens) || 8192, 16000),
      ...(params.system ? { system: params.system } : {}),
      messages: [...(params.history || []).map(m => ({ role: m.role, content: m.content })), { role: 'user', content }],
    }),
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err: any = new Error(`Claude ${res.status}: ${json?.error?.message || 'error'}`);
    err.status = res.status;
    throw err;
  }
  const text = (json.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
  if (!text) throw new Error('Claude devolvió una respuesta vacía');
  return { text };
}

/** Presupuesto total de una llamada a IA: debe quedar por debajo de maxDuration (60 s) de las rutas,
 *  para responder con un error amable en vez de que Vercel corte con 504. */
const AI_BUDGET_MS = 54000;

/** Llama a Claude con un reintento si el servicio está saturado y queda tiempo. */
export async function generateWithRetry(params: AIParams): Promise<{ text?: string }> {
  requireAI();
  const started = Date.now();
  const left = () => AI_BUDGET_MS - (Date.now() - started);
  let lastError: unknown;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt === 1 && left() < 15000) break;
    try {
      return await callClaude(params, left() - 500);
    } catch (e) {
      lastError = e;
      if (!isTransient(e)) break;
      if (attempt === 0) await sleep(1200);
    }
  }

  console.error('IA no disponible tras reintentos:', lastError);
  throw new ApiError(503, 'El servicio de IA está lento o saturado en este momento. Esperá un minuto y volvé a intentar; tu cupo del mes no se descontó.');
}
