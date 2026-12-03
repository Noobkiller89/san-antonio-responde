import { NextResponse } from 'next/server';
import { SAR_API_URL } from '@/lib/config';

export async function POST(req: Request) {
    try {
        const authHeader = req.headers.get('authorization');
        if (!authHeader || !authHeader.startsWith('Basic ')) {
            return new NextResponse('Unauthorized', {
                status: 401,
                headers: { 'WWW-Authenticate': 'Basic realm="Secure Area"' }
            });
        }

        const base64Credentials = authHeader.split(' ')[1];
        const credentials = Buffer.from(base64Credentials, 'base64').toString('ascii');
        const [username, password] = credentials.split(':');

        const isDev = process.env.NODE_ENV === 'development';
        const expectedUser = process.env.ADMIN_USER || (isDev ? 'admin' : undefined);
        const expectedPass = process.env.ADMIN_PASS || (isDev ? 'sanantonio2026' : undefined);

        if (!expectedUser || !expectedPass) {
            return new NextResponse('Security Configuration Error: Admin credentials not set', { status: 500 });
        }

        if (username !== expectedUser || password !== expectedPass) {
            return new NextResponse('Unauthorized', {
                status: 401,
                headers: { 'WWW-Authenticate': 'Basic realm="Secure Area"' }
            });
        }

        const headers: Record<string, string> = { 
            'Content-Type': 'application/json',
            'Authorization': authHeader
        };

        const res = await fetch(`${SAR_API_URL}/api/admin/clear`, {
            method: 'POST',
            headers,
        });
        if (!res.ok) return NextResponse.json({ error: 'Backend error' }, { status: res.status });
        return NextResponse.json(await res.json());
    } catch (e: any) {
        return NextResponse.json({ error: e.message }, { status: 500 });
    }
}
