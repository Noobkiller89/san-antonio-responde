import { NextResponse } from 'next/server';
import { BACKEND_URL } from '@/lib/config';

export async function GET(req: Request) {
    try {
        const { searchParams } = new URL(req.url);
        const params = searchParams.toString();
        const headers: Record<string, string> = {};
        const auth = req.headers.get('authorization');
        if (auth) headers['Authorization'] = auth;

        const res = await fetch(`${BACKEND_URL}/api/incidentes${params ? '?' + params : ''}`, {
            headers,
            cache: 'no-store'
        });
        if (!res.ok) return NextResponse.json([]);
        const data = await res.json();
        return NextResponse.json(Array.isArray(data) ? data : []);
    } catch {
        return NextResponse.json([]);
    }
}

export async function POST(req: Request) {
    try {
        const body = await req.json();
        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        const auth = req.headers.get('authorization');
        if (auth) headers['Authorization'] = auth;

        const res = await fetch(`${BACKEND_URL}/api/incidentes/add_manual`, {
            method: 'POST',
            headers,
            body: JSON.stringify(body)
        });
        return NextResponse.json(await res.json());
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
