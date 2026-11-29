import { NextRequest, NextResponse } from 'next/server';
import { IMAGE_OR_PDF, generateWithRetry, handleError, readUpload, requireUser } from '@/lib/server/guard';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  let release: () => Promise<void> = async () => {};
  try {
    ({ release } = await requireUser(req, { needPro: true, rateKey: 'scan', rateMax: 20, quota: 'scan' }));

    const formData = await req.formData();
    const { buffer, mimeType } = await readUpload(formData.get('file') as File | null, IMAGE_OR_PDF);

    const response = await generateWithRetry({
      fast: true,
      contents: [
        { inlineData: { mimeType, data: buffer.toString('base64') } },
        'Extrae el comercio o concepto principal, el monto total pagado y clasifícalo en una de estas categorías: Alimentos, Transporte, Servicios, Entretenimiento, Salud, Otros.',
      ],
      config: {
        temperature: 0,
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'Nombre del comercio o concepto del ticket' },
            amount: { type: 'number', description: 'Monto total pagado' },
            category: {
              type: 'string',
              enum: ['Alimentos', 'Transporte', 'Servicios', 'Entretenimiento', 'Salud', 'Otros'],
            },
          },
          required: ['description', 'amount', 'category'],
        },
      },
    });

    return NextResponse.json(JSON.parse(response.text || '{}'));
  } catch (error) {
    await release().catch(() => {}); // si falló, no se descuenta el uso del mes
    return handleError(error, 'Error analizando ticket:');
  }
}
