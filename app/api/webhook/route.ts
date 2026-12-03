// app/api/webhook/route.ts
// Proxy al backend unificado en Cloud Run
import { NextResponse } from 'next/server';
import { SAR_API_URL } from '@/lib/config';

export const maxDuration = 60;

export async function POST(req: Request) {
    try {
        const body = await req.json();
        const res = await fetch(`${SAR_API_URL}/webhook`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        return NextResponse.json(await res.json(), { status: res.status });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
