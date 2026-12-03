const puppeteer = require('puppeteer-core');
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

const CHROME_PATH = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PROFILE_PATH = process.env.CHROME_PROFILE || './chrome-profile';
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

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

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
    console.log('   🚀 INICIANDO MISIL EXTRACTOR MULTIMEDIA EN CLIENTE 🚀   ');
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

    // 2. Abrir Chrome con Puppeteer
    console.log('🚀 Abriendo Chrome con perfil de WhatsApp Web...');
    const browser = await puppeteer.launch({
        executablePath: CHROME_PATH,
        userDataDir: PROFILE_PATH,
        headless: false,
        defaultViewport: { width: 1420, height: 950 },
        args: ['--no-sandbox'],
    });

    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');

    console.log('🌐 Cargando WhatsApp Web...');
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    
    console.log('⏳ Esperando que cargue WhatsApp Web... (Si pide Vincular, escanea el QR)');
    await page.waitForSelector('span[title="SAN ANTONIO RESPONDE"]', { timeout: 90000 });
    console.log('✅ WhatsApp Web listo.');

    // Esperar unos segundos para cargar las bases de datos internas de WhatsApp Web
    await sleep(5000);

    let successes = 0;

    for (let i = 0; i < trulyPendingIds.length; i++) {
        const id = trulyPendingIds[i];
        console.log(`\n🎯 [${i + 1}/${trulyPendingIds.length}] Procesando ID: ${id}`);

        try {
            // Evaluar el descifrado en el contexto del navegador
            const result = await page.evaluate(async (msgId) => {
                try {
                    if (!window.Store || !window.Store.Msg) {
                        return { success: false, error: 'WhatsApp Web Store no está completamente inicializado en la ventana.' };
                    }

                    // 1. Obtener mensaje
                    const msg = window.Store.Msg.get(msgId) || 
                                (await window.Store.Msg.getMessagesById([msgId]))?.messages?.[0];

                    if (!msg) {
                        return { success: false, error: 'Mensaje no encontrado en el historial local de WhatsApp Web.' };
                    }

                    if (!msg.directPath) {
                        return { success: false, error: 'El mensaje no contiene la ruta de descarga directa (directPath).' };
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

            // Pequeña pausa
            await sleep(1000);

        } catch (err) {
            console.log(`  ❌ Error inesperado con ID ${id}: ${err.message}`);
        }
    }

    console.log('\n=============================================================');
    console.log('🎉   PROCESO DE RESCATE CON MISIL TERMINADO   🎉');
    console.log('=============================================================');
    console.log(`✅ Descargas Exitosas: ${successes}/${trulyPendingIds.length}`);
    console.log('=============================================================\n');

    try { browser.close(); } catch(e) {}
    process.exit(0);
}

main().catch(err => {
    console.error('💥 Error Fatal:', err.message);
    process.exit(1);
});
