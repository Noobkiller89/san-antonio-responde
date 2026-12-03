import { NextResponse, NextRequest } from 'next/server';
import { BACKEND_URL } from '@/lib/config';

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    try {
        const { id } = await params;
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const auth = req.headers.get('authorization');
        if (auth) headers['Authorization'] = auth;

        const res = await fetch(`${BACKEND_URL}/api/incidentes/${id}/estado`, {
            method: 'PUT',
            headers,
            body: await req.text(),
            cache: 'no-store'
        });
        return NextResponse.json(await res.json(), { status: res.status });
    } catch (e: any) {
        return NextResponse.json({ error: 'Backend offline' }, { status: 503 });
    }
}

