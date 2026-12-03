import { NextResponse, NextRequest } from 'next/server';
import { BOT_URL } from '@/lib/config';

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string, action: string }> }) {
    try {
        const { id, action } = await params;
        const isDev = process.env.NODE_ENV === 'development';
        const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || (isDev ? 'change-me-dev-only' : undefined);
        if (!BOT_ADMIN_PASSWORD) {
            return NextResponse.json({ error: 'Security configuration error: Bot credentials not set' }, { status: 500 });
        }
        const botAuthToken = btoa(`admin:${BOT_ADMIN_PASSWORD}`);

        const res = await fetch(`${BOT_URL}/api/reports/${id}/${action}`, {
            method: 'PUT',
            headers: { 
                'Content-Type': 'application/json',
                'Authorization': `Basic ${botAuthToken}`
            },
            body: await req.text(),
            cache: 'no-store'
        });
        return NextResponse.json(await res.json(), { status: res.status });
    } catch (e: any) {
        return NextResponse.json({ error: 'Bot offline' }, { status: 503 });
    }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string, action: string }> }) {
    try {
        const { id, action } = await params;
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
            body: await req.text(),
            cache: 'no-store'
        });
        return NextResponse.json(await res.json(), { status: res.status });
    } catch (e: any) {
        return NextResponse.json({ error: 'Bot offline' }, { status: 503 });
    }
}

