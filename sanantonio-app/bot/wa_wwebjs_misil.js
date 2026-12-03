const { Client } = require('whatsapp-web.js');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { execSync } = require('child_process');

// Cargar variables de entorno
try {
    const dotenv = require('dotenv');
    dotenv.config();
    dotenv.config({ path: path.join(__dirname, '../../.env') });
    dotenv.config({ path: path.join(__dirname, '.env') });
} catch (e) {}

const AUTH_DIR = 'C:\\tmp\\baileys_auth';
const MEDIA_DIR = path.join(AUTH_DIR, 'media');
const BOT_BASE = 'https://YOUR-SAR-BOT.example.run.app';
const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || '';
const AUTH_HEADER = 'Basic ' + Buffer.from(`admin:${BOT_ADMIN_PASSWORD}`).toString('base64');
const BUCKET_NAME = 'sarbot-whatsapp-auth';

const RETRY_QUEUE_FILE = path.join(AUTH_DIR, 'media_retry_queue.json');

if (!fs.existsSync(MEDIA_DIR)) {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

function hitEndpoint(url) {
    return new Promise((resolve, reject) => {
        const options = {
            headers: { 'Authorization': AUTH_HEADER }
        };
        https.get(url, options, (res) => {
            resolve(res.statusCode);
        }).on('error', reject);
    });
}

async function main() {
    console.log('\n=============================================================');
    console.log('   🚀 INICIANDO WWEBJS MISIL EXTRACTOR MULTIMEDIA 🚀   ');
    console.log('=============================================================\n');

    // 1. Cargar cola de reintentos
    if (!fs.existsSync(RETRY_QUEUE_FILE)) {
        console.error(`💥 Archivo de cola no encontrado: ${RETRY_QUEUE_FILE}`);
        process.exit(1);
    }
    
    const queue = JSON.parse(fs.readFileSync(RETRY_QUEUE_FILE, 'utf8'));
    const pendingIds = Object.keys(queue);
    
    // Cargar archivos ya rescatados para no procesar duplicados
    const rescuedFiles = fs.readdirSync(MEDIA_DIR);
    const rescuedBaseNames = new Set(rescuedFiles.map(f => path.basename(f, path.extname(f))));
    
    const trulyPendingIds = pendingIds.filter(id => {
        const cleanId = id.replace(/[^a-zA-Z0-9_\-]/g, '');
        return !rescuedBaseNames.has(cleanId);
    });
    console.log(`🎯 Archivos faltantes por rescatar: ${trulyPendingIds.length}`);

    if (trulyPendingIds.length === 0) {
        console.log('🎉 ¡Todos los archivos ya han sido rescatados localmente!');
        process.exit(0);
    }

    console.log('🚀 Inicializando Cliente de WhatsApp Web con perfil...');
    const client = new Client({
        puppeteer: {
            executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            userDataDir: './chrome-profile',
            headless: false,
            args: ['--no-sandbox', '--disable-setuid-sandbox']
        }
    });

    client.on('qr', () => {
        console.log('❌ Error: El perfil no está autenticado o requiere escanear QR.');
        process.exit(1);
    });

    client.on('ready', async () => {
        console.log('✅ Cliente listo. Iniciando extracción fina...');
        
        let successes = 0;

        for (let i = 0; i < trulyPendingIds.length; i++) {
            const id = trulyPendingIds[i];
            console.log(`\n🎯 [${i + 1}/${trulyPendingIds.length}] Procesando ID: ${id}`);

            try {
                // Evaluar descifrado en el contexto expuesto por whatsapp-web.js
                const result = await client.pupPage.evaluate(async (msgId) => {
                    try {
                        if (!window.Store || !window.Store.Msg || !window.Store.DownloadManager) {
                            return { success: false, error: 'Store no expuesto en la ventana.' };
                        }

                        // 1. Obtener mensaje
                        const msg = window.Store.Msg.get(msgId) || 
                                    (await window.Store.Msg.getMessagesById([msgId]))?.messages?.[0];

                        if (!msg) {
                            return { success: false, error: 'Mensaje no encontrado en IndexedDB.' };
                        }

                        if (!msg.directPath) {
                            return { success: false, error: 'Mensaje no contiene directPath.' };
                        }

                        // 2. Forzar descarga si es necesario
                        if (msg.mediaData && msg.mediaData.mediaStage !== 'RESOLVED' && msg.mediaData.mediaStage !== 'REUPLOADING') {
                            try {
                                await msg.downloadMedia({
                                    downloadEvenIfExpensive: true,
                                    rmrReason: 1
                                });
                            } catch(e) {}
                        }

                        // 3. Descifrar el buffer
                        const mockQpl = {
                            addAnnotations: function() { return this; },
                            addPoint: function() { return this; }
                        };

                        const decryptedMedia = await window.Store.DownloadManager.downloadAndMaybeDecrypt({
                            directPath: msg.directPath,
                            encFilehash: msg.encFilehash,
                            filehash: msg.filehash,
                            mediaKey: msg.mediaKey,
                            mediaKeyTimestamp: msg.mediaKeyTimestamp,
                            type: msg.type,
                            signal: (new AbortController).signal,
                            downloadQpl: mockQpl
                        });

                        // 4. Convertir a base64
                        const base64Data = await window.WWebJS.arrayBufferToBase64Async(decryptedMedia);
                        
                        return {
                            success: true,
                            base64Data,
                            mimetype: msg.mimetype,
                            type: msg.type
                        };

                    } catch (err) {
                        return { success: false, error: err.message };
                    }
                }, id);

                if (result.success) {
                    const ext = result.type === 'video' ? 'mp4' : (result.mimetype?.includes('webp') ? 'webp' : 'jpg');
                    const cleanId = id.replace(/[^a-zA-Z0-9_\-]/g, '');
                    const fileName = `${cleanId}.${ext}`;
                    const filePath = path.join(MEDIA_DIR, fileName);

                    // Guardar localmente
                    fs.writeFileSync(filePath, Buffer.from(result.base64Data, 'base64'));
                    const sizeKb = Math.round(fs.statSync(filePath).size / 1024);
                    console.log(`  💚 ¡Rescatado!: ${fileName} (${sizeKb} KB)`);

                    // Subir a GCS y sincronizar con backend
                    try {
                        console.log(`  📤 Subiendo a Google Cloud Storage...`);
                        const gcsPath = `gs://${BUCKET_NAME}/media/${fileName}`;
                        execSync(`gcloud storage cp "${filePath}" "${gcsPath}"`, { stdio: 'ignore' });
                        console.log(`  ✅ Subido exitosamente.`);
                        
                        console.log(`  📡 Sincronizando con bot de producción...`);
                        const status = await hitEndpoint(`${BOT_BASE}/api/retry-media?id=${encodeURIComponent(id)}`);
                        console.log(`  ✅ Sincronizado (HTTP ${status}).`);
                        successes++;
                    } catch(err) {
                        console.log(`  ℹ️ Error al sincronizar: ${err.message}`);
                    }
                } else {
                    console.log(`  ❌ Error al descifrar ${id}: ${result.error}`);
                }

            } catch (err) {
                console.log(`  ❌ Error inesperado con ID ${id}: ${err.message}`);
            }

            // Breve espera
            await new Promise(r => setTimeout(r, 1000));
        }

        console.log('\n=============================================================');
        console.log('🎉   PROCESO DE RESCATE CON WWEBJS TERMINADO   🎉');
        console.log('=============================================================');
        console.log(`✅ Descargas Exitosas: ${successes}/${trulyPendingIds.length}`);
        console.log('=============================================================\n');

        try { await client.destroy(); } catch(e) {}
        process.exit(0);
    });

    client.initialize();
}

main().catch(err => {
    console.error('💥 Error Fatal:', err.message);
    process.exit(1);
});
