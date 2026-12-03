const { default: makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const pino = require('pino');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');

const AUTH_DIR = path.join(__dirname, '.baileys_local');
const QR_FILE = path.join(__dirname, '.baileys_local', 'qr_code.png');

if (!fs.existsSync(AUTH_DIR)) fs.mkdirSync(AUTH_DIR, { recursive: true });

async function main() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    
    const sock = makeWASocket({
        auth: state,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        browser: ['SAR-Bot-Local', 'Chrome', '120.0'],
    });

    sock.ev.on('creds.update', saveCreds);
    
    sock.ev.on('connection.update', async ({ qr, connection, lastDisconnect }) => {
        if (qr) {
            console.log('[QR] Generando imagen QR...');
            try {
                await QRCode.toFile(QR_FILE, qr, { width: 400, margin: 2 });
                console.log('[QR] Guardado en:', QR_FILE);
                console.log('[QR] Escanea desde WhatsApp > Dispositivos vinculados > Vincular dispositivo');
            } catch(e) {
                console.error('[QR] Error generando imagen:', e.message);
            }
        }
        if (connection === 'open') {
            console.log('[OK] Conectado a WhatsApp!');
            console.log('[OK] Esperando sincronizacion de historial...');
        }
        if (connection === 'close') {
            const code = lastDisconnect?.error?.output?.statusCode;
            console.log('[CIERRE] connection close, code:', code);
            if (code !== DisconnectReason.loggedOut) {
                setTimeout(main, 3000);
            } else {
                console.log('[CIERRE] Sesion cerrada. Saliendo.');
                process.exit(0);
            }
        }
    });

    sock.ev.on('messaging-history.set', ({ messages }) => {
        console.log('[SYNC] Recibidos', messages?.length || 0, 'mensajes historicos');
        
        const output = path.join(AUTH_DIR, 'raw_messages.json');
        let existing = [];
        if (fs.existsSync(output)) {
            try { existing = JSON.parse(fs.readFileSync(output, 'utf8')); } catch(e) {}
        }
        const allMsgs = [...existing, ...(messages || [])];
        fs.writeFileSync(output, JSON.stringify(allMsgs, null, 2));
        console.log('[SYNC] Total acumulado:', allMsgs.length, '- Guardado en', output);
    });
}

main().catch(console.error);
