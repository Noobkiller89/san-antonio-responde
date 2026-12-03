import { NextResponse } from 'next/server';
import { BOT_URL } from '@/lib/config';

export async function GET() {
    try {
        const isDev = process.env.NODE_ENV === 'development';
        const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || (isDev ? 'change-me-dev-only' : undefined);
        if (!BOT_ADMIN_PASSWORD) {
            return NextResponse.json({ error: 'Security configuration error: Bot credentials not set' }, { status: 500 });
        }
        const botAuthToken = btoa(`admin:${BOT_ADMIN_PASSWORD}`);

        const res = await fetch(`${BOT_URL}/api/state`, {
            headers: {
                'Authorization': `Basic ${botAuthToken}`
            },
            cache: 'no-store'
        });
        if (!res.ok) return NextResponse.json([]);
        const state = await res.json();
        const history = JSON.parse(state.chat_history || '[]');
        return NextResponse.json(history);
    } catch {
        return NextResponse.json([]);
    }
}

