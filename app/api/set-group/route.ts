import { NextResponse, NextRequest } from 'next/server';
import { BOT_URL } from '@/lib/config';

export async function POST(req: NextRequest) {
    try {
        const { searchParams } = new URL(req.url);
        const jid = searchParams.get('jid');
        if (!jid) {
            return NextResponse.json({ error: 'Missing jid parameter' }, { status: 400 });
        }
        const isDev = process.env.NODE_ENV === 'development';
        const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || (isDev ? 'change-me-dev-only' : undefined);
        if (!BOT_ADMIN_PASSWORD) {
            return NextResponse.json({ error: 'Security configuration error: Bot credentials not set' }, { status: 500 });
        }
        const botAuthToken = btoa(`admin:${BOT_ADMIN_PASSWORD}`);

        const res = await fetch(`${BOT_URL}/api/set-group?jid=${encodeURIComponent(jid)}`, {
            headers: {
                'Authorization': `Basic ${botAuthToken}`
            },
            cache: 'no-store'
        });
        if (!res.ok) throw new Error();
        return NextResponse.json(await res.json());
    } catch {
        return NextResponse.json({ ok: false }, { status: 503 });
    }
}

export async function GET(req: NextRequest) {
    return POST(req);
}
