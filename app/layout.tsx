import type {Metadata} from 'next';
import './globals.css'; // Global styles

export const metadata: Metadata = {
  title: 'San Antonio Responde 4.0',
  description: 'Plataforma de Gestión Territorial y Seguridad Ciudadana — San Antonio de Pichincha, Ecuador',
  icons: {
    icon: '/favicon.png',
  },
};

export default function RootLayout({children}: {children: React.ReactNode}) {
  return (
    <html lang="en">
      <body suppressHydrationWarning>{children}</body>
    </html>
  );
}
