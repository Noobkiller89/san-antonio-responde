/**
 * wa_album_extractor.js
 * 🚀 EXTRACTOR DE MEDIA DE WHATSAPP WEB CON SOPORTE DE ÁLBUMES Y HASH MATCHING
 */

const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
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

const QUEUE_PATH = path.join(AUTH_DIR, 'media_retry_queue.json');
const ARTIFACT_DIR = './artifacts';

if (!fs.existsSync(MEDIA_DIR)) {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function getSha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('base64');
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
    console.log('   🚀 INICIANDO EXTRACTOR DE ÁLBUMES POR HASH MATCHING 🚀   ');
    console.log('=============================================================\n');

    // 1. Cargar cola de reintentos
    if (!fs.existsSync(QUEUE_PATH)) {
        console.error(`💥 Archivo de cola no encontrado: ${QUEUE_PATH}`);
        process.exit(1);
    }
    const queue = JSON.parse(fs.readFileSync(QUEUE_PATH, 'utf8'));

    // Cargar archivos ya rescatados para no procesar duplicados
    const rescuedFiles = fs.readdirSync(MEDIA_DIR);
    const rescuedBaseNames = new Set(rescuedFiles.map(f => path.basename(f, path.extname(f))));

    // Mapear mensajes faltantes
    const missingMessages = {};
    const parentToChildren = {};
    const standaloneMessages = new Set();
    const allPendingHashes = {}; // hash -> messageId

    for (const [qid, qmsg] of Object.entries(queue)) {
        const cleanId = qid.replace(/[^a-zA-Z0-9_\-]/g, '');
        if (rescuedBaseNames.has(cleanId)) continue;

        missingMessages[qid] = qmsg;
        
        const fileSha = qmsg.message?.imageMessage?.fileSha256 || qmsg.message?.videoMessage?.fileSha256;
        if (fileSha) {
            allPendingHashes[fileSha] = qid;
        }

        const assoc = qmsg.message?.messageContextInfo?.messageAssociation;
        if (assoc && assoc.associationType === 'MEDIA_ALBUM' && assoc.parentMessageKey?.id) {
            const parentId = assoc.parentMessageKey.id;
            if (!parentToChildren[parentId]) {
                parentToChildren[parentId] = [];
            }
            parentToChildren[parentId].push(qid);
        } else {
            standaloneMessages.add(qid);
        }
    }

    const totalMissing = Object.keys(missingMessages).length;
    console.log(`📊 Mensajes con multimedia faltante en la cola: ${totalMissing}`);
    console.log(`📁 Álbumes principales por procesar: ${Object.keys(parentToChildren).length}`);
    console.log(`📁 Mensajes independientes por procesar: ${standaloneMessages.size}`);

    if (totalMissing === 0) {
        console.log('🎉 ¡Todos los archivos ya han sido rescatados localmente!');
        process.exit(0);
    }

    const targetIdsInDom = [
        ...Object.keys(parentToChildren),
        ...Array.from(standaloneMessages)
    ];

    // 2. Abrir Chrome con Puppeteer
    console.log('\n🚀 Abriendo Chrome con perfil de WhatsApp Web...');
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

    // Hacer click inicial en el panel de mensajes
    await page.evaluate(() => {
        const pane = document.querySelector('div[data-testid="conversation-panel-messages"]');
        if (pane) pane.click();
    });

    // 4. Buscar y hacer click en el banner de mensajes anteriores
    console.log('⚡ Haciendo scroll up inicial para buscar el banner en el DOM...');
    await page.evaluate(() => {
        const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
        if (chatPane) chatPane.scrollTop = 0;
    });
    await sleep(3000);

    console.log('🔍 Buscando banner de sincronización de mensajes anteriores (nodo hoja)...');
    const bannerClicked = await page.evaluate(() => {
        const elements = Array.from(document.querySelectorAll('*'));
        const matches = elements.filter(el => {
            const text = el.textContent || '';
            return text.includes('mensajes anteriores de tu teléfono') && 
                   !Array.from(el.children).some(child => (child.textContent || '').includes('mensajes anteriores de tu teléfono'));
        });

        if (matches.length > 0) {
            matches[0].click();
            return true;
        }
        return false;
    });

    if (bannerClicked) {
        console.log('✅ Banner de mensajes anteriores clickeado. Esperando 15 segundos para sincronización...');
        await sleep(15000);
    } else {
        console.log('ℹ️ No se detectó el banner de sincronización.');
    }

    // 5. Bucle de scroll progresivo
    console.log('⚡ Iniciando scroll progresivo y rescate por Lightbox + Hash Matching...');
    let successes = 0;
    const processedTargetIds = new Set();
    const processedSha256s = new Set();
    const MAX_SCROLL_ROUNDS = 500;
    let round = 0;
    let lastScrollTop = -1;
    let stuckCount = 0;

    let pageObj = page;

    while (round < MAX_SCROLL_ROUNDS && successes < totalMissing) {
        try {
            round++;

            // Asegurarse de que el chat esté abierto
            const isChatOpen = await pageObj.evaluate(() => {
                return !!document.querySelector('div[data-testid="conversation-panel-messages"]');
            });
            if (!isChatOpen) {
                console.log('⚠️ Chat cerrado detectado. Reabriendo...');
                await pageObj.click('span[title="SAN ANTONIO RESPONDE"]');
                await sleep(4000);
            }

            // Obtener estado del scroll
            const scrollInfo = await pageObj.evaluate(() => {
                const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                if (chatPane) {
                    return {
                        found: true,
                        scrollTop: chatPane.scrollTop,
                        scrollHeight: chatPane.scrollHeight
                    };
                }
                return { found: false };
            });

            if (scrollInfo.found) {
                if (scrollInfo.scrollTop === lastScrollTop) {
                    stuckCount++;
                } else {
                    stuckCount = 0;
                }
                lastScrollTop = scrollInfo.scrollTop;

                // Tomar screenshot de diagnóstico cada 10 rondas
                if (round % 10 === 0) {
                    try {
                        const ssPath = path.join(ARTIFACT_DIR, `scroll_round_${round}.png`);
                        await pageObj.screenshot({ path: ssPath });
                        console.log(`📸 [SCROLL] Ronda ${round} | Posición: ${scrollInfo.scrollTop} / ${scrollInfo.scrollHeight} | Rescatados: ${successes}/${totalMissing} | Screenshot: scroll_round_${round}.png`);
                    } catch(e) {
                        console.log(`[SCROLL] Ronda ${round} | Posición: ${scrollInfo.scrollTop} / ${scrollInfo.scrollHeight} | Rescatados: ${successes}/${totalMissing}`);
                    }
                }

                // Buscar y hacer click en el banner de sincronización de mensajes anteriores si aparece en el DOM
                const loopBannerClicked = await pageObj.evaluate(() => {
                    const elements = Array.from(document.querySelectorAll('*'));
                    const matches = elements.filter(el => {
                        const text = el.textContent || '';
                        return text.includes('mensajes anteriores de tu teléfono') && 
                               !Array.from(el.children).some(child => (child.textContent || '').includes('mensajes anteriores de tu teléfono'));
                    });

                    if (matches.length > 0) {
                        matches[0].click();
                        return true;
                    }
                    return false;
                });

                if (loopBannerClicked) {
                    console.log('✅ ¡Banner de mensajes anteriores detectado y clickeado! Esperando 15 segundos para sincronización...');
                    try {
                        await pageObj.screenshot({ path: path.join(ARTIFACT_DIR, `banner_clicked_round_${round}.png`) });
                    } catch (e) {}
                    await sleep(15000);
                    stuckCount = 0;
                }

                // Si está atascado, forzar con PageUp y scroll directo
                if (stuckCount > 3) {
                    console.log('⚠️ Scroll atascado detectado. Forzando re-enfoque y scroll de vaivén...');
                    await pageObj.evaluate(() => {
                        const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                        if (chatPane) {
                            chatPane.click();
                            // Desplazar un poco hacia abajo para re-disparar listeners
                            chatPane.scrollTop = Math.min(chatPane.scrollHeight, chatPane.scrollTop + 300);
                        }
                    });
                    await sleep(1500);
                    await pageObj.keyboard.press('PageUp');
                    await pageObj.evaluate(() => {
                        const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                        if (chatPane) {
                            chatPane.scrollTop = Math.max(0, chatPane.scrollTop - 1000);
                        }
                    });
                    stuckCount = 0;
                    await sleep(2000);
                }
            }

            // Buscar mensajes relevantes en el DOM actual
            const targetsInDom = await pageObj.evaluate((targets) => {
                const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                if (!chatPane) return [];
                const paneRect = chatPane.getBoundingClientRect();

                const divs = Array.from(document.querySelectorAll('div[data-id]'));
                return divs
                    .filter(div => {
                        const id = div.getAttribute('data-id');
                        if (!targets.includes(id)) return false;
                        
                        // Asegurar que está visible verticalmente en el contenedor del chat
                        const rect = div.getBoundingClientRect();
                        return (rect.bottom >= paneRect.top && rect.top <= paneRect.bottom);
                    })
                    .map(div => ({
                        id: div.getAttribute('data-id'),
                        hasImg: !!div.querySelector('img')
                    }));
            }, targetIdsInDom);

            // Procesar los objetivos del DOM actual
            for (const target of targetsInDom) {
                if (processedTargetIds.has(target.id)) continue;
                processedTargetIds.add(target.id);

                console.log(`\n🎯 Encontrado elemento objetivo en DOM: ${target.id}`);
                
                // Centrar el elemento en el viewport
                await pageObj.evaluate((msgId) => {
                    const div = document.querySelector(`div[data-id="${msgId}"]`);
                    if (div) div.scrollIntoView({ block: 'center', behavior: 'instant' });
                }, target.id);
                await sleep(1500);

                // Intentar hacer click para abrir Lightbox
                const clicked = await pageObj.evaluate((msgId) => {
                    const div = document.querySelector(`div[data-id="${msgId}"]`);
                    if (div) {
                        const clickable = div.querySelector('img') || div.querySelector('[class*="media"]') || div;
                        if (clickable) {
                            clickable.click();
                            return true;
                        }
                    }
                    return false;
                }, target.id);

                if (!clicked) {
                    console.log(`  ⚠️ No se pudo hacer click en el elemento ${target.id}`);
                    continue;
                }

                console.log('  👆 Lightbox clickeado. Esperando apertura...');
                await sleep(4000);

                // Determinar si es álbum o standalone
                const isAlbum = parentToChildren[target.id] !== undefined;
                const maxSlides = isAlbum ? 10 : 1;

                console.log(`  🔍 Procesando visor de Lightbox (maxSlides=${maxSlides})...`);

                for (let slide = 1; slide <= maxSlides; slide++) {
                    // Extraer el media del Lightbox
                    const lightboxInfo = await pageObj.evaluate(async () => {
                        const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
                        
                        for (let attempt = 0; attempt < 8; attempt++) {
                            const img = document.querySelector('div[role="dialog"] img[src^="blob:"]') ||
                                        document.querySelector('div[class*="viewer"] img[src^="blob:"]') ||
                                        Array.from(document.querySelectorAll('img[src^="blob:"]')).find(i => i.clientWidth > 400);

                            const video = document.querySelector('div[role="dialog"] video[src^="blob:"]') ||
                                          document.querySelector('div[class*="viewer"] video[src^="blob:"]') ||
                                          Array.from(document.querySelectorAll('video[src^="blob:"]')).find(v => v.clientWidth > 400);

                            const targetMedia = img || video;
                            if (targetMedia && targetMedia.src) {
                                try {
                                    const res = await fetch(targetMedia.src);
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
                            await delay(800);
                        }
                        return { found: false, error: 'Timeout esperando carga de media en Lightbox' };
                    });

                    if (lightboxInfo.found) {
                        const buffer = Buffer.from(lightboxInfo.base64, 'base64');
                        const sha256 = getSha256(buffer);

                        if (processedSha256s.has(sha256)) {
                            console.log(`  Slide [${slide}]: Hash ya procesado en esta sesión.`);
                        } else {
                            processedSha256s.add(sha256);
                            
                            // Intentar hacer match con la cola por SHA-256
                            const matchedId = allPendingHashes[sha256];
                            if (matchedId) {
                                console.log(`  💚 Slide [${slide}]: ¡MATCH HASH ENCONTRADO! -> ID: ${matchedId}`);
                                
                                const ext = lightboxInfo.type === 'video' ? 'mp4' : (lightboxInfo.mimetype.includes('webp') ? 'webp' : 'jpg');
                                const cleanId = matchedId.replace(/[^a-zA-Z0-9_\-]/g, '');
                                const fileName = `${cleanId}.${ext}`;
                                const filePath = path.join(MEDIA_DIR, fileName);

                                // Guardar archivo
                                fs.writeFileSync(filePath, buffer);
                                const sizeKb = Math.round(fs.statSync(filePath).size / 1024);
                                console.log(`    💾 Guardado: ${fileName} (${sizeKb} KB)`);

                                // Subir a GCS y sincronizar
                                try {
                                    console.log(`    📤 Subiendo a Google Cloud Storage...`);
                                    const gcsPath = `gs://${BUCKET_NAME}/media/${fileName}`;
                                    execSync(`gcloud storage cp "${filePath}" "${gcsPath}"`, { stdio: 'ignore' });
                                    console.log(`    ✅ Subido a GCS.`);

                                    console.log(`    📡 Sincronizando con el bot de producción...`);
                                    const status = await hitEndpoint(`${BOT_BASE}/api/retry-media?id=${encodeURIComponent(matchedId)}`);
                                    console.log(`    ✅ Sincronizado (HTTP ${status}).`);
                                    successes++;
                                } catch(err) {
                                    console.log(`    ℹ️ Error de subida/sincro: ${err.message}`);
                                }
                            } else {
                                console.log(`  Slide [${slide}]: Hash ${sha256.slice(0, 10)}... no coincide con ningún archivo pendiente.`);
                            }
                        }
                    } else {
                        console.log(`  ⚠️ Slide [${slide}]: ${lightboxInfo.error}`);
                    }

                    // Si es un álbum y hay más slides, navegar a la derecha
                    if (isAlbum && slide < maxSlides) {
                        await pageObj.keyboard.press('ArrowRight');
                        await sleep(2500); // Esperar que cargue el siguiente slide
                    }
                }

                // Cerrar el Lightbox
                const isLightboxOpen = await pageObj.evaluate(() => {
                    return !!(document.querySelector('div[role="dialog"]') || document.querySelector('div[class*="viewer"]'));
                });
                if (isLightboxOpen) {
                    await pageObj.keyboard.press('Escape');
                    await sleep(1500);
                }
            }

            // Scroll progresivo hacia arriba
            await pageObj.evaluate(() => {
                const chatPane = document.querySelector('div[data-testid="conversation-panel-messages"]');
                if (chatPane) {
                    chatPane.scrollBy(0, -800);
                }
            });
            await sleep(2500);
        } catch (err) {
            console.log(`⚠️ Excepción en ronda ${round}: ${err.message}`);
            if (err.message.includes('detached') || err.message.includes('context') || err.message.includes('Execution context')) {
                console.log('🔄 Re-obteniendo referencia de la página activa y reintentando en 3s...');
                await sleep(3000);
                try {
                    const pages = await browser.pages();
                    pageObj = pages[0] || pageObj;
                } catch(pe) {
                    console.log(`⚠️ Falló recuperar páginas: ${pe.message}`);
                }
            }
        }
    }

    console.log('\n=============================================================');
    console.log('🎉   PROCESO DE RESCATE POR HASH COMPLETADO   🎉');
    console.log('=============================================================');
    console.log(`✅ Archivos rescatados en esta sesión: ${successes}`);
    console.log(`📁 Directorio local de media: ${MEDIA_DIR}`);
    console.log('=============================================================\n');

    try { browser.close(); } catch(e) {}
    process.exit(0);
}

main().catch(err => {
    console.error('💥 Error Fatal en la Ejecución:', err.message);
    process.exit(1);
});
