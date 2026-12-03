import { NextResponse } from 'next/server';
import { BOT_URL } from '@/lib/config';

// Proxy para acciones del bot — el browser nunca hardcodea puertos
export async function POST() {
    try {
        await fetch(`${BOT_URL}/api/reset-all`);
        return NextResponse.json({ ok: true });
    } catch {
        return NextResponse.json({ ok: false }, { status: 503 });
    }
}
