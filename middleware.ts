import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

export function middleware(req: NextRequest) {
  const isDev = process.env.NODE_ENV === 'development';
  const ADMIN_USER = process.env.ADMIN_USER || (isDev ? 'admin' : undefined);
  const ADMIN_PASS = process.env.ADMIN_PASS || (isDev ? 'sanantonio2026' : undefined);

  const path = req.nextUrl.pathname;

  // Forzar HTTPS en producción
  const proto = req.headers.get('x-forwarded-proto');
  if (process.env.NODE_ENV === 'production' && proto && proto !== 'https') {
    return NextResponse.redirect(req.url.replace(/^http:/, 'https:'));
  }

  // Rutas protegidas por Basic Auth (admin panel)
  const isAdminPage = path.startsWith('/admin') || path.startsWith('/guia_auditor');
  const isProtectedApi = path.startsWith('/api/') && (
    path.startsWith('/api/admin') ||
    path.startsWith('/api/bot-stats') ||
    path.startsWith('/api/bot-state') ||
    path.startsWith('/api/mensajes') ||
    path.startsWith('/api/reportes') ||
    path.startsWith('/api/pendientes') ||
    req.method !== 'GET'
  ) && !path.startsWith('/api/seguridad') && !path.startsWith('/api/bomberos') && !path.startsWith('/api/webhook');

  if (isAdminPage || isProtectedApi) {
    if (!ADMIN_USER || !ADMIN_PASS) {
      console.error('[SECURITY] ADMIN_USER or ADMIN_PASS is not configured in production.');
      return new NextResponse('Security Configuration Error: Admin credentials not set', { status: 500 });
    }
    const basicAuth = req.headers.get('authorization');
    if (basicAuth) {
      const authValue = basicAuth.split(' ')[1];
      const [user, pwd] = atob(authValue).split(':');
      if (user === ADMIN_USER && pwd === ADMIN_PASS) {
        return NextResponse.next();
      }
    }

    return new NextResponse('Auth Required', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="San Antonio Responde — Admin"' },
    });
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/admin', '/admin/:path*', '/guia_auditor.html', '/api/:path*'],
};
