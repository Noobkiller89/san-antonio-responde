// lib/config.ts
// URLs de servicios — en producción apuntan a Cloud Run
export const BOT_URL     = process.env.NEXT_PUBLIC_BOT_URL     || process.env.BOT_URL     || 'http://localhost:2001';
export const BACKEND_URL = process.env.NEXT_PUBLIC_SEGURIDAD_URL || process.env.BACKEND_URL || 'http://localhost:2002';
export const SAR_API_URL = process.env.NEXT_PUBLIC_SEGURIDAD_URL || process.env.SAR_API_URL || 'http://localhost:2002';
