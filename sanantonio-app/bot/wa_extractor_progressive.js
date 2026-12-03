/**
 * wa_extractor_progressive.js
 * 🚀 EXTRACTOR PROGRESIVO DE MEDIA POR DOM + BLOBS CON RESCATE POR LIGHTBOX
 *
 * Utiliza scroll progresivo y apertura automática del Lightbox para descifrar
 * y rescatar imágenes antiguas borrosas o metidas en álbumes.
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
const AUTH_DIR = 'C:\\tmp\\baileys_auth';
const MEDIA_DIR = path.join(AUTH_DIR, 'media');
const BOT_BASE = 'https://YOUR-SAR-BOT.example.run.app';
const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || '';
const AUTH_HEADER = 'Basic ' + Buffer.from(`admin:${BOT_ADMIN_PASSWORD}`).toString('base64');
const BUCKET_NAME = 'sarbot-whatsapp-auth';

const RETRY_QUEUE_FILE = path.join(AUTH_DIR, 'media_retry_queue.json');
const ARTIFACT_DIR = './artifacts';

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
    console.log('   🚀 INICIANDO EXTRACTOR CON RESCATE DE LIGHTBOX ACTIVO 🚀   ');
    console.log('=============================================================\n');

    // 1. Cargar cola de reintentos
    if (!fs.existsSync(RETRY_QUEUE_FILE)) {
        console.error(`💥 Archivo de cola no encontrado: ${RETRY_QUEUE_FILE}`);
        process.exit(1);
    }
    
    const queue = JSON.parse(fs.readFileSync(RETRY_QUEUE_FILE, 'utf8'));
    const pendingIds = new Set(Object.keys(queue));
    console.log(`📊 Archivos totales en la cola: ${pendingIds.size}`);

    // Cargar archivos ya rescatados para no procesar duplicados
    const rescuedFiles = fs.readdirSync(MEDIA_DIR);
    const rescuedBaseNames = new Set(rescuedFiles.map(f => path.basename(f, path.extname(f))));
    
    const trulyPendingIds = new Set(
        Array.from(pendingIds).filter(id => {
            const cleanId = id.replace(/[^a-zA-Z0-9_\-]/g, '');
            return !rescuedBaseNames.has(cleanId);
        })
    );
    console.log(`🎯 Archivos faltantes por rescatar: ${trulyPendingIds.size}`);

    if (trulyPendingIds.size === 0) {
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
    
    console.log('⏳ Esperando que cargue WhatsApp Web...');
    await page.waitForSelector('span[title="SAN ANTONIO RESPONDE"]', { timeout: 90000 });
    console.log('✅ WhatsApp Web listo.');

    // 3. Abrir el chat del grupo
    console.log('💬 Abriendo chat del grupo "SAN ANTONIO RESPONDE"...');
    await page.click('span[title="SAN ANTONIO RESPONDE"]');
    await sleep(5000);

    // 4. Bucle de scroll progresivo
    console.log('⚡ Iniciando scroll progresivo y extracción fina...');
    let successes = 0;
    const extractedIds = new Set();
    const clickAttempts = new Map();
    const MAX_SCROLL_ROUNDS = 500;
    let round = 0;
    let lastScrollTop = -1;
    let stuckCount = 0;

    // Hacer un click inicial en el panel de mensajes para enfocarlo
    await page.evaluate(() => {
        const pane = document.querySelector('div[data-testid="conversation-panel-messages"]') ||
                     document.querySelector('div[class*="chat-body"]') ||
                     document.querySelector('div[class*="copyable-area"]');
        if (pane) pane.click();
    });

    while (round < MAX_SCROLL_ROUNDS && extractedIds.size < trulyPendingIds.size) {
        round++;
        
        // ── SALVAGUARDA 1: Asegurarse de que el chat esté abierto en cada ronda ──
        const isChatOpen = await page.evaluate(() => {
            return !!document.querySelector('div[data-testid="conversation-panel-messages"]');
        });
        if (!isChatOpen) {
            console.log('⚠️ Chat cerrado detectado. Reabriendo "SAN ANTONIO RESPONDE"...');
            await page.click('span[title="SAN ANTONIO RESPONDE"]');
            await sleep(4000);
            
            // Re-enfocar el panel
            await page.evaluate(() => {
                const pane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                if (pane) pane.click();
            });
        }

        // Obtener estado del scroll
        const scrollInfo = await page.evaluate(() => {
            const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]') ||
                             document.querySelector('div[class*="chat-body"]') ||
                             document.querySelector('div[class*="copyable-area"]');
            if (chatPane) {
                return {
                    found: true,
                    scrollTop: chatPane.scrollTop,
                    scrollHeight: chatPane.scrollHeight,
                    clientHeight: chatPane.clientHeight
                };
            }
            return { found: false };
        });

        if (scrollInfo.found) {
            // Verificar si el scroll está atascado
            if (scrollInfo.scrollTop === lastScrollTop) {
                stuckCount++;
            } else {
                stuckCount = 0;
            }
            lastScrollTop = scrollInfo.scrollTop;

            if (round % 5 === 0 || stuckCount > 2) {
                console.log(`[SCROLL] Ronda ${round} | Posición: ${scrollInfo.scrollTop} / ${scrollInfo.scrollHeight} (stuck=${stuckCount})`);
            }
            
            // Si está atascado, forzar scroll y enviar tecla PageUp
            if (stuckCount > 3) {
                console.log('⚠️ Scroll atascado detectado. Intentando forzar con tecla PageUp y scroll directo...');
                await page.keyboard.press('PageUp');
                await page.evaluate(() => {
                    const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                    if (chatPane) {
                        chatPane.scrollTop = Math.max(0, chatPane.scrollTop - 1500);
                    }
                });
                stuckCount = 0; // Resetear
                await sleep(1500);
            }
        }

        // Buscar mensajes en el DOM actual y descargar blobs
        const divsInDom = await page.evaluate((missingList) => {
            const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]') ||
                             document.querySelector('div[class*="chat-body"]') ||
                             document.querySelector('div[class*="copyable-area"]');
            if (!chatPane) return [];
            const paneRect = chatPane.getBoundingClientRect();

            const divs = Array.from(document.querySelectorAll('div[data-id]'));
            return divs
                .filter(div => {
                    if (!missingList.includes(div.getAttribute('data-id'))) return false;
                    
                    // Solo procesar si está visible verticalmente en el viewport del chat
                    const rect = div.getBoundingClientRect();
                    return (rect.bottom >= paneRect.top && rect.top <= paneRect.bottom);
                })
                .map(div => {
                    const id = div.getAttribute('data-id');
                    const mediaEl = div.querySelector('img[src^="blob:"], video[src^="blob:"]');
                    const hasClickableImg = !!div.querySelector('img');
                    return {
                        id,
                        hasBlob: !!(mediaEl && mediaEl.src),
                        blobUrl: mediaEl ? mediaEl.src : null,
                        tagName: mediaEl ? mediaEl.tagName.toLowerCase() : null,
                        hasClickableImg
                    };
                });
        }, Array.from(trulyPendingIds));

        // Procesar los mensajes encontrados en el DOM
        for (const msgInfo of divsInDom) {
            if (extractedIds.has(msgInfo.id)) continue;

            let base64Data = null;
            let mimetype = null;
            let type = 'image';

            if (msgInfo.hasBlob) {
                // 1. Si ya tiene Blob, extraerlo directamente!
                console.log(`🔍 Mensaje ${msgInfo.id} tiene Blob directo. Descargando...`);
                base64Data = await page.evaluate(async (blobUrl) => {
                    try {
                        const res = await fetch(blobUrl);
                        const blob = await res.blob();
                        const reader = new FileReader();
                        const base64Promise = new Promise((resolve) => {
                            reader.onloadend = () => resolve(reader.result.split(',')[1]);
                        });
                        reader.readAsDataURL(blob);
                        return await base64Promise;
                    } catch(e) { return null; }
                }, msgInfo.blobUrl);
                mimetype = msgInfo.tagName === 'video' ? 'video/mp4' : 'image/jpeg';
                type = msgInfo.tagName === 'video' ? 'video' : 'image';
            } else if (msgInfo.hasClickableImg) {
                // Verificar si ya excedió los intentos de click (evita bucles infinitos en fallas)
                const attempts = clickAttempts.get(msgInfo.id) || 0;
                if (attempts >= 3) {
                    continue;
                }
                clickAttempts.set(msgInfo.id, attempts + 1);

                // 2. Si NO tiene Blob (borroso o en álbum), forzar con LIGHTBOX!
                console.log(`🔍 Mensaje ${msgInfo.id} sin Blob (Intento ${attempts + 1}/3). Centrando y abriendo Lightbox...`);
                
                // Primero desplazar el mensaje al centro para asegurar visibilidad y desencadenar carga
                await page.evaluate((msgId) => {
                    const div = document.querySelector(`div[data-id="${msgId}"]`);
                    if (div) {
                        div.scrollIntoView({ block: 'center', behavior: 'instant' });
                    }
                }, msgInfo.id);
                await sleep(1500); // Esperar a que se desplace y WhatsApp intente descifrar el thumbnail

                // Hacer click en la imagen para abrir el visor de WhatsApp Web
                const clickRes = await page.evaluate((msgId) => {
                    const div = document.querySelector(`div[data-id="${msgId}"]`);
                    if (div) {
                        const clickable = div.querySelector('img');
                        if (clickable) {
                            clickable.click();
                            return true;
                        }
                    }
                    return false;
                }, msgInfo.id);

                if (clickRes) {
                    await sleep(3500); // Dar 3.5 segundos para cargar y descifrar la imagen

                    // Intentar extraer la imagen del Lightbox
                    const lightboxInfo = await page.evaluate(async () => {
                        const img = document.querySelector('div[role="dialog"] img[src^="blob:"]') ||
                                    document.querySelector('div[class*="viewer"] img[src^="blob:"]') ||
                                    Array.from(document.querySelectorAll('img[src^="blob:"]')).find(i => i.clientWidth > 500);
                        
                        const video = document.querySelector('div[role="dialog"] video[src^="blob:"]') ||
                                      document.querySelector('div[class*="viewer"] video[src^="blob:"]') ||
                                      Array.from(document.querySelectorAll('video[src^="blob:"]')).find(v => v.clientWidth > 500);
                        
                        const target = img || video;
                        if (target && target.src) {
                            try {
                                const res = await fetch(target.src);
                                const blob = await res.blob();
                                const reader = new FileReader();
                                const base64Promise = new Promise((resolve) => {
                                    reader.onloadend = () => resolve(reader.result.split(',')[1]);
                                });
                                reader.readAsDataURL(blob);
                                const base64 = await base64Promise;
                                return {
                                    found: true,
                                    base64,
                                    mimetype: blob.type,
                                    type: video ? 'video' : 'image'
                                };
                            } catch(e) {
                                return { found: false, error: e.message };
                            }
                        }
                        return { found: false, error: 'No media found in lightbox DOM' };
                    });

                    if (lightboxInfo.found) {
                        base64Data = lightboxInfo.base64;
                        mimetype = lightboxInfo.mimetype;
                        type = lightboxInfo.type;
                        console.log(`  ✅ Descifrado exitoso en Lightbox.`);
                    } else {
                        console.log(`  ⚠️ Lightbox no pudo descifrar: ${lightboxInfo.error}`);
                    }

                    // Cerrar Lightbox (Escape) SOLO si está realmente abierto
                    const isLightboxOpen = await page.evaluate(() => {
                        return !!(document.querySelector('div[role="dialog"]') || document.querySelector('div[class*="viewer"]'));
                    });
                    if (isLightboxOpen) {
                        await page.keyboard.press('Escape');
                        await sleep(1500); // Pausa de cierre
                    }
                }
            }

            // Si logramos obtener los datos base64, guardamos
            if (base64Data) {
                extractedIds.add(msgInfo.id);
                successes++;

                const ext = type === 'video' ? 'mp4' : (mimetype.includes('webp') ? 'webp' : 'jpg');
                const cleanId = msgInfo.id.replace(/[^a-zA-Z0-9_\-]/g, '');
                const fileName = `${cleanId}.${ext}`;
                const filePath = path.join(MEDIA_DIR, fileName);

                // Guardar localmente
                fs.writeFileSync(filePath, Buffer.from(base64Data, 'base64'));
                const sizeKb = Math.round(fs.statSync(filePath).size / 1024);
                console.log(`\n💚 [${extractedIds.size}/${trulyPendingIds.size}] ¡Rescatado!: ${fileName} (${sizeKb} KB)`);

                // Subir a GCS y sincronizar con backend
                try {
                    console.log(`  📤 Subiendo a Google Cloud Storage...`);
                    const gcsPath = `gs://${BUCKET_NAME}/media/${fileName}`;
                    execSync(`gcloud storage cp "${filePath}" "${gcsPath}"`, { stdio: 'ignore' });
                    console.log(`  ✅ Subido exitosamente.`);
                    
                    console.log(`  📡 Sincronizando con bot de producción...`);
                    const status = await hitEndpoint(`${BOT_BASE}/api/retry-media?id=${encodeURIComponent(msgInfo.id)}`);
                    console.log(`  ✅ Sincronizado (HTTP ${status}).`);
                } catch(err) {
                    console.log(`  ℹ️ Error al sincronizar: ${err.message}`);
                }
            }
        }

        if (round % 10 === 0 || divsInDom.length > 0) {
            console.log(`🔄 Ronda ${round}/${MAX_SCROLL_ROUNDS} | Faltantes extraídos: ${extractedIds.size}/${trulyPendingIds.size}`);
        }

        // Tomar screenshot de diagnóstico cada 20 rondas
        if (round % 20 === 0) {
            try {
                const ssPath = path.join(ARTIFACT_DIR, 'progressive_scroll.png');
                await page.screenshot({ path: ssPath });
                console.log(`📸 Screenshot de diagnóstico guardado en: progressive_scroll.png`);
            } catch(e) {
                console.log(`⚠️ Falló captura de screenshot: ${e.message}`);
            }
        }

        // Scroll progresivo hacia arriba: scrollTop -= 350
        await page.evaluate(() => {
            const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]') ||
                             document.querySelector('div[class*="chat-body"]') ||
                             document.querySelector('div[class*="copyable-area"]');
            if (chatPane) {
                chatPane.scrollBy(0, -350);
            }
        });

        // Espera de 2500ms para dar tiempo de render y descifrado
        await sleep(2500);
    }

    console.log('\n=============================================================');
    console.log('🎉   PROCESO DE RESCATE PROGRESIVO TERMINADO   🎉');
    console.log('=============================================================');
    console.log(`✅ Descargas Exitosas en esta sesión: ${successes}`);
    console.log(`📁 Directorio de salida: ${MEDIA_DIR}`);
    console.log('=============================================================\n');

    try { browser.close(); } catch(e) {}
    process.exit(0);
}

main().catch(err => {
    console.error('💥 Error Fatal:', err.message);
    process.exit(1);
});
