import { NextResponse, NextRequest } from 'next/server';
import { BOT_URL } from '@/lib/config';

// POST /api/incidentes/[id]/audit → bot /api/reports/:id/nota
// Supports JSON body with { texto, autor } or { foto_base64, nota }
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    const body = await req.text();
    try {
        const data = JSON.parse(body);
        // Route to foto or nota endpoint based on payload
        const action = data.foto_base64 ? 'foto' : 'nota';
        
        const isDev = process.env.NODE_ENV === 'development';
        const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || (isDev ? 'change-me-dev-only' : undefined);
        if (!BOT_ADMIN_PASSWORD) {
            return NextResponse.json({ error: 'Security configuration error: Bot credentials not set' }, { status: 500 });
        }
        const botAuthToken = btoa(`admin:${BOT_ADMIN_PASSWORD}`);

        const res = await fetch(`${BOT_URL}/api/reports/${id}/${action}`, {
            method: 'POST',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Basic ${botAuthToken}`
            },
            body,
            cache: 'no-store'
        });
        return NextResponse.json(await res.json(), { status: res.status });
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}

