/**
 * wa_extractor_dom.js
 * 🚀 EL MISIL EXTRACTOR DE MEDIA POR DOM + BLOBS
 *
 * Este script es parte oficial del bot y se puede ejecutar localmente para rescatar
 * archivos multimedia antiguos que han expirado en los servidores de WhatsApp,
 * extrayéndolos directamente de la memoria caché de WhatsApp Web en Chrome.
 *
 * Uso: node wa_extractor_dom.js
 */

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
const AUTH_DIR = process.env.AUTH_DIR || './.baileys_auth';
const MEDIA_DIR = path.join(AUTH_DIR, 'media');
const BOT_BASE = process.env.BOT_PUBLIC_URL || 'https://YOUR-SAR-BOT.example.run.app';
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
    console.log('   🚀 INICIANDO EXTRACTOR DOM + BLOBS INTEGRADO 🚀   ');
    console.log('=============================================================\n');

    // 1. Cargar cola de reintentos
    if (!fs.existsSync(RETRY_QUEUE_FILE)) {
        console.log(`ℹ️ No se encontró el archivo de cola: ${RETRY_QUEUE_FILE}`);
        console.log('Creando una cola vacía...');
        fs.writeFileSync(RETRY_QUEUE_FILE, '{}');
    }
    const queue = JSON.parse(fs.readFileSync(RETRY_QUEUE_FILE, 'utf8'));
    const pendingIds = new Set(Object.keys(queue));
    console.log(`📊 Archivos pendientes en la cola local: ${pendingIds.size}`);

    if (pendingIds.size === 0) {
        console.log('🎉 No hay archivos pendientes en la cola local. Terminado.');
        return;
    }

    // 2. Abrir Chrome con Puppeteer
    console.log('🚀 Abriendo Chrome con perfil de WhatsApp Web...');
    const browser = await puppeteer.launch({
        executablePath: CHROME_PATH,
        userDataDir: PROFILE_PATH,
        headless: false,
        defaultViewport: { width: 1400, height: 900 },
        args: ['--no-sandbox'],
    });

    const pages = await browser.pages();
    const page = pages[0] || await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36');

    console.log('🌐 Cargando WhatsApp Web...');
    await page.goto('https://web.whatsapp.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    
    console.log('⏳ Esperando que cargue WhatsApp Web...');
    await page.waitForSelector('span[title="SAN ANTONIO RESPONDE"]', { timeout: 90000 });
    console.log('✅ WhatsApp Web listo.');

    // 3. Abrir el chat del grupo
    console.log('💬 Abriendo chat del grupo "SAN ANTONIO RESPONDE"...');
    await page.click('span[title="SAN ANTONIO RESPONDE"]');
    await sleep(4000);

    // 4. Bucle de scroll y extracción
    console.log('⚡ Iniciando scroll automático y extracción de blobs...');
    let successes = 0;
    const extractedIds = new Set();
    const MAX_SCROLL_ROUNDS = 200;
    let round = 0;

    while (round < MAX_SCROLL_ROUNDS && extractedIds.size < pendingIds.size) {
        round++;
        
        // Buscar mensajes en el DOM y descargar sus blobs
        const extractedThisRound = await page.evaluate(async (pendingList) => {
            const results = [];
            const divs = Array.from(document.querySelectorAll('div[data-id]'));
            
            for (const div of divs) {
                const id = div.getAttribute('data-id');
                if (pendingList.includes(id)) {
                    const mediaEl = div.querySelector('img[src^="blob:"], video[src^="blob:"]');
                    if (mediaEl && mediaEl.src) {
                        const blobUrl = mediaEl.src;
                        try {
                            const res = await fetch(blobUrl);
                            const blob = await res.blob();
                            
                            const reader = new FileReader();
                            const base64Promise = new Promise((resolve) => {
                                reader.onloadend = () => resolve(reader.result.split(',')[1]);
                            });
                            reader.readAsDataURL(blob);
                            const base64Data = await base64Promise;

                            results.push({
                                id,
                                base64Data,
                                mimetype: blob.type,
                                type: mediaEl.tagName.toLowerCase() === 'video' ? 'video' : 'image'
                            });
                        } catch(e) {}
                    }
                }
            }
            return results;
        }, Array.from(pendingIds));

        // Procesar resultados
        for (const item of extractedThisRound) {
            if (!extractedIds.has(item.id)) {
                extractedIds.add(item.id);
                successes++;

                const ext = item.type === 'video' ? 'mp4' : (item.mimetype.includes('webp') ? 'webp' : 'jpg');
                const cleanId = item.id.replace(/[^a-zA-Z0-9_\-]/g, '');
                const fileName = `${cleanId}.${ext}`;
                const filePath = path.join(MEDIA_DIR, fileName);

                // Guardar localmente en el directorio de media
                fs.writeFileSync(filePath, Buffer.from(item.base64Data, 'base64'));
                const sizeKb = Math.round(fs.statSync(filePath).size / 1024);
                console.log(`\n💚 [${extractedIds.size}/${pendingIds.size}] ¡Rescatado!: ${fileName} (${sizeKb} KB)`);

                // Si está configurada la subida a GCS, subirlo
                try {
                    console.log(`  📤 Subiendo a Google Cloud Storage...`);
                    const gcsPath = `gs://${BUCKET_NAME}/media/${fileName}`;
                    execSync(`gcloud storage cp "${filePath}" "${gcsPath}"`, { stdio: 'ignore' });
                    console.log(`  ✅ Subido exitosamente.`);
                    
                    // Sincronizar bot
                    console.log(`  📡 Sincronizando con bot de producción...`);
                    const status = await hitEndpoint(`${BOT_BASE}/api/retry-media?id=${encodeURIComponent(item.id)}`);
                    console.log(`  ✅ Sincronizado (HTTP ${status}).`);
                } catch(err) {
                    console.log(`  ℹ️ GCS/Webhook omitido o sin configurar: ${err.message}`);
                }
            }
        }

        if (round % 10 === 0 || extractedThisRound.length > 0) {
            console.log(`🔄 Ronda de scroll ${round}/${MAX_SCROLL_ROUNDS} | Total extraídos: ${extractedIds.size}/${pendingIds.size}`);
        }

        // Hacer scroll hacia arriba en el panel de chat
        await page.evaluate(() => {
            const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]') ||
                             document.querySelector('div[class*="chat-body"]') ||
                             document.querySelector('div[class*="copyable-area"]');
            if (chatPane) {
                chatPane.scrollTop = 0;
            }
        });

        await sleep(1500);
    }

    console.log('\n=============================================================');
    console.log('🎉   PROCESO TERMINADO   🎉');
    console.log('=============================================================');
    console.log(`✅ Descargas Exitosas: ${successes}`);
    console.log(`📁 Directorio de salida: ${MEDIA_DIR}`);
    console.log('=============================================================\n');

    try { browser.close(); } catch(e) {}
    process.exit(0);
}

main().catch(err => {
    console.error('💥 Error Fatal:', err.message);
    process.exit(1);
});
