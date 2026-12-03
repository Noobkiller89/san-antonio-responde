import { NextResponse, NextRequest } from 'next/server';
import { BACKEND_URL } from '@/lib/config';

async function proxy(req: NextRequest, path: string) {
    try {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const auth = req.headers.get('authorization');
        if (auth) headers['Authorization'] = auth;

        const res = await fetch(`${BACKEND_URL}${path}`, {
            method: req.method,
            headers,
            body: req.method !== 'GET' ? await req.text() : undefined,
            cache: 'no-store'
        });
        return NextResponse.json(await res.json(), { status: res.status });
    } catch {
        return NextResponse.json({ error: 'Backend offline' }, { status: 503 });
    }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    return proxy(req, `/api/incidentes/${id}/separar`);
}

