const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeInMemoryStore, downloadMediaMessage, Browsers } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const QRCode = require('qrcode');

// Cargar variables de entorno desde .env
try {
    const dotenv = require('dotenv');
    dotenv.config();
    dotenv.config({ path: path.join(__dirname, '../../.env') });
    dotenv.config({ path: path.join(__dirname, '.env') });
} catch (e) {
    console.warn('[WARN] No se pudo cargar dotenv:', e.message);
}

// CONFIGURACIÓN — todos los puertos vienen de variables de entorno (Optimus las inyecta)
const TARGET       = (process.env.WHATSAPP_GROUP_NAME || 'san antonio responde').toLowerCase();
const AUTH_DIR     = process.env.AUTH_DIR || './.baileys_auth';
const MEDIA_DIR    = path.join(process.env.AUTH_DIR || './.baileys_auth', 'media');
// Todos los archivos de estado van al volumen GCS para sobrevivir reinicios
const DATA_DIR     = AUTH_DIR; // En Cloud Run: /app/.baileys_auth (GCS)
const OUTPUT_FILE  = path.join(DATA_DIR, 'baileys_messages.json');
const BOT_PHONE_NUMBER = process.env.BOT_PHONE_NUMBER || '';

// Prevenir caídas por errores de File System (Común en Windows con Baileys)
process.on('uncaughtException', (err) => {
    console.error('[CRITICAL] Uncaught Exception:', err);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('[CRITICAL] Unhandled Rejection at:', promise, 'reason:', reason);
});

// LIMPIEZA DE BASURA DE BAILEYS (cada 6 horas) — solo pre-keys y sessions antiguas
const PROTECTED_FILES = new Set([
    'creds.json', 'baileys_messages.json', 'lid_map.json',
    'dm_counter.json', 'baileys_dms.json', 'pushed_reports.json', 'incidents_state.json',
    'media_retry_queue.json'
]);
setInterval(() => {
    try {
        if (!fs.existsSync(AUTH_DIR)) return;
        const files = fs.readdirSync(AUTH_DIR);
        let count = 0;
        const now = Date.now();
        files.forEach(f => {
            if (PROTECTED_FILES.has(f)) return; // Nunca borrar estado crítico
            if (f === 'media') return;           // Nunca borrar imágenes
            const fp = path.join(AUTH_DIR, f);
            try {
                const stat = fs.statSync(fp);
                if (stat.isDirectory()) return;  // No borrar subdirectorios
                if (now - stat.mtimeMs > 24 * 60 * 60 * 1000) {
                    fs.unlinkSync(fp);
                    count++;
                }
            } catch(e) {}
        });
        if (count > 0) console.log(`[LIMPIEZA] ${count} archivos pre-key/session antiguos eliminados.`);
    } catch(e) {}
}, 6 * 60 * 60 * 1000);

const PORT         = parseInt(process.env.BOT_PORT  || process.env.PORT || '2001');
const BACKEND_URL  = process.env.BACKEND_URL || 'http://localhost:2002';
const isDev        = process.env.NODE_ENV === 'development' || !process.env.NODE_ENV;
const ADMIN_PASS   = process.env.BOT_ADMIN_PASSWORD || (isDev ? 'change-me-dev-only' : undefined);
const botName      = 'San Antonio Responde';

// DIRECTORIOS
if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });

// ESTADO GLOBAL
let sock          = null;
let targetJid     = 'YOUR_GROUP_ID@g.us';
let reconnectAttempts = 0;
let lastSuccessfulConnect = 0;
let allMessages   = {};
let groupNames    = {};
let qrReceived    = false;
let latestQr      = '';
let pairingCode   = '';
let sockReady     = false;
let cancelPendingReplies = false;
const statusLog   = ['Motor listo. Esperando vinculación...'];
const memberMap   = {}; 
const userPushTimers = new Map();

let activeGroupingRules = {
    gap: 900,
    splitCat: false,
    splitLoc: true
};

// ── MAPA LID PERSISTENTE (WhatsApp Multi-device: @lid -> numero real) ───────
const LID_MAP_FILE = path.join(DATA_DIR, 'lid_map.json');
let lidMap = {};
try { lidMap = JSON.parse(fs.readFileSync(LID_MAP_FILE, 'utf8')); } catch(_) {}
function saveLidMap() {
    fs.writeFileSync(LID_MAP_FILE, JSON.stringify(lidMap, null, 2));
}
function resolveLid(jid) {
    if (!jid) return jid;
    if (jid.endsWith('@lid') && lidMap[jid]) return lidMap[jid] + '@s.whatsapp.net';
    return jid;
}

function makeRequest({ method = 'GET', url, headers = {}, body = null, timeout = 8000 }) {
    return new Promise((resolve) => {
        try {
            const parsedUrl = new URL(url);
            const isHttps = parsedUrl.protocol === 'https:';
            const client = isHttps ? https : http;
            
            const reqHeaders = { ...headers };
            let payload = null;
            if (body) {
                payload = typeof body === 'string' ? body : JSON.stringify(body);
                reqHeaders['Content-Type'] = reqHeaders['Content-Type'] || 'application/json';
                reqHeaders['Content-Length'] = Buffer.byteLength(payload);
            }

            const options = {
                hostname: parsedUrl.hostname,
                port: parsedUrl.port ? parseInt(parsedUrl.port) : (isHttps ? 443 : 80),
                path: parsedUrl.pathname + parsedUrl.search,
                method: method.toUpperCase(),
                headers: reqHeaders
            };

            const req = client.request(options, res => {
                let rawData = '';
                res.on('data', chunk => rawData += chunk);
                res.on('end', () => {
                    resolve({
                        statusCode: res.statusCode,
                        headers: res.headers,
                        body: rawData
                    });
                });
            });

            req.on('error', (err) => {
                console.error(`[REQUEST ERROR] to ${url}:`, err.message);
                resolve({ statusCode: 500, body: '', error: err });
            });

            req.setTimeout(timeout, () => {
                req.destroy();
                resolve({ statusCode: 408, body: '', error: new Error('Timeout') });
            });

            if (payload) {
                req.write(payload);
            }
            req.end();
        } catch (e) {
            console.error(`[REQUEST EXCEPTION] to ${url}:`, e.message);
            resolve({ statusCode: 500, body: '', error: e });
        }
    });
}

// Sync incidents from backend to help with memory/deduplication
let backendIncidents = [];
async function syncBackendIncidents() {
    try {
        const res = await makeRequest({
            method: 'GET',
            url: `${BACKEND_URL}/api/incidentes`
        });
        if (res.statusCode === 200 && res.body) {
            const parsed = JSON.parse(res.body);
            if (Array.isArray(parsed)) {
                backendIncidents = parsed;
            }
        }
    } catch(e) {
        addLog(`❌ Error sincronizando backend: ${e.message}`);
    }
}
setInterval(syncBackendIncidents, 60000); // Cada minuto
syncBackendIncidents(); // Carga inicial
console.log(`[BOOT] OUTPUT_FILE: ${OUTPUT_FILE}`);
if (fs.existsSync(OUTPUT_FILE)) {
    try {
        const saved = JSON.parse(fs.readFileSync(OUTPUT_FILE));
        allMessages[saved.jid] = saved.messages || [];
        groupNames[saved.jid] = saved.name;
        targetJid = saved.jid;
        deduplicateMessages(targetJid);
        console.log(`[BOOT] Cargados ${(allMessages[targetJid]||[]).length} mensajes del grupo ${saved.name} (${saved.jid})`);
    } catch(e) { console.error(`[BOOT] ERROR cargando mensajes: ${e.message}`); }
} else {
    console.log('[BOOT] No hay baileys_messages.json guardado en GCS aun.');
}

// ── DM COUNTER (para IDs anónimos) ───────────────────────────────
let dmReportCounter = (() => {
    try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'dm_counter.json'))).count || 0; } catch(_) { return 0; }
})();
function saveDmCounter() { fs.writeFileSync(path.join(DATA_DIR, 'dm_counter.json'), JSON.stringify({ count: dmReportCounter })); }

const DM_HISTORY_FILE = path.join(DATA_DIR, 'baileys_dms.json');
function saveDmHistory() {
    deduplicateMessages('dm');
    fs.writeFileSync(DM_HISTORY_FILE, JSON.stringify(allMessages['dm'] || [], null, 2));
}
if (fs.existsSync(DM_HISTORY_FILE)) {
    try { 
        allMessages['dm'] = JSON.parse(fs.readFileSync(DM_HISTORY_FILE)); 
        deduplicateMessages('dm');
    } catch(e) { allMessages['dm'] = []; }
}

// ── BUFFER DE DMs (agrupa texto+foto+ubicación del mismo usuario) ─
const dmBuffer = new Map();

// Almacena un DM en historial sin procesar (para sync de historial)
function storeDmToHistory(m) {
    if (m.key.fromMe) return; // Nunca almacenar mensajes propios del bot
    const senderJid = m.key.remoteJid;
    if (!senderJid) return;
    const content = getMessageContent(m.message);
    const text = content?.conversation ||
                 content?.extendedTextMessage?.text ||
                 content?.imageMessage?.caption ||
                 content?.videoMessage?.caption ||
                 content?.documentMessage?.caption || '';
    const hasMedia = !!(content?.imageMessage || content?.videoMessage || content?.documentMessage);
    const hasAudio = !!(content?.audioMessage);
    const hasSticker = !!(content?.stickerMessage);
    const hasLocation = !!(content?.locationMessage);
    // Guardar cualquier DM — aunque sea sticker, audio o protocolar desconocido
    const msgType = !content ? 'desconocido'
        : text ? 'texto' : hasMedia ? 'media' : hasAudio ? 'audio'
        : hasSticker ? 'sticker' : hasLocation ? 'ubicacion' : 'otro';
    if (!allMessages['dm']) allMessages['dm'] = [];
    const rawTs = m.messageTimestamp;
    const ts = rawTs && typeof rawTs === 'object' ? (rawTs.low || rawTs.toNumber?.() || 0) : (rawTs || 0);
    const mObj = {
        id: m.key.id,
        timestamp: ts,
        numero: senderJid.endsWith('@lid')
            ? (lidMap[senderJid] || senderJid.split('@')[0])
            : senderJid.split('@')[0].split(':')[0],
        body: text || `[${msgType}]`,
        hasMedia: hasMedia || hasAudio || hasSticker,
        isDm: true
    };
    if (!allMessages['dm'].find(x => x.id === m.key.id)) {
        allMessages['dm'].push(mObj);
        if (allMessages['dm'].length > 1000) allMessages['dm'].shift();
    }
}

async function handleDm(m, silent = false) {
    if (!sock || !sockReady) return;
    const rawJid = m.key.remoteJid;
    // Resolver @lid al número real si es posible para logs y BD
    const phoneNum = rawJid.endsWith('@lid') ? (lidMap[rawJid] || rawJid.split('@')[0]) : rawJid.split('@')[0];
    const senderJid = rawJid; // Usar siempre rawJid para el envío de mensajes de respuesta directos
    addLog(`📥 Procesando DM de +${phoneNum}`);
    const content   = getMessageContent(m.message);
    if (!content) {
        addLog(`⚠️ DM sin contenido procesable`);
        return;
    }

    const text = content?.conversation
              || content?.extendedTextMessage?.text
              || content?.imageMessage?.caption
              || content?.videoMessage?.caption
              || content?.documentMessage?.caption
              || '';

    // ── COMANDO DE DIAGNÓSTICO RÁPIDO ──
    const cleanText = text.trim().toLowerCase();
    if (cleanText === '!ping' || cleanText === 'ping') {
        if (!silent) {
            await sock.sendMessage(rawJid, { text: '🏓 *¡Pong!* El bot de *San Antonio Responde* está activo, conectado y respondiendo correctamente. Realtime WebSocket: OK.' });
            addLog(`🏓 Pong enviado a +${phoneNum}`);
        }
        return;
    }

    // Sin contenido reconocible: enviar bienvenida SOLO si es un DM nuevo (no historial)
    const hasAnyContent = text ||
        content?.imageMessage || content?.locationMessage || content?.videoMessage ||
        content?.audioMessage || content?.stickerMessage || content?.documentMessage;
    if (!hasAnyContent) {
        if (!silent) {
            await sock.sendMessage(senderJid, { text:
                '👋 ¡Hola! Soy el bot de *San Antonio Responde*.\n\n' +
                'Para reportar un incidente envíame:\n' +
                '1?⃣ *Descripción* del problema\n' +
                '2?⃣ 📷 *Foto* (opcional)\n' +
                '3?⃣ ? *Ubicación* (pin de WhatsApp o link de Google Maps)\n\n' +
                'Tu número *NO será compartido*. El reporte será anónimo. ¡Gracias! ??'
            });
        }
        return;
    }

    if (!dmBuffer.has(senderJid)) {
        dmBuffer.set(senderJid, { msgIds: [], texts: new Map(), hasMedia: false, hasCoords: false, lastMsg: m, mediaMsg: null, timer: null });
    }
    const buf = dmBuffer.get(senderJid);
    buf.msgIds.push(m.key.id);

    // Almacenar en historial para administración (pestaña DM)
    if (!allMessages['dm']) allMessages['dm'] = [];
    const rawTs2 = m.messageTimestamp;
    const ts2 = rawTs2 && typeof rawTs2 === 'object' ? (rawTs2.low || rawTs2.toNumber?.() || 0) : (rawTs2 || 0);
    const mObj = {
        id: m.key.id,
        timestamp: ts2,
        numero: senderJid.split('@')[0].split(':')[0],
        body: text,
        hasMedia: !!(content?.imageMessage || content?.videoMessage),
        isDm: true
    };
    if (!allMessages['dm'].find(x => x.id === m.key.id)) {
        allMessages['dm'].push(mObj);
        if (allMessages['dm'].length > 500) allMessages['dm'].shift();
        saveDmHistory();
    }

    if (buf.timer) clearTimeout(buf.timer);
    buf.lastMsg = m;
    if (text) buf.texts.set(m.key.id, text);
    if (content?.imageMessage || content?.videoMessage) {
        buf.hasMedia = true;
        buf.mediaMsg = m; // guardar el mensaje con foto específicamente
    }
    if (content?.locationMessage) {
        const loc = content.locationMessage;
        buf.texts.set(m.key.id, `📍 https://www.google.com/maps?q=${loc.degreesLatitude},${loc.degreesLongitude}`);
        buf.hasCoords = true;
    }

    buf.timer = setTimeout(async () => {
        dmBuffer.delete(senderJid);
        const fullText = Array.from(buf.texts.values()).join(' | ');
        const numero   = senderJid.split('@')[0].split(':')[0];
        
        let tipo = 'otro';
        let urgencia = 'media';
        let coords = null;
        let zona = fullText.substring(0, 80);
        let desc = fullText;

        // Intentar detección con IA Kernel
        try {
            const isProd = process.env.NODE_ENV === 'production';
            const iaUrlStr = isProd ? BACKEND_URL : (process.env.IA_KERNEL_URL || 'http://localhost:2005');
            const iaPath = isProd ? '/api/ia/parse' : '/api/parse';
            
            const iaResObj = await makeRequest({
                method: 'POST',
                url: `${iaUrlStr}${iaPath}`,
                body: { texto: fullText }
            });

            let iaRes = null;
            if (iaResObj.statusCode === 200 && iaResObj.body) {
                iaRes = JSON.parse(iaResObj.body);
            }

            if (iaRes && iaRes.es_reporte) {
                tipo     = iaRes.tipo_evento;
                urgencia = iaRes.urgencia || 'media';
                zona     = iaRes.ubicacion_texto || zona;
                desc     = iaRes.descripcion_hechos || desc;
                if (iaRes.coordenadas?.lat) {
                    coords = { lat: iaRes.coordenadas.lat, lng: iaRes.coordenadas.lng };
                }
            } else {
                // Fallback a regex local
                coords = await extractCoords(fullText);
                tipo   = detectTipo(fullText) || 'incidente';
            }
        } catch (e) {
            // Fallback total
            coords = await extractCoords(fullText);
            tipo   = detectTipo(fullText) || 'incidente';
        }

        dmReportCounter++;
        saveDmCounter();
        const reportId = String(dmReportCounter).padStart(4, '0');
        // Usar el mensaje con foto si existe, no el último (que podría ser texto/ubicación)
        const parsed = await parseAndDownloadMsg(buf.mediaMsg || buf.lastMsg);

        const payload = {
            tipo_evento:       tipo,
            ubicacion_texto:   zona,
            descripcion:       desc,
            urgencia:          urgencia,
            origen:            'whatsapp_dm',
            numero_reportante: numero,
            ...(coords ? { lat: coords.lat, lng: coords.lng } : {}),
            ...(parsed.media ? { foto_url: `${BOT_PUBLIC_URL || ('http://localhost:' + PORT)}${parsed.media}` } : {})
        };
        const resObj = await postToBackend('/api/incidentes/add_manual', payload);
        if (resObj.statusCode === 200 || resObj.statusCode === 201) {
            const backendId = resObj.data?.id;
            const key = `${numero}:${parsed.timestamp}`;
            setState(key, { backend_incident_id: backendId });
            for (const mid of buf.msgIds) {
                setState(mid, { backend_incident_id: backendId });
            }
            addLog(`DM consolidado en backend: ID ${backendId}`);
        }
        await syncBackendIncidents();

        if (!silent) {
            // ── SISTEMA DE RESPUESTAS AUTOMÁTICAS DINÁMICAS ──
            let respuesta = `✅ *Reporte #${reportId} recibido.*\n\nTu reporte de *${tipo.replace('_',' ')}* ha sido registrado de forma anónima.\n\nGracias por contribuir a San Antonio Responde. 🗺️`;
            if (tipo === 'seguridad' || tipo === 'robo' || tipo === 'asalto') {
                respuesta = `🚨 *SAR SEGURIDAD — Reporte #${reportId}*\n\nHemos recibido tu alerta de seguridad. Tu reporte ha sido derivado de inmediato al mapa táctico policial.\n\n⚠️ *Si estás en peligro inminente, por favor llama al 911 ahora.*`;
            } else if (tipo === 'vif') {
                respuesta = `💜 *SAR ATENCIÓN VIF — Reporte #${reportId}*\n\nHemos recibido tu reporte. Esta información es tratada con absoluta confidencialidad y encriptación de grado militar.\n\nNuestro equipo de seguridad ciudadana priorizará la vigilancia en la zona. *No estás sola/o.*`;
            } else if (tipo === 'incendio' || tipo === 'fuga_gas' || tipo === 'explosion') {
                respuesta = `🔥 *EMERGENCIA — Reporte #${reportId}*\n\nHemos registrado el evento para el Cuerpo de Bomberos.\n\n‼ *RECUERDA:* Este bot es un sistema de soporte comunitario. En caso de riesgo vital, debes comunicarte prioritariamente con el *911*.`;
            } else if (urgencia === 'critica' || urgencia === 'alta') {
                respuesta = `🚨 *REPORTE CRÍTICO #${reportId}*\n\nDetectamos que este asunto es de ALTA PRIORIDAD. El reporte ha sido marcado con alerta roja en todos nuestros paneles de control.\n\nEstamos procesando la información.`;
            }
            // Publicar confirmación directamente EN EL GRUPO
            if (targetJid && sock) {
                const groupResponse = `✅ *San Antonio Responde:* Nuevo reporte #${reportId} (*${tipo.replace('_',' ').toUpperCase()}*) registrado y sincronizado en el mapa comunitario. 🗺️\n📍 Ubicación: ${zona}\nVer en vivo: https://sanantonioresponde.org`;
                await sock.sendMessage(targetJid, { text: groupResponse });
                addLog(`📣 Confirmación de reporte #${reportId} publicada EN EL GRUPO ${targetJid}`);
            }
        } else {
            addLog(`📦 Reporte histórico #${reportId} (${tipo}) procesado en silencio.`);
        }
    }, 2000);
}

// ── PIPELINE 1: MENSAJES DEL GRUPO (todos los grupos) ─────────────
const handleGroupMsg = async (m, jid) => {
    // Almacena mensajes de CUALQUIER grupo por su JID como clave.
    // CR?TICO: messaging-history.set llega antes de que targetJid esté seteado
    // (race condition). El display filtra por allMessages[targetJid] correctamente.
    if (!jid || !jid.endsWith('@g.us')) return;
    if (!allMessages[jid]) allMessages[jid] = [];
    
    // Si ya existe en memoria, verificar si el nuevo mensaje tiene media y el guardado no
    const existingIdx = allMessages[jid].findIndex(x => x.id === m.key.id);
    if (existingIdx > -1) {
        const content = getMessageContent(m.message);
        const hasMedia = !!(content?.imageMessage || content?.videoMessage || content?.documentMessage);
        if (hasMedia && !allMessages[jid][existingIdx].media) {
            addLog(`📸 Media encontrada en mensaje existente ${m.key.id}, descargando...`);
            const parsed = await parseAndDownloadMsg(m);
            allMessages[jid][existingIdx].media = parsed.media;
            allMessages[jid][existingIdx].hasMedia = parsed.hasMedia;
            saveToFile(jid, groupNames[jid], allMessages[jid]);
        }
        return;
    }
    
    const parsed = await parseAndDownloadMsg(m);
    const isDup = allMessages[jid].some(x =>
        x.id === parsed.id ||
        (parsed.body && parsed.body.trim() !== '' &&
         x.numero === parsed.numero &&
         x.body   === parsed.body   &&
         Math.abs(x.timestamp - parsed.timestamp) < 5)
    );
    const tieneContenido = parsed.body || parsed.media || parsed.hasMedia;
    const esMiembro = parsed.numero && parsed.numero !== 'Sistema';
    if (!isDup && (tieneContenido || esMiembro)) {
        allMessages[jid].push(parsed);
        // Solo auto-push al mapa si es el grupo activo
        if (jid === targetJid) {
            schedulePushForUser(jid, parsed.numero);
        }
        saveToFile(jid, groupNames[jid], allMessages[jid]);

        // Responder confirmación automática en el grupo cuando entra cualquier mensaje de reporte o novedad
        if (tieneContenido && sock && !m.key.fromMe) {
            try {
                const catName = (detectTipo(parsed.body) || 'incidente').replace(/_/g, ' ').toUpperCase();
                const confirmText = `✅ *San Antonio Responde:* Reporte (*${catName}*) registrado y sincronizado en el mapa comunitario. 🗺️\nVer en vivo: https://sanantonioresponde.org`;
                
                try {
                    await sock.sendMessage(jid, { react: { text: '📍', key: m.key } });
                } catch(re) {}

                try {
                    await sock.sendMessage(jid, { text: confirmText }, { quoted: m });
                } catch(qe) {
                    await sock.sendMessage(jid, { text: confirmText });
                }
                addLog(`💬 Confirmación automática enviada al grupo ${groupNames[jid]||jid} para reporte de +${parsed.numero}`);
            } catch(e) {
                addLog(`⚠️ Error enviando confirmación en grupo: ${e.message}`);
            }
        }
    }
};

// ── HANDLER UNIFICADO — enruta a cada pipeline ────────────────────
const handleMsgs = async ({ messages }) => {
    try {
        for (const m of messages) {
            if (!m.key || !m.key.remoteJid) continue;
            if (m.key.fromMe) continue; // Nunca procesar mensajes propios
            const jid = m.key.remoteJid;
            const content = getMessageContent(m.message);

            // Gestión de eliminaciones
            if (content?.protocolMessage?.type === 0 || content?.protocolMessage?.type === 5) {
                const deleteId = content.protocolMessage.key?.id;
                if (allMessages[jid]) {
                    allMessages[jid] = allMessages[jid].filter(x => x.id !== deleteId);
                    saveToFile(jid, groupNames[jid], allMessages[jid]);
                }
                continue;
            }

            // Gestión de ediciones (protocolMessage type 14)
            if (content?.protocolMessage?.type === 14) {
                const targetId = content.protocolMessage.key?.id;
                const editedContent = getMessageContent(content.protocolMessage.editedMessage);
                if (targetId && editedContent) {
                    const { text: editedText, hasLoc, lat, lng } = extractTextAndCoordsFromMessage(editedContent);

                    // 1. Si es del grupo target: actualizar en allMessages
                    if (jid.endsWith('@g.us')) {
                        if (allMessages[jid]) {
                            const idx = allMessages[jid].findIndex(x => x.id === targetId);
                            if (idx > -1) {
                                allMessages[jid][idx].body = editedText || allMessages[jid][idx].body;
                                if (hasLoc && lat && lng) {
                                    const key = `${allMessages[jid][idx].numero}:${allMessages[jid][idx].timestamp}`;
                                    setState(key, { resolved_lat: lat, resolved_lng: lng, resolved_source: 'whatsapp_location' });
                                }
                            } else {
                                let candidate = m.participant || m.key.participant || '';
                                if (candidate) candidate = resolveLid(candidate);
                                let numero = memberMap[candidate];
                                if (!numero && candidate) numero = candidate.split('@')[0].split(':')[0];
                                const ts = m.messageTimestamp ? (m.messageTimestamp.low || m.messageTimestamp) : Math.floor(Date.now()/1000);
                                
                                const parsedMock = {
                                    id: targetId,
                                    numero: numero || 'Sistema',
                                    name: m.pushName || '',
                                    originalJid: candidate,
                                    timestamp: Number(ts),
                                    body: editedText,
                                    media: null,
                                    hasMedia: !!(editedContent.imageMessage || editedContent.videoMessage)
                                };
                                allMessages[jid].push(parsedMock);
                                
                                if (hasLoc && lat && lng) {
                                    const key = `${parsedMock.numero}:${parsedMock.timestamp}`;
                                    setState(key, { resolved_lat: lat, resolved_lng: lng, resolved_source: 'whatsapp_location' });
                                }
                            }
                            saveToFile(jid, groupNames[jid], allMessages[jid]);
                            
                            // Re-empujar al mapa
                            if (jid === targetJid) {
                                const entry = allMessages[jid].find(x => x.id === targetId);
                                if (entry) schedulePushForUser(jid, entry.numero);
                            }
                        }
                    }

                    // 2. Si es DM: enrutar al flujo de DM sin descargar media
                    if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) {
                        if (!m.key.fromMe) {
                            addLog(`📩 DM Editado de +${jid.split('@')[0]}`);
                            await handleDmEdit(targetId, jid, editedText, editedContent);
                        }
                    }
                    continue;
                }
            }

            // ── CANAL 1: DMs — enrutar @s.whatsapp.net Y @lid ────
            if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) {
                // Permitir mensajes del propio número si provienen de otro dispositivo para pruebas
                addLog(`📩 DM de +${jid.split('@')[0]} (${jid.endsWith('@lid') ? 'lid' : 'num'})`);
                await handleDm(m);
                continue;
            }

            // ── CANAL 2: Grupo target únicamente ─────────────────
            if (jid.endsWith('@g.us')) {
                await handleGroupMsg(m, jid);
            }
        }
    } catch (e) { addLog(`? handleMsgs error: ${e.message}`); }
};

// ─── REINTENTOS DE MEDIA ──────────────────────────────────────────────────────
// Guarda el objeto Baileys original para reintentar descarga si falla la primera vez
// Se persiste en disco para sobrevivir reinicios de Cloud Run
const MEDIA_RETRY_FILE = path.join(DATA_DIR, 'media_retry_queue.json');
const pendingMediaRetry = new Map(); // msgId → baileys msg object

// Cargar cola persistida al inicio
try {
    if (fs.existsSync(MEDIA_RETRY_FILE)) {
        const saved = JSON.parse(fs.readFileSync(MEDIA_RETRY_FILE, 'utf8'));
        Object.entries(saved).forEach(([id, msg]) => pendingMediaRetry.set(id, msg));
        console.log(`[BOOT] ${pendingMediaRetry.size} media pendientes cargados de cola persistida.`);
    }
} catch(e) { console.warn('[BOOT] No se pudo cargar cola de media:', e.message); }

function saveMediaRetryQueue() {
    try {
        const obj = {};
        pendingMediaRetry.forEach((msg, id) => { obj[id] = msg; });
        fs.writeFileSync(MEDIA_RETRY_FILE, JSON.stringify(obj));
    } catch(e) {}
}


async function retryPendingMedia() {
    if (!sock || !sockReady || pendingMediaRetry.size === 0) return;
    addLog(`🔄 Reintentando ${pendingMediaRetry.size} fotos pendientes...`);
    for (const [id, rawMsg] of pendingMediaRetry.entries()) {
        try {
            const content = getMessageContent(rawMsg.message);
            const mediaMsg = content?.imageMessage || content?.videoMessage ||
                             content?.documentMessage || content?.stickerMessage ||
                             content?.documentWithCaptionMessage?.message?.documentMessage;
            if (!mediaMsg) { pendingMediaRetry.delete(id); saveMediaRetryQueue(); continue; }
            const ext = content?.videoMessage ? 'mp4' : (content?.stickerMessage ? 'webp' : 'jpg');
            const cleanId = id.replace(/[^a-zA-Z0-9_\-]/g, '');
            const fileName = `${cleanId}.${ext}`;
            const filePath = path.join(MEDIA_DIR, fileName);
            let hasFile = fs.existsSync(filePath);
            
            if (!hasFile) {
                try {
                    const buffer = await downloadMediaMessage(rawMsg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
                    if (path.resolve(filePath).startsWith(path.resolve(MEDIA_DIR))) {
                        fs.writeFileSync(filePath, buffer);
                    }
                    hasFile = true;
                } catch(e) {
                    addLog(`⚠️ downloadMediaMessage falló para ${fileName}: ${e.message}`);
                }
            }
            
            if (!hasFile) continue;
            
            const mediaUrl = `/media/${fileName}`;
            // Actualizar en allMessages
            for (const jid in allMessages) {
                const entry = allMessages[jid].find(m => m.id === id);
                if (entry) {
                    entry.media = mediaUrl;
                    entry.hasMedia = true;
                    saveToFile(jid, groupNames[jid], allMessages[jid]);
                }
            }
            pendingMediaRetry.delete(id);
            saveMediaRetryQueue();
            addLog(`✅ Media recuperada: ${fileName}`);

            // Sincronizar foto recuperada al backend si existe ID asociado
            try {
                const backendId = getState(id).backend_incident_id;
                if (backendId) {
                    const botBase = process.env.BOT_PUBLIC_URL || `http://localhost:${PORT}`;
                    const fullPhotoUrl = `${botBase}${mediaUrl}`;
                    const backendAdminPass = process.env.ADMIN_PASS || 'sanantonio2026';
                    const authHeader = 'Basic ' + Buffer.from('admin:' + backendAdminPass).toString('base64');
                    
                    addLog(`⚙️ Sincronizando foto recuperada con backend para incidente #${backendId}...`);
                    const resObj = await postToBackend(`/api/incidentes/${backendId}/audit`, {
                        foto_url: fullPhotoUrl
                    }, {
                        'Authorization': authHeader
                    });
                    
                    if (resObj.statusCode === 200 || resObj.statusCode === 201) {
                        addLog(`✅ Foto del incidente #${backendId} sincronizada en backend.`);
                    } else {
                        addLog(`❌ Error al sincronizar foto en backend (HTTP ${resObj.statusCode})`);
                    }
                }
            } catch (syncErr) {
                addLog(`⚠️ Excepción al sincronizar foto con backend: ${syncErr.message}`);
            }
        } catch (e) {
            // Sigue en cola — se reintentará
        }
    }
}
// Reintentar cada 2 minutos
setInterval(retryPendingMedia, 120000);

function addLog(msg) {
    const t = new Date().toLocaleTimeString('es-EC', { timeZone: 'America/Guayaquil', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    statusLog.push(`[${t}] ${msg}`);
    if (statusLog.length > 50) statusLog.shift();
    console.log(`[LOG] ${msg}`);
}

async function connect(phoneNumber = null) {
    addLog(sock ? 'Reiniciando socket...' : 'Iniciando conexión v2.3000.1035194821');
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        auth: state,
        browser: Browsers.ubuntu('Chrome'),
        syncFullHistory: true,
        printQRInTerminal: false,
        markOnlineOnConnect: true,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 25000,
        defaultQueryTimeoutMs: 60000,
        getMessage: async (key) => {
            const all = Object.values(allMessages).flat();
            const found = all.find(m => m.id === key.id);
            return found ? { conversation: found.body || '' } : undefined;
        }
    });

    let pairingRequested = false;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
            qrReceived = true; latestQr = qr;
            if (!pairingCode) pairingCode = '';
            addLog('📸 QR Actualizado');
            if (phoneNumber && !pairingRequested) {
                pairingRequested = true;
                let cleanNum = phoneNumber.replace(/\D/g, '');
                if (cleanNum.startsWith('0')) cleanNum = '593' + cleanNum.slice(1);
                if (!cleanNum.startsWith('593')) cleanNum = '593' + cleanNum;
                pairingCode = 'GENERANDO...';
                sock.requestPairingCode(cleanNum).then(code => {
                    pairingCode = code;
                    addLog(`🔑 CÓDIGO: ${code}`);
                }).catch(e => {
                    addLog(`❌ Error Código: ${e.message}`);
                    pairingRequested = false;
                });
            }
        }
        
        if (connection === 'close') {
            const code = (lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output?.statusCode : 0;
            addLog(`⚠️ Conexión cerrada (código: ${code})`);
            if (code === DisconnectReason.loggedOut || code === 401 || code === 428) {
                try { if (fs.existsSync(AUTH_DIR)) fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch(e) {}
            }
            const stillRegistered = fs.existsSync(path.join(AUTH_DIR, 'creds.json')) && (() => { try { return JSON.parse(fs.readFileSync(path.join(AUTH_DIR, 'creds.json'))).registered; } catch(e) { return false; } })();
            if (!stillRegistered) {
                addLog('⏸️ Esperando vinculación. Generando nuevo QR...');
                if (sock) { try { sock.ev.removeAllListeners(); } catch(e){} }
                setTimeout(() => connect(BOT_PHONE_NUMBER || null), 1500);
                return;
            }
            reconnectAttempts = 0;
            addLog('🔄 Reconectando socket inmediatamente (1s)...');
            if (sock) { try { sock.ev.removeAllListeners(); } catch(e){} }
            setTimeout(() => connect(BOT_PHONE_NUMBER || null), 1000);
        } else if (connection === 'open') {
            addLog(`✅ CONECTADO: ${sock.user.id.split(':')[0]}`);
            sockReady = true; qrReceived = false; lastSuccessfulConnect = Date.now();
            let groups = {};
            try {
                groups = await sock.groupFetchAllParticipating();
            } catch(e) {
                addLog(`⚠️ Error fetching groups: ${e.message?.slice(0, 100)}`);
            }
            // Registrar TODOS los grupos
            for (const jid in groups) groupNames[jid] = groups[jid].subject;

            // Selección del grupo: primero el que coincide con TARGET, luego el primero disponible
            const matchedJid = Object.keys(groups).find(jid =>
                groups[jid].subject.toLowerCase().includes(TARGET)
            ) || Object.keys(groups)[0]; // fallback: primer grupo

            if (matchedJid) {
                targetJid = matchedJid;
                addLog(`🎯 GRUPO ACTIVO: ${groups[matchedJid].subject}`);
                try {
                    const meta = await sock.groupMetadata(matchedJid);
                    meta.participants.forEach(p => {
                        const pn = p.phoneNumber || p.id;
                        const num = pn.split('@')[0].split(':')[0];
                        memberMap[p.id] = num;
                    });
                    // RE-MAPEAR MENSAJES EXISTENTES (Late binding)
                    if (allMessages[matchedJid]) {
                        let remapped = 0;
                        allMessages[matchedJid].forEach(m => {
                            if (m.originalJid && memberMap[m.originalJid]) {
                                if (m.numero !== memberMap[m.originalJid]) {
                                    m.numero = memberMap[m.originalJid];
                                    remapped++;
                                }
                            }
                        });
                        if (remapped > 0) saveToFile(matchedJid, groupNames[matchedJid], allMessages[matchedJid]);
                    }
                    addLog(`👥 Mapeados ${meta.participants.length} miembros.`);
                } catch(e) {}
                // Drena historial del grupo activo
                setTimeout(() => triggerFetch(500), 3000);
            } else {
                addLog('⚠️ No se encontraron grupos. Usa el panel para seleccionar uno.');
            }

            if (Object.keys(groups).length === 0 && sockReady) {
                addLog('🔄 Reintentando lista de grupos en 10s...');
                setTimeout(async () => {
                    try {
                        const retryGroups = await sock.groupFetchAllParticipating();
                        for (const jid in retryGroups) groupNames[jid] = retryGroups[jid].subject;
                        const matchedJid = Object.keys(retryGroups).find(jid =>
                            retryGroups[jid].subject.toLowerCase().includes(TARGET)
                        ) || Object.keys(retryGroups)[0];
                        if (matchedJid) {
                            targetJid = matchedJid;
                            addLog(`🎯 GRUPO ACTIVO (retry): ${retryGroups[matchedJid].subject}`);
                            setTimeout(() => triggerFetch(500), 3000);
                        }
                    } catch(e) {
                        addLog(`⚠️ Retry groups failed: ${e.message?.slice(0, 80)}`);
                    }
                }, 10000);
            }

            // Auto-extraer historial DM deshabilitado al conectar para evitar desconexiones de WhatsApp
            /* setTimeout(async () => {
                try {
                    const dmSet = new Set();
                    Object.keys(lidMap).forEach(lid => dmSet.add(lid));
                    if (dmSet.size > 0) {
                        addLog(`📩 Auto-extrayendo historial de ${dmSet.size} DMs conocidos...`);
                        for (const jid of dmSet) {
                            try {
                                await sock.fetchMessageHistory(200, { id: '', fromMe: false, remoteJid: jid }, Date.now());
                                await new Promise(r => setTimeout(r, 300));
                            } catch(e) {}
                        }
                    }
                } catch(e) {}
            }, 8000); */
        }
    });

    sock.ev.on('messaging-history.set', async ({ messages, contacts, chats }) => {
        addLog(`📬 History.set: ${messages?.length||0} msgs, ${contacts?.length||0} contacts, ${chats?.length||0} chats`);
        // Mapear contactos (vital para resolver @lid -> numero real)
        // HACERLO PRIMERO para que los mensajes del mismo batch se resuelvan correctamente
        if (contacts) {
            let newMappings = 0;
            contacts.forEach(c => {
                const pnJid = c.id?.includes('@s.whatsapp.net') ? c.id : (c.pn || c.phoneNumber);
                if (pnJid) memberMap[c.id] = pnJid.split('@')[0].split(':')[0];
                // Persistir mapping @lid
                if (c.id?.endsWith('@lid') && pnJid) {
                    const phone = pnJid.split('@')[0].split(':')[0];
                    if (lidMap[c.id] !== phone) {
                        lidMap[c.id] = phone;
                        newMappings++;
                    }
                }
            });
            if (newMappings > 0) saveLidMap();
        }
        // Restaurar membros desde lidMap persistente
        Object.entries(lidMap).forEach(([lid, phone]) => { memberMap[lid] = phone; });
        // ── CANAL 2 HISTORIAL: Solo mensajes del grupo target ──────────
        const groupMsgs = messages.filter(m =>
            m.key?.remoteJid?.endsWith('@g.us') && !m.key?.fromMe
        );
        for (const gm of groupMsgs) {
            try { await handleGroupMsg(gm, gm.key.remoteJid); } catch(e) {}
        }
        // ── CANAL 1 HISTORIAL: DMs (reportes anónimos/seguridad) ───────
        // Aceptar @s.whatsapp.net y @lid (WhatsApp Multi-device / iOS Privacy)
        const dmMsgs = messages.filter(m => 
            (m.key?.remoteJid?.endsWith('@s.whatsapp.net') || m.key?.remoteJid?.endsWith('@lid')) && 
            !m.key?.fromMe
        );
        
        // Almacenar DMs históricos
        let dmStored = 0;
        for (const dm of dmMsgs) {
            // Resolver el número real si viene como @lid
            if (dm.key.remoteJid.endsWith('@lid') && memberMap[dm.key.remoteJid]) {
                dm.key.remoteJid = memberMap[dm.key.remoteJid] + '@s.whatsapp.net';
            }
            
            storeDmToHistory(dm);
            try { await handleDm(dm, true); } catch(e) {}
            dmStored++;
        }
        if (dmStored > 0) {
            saveDmHistory();
            addLog(`📩 ${dmStored} DMs históricos procesados.`);
        }

        // ── SOLICITAR HISTORIAL COMPLETO DE TODAS LAS CONVERSACIONES DM ─
        // Recopilar JIDs únicos de DMs desde mensajes + chats + contactos
        const dmJidSet = new Set();
        dmMsgs.forEach(m => dmJidSet.add(m.key.remoteJid));
        if (chats) chats.forEach(c => { if (c.id?.endsWith('@s.whatsapp.net') || c.id?.endsWith('@lid')) dmJidSet.add(c.id); });
        if (contacts) contacts.forEach(c => { if (c.id?.endsWith('@s.whatsapp.net') || c.id?.endsWith('@lid')) dmJidSet.add(c.id); });

        /* if (dmJidSet.size > 0) {
            addLog(`📋 Solicitando historial de ${dmJidSet.size} chats DM...`);
            for (const jid of dmJidSet) {
                try {
                    await sock.fetchMessageHistory(100, { id: '', fromMe: false, remoteJid: jid }, Date.now());
                    await new Promise(r => setTimeout(r, 400));
                } catch(e) {}
            }
            addLog(`✅ Historial DM solicitado para ${dmJidSet.size} contactos.`);
        } */

        // Auto-push histórico al mapa
        autoFlushToMap();
        setTimeout(() => retryPendingMedia(), 2000);
    });
    sock.ev.on('messages.upsert', handleMsgs);
    sock.ev.on('messages.update', handleMsgs);

    // Diagnóstico RAW: log inmediato antes de cualquier filtro
    sock.ev.on('messages.upsert', ({ messages, type }) => {
        const dms = messages.filter(m =>
            m.key?.remoteJid?.endsWith('@s.whatsapp.net') ||
            m.key?.remoteJid?.endsWith('@lid')
        );
        if (dms.length > 0) {
            dms.forEach(m => {
                addLog(`📨 upsert[${type}] DM bruto: jid=${m.key.remoteJid} fromMe=${m.key.fromMe}`);
            });
        }
    });

    // ── AUTO-EXTRACCIÓN DE HISTORIAL DE TODOS LOS DMs ─────────────────
    sock.ev.on('chats.set', async ({ chats }) => {
        if (!chats || chats.length === 0) return;
        const dmChats = chats.filter(c => c.id && c.id.endsWith('@s.whatsapp.net'));
        addLog(`📋 ${dmChats.length} chats DM encontrados. Extrayendo historial...`);
        let fetched = 0;
        for (const chat of dmChats) {
            try {
                await sock.fetchMessageHistory(100,
                    { id: '', fromMe: false, remoteJid: chat.id },
                    Date.now()
                );
                fetched++;
                // Pequeña pausa para no saturar WhatsApp
                await new Promise(r => setTimeout(r, 300));
            } catch(e) {}
        }
        addLog(`✅ Historial DM solicitado para ${fetched} conversaciones.`);
    });

    sock.ev.on('contacts.upsert', (contacts) => {
        let newMappings = 0;
        contacts.forEach(c => {
            const pnJid = c.id?.includes('@s.whatsapp.net') ? c.id : (c.pn || c.phoneNumber);
            if (pnJid) memberMap[c.id] = pnJid.split('@')[0].split(':')[0];
            if (c.id?.endsWith('@lid') && pnJid) {
                const phone = pnJid.split('@')[0].split(':')[0];
                if (lidMap[c.id] !== phone) {
                    lidMap[c.id] = phone;
                    newMappings++;
                }
            }
        });
        if (newMappings > 0) saveLidMap();
    });

    sock.ev.on('contacts.update', (updates) => {
        let newMappings = 0;
        updates.forEach(c => {
            const pnJid = c.id?.includes('@s.whatsapp.net') ? c.id : (c.pn || c.phoneNumber);
            if (pnJid) memberMap[c.id] = pnJid.split('@')[0].split(':')[0];
            if (c.id?.endsWith('@lid') && pnJid) {
                const phone = pnJid.split('@')[0].split(':')[0];
                if (lidMap[c.id] !== phone) {
                    lidMap[c.id] = phone;
                    newMappings++;
                }
            }
        });
        if (newMappings > 0) saveLidMap();
    });

    // Bienvenida a nuevos miembros con instrucciones
    sock.ev.on('group-participants.update', async (update) => {
        if (update.id === targetJid && update.action === 'add') {
            for (const participant of update.participants) {
                try {
                    const welcomeText = `¡Hola vecino! 👋 Bienvenido/a al grupo de reportes *San Antonio Responde*.\n\nPara agilizar la atención ciudadana (baches, fugas de agua, etc.), por favor envía tus reportes siguiendo estos 3 pasos:\n\n1️⃣ *Texto:* Describe brevemente el problema (Ej: Bache profundo en la vía principal).\n2️⃣ *Foto:* Envía una foto clara del problema.\n3️⃣ *Ubicación:* Envía la ubicación (📍 Pin de WhatsApp o Link de Google Maps).\n\nNuestro sistema automatizado agrupará tu mensaje y lo publicará en nuestro mapa en tiempo real para ser atendido. ¡Gracias por ayudar a tu comunidad! 🏡`;
                    
                    // Enviar mensaje privado al nuevo usuario
                    await sock.sendMessage(participant, { 
                        text: welcomeText 
                    });
                    addLog(`👋 Mensaje de bienvenida privado enviado a ${participant}.`);
                } catch(e) {
                    addLog(`❌ Error enviando bienvenida: ${e.message}`);
                }
            }
        }
    });
}

async function triggerFetch(limit = 100) {
    if (!targetJid || !sock) return;
    addLog(`Drenando historial reciente (${limit}) desde ahora para llenar vacíos...`);
    try {
        await sock.fetchMessageHistory(
            limit,
            { id: '', fromMe: false, remoteJid: targetJid },
            Date.now()
        );
        addLog(`📡 fetchMessageHistory(${limit}) enviado — esperando messaging-history.set...`);
    } catch(e) {
        addLog(`❌ triggerFetch error: ${e.message}`);
    }
}

// Procesa todos los mensajes en memoria y empuja al mapa los que tienen coordenadas
// Debounce: espera 3s por si llegan más lotes de historial
let _flushTimer = null;
function autoFlushToMap() {
    if (_flushTimer) clearTimeout(_flushTimer);
    _flushTimer = setTimeout(async () => {
        const msgs = [...(allMessages[targetJid] || [])].filter(m => m && m.numero && m.numero !== 'Sistema');
        
        // 1. Agrupar con lógica inteligente centralizada
        const groups = getGroups();

        // 2. Pre-resolver coords para cada grupo (incluyendo short URLs)
        let resolved = 0;
        for (const r of groups) {
            const key = `${r.numero}:${r.firstTs}`;
            const st = getState(key);
            if (st.resolved_lat) continue; // ya resuelto
            for (const m of r.messages) {
                if (!m.body) continue;
                const coords = await extractCoords(m.body);
                if (coords) {
                    let src = 'unknown';
                    if (/[?&]q=[-\d.]+,[-\d.]/.test(m.body))              src = 'whatsapp_location';
                    else if (/@[-\d.]+,[-\d.]+/.test(m.body))             src = 'google_maps_url';
                    else if (/[?&]ll=[-\d.]+/.test(m.body))               src = 'waze';
                    else if (/maps\.app\.goo\.gl|goo\.gl/.test(m.body))   src = 'short_url_resolved';
                    else if (/\/search\//.test(m.body))                    src = 'short_url_resolved';
                    else if (/[-\d.]{4,}[,\s]+[-\d.]{4,}/.test(m.body))  src = 'raw_coords';
                    setState(key, { resolved_lat: coords.lat, resolved_lng: coords.lng, resolved_source: src });
                    resolved++;
                    break;
                }
            }
        }
        if (resolved > 0) addLog(`? Coords resueltas para ${resolved} grupo(s).`);

        // 3. Push al mapa (Flask) para los que tengan coords nuevas
        let pushed = 0;
        for (const m of msgs) {
            const before = pushedReports.size;
            await extractCoordsAndPush(m);;
            if (pushedReports.size > before) pushed++;
        }
        if (pushed > 0) addLog(`🗺? Auto-mapa: ${pushed} incidente(s) nuevo(s) registrados.`);
    }, 3000);
}

function getMessageContent(m) {
    if (!m) return null;
    if (m.ephemeralMessage) return getMessageContent(m.ephemeralMessage.message);
    if (m.viewOnceMessage) return getMessageContent(m.viewOnceMessage.message);
    if (m.viewOnceMessageV2) return getMessageContent(m.viewOnceMessageV2.message);
    return m;
}

async function parseAndDownloadMsg(msg) {
    const content = getMessageContent(msg.message);
    let text = content?.conversation
            || content?.extendedTextMessage?.text
            || content?.imageMessage?.caption
            || content?.videoMessage?.caption
            || content?.documentMessage?.caption
            || content?.documentWithCaptionMessage?.message?.documentMessage?.caption
            || '';
    let ts = msg.messageTimestamp;
    if (ts && typeof ts === 'object') ts = ts.low || ts;

    // Detectar cualquier tipo de medio descargable
    const mediaMsg = content?.imageMessage
                  || content?.videoMessage
                  || content?.documentMessage
                  || content?.documentWithCaptionMessage?.message?.documentMessage
                  || content?.stickerMessage
                  || null;

    let mediaUrl = null;
    if (mediaMsg) {
        try {
            const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger: pino({ level: 'silent' }) });
            const ext = content?.videoMessage ? 'mp4' : (content?.stickerMessage ? 'webp' : 'jpg');
            const cleanId = msg.key.id.replace(/[^a-zA-Z0-9_\-]/g, '');
            const fileName = `${cleanId}.${ext}`;
            const filePath = path.join(MEDIA_DIR, fileName);
            if (path.resolve(filePath).startsWith(path.resolve(MEDIA_DIR))) {
                fs.writeFileSync(filePath, buffer);
            }
            mediaUrl = `/media/${fileName}`;
            addLog(`📸 Media guardada: ${fileName}`);
            pendingMediaRetry.delete(msg.key.id); // descarga exitosa, quitar de cola
            saveMediaRetryQueue();
        } catch (e) {
            addLog(`⚠️ Foto pendiente (reintento en 2min): ${msg.key.id}`);
            pendingMediaRetry.set(msg.key.id, msg); // guardar objeto original para reintento
            saveMediaRetryQueue();
        }
    }

    if (content?.locationMessage || content?.liveLocationMessage) {
        const loc = content.locationMessage || content.liveLocationMessage;
        text = `? Ubicación: https://www.google.com/maps?q=${loc.degreesLatitude},${loc.degreesLongitude}`;
    }
    let candidate = msg.participant || msg.key.participant || '';
    if (candidate) candidate = resolveLid(candidate);
    let numero = memberMap[candidate];
    
    if (!numero) {
        const findReal = (obj) => {
            if (!obj || typeof obj !== 'object') return null;
            if (typeof obj.participant === 'string' && (obj.participant.includes('@s.whatsapp.net') || obj.participant.includes('@lid'))) return resolveLid(obj.participant);
            if (typeof obj.key?.participant === 'string' && (obj.key.participant.includes('@s.whatsapp.net') || obj.key.participant.includes('@lid'))) return resolveLid(obj.key.participant);
            for (const k in obj) {
                if (k === 'key' || k === 'message') continue;
                const v = obj[k];
                if (typeof v === 'string' && (v.includes('@s.whatsapp.net') || v.includes('@lid'))) return resolveLid(v);
                if (typeof v === 'object' && v !== null) {
                    const f = findReal(v);
                    if (f) return f;
                }
            }
            return null;
        };
        const deep = findReal(msg);
        if (deep) numero = deep.split('@')[0].split(':')[0];
    }

    if (!numero && candidate) numero = candidate.split('@')[0].split(':')[0];
    if (!numero && msg.key.fromMe) numero = sock?.user?.id?.split('@')[0]?.split(':')[0];

    return { 
        id: msg.key.id, 
        numero: numero || 'Sistema', 
        name: msg.pushName || '',
        originalJid: candidate,
        timestamp: Number(ts), 
        body: text, 
        media: mediaUrl, 
        hasMedia: !!mediaMsg
    };
}

// ─── DEDUPLICACIÓN: no empujar el mismo reporte dos veces ─────────────────
const PUSHED_FILE = path.join(DATA_DIR, 'pushed_reports.json');
let pushedReports = new Set();
try { pushedReports = new Set(JSON.parse(fs.readFileSync(PUSHED_FILE, 'utf8'))); } catch(_) {}
function markPushed(key) {
    pushedReports.add(key);
    fs.writeFileSync(PUSHED_FILE, JSON.stringify([...pushedReports]));
}

// ─── ESTADO DE INCIDENTES (fuente de verdad en el bot) ─────────────────────
// Estructura por key = "numero:timestamp":
// { estado, urgencia, notas: [], auditoria: [], fecha_gestion }
const STATE_FILE = path.join(DATA_DIR, 'incidents_state.json');
let incidentState = {};
try { incidentState = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch(_) {}
function saveState() {
    fs.writeFileSync(STATE_FILE, JSON.stringify(incidentState, null, 2));
}
function getState(key) {
    if (!incidentState[key]) incidentState[key] = {
        estado: 'pendiente', urgencia: 'media', notas: [], auditoria: [], fecha_gestion: null
    };
    return incidentState[key];
}
function setState(key, patch) {
    const s = getState(key);
    Object.assign(s, patch);
    if (patch.estado && patch.estado !== 'pendiente') s.fecha_gestion = new Date().toISOString();
    saveState();
    return s;
}

// ─── EXTRACCIÓN UNIVERSAL DE COORDENADAS ───────────────────────────────────
async function extractCoords(text) {
    if (!text) return null;

    // 1. ?q=lat,lng  o  &q=lat,lng  (WhatsApp location, Google Maps)
    let m = text.match(/[?&]q=([-\d.]{3,}),\+?([-\d.]{3,})/);
    if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };

    // 2. @lat,lng  (Google Maps place, embedded links)
    m = text.match(/@([-\d.]{3,}),([-\d.]{3,})/);
    if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };

    // 3. ll=lat,lng  o  ll=lat%2Clng  (Waze, Apple Maps)
    m = text.match(/[?&]ll=([-\d.]{3,})[,%2C]+([-\d.]{3,})/i);
    if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };

    // 4. /place/lat,lng  (algunos embeds)
    m = text.match(/\/place\/([-\d.]{3,}),([-\d.]{3,})/);
    if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };

    // 5. /maps/search/lat,+lng  ? formato de redirect de maps.app.goo.gl
    m = text.match(/\/(?:maps\/)?search\/([-\d.]{3,})[,+]+([-\d.]{3,})/);
    if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };

    // 6. Coordenadas crudas en el texto  (-?dd.dddd, -?dd.dddd)
    m = text.match(/([-]?\d{1,3}\.\d{4,})[,\s]+([-]?\d{1,3}\.\d{4,})/);
    if (m) return { lat: parseFloat(m[1]), lng: parseFloat(m[2]) };

    // 6. URLs cortas → seguir redirect y reintentar (goo.gl, maps.app.goo.gl, bit.ly, waze.com, etc.)
    const shortMatch = text.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl|bit\.ly|tinyurl\.com|waze\.com\/ul|ul\.waze\.com\/ul|ow\.ly|short\.link)\/\S+/);
    if (shortMatch) {
        try {
            const resolved = await resolveAllRedirects(shortMatch[0]);
            if (resolved !== shortMatch[0]) return extractCoords(resolved);
        } catch(_) {}
    }

    return null;
}

// Seguir TODOS los redirects hasta la URL final (max 5 saltos)
function resolveAllRedirects(url, hops = 0) {
    if (hops > 5) return Promise.resolve(url);
    return new Promise((resolve) => {
        try {
            const lib = url.startsWith('https') ? https : http;
            const req = lib.get(url, { headers: { 'User-Agent': 'Mozilla/5.0' } }, res => {
                const loc = res.headers['location'];
                if (loc && res.statusCode >= 300 && res.statusCode < 400) {
                    const next = loc.startsWith('http') ? loc : new URL(loc, url).href;
                    resolve(resolveAllRedirects(next, hops + 1));
                } else {
                    resolve(url);
                }
                res.resume();
            });
            req.on('error', () => resolve(url));
            req.setTimeout(5000, () => { req.destroy(); resolve(url); });
        } catch(_) { resolve(url); }
    });
}

function getDistance(lat1, lon1, lat2, lon2) {
    const R = 6371e3; // metros
    const dLat = (lat2 - lat1) * Math.PI / 180;
    const dLon = (lon2 - lon1) * Math.PI / 180;
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ─── PUSH AL MAPA ──────────────────────────────────────────────────────────
async function extractCoordsAndPush(msg) {
    const groups = getGroups(allMessages[targetJid]);
    const targetGroup = groups.find(g => g.messages.some(m => m.id === msg.id));
    if (!targetGroup) return;

    // Find if this group has coordinates
    let lat = null;
    let lng = null;
    for (const m of targetGroup.messages) {
        const coords = await extractCoords(m.body);
        if (coords) {
            lat = coords.lat;
            lng = coords.lng;
            break;
        }
    }
    if (!lat || !lng) return;

    const key = `${targetGroup.numero}:${targetGroup.firstTs}`;
    if (pushedReports.has(key)) return;

    // 1. Verificación de "Memoria" (Deduplicación espacial contra base de datos)
    const duplicateInDb = backendIncidents.find(inc => {
        if (!inc.lat || !inc.lng) return false;
        const dist = getDistance(lat, lng, inc.lat, inc.lng);
        return dist < 30; // 30 metros de radio
    });

    if (duplicateInDb) {
        // En lugar de crear uno nuevo, le pedimos al backend que lo agrupe
        const resObj = await postToBackend(`/api/incidentes/${duplicateInDb.id}/agrupar`, { 
            nota: `Reporte adicional de ${msg.numero}: ${targetGroup.messages.map(m => m.body || '').join(' | ').substring(0, 100)}` 
        });
        const status = resObj.statusCode;
        if (status === 200 || status === 201) {
            addLog(`🔄 Emparejado con incidente existente #${duplicateInDb.id} (dist: <30m)`);
            markPushed(key);
            setState(key, { backend_incident_id: duplicateInDb.id });
            for (const m of targetGroup.messages) {
                setState(m.id, { backend_incident_id: duplicateInDb.id });
            }
            return;
        }
    }

    // 2. Consolidar textos y fotos sin borrar emojis destructivamente
    const cleanTextParts = targetGroup.messages
        .map(m => {
            let body = m.body || '';
            body = body.replace(/https?:\/\/\S+/g, '');
            body = body.replace(/📍\s*(Ubicación:?)?/gi, '');
            return body.trim();
        })
        .filter(Boolean);
        
    const desc = cleanTextParts.join(' | ').trim();
    const mediaMsg = targetGroup.messages.slice().reverse().find(m => m.media);

    const payload = {
        tipo_evento: targetGroup.tipo || detectTipo(desc) || 'bache',
        ubicacion_texto: desc || 'Reporte WhatsApp',
        lat, lng,
        urgencia: detectUrgencia(desc, targetGroup.tipo || detectTipo(desc)) || 'media',
        descripcion: `De: ${msg.numero}. ${desc || 'Sin descripción'}`,
        origen: 'whatsapp'
    };

    if (mediaMsg && mediaMsg.media) {
        const botBase = process.env.BOT_PUBLIC_URL || `http://localhost:${PORT}`;
        payload.foto_url = mediaMsg.media.startsWith('http') ? mediaMsg.media : `${botBase}${mediaMsg.media}`;
    }

    const resObj = await postToBackend('/api/incidentes/add_manual', payload);
    const status = resObj.statusCode;
    if (status === 200 || status === 201) {
        markPushed(key);
        const backendId = resObj.data?.id;
        setState(key, { resolved_lat: lat, resolved_lng: lng, resolved_source: 'whatsapp_location', backend_incident_id: backendId });
        for (const m of targetGroup.messages) {
            setState(m.id, { backend_incident_id: backendId });
        }
        addLog(`🗺️ Auto-mapa: Incidente consolidado (${lat.toFixed(4)},${lng.toFixed(4)}) → HTTP ${status} (ID: ${backendId})`);
    }
}

function schedulePushForUser(jid, userNumber) {
    if (!userNumber || userNumber === 'Sistema') return;
    const timerKey = `${jid}:${userNumber}`;
    if (userPushTimers.has(timerKey)) {
        clearTimeout(userPushTimers.get(timerKey));
    }
    const timer = setTimeout(async () => {
        userPushTimers.delete(timerKey);
        try {
            await processLatestUserReport(jid, userNumber);
        } catch (e) {
            addLog(`❌ Error in processLatestUserReport for ${userNumber}: ${e.message}`);
        }
    }, 15000); // 15s window
    userPushTimers.set(timerKey, timer);
}

async function processLatestUserReport(jid, userNumber) {
    const groups = getGroups(allMessages[jid]);
    const userGroups = groups.filter(g => g.numero === userNumber);
    if (userGroups.length === 0) return;
    
    const latestGroup = userGroups[userGroups.length - 1];
    
    let lat = null;
    let lng = null;
    let coordMsg = null;
    for (const m of latestGroup.messages) {
        const coords = await extractCoords(m.body);
        if (coords) {
            lat = coords.lat;
            lng = coords.lng;
            coordMsg = m;
            break;
        }
    }
    
    if (!lat || !lng) {
        addLog(`ℹ️ Reporte de ${userNumber} recibido sin coordenadas aún en su grupo.`);
        return;
    }
    
    const key = `${latestGroup.numero}:${latestGroup.firstTs}`;
    if (pushedReports.has(key)) {
        addLog(`ℹ️ Reporte ${key} ya fue empujado al mapa.`);
        return;
    }
    
    // Verificación de "Memoria" (Deduplicación espacial contra base de datos)
    const duplicateInDb = backendIncidents.find(inc => {
        if (!inc.lat || !inc.lng) return false;
        const dist = getDistance(lat, lng, inc.lat, inc.lng);
        return dist < 30; // 30 metros de radio
    });

    let isPushed = false;
    let resObj = null;
    if (duplicateInDb) {
        resObj = await postToBackend(`/api/incidentes/${duplicateInDb.id}/agrupar`, { 
            nota: `Reporte adicional de ${userNumber}: ${latestGroup.messages.map(m => m.body || '').join(' | ').substring(0, 100)}` 
        });
        if (resObj.statusCode === 200 || resObj.statusCode === 201) {
            addLog(`🔄 Emparejado con incidente existente #${duplicateInDb.id} (dist: <30m)`);
            markPushed(key);
            setState(key, { backend_incident_id: duplicateInDb.id });
            for (const m of latestGroup.messages) {
                setState(m.id, { backend_incident_id: duplicateInDb.id });
            }
            isPushed = true;
        }
    } else {
        const cleanTextParts = latestGroup.messages
            .map(m => {
                let body = m.body || '';
                body = body.replace(/https?:\/\/\S+/g, '');
                body = body.replace(/📍\s*(Ubicación:?)?/gi, '');
                return body.trim();
            })
            .filter(Boolean);
            
        const desc = cleanTextParts.join(' | ').trim();
        const mediaMsg = latestGroup.messages.slice().reverse().find(m => m.media);
        
        const payload = {
            tipo_evento: latestGroup.tipo || detectTipo(desc) || 'bache',
            ubicacion_texto: desc || 'Reporte WhatsApp',
            lat, lng,
            urgencia: detectUrgencia(desc, latestGroup.tipo || detectTipo(desc)) || 'media',
            descripcion: `De: ${userNumber}. ${desc || 'Sin descripción'}`,
            origen: 'whatsapp'
        };
        
        if (mediaMsg && mediaMsg.media) {
            const botBase = process.env.BOT_PUBLIC_URL || `http://localhost:${PORT}`;
            payload.foto_url = mediaMsg.media.startsWith('http') ? mediaMsg.media : `${botBase}${mediaMsg.media}`;
        }
        
        resObj = await postToBackend('/api/incidentes/add_manual', payload);
        if (resObj.statusCode === 200 || resObj.statusCode === 201) {
            markPushed(key);
            const backendId = resObj.data?.id;
            setState(key, { resolved_lat: lat, resolved_lng: lng, resolved_source: 'whatsapp_location', backend_incident_id: backendId });
            for (const m of latestGroup.messages) {
                setState(m.id, { backend_incident_id: backendId });
            }
            addLog(`📍 Incidente consolidado en mapa para ${userNumber} (${lat.toFixed(4)},${lng.toFixed(4)}) → HTTP ${resObj.statusCode} (ID: ${backendId})`);
            isPushed = true;
        }
    }

    if (isPushed) {
        // Enviar auto-respuesta de confirmación al grupo de WhatsApp citando el mensaje original
        if (sock && sockReady) {
            try {
                const targetMsg = coordMsg || latestGroup.messages[0];
                await sock.sendMessage(jid, { 
                    text: `📥 *San Antonio Responde*\nTu reporte ha sido registrado por nuestro equipo ciudadano. Está en la cola para revisión.` 
                }, {
                    quoted: {
                        key: {
                            remoteJid: jid,
                            fromMe: false,
                            id: targetMsg.id,
                            participant: targetMsg.originalJid || (targetMsg.numero ? `${targetMsg.numero}@s.whatsapp.net` : undefined)
                        },
                        message: {
                            conversation: targetMsg.body || ''
                        }
                    }
                });
                addLog(`💬 Auto-respuesta enviada para el reporte de ${userNumber}`);
            } catch (msgErr) {
                addLog(`⚠️ Error al enviar auto-respuesta para ${userNumber}: ${msgErr.message}`);
            }
        } else {
            addLog(`⚠️ No se pudo enviar auto-respuesta para ${userNumber}: el socket no está listo`);
        }
    }
}


async function postToBackend(path, data, headers = {}) {
    const res = await makeRequest({
        method: 'POST',
        url: `${BACKEND_URL}${path}`,
        headers,
        body: data,
        timeout: 5000
    });
    let responseBody = null;
    try {
        responseBody = res.body ? JSON.parse(res.body) : null;
    } catch(e) {}
    return {
        statusCode: res.statusCode,
        data: responseBody
    };
}

function deduplicateMessages(jid) {
    if (!allMessages[jid]) return;
    const seen = new Set();
    allMessages[jid] = allMessages[jid].filter(m => {
        if (!m || !m.id) return false;
        if (seen.has(m.id)) return false;
        seen.add(m.id);
        return true;
    });
}

function extractTextAndCoordsFromMessage(content) {
    if (!content) return { text: '', hasLoc: false, lat: null, lng: null };
    let text = content.conversation
            || content.extendedTextMessage?.text
            || content.imageMessage?.caption
            || content.videoMessage?.caption
            || content.documentMessage?.caption
            || content.documentWithCaptionMessage?.message?.documentMessage?.caption
            || '';
    let hasLoc = false;
    let lat = null;
    let lng = null;
    if (content.locationMessage || content.liveLocationMessage) {
        const loc = content.locationMessage || content.liveLocationMessage;
        text = `📍 Ubicación: https://www.google.com/maps?q=${loc.degreesLatitude},${loc.degreesLongitude}`;
        hasLoc = true;
        lat = loc.degreesLatitude;
        lng = loc.degreesLongitude;
    }
    return { text, hasLoc, lat, lng };
}

async function handleDmEdit(targetId, rawJid, editedText, editedContent) {
    const senderJid = rawJid.endsWith('@lid')
        ? `${lidMap[rawJid] || rawJid.split('@')[0]}@s.whatsapp.net`
        : rawJid;
    const buf = dmBuffer.get(senderJid);
    if (buf) {
        if (editedText) buf.texts.set(targetId, editedText);
        if (editedContent.locationMessage) {
            const loc = editedContent.locationMessage;
            buf.texts.set(targetId, `📍 https://www.google.com/maps?q=${loc.degreesLatitude},${loc.degreesLongitude}`);
            buf.hasCoords = true;
        }
    }
    if (allMessages['dm']) {
        const idx = allMessages['dm'].findIndex(x => x.id === targetId);
        if (idx > -1) {
            allMessages['dm'][idx].body = editedText || allMessages['dm'][idx].body;
            saveDmHistory();
        }
    }
}

function saveToFile(jid, name, msgs) {
    deduplicateMessages(jid);
    fs.writeFileSync(OUTPUT_FILE, JSON.stringify({ jid, name, messages: allMessages[jid] }, null, 2));
}

// ?? CLASIFICADOR INTELIGENTE DE INCIDENTES ?????????????????????????????????
function detectTipo(texto) {
    if (!texto) return 'otro';
    const t = texto.toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // quitar acentos para matching robusto
        .replace(/[^a-z0-9\s]/g, ' ');

    // ?? SEGURIDAD (alta prioridad) ??????????????????????????????????????????
    if (/disparo|balazo|tiro |tiroteo|arma de fuego|pistola|revolver|rifle|escopeta/.test(t))        return 'robo';
    if (/asalt|atracar|atracaron|me robaron|nos robaron|robo a mano armada|me apuntaron/.test(t))     return 'asalto';
    if (/robo|ladron|ladrona|roban|hurto|bolso|cartera robada|celular robado|carro robado/.test(t))   return 'robo';
    if (/sospech|merodean|extrao|extrana|ronda|hombre armado|persona armada/.test(t))                return 'sospechoso';
    if (/pandilla|banda delictiva|sicario|narco|droga|dealer|microtraf/.test(t))                      return 'seguridad';
    if (/secuestr|retenid|desaparecid/.test(t))                                                        return 'seguridad';
    if (/amenaza|intimidac|extorsion|cobro piso/.test(t))                                              return 'seguridad';
    if (/violencia|agresion|golpiza|machete|cuchillo|navajazo|apunalar/.test(t))                      return 'seguridad';
    if (/rina|pelea callejera|pelea en la calle|se estan peleando|gresca/.test(t))                    return 'seguridad';
    if (/libador|borracho|ebrio|tomando en la via|alcohol en via publica|escandalo/.test(t))          return 'libador';
    if (/vif|violencia intrafamiliar|maltrato|golpe familiar|pelea familiar|violencia dom/.test(t))   return 'vif';
    if (/acoso|abuso sexual|tocamiento|exhibicion|flasher|manosear/.test(t))                           return 'seguridad';
    if (/vandalismo|destruir|destrozar/.test(t))                                                       return 'grafiti';
    if (/grafiti|pintada|spray.*pared|graffiti|letrero ofensivo/.test(t))                             return 'grafiti';
    if (/odio|insulto.*muro|xenofob|racismo|discriminacion/.test(t))                                  return 'mensaje_odio';

    // ?? BOMBEROS / EMERGENCIAS ??????????????????????????????????????????????
    if (/incendio|en llamas|fuego|llamas|se incendia|ardiendo|quemando|quema.*casa/.test(t))          return 'incendio';
    if (/explosion|exploto|gas.*escape|escape de gas|olor a gas|tubo de gas roto/.test(t))            return 'incendio';
    if (/humo negro|humo denso|humareda|columna de humo/.test(t))                                     return 'incendio';
    if (/accidente.*vial|choque|colision|volcamiento|atropell|herido.*calle|herido.*accidente/.test(t)) return 'emergencia_medica';
    if (/victima|persona herida|heridos|herido grave|necesita ambulancia|emergencia medica/.test(t))  return 'emergencia_medica';
    if (/rescate|atrapado|persona atrapada|derrumbe.*personas|sepultado/.test(t))                     return 'emergencia_medica';
    if (/derrumbe|deslizamiento|talud|lodo|tierra caida|alud/.test(t))                                return 'deslizamiento';
    if (/inundacion|anegado|agua estancada|crecida|quebrada desbordad|inundo/.test(t))               return 'crecida_quebrada';
    if (/arbol caido|rama caida|tronco bloqueando|arbol sobre|rama sobre/.test(t))                    return 'arbol_caido';

    // ?? INFRAESTRUCTURA URBANA ??????????????????????????????????????????????
    if (/hundimiento|socavon|crater|hueco profundo/.test(t))                                           return 'socavon';
    if (/intransitable|bloquead|cerrado.*paso|paso bloqueado|calle cerrada/.test(t))                  return 'via_intransitable';
    if (/bache|hueco.*calle|asfalto roto|pavimento|calzada daada|calle daada/.test(t))              return 'bache';
    if (/fuga.*agua|agua.*fuga|tuberia rota|cano roto|agua.*calle|agua sale de/.test(t))              return 'fuga_agua';
    if (/alumbrado|luz.*calle|poste|cable caido|electricidad|tendido electrico/.test(t))              return 'poste_cables';
    if (/alcantarilla|alcantarillado|desague|sumidero|rejilla|cloaca|caeria/.test(t))               return 'alcantarilla';
    if (/basura|residuo|desecho|desperdicios|mugre|basurero clandestino|bote de basura/.test(t))      return 'basura';
    if (/escombro|desmonte|material.*obra|demolicion/.test(t))                                         return 'escombros';
    if (/animal|perro agresivo|perro suelto|mordedura|jaura|perros/.test(t))                         return 'animal_peligroso';
    if (/semaforo|sealizacion|seal de trafico|no funciona la luz/.test(t))                           return 'semaforo';

    return 'otro';
}

// Clasificador de urgencia por tipo
function detectUrgencia(texto, tipo) {
    if (!texto) return 'media';
    const t = texto.toLowerCase();
    const CRITICO = ['robo','asalto','seguridad','incendio','emergencia_medica','vif'];
    const ALTO    = ['sospechoso','deslizamiento','crecida_quebrada','animal_peligroso','via_intransitable','libador'];
    if (CRITICO.includes(tipo)) return 'critica';
    if (ALTO.includes(tipo))    return 'alta';
    if (/urgente|peligro|emergencia|inmediato|grave|critico/.test(t)) return 'critica';
    return 'media';
}
// ????????????????????????????????????????????????????????????????????????????

// ─── ORGANIZACIÓN CON IA (GEMINI KERNEL) ───────────────────────────────────
async function requestAIOrganization() {
    if (!targetJid || !allMessages[targetJid]) return { ok: false, error: 'No hay mensajes' };
    
    // Filtrar mensajes del grupo actual
    const msgs = allMessages[targetJid].filter(m => m && m.numero && m.numero !== 'Sistema');
    if (msgs.length === 0) return { ok: false, error: 'Sin mensajes' };

    // Preparar payload simplificado para la IA
    const payload = msgs.map(m => ({
        id: m.id,
        timestamp: m.timestamp,
        numero: m.numero,
        body: m.body,
        hasMedia: m.hasMedia
    }));

    addLog(`🤖 Solicitando organización IA para ${msgs.length} mensajes...`);
    
    // Llamar al backend de IA (Python)
    const isProd = process.env.NODE_ENV === 'production';
    const iaUrlStr = isProd ? BACKEND_URL : (process.env.IA_KERNEL_URL || 'http://localhost:2005');
    
    const resObj = await makeRequest({
        method: 'POST',
        url: `${iaUrlStr}/api/organize`,
        body: { messages: payload }
    });

    let result = null;
    if (resObj.statusCode === 200 && resObj.body) {
        result = JSON.parse(resObj.body);
    }

    if (!result || !result.incidentes) {
        addLog(`? Falló la organización IA`);
        return { ok: false };
    }

    // Aplicar la organización: marcar cada mensaje con el ID del reporte sugerido
    // Para simplificar, usaremos el firstTs del grupo sugerido por la IA como ancla
    result.incidentes.forEach(inc => {
        const firstMsgId = inc.mensaje_ids[0];
        const firstMsg = msgs.find(m => m.id === firstMsgId);
        if (!firstMsg) return;

        const anchorKey = `${firstMsg.numero}:${firstMsg.timestamp}`;
        
        inc.mensaje_ids.forEach(mid => {
            const m = msgs.find(x => x.id === mid);
            if (m) {
                const mKey = `${m.numero}:${m.timestamp}`;
                setState(mKey, { manually_attached_to: anchorKey, ai_suggestion: inc.tipo_evento });
            }
        });
    });

    addLog(`✅ IA organizó los mensajes en ${result.incidentes.length} reportes.`);
    return { ok: true, count: result.incidentes.length };
}

// Directorio para fotos de auditoría de campo
const FOTOS_DIR = './public/audit_fotos';
if (!fs.existsSync(FOTOS_DIR)) fs.mkdirSync(FOTOS_DIR, { recursive: true });

// API JSON: estado para que el frontend pueda consumir
function serveApiState(res, isAuthorized = false) {
    const msgs = isAuthorized
        ? [...(allMessages[targetJid] || [])]
            .filter(m => m && m.numero && (m.body || m.hasMedia))
            .sort((a,b) => a.timestamp - b.timestamp)
        : [];
    const state = {
        authorized: isAuthorized,
        status: sockReady ? 'connected' : (qrReceived ? 'qr' : 'disconnected'),
        qr_code: (isAuthorized && qrReceived) ? latestQr : '',
        target_group: isAuthorized ? (groupNames[targetJid] || '') : '',
        group_names: isAuthorized ? groupNames : {},
        logs: isAuthorized ? JSON.stringify(statusLog) : JSON.stringify([]),
        chat_history: JSON.stringify(msgs.map(m => ({
            id: m.id,
            body: m.body,
            timestamp: m.timestamp,
            author: m.numero,
            name: 'Vecino',
            fromMe: false,
            hasMedia: m.hasMedia,
            media: m.media
        })))
    };
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(JSON.stringify(state));
}

// API JSON: reportes consolidados con coordenadas ya extraídas
// NOTA: usa curAutoByUser (mapa por usuario) para no confundir grupos cuando
//       varios vecinos alternan mensajes en el chat. Un mensaje de B no debe
//       «cortar» la cadena activa de mensajes de A.
function getGroups(msgList = null) {
    const rawMsgs = [...(msgList || allMessages[targetJid] || [])]
        .filter(m => m && m.numero && (m.body || m.hasMedia))
        .sort((a,b) => a.timestamp - b.timestamp);

    const groupsMap = new Map(); // key (numero:firstTs) -> group object
    const finalGroups = [];

    // ── CLAVE DEL FIX: un tracker POR USUARIO, no uno global ───────
    const curAutoByUser = new Map(); // numero → { firstTs, lastTs, hasLoc, tipo }

    rawMsgs.forEach(m => {
        const hasLoc = m.body && (m.body.includes('📍') || m.body.includes('\u{1F4CD}') || /https?:\/\//i.test(m.body));
        const tipo = detectTipo(m.body);
        const mKey = `${m.numero}:${m.timestamp}`;
        const st = getState(mKey);

        // DETERMINAR LLAVE DE AGRUPACIÓN
        let groupKey;
        if (st.manually_attached_to) {
            if (st.manually_attached_to === '__detached__') {
                groupKey = mKey;
            } else {
                groupKey = st.manually_attached_to;
            }
        } else {
            // Lógica automática — por usuario
            const cur = curAutoByUser.get(m.numero);
            const timeGap = cur ? (m.timestamp - cur.lastTs) : Infinity;
            const catChanged = activeGroupingRules.splitCat && cur && cur.tipo !== 'otro' && tipo !== 'otro' && cur.tipo !== tipo;
            // Un link/pin nuevo dentro de la misma cadena divide el grupo
            const locationSplit = activeGroupingRules.splitLoc && cur && cur.hasLoc && hasLoc && timeGap < 300;

            if (!cur || timeGap > activeGroupingRules.gap || locationSplit || catChanged) {
                // Nueva cadena para este usuario
                groupKey = mKey;
                curAutoByUser.set(m.numero, { firstTs: m.timestamp, lastTs: m.timestamp, hasLoc, tipo });
            } else {
                groupKey = `${m.numero}:${cur.firstTs}`;
                cur.lastTs = m.timestamp;
                if (hasLoc) cur.hasLoc = true;
                if (cur.tipo === 'otro' && tipo !== 'otro') cur.tipo = tipo;
            }
        }

        // AGREGAR AL GRUPO
        if (!groupsMap.has(groupKey)) {
            const [num, ts] = groupKey.split(':');
            const newGroup = { 
                numero: num, 
                firstTs: parseInt(ts), 
                lastTs: m.timestamp, 
                messages: [m], 
                hasMedia: !!m.hasMedia, 
                hasLoc, 
                tipo: st.ai_suggestion || (st.manually_attached_to ? 'otro' : tipo) 
            };
            groupsMap.set(groupKey, newGroup);
            finalGroups.push(newGroup);
        } else {
            const g = groupsMap.get(groupKey);
            g.messages.push(m);
            if (m.timestamp > g.lastTs) g.lastTs = m.timestamp;
            if (m.hasMedia) g.hasMedia = true;
            if (hasLoc) g.hasLoc = true;
            if (g.tipo === 'otro' && tipo !== 'otro') g.tipo = tipo;
        }
    });

    return finalGroups.filter(g => {
        const key = `${g.numero}:${g.firstTs}`;
        return !getState(key).deleted;
    });
}

async function serveApiReports(res, isAuthorized = false) {
    const all = allMessages[targetJid] || [];
    // Limitar a los últimos 3000 mensajes para asegurar que álbumes de fotos completos se incluyan
    const recentMessages = all.slice(-3000);
    const groups = getGroups(recentMessages);

    const out = [];
    for (let i = 0; i < groups.length; i++) {
        const r = groups[i];
        const key = `${r.numero}:${r.firstTs}`;
        const stCached = getState(key);

        // Usar coordenadas ya resueltas (del caché) si existen
        let lat = stCached.resolved_lat || null;
        let lng = stCached.resolved_lng || null;
        let coords_source = stCached.resolved_source || null;
        let url_original = null;

        // Si no hay caché, resolver ahora (puede seguir redirects)
        if (!lat) {
            for (const m of r.messages) {
                if (!m.body) continue;
                const urlMatch = m.body.match(/https?:\/\/\S+/);
                if (urlMatch) url_original = urlMatch[0];

                const coords = await extractCoords(m.body);
                if (coords) {
                    lat = coords.lat;
                    lng = coords.lng;
                    if (/[?&]q=[-\d.]+,[-\d.]/.test(m.body))           coords_source = 'whatsapp_location';
                    else if (/@[-\d.]+,[-\d.]+/.test(m.body))           coords_source = 'google_maps_url';
                    else if (/[?&]ll=[-\d.]+/.test(m.body))             coords_source = 'waze';
                    else if (/maps\.app\.goo\.gl|goo\.gl/.test(m.body)) coords_source = 'short_url_resolved';
                    else if (/\/search\//.test(m.body))                  coords_source = 'short_url_resolved';
                    else if (/[-\d.]{4,}[,\s]+[-\d.]{4,}/.test(m.body)) coords_source = 'raw_coords';
                    else                                                  coords_source = 'unknown';
                    // 💾 Persistir en estado para que el dashboard lo lea sin red
                    setState(key, { resolved_lat: lat, resolved_lng: lng, resolved_source: coords_source });
                    break;
                }
            }
        }

        const textos = r.messages
            .map(m => {
                let body = m.body || '';
                body = body.replace(/https?:\/\/\S+/g, '');
                body = body.replace(/📍\s*(Ubicación:?)?/gi, '');
                return body.trim();
            })
            .filter(Boolean)
            .join(' | ');
        // Si el mensaje era solo URL/pin, usar body original como fallback
        const rawTextos = textos || r.messages.map(m => (m.body||'').trim()).filter(Boolean).join(' ');

        const pushed = pushedReports.has(key);

        // Usar BOT_PUBLIC_URL si está definido (Cloud Run/producción), si no localhost
        const botBase = process.env.BOT_PUBLIC_URL || `http://localhost:${PORT}`;
        const media_urls = r.messages
            .filter(m => m.media)
            .map(m => m.media.startsWith('http') ? m.media : `${botBase}${m.media}`);

        const stCachedForType = getState(key);
        out.push({
            id:              i + 1,
            numero:          isAuthorized ? r.numero : (r.numero ? r.numero.slice(0, -4) + '****' : 'Anónimos'),
            timestamp:       r.firstTs,
            fecha:           new Date(r.firstTs * 1000).toLocaleString('es-EC', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' }),
            messages:        r.messages.length,
            lat, lng,
            coords_source,
            maps_url:        lat && lng ? `https://www.google.com/maps?q=${lat},${lng}` : null,
            url_original:    url_original || stCached.url_original || null,
            descripcion:     rawTextos || null,
            hasMedia:        r.hasMedia,
            media_urls,
            ultima_foto_url: media_urls.length > 0 ? media_urls[media_urls.length - 1] : null,
            ...getState(key),
            pushed_to_map:   pushed,
            // Tipo: override manual > detección automática
            tipo_evento:     stCachedForType.tipo_evento || detectTipo(textos),
        });
    }

    // Ordenar por actividad más reciente (mensaje más nuevo al principio)
    const sorted = out.sort((a, b) => b.lastTs - a.lastTs);

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end(JSON.stringify({
        total:          sorted.length,
        con_coordenadas: sorted.filter(r => r.lat).length,
        sin_coordenadas: sorted.filter(r => !r.lat).length,
        reports:        sorted
    }));
}

const server = http.createServer(async (req, res) => {
    // CORS Preflight
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
        res.writeHead(204);
        res.end();
        return;
    }
    const parsed = new URL(req.url, `http://${req.headers.host}`);

    const isPublicMedia = parsed.pathname.startsWith('/media/') || parsed.pathname.startsWith('/audit_fotos/');
    const isPublicApi = parsed.pathname === '/api/reports' || parsed.pathname === '/api/reportes' || parsed.pathname === '/api/state' || parsed.pathname === '/api/bot-state' || parsed.pathname === '/api/qr-data';
    const isExempt = isPublicMedia || isPublicApi;

    let isAuthorized = false;
    const BOT_ADMIN_PASSWORD = process.env.BOT_ADMIN_PASSWORD || '';
    const queryAuth = parsed.searchParams.get('auth');
    const authHeader = req.headers['authorization'];
    const expectedAuth = 'Basic ' + Buffer.from(`admin:${BOT_ADMIN_PASSWORD}`).toString('base64');
    const hasValidHeader = authHeader && authHeader === expectedAuth;
    const hasValidQuery = queryAuth && queryAuth === BOT_ADMIN_PASSWORD;

    if (hasValidHeader || hasValidQuery) {
        isAuthorized = true;
    }

    if (!isExempt && !isAuthorized) {
        res.setHeader('WWW-Authenticate', 'Basic realm="SAR Bot Admin"');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.statusCode = 401;
        res.end('Unauthorized');
        return;
    }
    if (parsed.pathname.startsWith('/media/')) {
        const fileName = path.basename(parsed.pathname);
        const filePath = path.join(MEDIA_DIR, fileName);
        const resolvedPath = path.resolve(filePath);
        const resolvedBase = path.resolve(MEDIA_DIR);
        if (resolvedPath.startsWith(resolvedBase) && fs.existsSync(resolvedPath)) {
            const ext = path.extname(fileName).toLowerCase();
            const mime = ext === '.mp4' ? 'video/mp4' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
            res.setHeader('Content-Type', mime);
            res.end(fs.readFileSync(resolvedPath));
        } else { res.statusCode = 404; res.end(); }
        return;
    }
    if (parsed.pathname === '/guia') {
        const guiaPath = path.join(__dirname, '../../public/guia.html');
        if (fs.existsSync(guiaPath)) { res.setHeader('Content-Type','text/html'); res.end(fs.readFileSync(guiaPath)); }
        else { res.statusCode = 404; res.end('Guía no encontrada'); }
        return;
    }
    if (parsed.pathname === '/api/state' || parsed.pathname === '/api/bot-state') { serveApiState(res, isAuthorized); return; }
    if (parsed.pathname === '/api/reports' || parsed.pathname === '/api/reportes') { serveApiReports(res, isAuthorized); return; } // alias para admin.js
    if (parsed.pathname === '/api/send-direct') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        try {
            const data = body ? JSON.parse(body) : {};
            const num = data.number || targetJid || 'YOUR_GROUP_ID@g.us';
            const text = data.text || '✅ *San Antonio Responde:* Tu reporte ha sido registrado y publicado en el mapa comunitario. 🗺️\nVer en vivo: https://sanantonioresponde.org';
            const jid = num.endsWith('@g.us') ? num : (num.includes('@') ? num : `${num.replace(/[^0-9]/g, '')}@s.whatsapp.net`);
            
            if (!sock) throw new Error('Bot no conectado');
            await sock.sendMessage(jid, { text: text });
            addLog(`📤 Mensaje directo enviado con éxito a ${jid}`);
            res.end(JSON.stringify({ ok: true, recipient: jid }));
            return;
        } catch(e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
            return;
        }
    }
    if (parsed.pathname === '/api/reply-to-last') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (!sock) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Bot no conectado' }));
            return;
        }
        try {
            const targetGroupJid = targetJid || 'YOUR_GROUP_ID@g.us';
            const groups = getGroups();
            const lastGroup = groups[groups.length - 1];
            const catName = lastGroup ? (detectTipo(lastGroup.messages.map(m=>m.body).join(' ')) || 'incidente').replace(/_/g, ' ').toUpperCase() : 'INCIDENTE';
            const textReply = `✅ *San Antonio Responde:* Reporte (*${catName}*) registrado y publicado en el mapa comunitario. 🗺️\nVer en vivo: https://sanantonioresponde.org`;
            
            await sock.sendMessage(targetGroupJid, { text: textReply });
            addLog(`📣 Confirmación forzada de último reporte (${catName}) enviada al grupo ${targetGroupJid}`);
            res.end(JSON.stringify({ ok: true, group: targetGroupJid, tipo: catName }));
            return;
        } catch(e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
            return;
        }
    }
    if (parsed.pathname === '/api/reply-today') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        if (!sock) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'Bot no conectado' }));
            return;
        }
        try {
            const nowTs = Date.now();
            const dayMs = 24 * 60 * 60 * 1000;
            let sentCount = 0;

            for (const [j, msgs] of Object.entries(allMessages)) {
                if (!Array.isArray(msgs)) continue;
                const todayMsgs = msgs.filter(m => {
                    if (!m.timestamp) return false;
                    const ts = m.timestamp > 1e11 ? m.timestamp : m.timestamp * 1000;
                    return (nowTs - ts) <= dayMs;
                });

                if (todayMsgs.length > 0) {
                    const recipientJid = (j === 'dm' ? targetJid : j);
                    if (!recipientJid) continue;
                    const lastM = todayMsgs[todayMsgs.length - 1];
                    const catName = (detectTipo(todayMsgs.map(x=>x.body).join(' ')) || 'incidente').replace(/_/g, ' ').toUpperCase();
                    const textReply = `✅ *San Antonio Responde:* Reporte (*${catName}*) registrado y sincronizado en el mapa comunitario. 🗺️\nVer en vivo: https://sanantonioresponde.org`;

                    if (lastM && lastM.id) {
                        try {
                            await sock.sendMessage(recipientJid, { react: { text: '📍', key: { remoteJid: recipientJid, fromMe: false, id: lastM.id } } });
                        } catch(e) {}
                    }
                    await sock.sendMessage(recipientJid, { text: textReply });
                    sentCount++;
                    addLog(`💬 Respuesta forzada enviada a chat ${j} por ${todayMsgs.length} mensajes de hoy`);
                }
            }

            res.end(JSON.stringify({ ok: true, sent: sentCount }));
            return;
        } catch(e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
            return;
        }
    }
    // /api/push-to-map → delegar a autoFlushToMap y esperar resultado
    if (parsed.pathname === '/api/push-to-map') {
        await new Promise(resolve => {
            const prev = pushedReports.size;
            autoFlushToMap();
            setTimeout(() => {
                const pushed = pushedReports.size - prev;
                res.setHeader('Content-Type', 'application/json');
                res.setHeader('Access-Control-Allow-Origin', '*');
                res.end(JSON.stringify({ ok: true, pushed }));
                resolve();
            }, 4000);
        });
        return;
    }

    // /api/reports/:id/estado   PUT
    // /api/reports/:id/urgencia PUT
    // /api/reports/:id/tipo     PUT  ? reclasificación manual
    // /api/reports/:id/nota     POST
    const mgmtMatch = parsed.pathname.match(/^\/api\/reports\/(\d+)\/(estado|urgencia|nota|tipo)$/);
    if (mgmtMatch) {
        const idx = parseInt(mgmtMatch[1]) - 1;
        const action = mgmtMatch[2];
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        try {
            const data = JSON.parse(body);
            // Reconstruir la key del reporte por índice
            const groups = getGroups();
            if (idx < 0 || idx >= groups.length) { res.statusCode = 404; res.end(JSON.stringify({ error: 'Not found' })); return; }
            const key = `${groups[idx].numero}:${groups[idx].firstTs}`;
            let updated;
            if (action === 'nota') {
                const s = getState(key);
                s.notas.push({ texto: data.texto, fecha: new Date().toISOString(), autor: data.autor || 'admin' });
                saveState();
                updated = s;
            } else if (action === 'tipo') {
                updated = setState(key, { tipo_evento: data.tipo_evento });
            } else {
                updated = setState(key, { [action]: data[action] });
                
                // --- RESPUESTA AUTOM?TICA EN WHATSAPP ---
                if (action === 'estado' && sock && sockReady) {
                    const targetMsg = groups[idx].messages[0];
                    if (targetMsg && targetMsg.id && targetMsg.originalJid) {
                        let textReply = '';
                        if (data.estado === 'reportado' || data.estado === 'pendiente') {
                            textReply = `📥 *San Antonio Responde*\nTu reporte ha sido registrado por nuestro equipo ciudadano. Está en la cola para revisión.`;
                        } else if (data.estado === 'verificado') {
                            textReply = `🔍 *San Antonio Responde*\nTu reporte ha sido verificado en territorio. Procederemos a exigir la solución a las autoridades competentes, ya que es su obligación ineludible atenderlo.`;
                        } else if (data.estado === 'gestionado') {
                            textReply = `🛠️ *San Antonio Responde*\nEste reporte está en gestión. Hemos ingresado el reclamo y estamos presionando a la entidad gubernamental responsable para que haga su trabajo.`;
                        } else if (data.estado === 'arreglado_comunidad' || data.estado === 'resuelto_comunidad') {
                            textReply = `✅ *San Antonio Responde*\nEste problema ha sido *RESUELTO POR LA COMUNIDAD*. Ante la ineptitud, abandono y falta de respuesta de las autoridades, los vecinos organizados lo hemos solucionado. ¡Gracias por no callar!`;
                        } else if (data.estado === 'arreglado_municipio' || data.estado === 'resuelto_municipio') {
                            textReply = `✅ *San Antonio Responde*\nEste problema ha sido *RESUELTO POR LA ENTIDAD RESPONSABLE*. Tras nuestra constante presión y exigencia, finalmente hicieron su trabajo. Seguimos vigilantes.`;
                        } else if (data.estado === 'stalled') {
                            textReply = `⚠️ *San Antonio Responde*\nEste reporte se encuentra estancado debido a la burocracia, lentitud o falta de respuesta de la entidad pública responsable. Seguiremos insistiendo.`;
                        } else if (data.estado === 'archivado') {
                            textReply = `📦 *San Antonio Responde*\nEste reporte ha sido cerrado y archivado.`;
                        } else if (data.estado === 'falso') {
                            textReply = `🚫 *San Antonio Responde*\nEste reporte ha sido clasificado como FALSO o SPAM tras la auditoría. Por favor, usa este canal responsablemente.`;
                        }
                        
                        if (textReply) {
                            try {
                                await sock.sendMessage(targetJid, { text: textReply }, { 
                                    quoted: { 
                                        key: { 
                                            remoteJid: targetJid, 
                                            fromMe: false, 
                                            id: targetMsg.id, 
                                            participant: targetMsg.originalJid 
                                        },
                                        message: { conversation: targetMsg.body || '' } // Stub message for quoting
                                    } 
                                });
                                setState(key, { response_sent: data.estado });
                                saveState();
                                addLog(`💬 Auto-respuesta enviada para reporte #${idx+1} (${data.estado})`);
                            } catch (e) {
                                addLog(`⚠️ Error al enviar auto-respuesta: ${e.message}`);
                            }
                        }
                    }
                }
            }
            addLog(`📋 Reporte #${idx+1} → ${action}: ${JSON.stringify(data)}`);
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ ok: true, key, updated }));
        } catch(e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
        return;
    }

    // POST /api/reports/:id/foto — subir foto de auditoría de campo (base64 o multipart)
    const fotoMatch = parsed.pathname.match(/^\/api\/reports\/(\d+)\/foto$/);
    if (fotoMatch) {
        const idx = parseInt(fotoMatch[1]) - 1;
        let chunks = [];
        req.on('data', d => chunks.push(d));
        await new Promise(r => req.on('end', r));
        try {
            const body = Buffer.concat(chunks);
            const data = JSON.parse(body.toString());
            // Espera { foto_base64: "data:image/jpeg;base64,..." o solo base64 crudo, nota?: "" }
            const b64 = (data.foto_base64 || '').replace(/^data:image\/\w+;base64,/, '');
            if (!b64) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Sin imagen' })); return; }

            // Reconstruir key
            const groups = getGroups();
            if (idx < 0 || idx >= groups.length) { res.statusCode = 404; res.end(JSON.stringify({ error: 'Not found' })); return; }
            const key = `${groups[idx].numero}:${groups[idx].firstTs}`;

            // Guardar imagen
            const fname = `audit_${Date.now()}_r${idx+1}.jpg`;
            fs.writeFileSync(path.join(FOTOS_DIR, fname), Buffer.from(b64, 'base64'));
            const url = `/audit_fotos/${fname}`;

            // Registrar en estado del incidente
            const s = getState(key);
            s.auditoria.push({ foto: url, nota: data.nota || '', fecha: new Date().toISOString() });
            saveState();

            addLog(`📸 Foto de auditoría guardada para reporte #${idx+1}: ${fname}`);
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ ok: true, url, key }));
        } catch(e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
        return;
    }

    // POST /api/reports/:id/attach-msg — Vincular mensaje manual a un reporte
    const attachMatch = parsed.pathname.match(/^\/api\/reports\/(\d+)\/attach-msg$/);
    if (attachMatch) {
        const reportIdx = parseInt(attachMatch[1]) - 1;
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        try {
            const data = JSON.parse(body);
            const groups = getGroups();
            if (reportIdx < 0 || reportIdx >= groups.length) throw new Error('Reporte no existe');
            const targetReport = groups[reportIdx];
            const reportKey = `${targetReport.numero}:${targetReport.firstTs}`;
            const msg = Object.values(allMessages).flat().find(m => m.id === data.msgId);
            if (!msg) throw new Error('Mensaje no encontrado');
            setState(`${msg.numero}:${msg.timestamp}`, { manually_attached_to: reportKey });
            saveState();
            addLog(`🔗 Mensaje ${data.msgId.slice(-6)} vinculado a reporte #${reportIdx+1}`);
            res.end(JSON.stringify({ ok: true }));
        } catch(e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
        return;
    }

    // POST /api/send-pending-replies — Forzar el envío de respuestas de WhatsApp pendientes
    if (parsed.pathname === '/api/send-pending-replies') {
        if (!sock) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ error: 'Bot no conectado' }));
            return;
        }
        
        cancelPendingReplies = false; // Reset flag on start
        const force = parsed.searchParams.get('force') === 'true' || parsed.searchParams.get('last') === 'true';
        const lastOnly = parsed.searchParams.get('last') === 'true';
        const groups = getGroups();
        const queue = [];
        
        const targetGroups = lastOnly ? [groups[groups.length - 1]].filter(Boolean) : groups;
        for (let i = 0; i < targetGroups.length; i++) {
            const r = targetGroups[i];
            const key = `${r.numero}:${r.firstTs}`;
            const st = getState(key);
            
            if (force || st.response_sent !== st.estado) {
                let textReply = '';
                if (st.estado === 'reportado' || st.estado === 'pendiente' || !st.estado) {
                    const catName = (detectTipo(r.messages.map(m=>m.body).join(' ')) || 'incidente').replace(/_/g, ' ').toUpperCase();
                    textReply = `✅ *San Antonio Responde:* Reporte (*${catName}*) registrado y publicado en el mapa comunitario. 🗺️\nVer en vivo: https://sanantonioresponde.org`;
                } else if (st.estado === 'verificado') {
                    textReply = `🔍 *San Antonio Responde*\nTu reporte ha sido verificado en territorio. Procederemos a exigir la solución a las autoridades competentes, ya que es su obligación ineludible atenderlo.`;
                } else if (st.estado === 'gestionado') {
                    textReply = `🛠️ *San Antonio Responde*\nEste reporte está en gestión. Hemos ingresado el reclamo y estamos presionando a la entidad gubernamental responsable para que haga su trabajo.`;
                } else if (st.estado === 'arreglado_comunidad' || st.estado === 'resuelto_comunidad') {
                    textReply = `✅ *San Antonio Responde*\nEste problema ha sido *RESUELTO POR LA COMUNIDAD*. Ante la ineptitud, abandono y falta de respuesta de las autoridades, los vecinos organizados lo hemos solucionado. ¡Gracias por no callar!`;
                } else if (st.estado === 'arreglado_municipio' || st.estado === 'resuelto_municipio') {
                    textReply = `✅ *San Antonio Responde*\nEste problema ha sido *RESUELTO POR LA ENTIDAD RESPONSABLE*. Tras nuestra constante presión y exigencia, finalmente hicieron su trabajo. Seguimos vigilantes.`;
                } else if (st.estado === 'stalled') {
                    textReply = `⚠️ *San Antonio Responde*\nEste reporte se encuentra estancado debido a la burocracia, lentitud o falta de respuesta de la entidad pública responsable. Seguiremos insistiendo.`;
                } else if (st.estado === 'archivado') {
                    textReply = `📦 *San Antonio Responde*\nEste reporte ha sido cerrado y archivado.`;
                } else if (st.estado === 'falso') {
                    textReply = `🚫 *San Antonio Responde*\nEste reporte ha sido clasificado como FALSO o SPAM tras la auditoría. Por favor, usa este canal responsablemente.`;
                }
                
                if (textReply) {
                    const recipientJid = targetJid || (r.numero.includes('@') ? r.numero : `${r.numero}@s.whatsapp.net`);
                    const targetMsg = r.messages[0];
                    const participantJid = (targetMsg && targetMsg.originalJid) || (r.numero.includes('@') ? r.numero : `${r.numero}@s.whatsapp.net`);
                    queue.push({ key, targetJid: recipientJid, participantJid, textReply, targetMsg, estado: st.estado, idx: i });
                }
            }
        }
        
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ ok: true, queued: queue.length }));
        
        if (queue.length > 0) {
            addLog(`🚀 Iniciando envío de ${queue.length} respuestas automáticas pendientes...`);
            (async () => {
                for (const item of queue) {
                    try {
                        if (cancelPendingReplies) {
                            addLog(`🛑 Envío de respuestas automáticas cancelado por el usuario.`);
                            break;
                        }
                        if (!sock || !sockReady) {
                            await new Promise(r => setTimeout(r, 3000));
                            if (!sock || !sockReady) continue;
                        }
                        
                        await sock.sendMessage(item.targetJid, { text: item.textReply });
                        setState(item.key, { response_sent: item.estado });
                        saveState();
                        addLog(`💬 Respuesta forzada enviada para reporte #${item.idx+1} (${item.estado}) a ${item.targetJid}`);
                        await new Promise(resolve => setTimeout(resolve, 2000));
                    } catch (e) {
                        addLog(`⚠️ Error al enviar respuesta para ${item.key}: ${e.message}`);
                    }
                }
                if (!cancelPendingReplies) {
                    addLog(`✅ Envío de respuestas automáticas completado.`);
                }
            })();
        }
        return;
    }

    // POST /api/send-direct — Enviar mensaje directo simple sin sintaxis compleja
    if (parsed.pathname === '/api/send-direct') {
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        try {
            const data = JSON.parse(body);
            const num = data.number || '';
            const text = data.text || '✅ *San Antonio Responde:* Tu reporte de hoy ha sido registrado y sincronizado en el mapa comunitario. 🗺️\nVer en vivo: https://sanantonioresponde.org';
            const jid = num.endsWith('@g.us') ? num : (num.includes('@') ? num : `${num.replace(/[^0-9]/g, '')}@s.whatsapp.net`);
            
            if (!sock) throw new Error('Bot no conectado');
            await sock.sendMessage(jid, { text: text });
            addLog(`📤 Mensaje directo enviado con éxito a ${jid}`);
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ ok: true, recipient: jid }));
            return;
        } catch(e) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ error: e.message }));
            return;
        }
    }

    // POST /api/cancel-pending-replies — Cancelar el envío de respuestas de WhatsApp pendientes
    if (parsed.pathname === '/api/cancel-pending-replies') {
        cancelPendingReplies = true;
        addLog(`🛑 Solicitud de cancelación recibida de parte del administrador.`);
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ ok: true }));
        return;
    }

    // GET /api/resync-map — Re-empujar todos los incidentes con coordenadas a la base de datos
    if (parsed.pathname === '/api/resync-map') {
        pushedReports.clear();
        if (fs.existsSync(PUSHED_FILE)) {
            try { fs.unlinkSync(PUSHED_FILE); } catch(_) {}
        }
        autoFlushToMap();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ ok: true, message: 'Re-sincronización del mapa iniciada.' }));
        return;
    }

    // DELETE /api/reports/:id — Eliminar un reporte
    const deleteReportMatch = parsed.pathname.match(/^\/api\/reports\/(\d+)$/);
    if (req.method === 'DELETE' && deleteReportMatch) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const idx = parseInt(deleteReportMatch[1]) - 1;
        const groups = getGroups();
        if (idx < 0 || idx >= groups.length) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: 'Reporte no encontrado' }));
            return;
        }
        const key = `${groups[idx].numero}:${groups[idx].firstTs}`;
        setState(key, { deleted: true });
        addLog(`🗑️ Reporte #${idx+1} eliminado.`);
        res.end(JSON.stringify({ ok: true, key }));
        return;
    }


    // GET /api/dms — Historial de mensajes directos en memoria
    if (req.method === 'GET' && parsed.pathname === '/api/dms') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const dms = allMessages['dm'] || [];
        res.end(JSON.stringify({ total: dms.length, dms: dms.slice(-200) }));
        return;
    }

    // DELETE /api/dms/:id — Eliminar un DM por ID
    if (req.method === 'DELETE' && parsed.pathname.startsWith('/api/dms/')) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const msgId = parsed.pathname.split('/api/dms/')[1];
        if (!msgId) { res.end(JSON.stringify({ ok: false, error: 'Falta ID' })); return; }
        const before = (allMessages['dm'] || []).length;
        allMessages['dm'] = (allMessages['dm'] || []).filter(m => m.id !== msgId);
        const removed = before - allMessages['dm'].length;
        if (removed > 0) saveDmHistory();
        res.end(JSON.stringify({ ok: true, removed }));
        return;
    }

    // DELETE /api/dms — Eliminar TODOS los DMs
    if (req.method === 'DELETE' && parsed.pathname === '/api/dms') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const count = (allMessages['dm'] || []).length;
        allMessages['dm'] = [];
        saveDmHistory();
        res.end(JSON.stringify({ ok: true, removed: count }));
        return;
    }


    // DELETE /api/messages/:id — Eliminar mensaje del grupo por ID
    if (req.method === 'DELETE' && parsed.pathname.startsWith('/api/messages/')) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const msgId = decodeURIComponent(parsed.pathname.split('/api/messages/')[1] || '');
        if (!msgId) { res.end(JSON.stringify({ ok: false, error: 'Falta ID' })); return; }
        let removed = 0;
        for (const jid of Object.keys(allMessages)) {
            if (jid === 'dm') continue;
            const before = allMessages[jid].length;
            allMessages[jid] = allMessages[jid].filter(m => m.id !== msgId);
            const delta = before - allMessages[jid].length;
            if (delta > 0) { removed += delta; saveToFile(jid, groupNames[jid], allMessages[jid]); }
        }
        addLog('\uD83D\uDDD1\uFE0F Mensaje ' + msgId.slice(-6) + ' eliminado de grupo (' + removed + ')');
        res.end(JSON.stringify({ ok: true, removed }));
        return;
    }

    // DELETE /api/messages — Borrar selección de mensajes (body: {ids: [...]})
    if (req.method === 'DELETE' && parsed.pathname === '/api/messages') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        let ids = [];
        try { ids = JSON.parse(body).ids || []; } catch(e) {}
        const idSet = new Set(ids);
        let removed = 0;
        for (const jid of Object.keys(allMessages)) {
            if (jid === 'dm') continue;
            const before = allMessages[jid].length;
            allMessages[jid] = allMessages[jid].filter(m => !idSet.has(m.id));
            const delta = before - allMessages[jid].length;
            if (delta > 0) { removed += delta; saveToFile(jid, groupNames[jid], allMessages[jid]); }
        }
        addLog('\uD83D\uDDD1\uFE0F ' + removed + ' mensajes eliminados (bulk)');
        res.end(JSON.stringify({ ok: true, removed }));
        return;
    }

        // GET /api/fetch-dms?num=<phone> — Solicitar historial de DMs de un número
    if (parsed.pathname === '/api/fetch-dms') {
        if (!sock || !sockReady) { res.end(JSON.stringify({ ok: false, error: 'Bot no conectado' })); return; }
        let num = (parsed.searchParams.get('num') || '').replace(/\D/g,'');
        if (!num) { res.end(JSON.stringify({ ok: false, error: 'Falta num' })); return; }
        // Normalizar al formato internacional de Ecuador (593)
        if (num.startsWith('0')) num = '593' + num.slice(1);
        if (!num.startsWith('593')) num = '593' + num;
        const jid = num + '@s.whatsapp.net';
        addLog(`📡 Solicitando historial DMs de +${num}...`);
        try {
            await sock.fetchMessageHistory(200, { id: '', fromMe: false, remoteJid: jid }, Date.now());
            res.end(JSON.stringify({ ok: true, jid, msg: 'Solicitud enviada, espera ~5s y refresca DMs' }));
        } catch(e) {
            res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
    }

    // GET /api/fetch-all-dms?num=099... — Solicitar historial DMs (todos conocidos o número específico)
    if (parsed.pathname === '/api/fetch-all-dms') {
        if (!sock || !sockReady) { res.end(JSON.stringify({ ok: false, error: 'Bot no conectado' })); return; }
        try {
            let num = (parsed.searchParams?.get('num') || '').replace(/\D/g,'');
            let jidsToFetch = [];
            
            if (num) {
                if (num.startsWith('0')) num = '593' + num.slice(1);
                if (!num.startsWith('593')) num = '593' + num;
                jidsToFetch.push(num + '@s.whatsapp.net');
                // Si conocemos el @lid de este número, pedirlo también
                const lidJid = Object.entries(lidMap).find(([lid, phone]) => phone === num)?.[0];
                if (lidJid) jidsToFetch.push(lidJid);
            } else {
                // Si no se pide un número específico, recuperar de allMessages y de los incidentes registrados
                const dmSet = new Set(Object.keys(allMessages).filter(k => k.endsWith('@s.whatsapp.net')));
                
                // INCLUIR TODOS LOS @lid CONOCIDOS (Source of Truth para historial)
                Object.keys(lidMap).forEach(lid => dmSet.add(lid));
                
                // Recuperar números de la base de datos de incidentes
                if (typeof incidentState === 'object') {
                    Object.keys(incidentState).forEach(key => {
                        const number = key.split(':')[0];
                        if (number && number.length > 8) {
                            const jid = number.includes('@') ? number : `${number}@s.whatsapp.net`;
                            if (jid.endsWith('@s.whatsapp.net')) dmSet.add(jid);
                        }
                    });
                }
                jidsToFetch = Array.from(dmSet);
            }

            addLog(`📡 Extrayendo historial de ${jidsToFetch.length} chats DM...`);
            let fetched = 0;
            for (const jid of jidsToFetch) {
                try {
                    await sock.fetchMessageHistory(200, { id: '', fromMe: false, remoteJid: jid }, Date.now());
                    fetched++;
                    await new Promise(r => setTimeout(r, 300));
                } catch(e) {}
            }
            res.end(JSON.stringify({ ok: true, fetched, msg: 'Historial solicitado. Los mensajes aparecerán en ~5s.' }));
        } catch(e) {
            res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
    }

    // GET /api/vif-alerts — Retorna DMs clasificados como VIF, seguridad, robo para módulo Policía
    if (parsed.pathname === '/api/vif-alerts') {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        const ALERT_TIPOS = ['vif', 'seguridad', 'robo', 'asalto', 'libador', 'mensaje_odio'];
        const dms = (allMessages['dm'] || []).filter(m => {
            if (!m.body) return false;
            const tipo = detectTipo(m.body);
            return ALERT_TIPOS.includes(tipo);
        }).map(m => ({
            ...m,
            tipo: detectTipo(m.body),
            urgencia: ['vif','robo','asalto'].includes(detectTipo(m.body)) ? 'critica' : 'alta'
        })).sort((a,b) => b.timestamp - a.timestamp);
        // También incluir incidentes del backend con origen dm y tipo relevante
        const backendAlerts = backendIncidents.filter(inc =>
            inc.origen === 'whatsapp_dm' && ALERT_TIPOS.some(t => inc.tipo_evento?.includes(t))
        );
        res.end(JSON.stringify({ total: dms.length, alerts: dms, backend_incidents: backendAlerts }));
        return;
    }

    // GET /api/test-extract — Prueba aislada para forzar extracción del grupo y del DM 8229
    if (parsed.pathname === '/api/test-extract') {
        if (!sock || !sockReady) { 
            res.end(JSON.stringify({ ok: false, error: 'Bot no conectado' })); 
            return; 
        }
        try {
            addLog(`🧪 Iniciando test aislado de extracción (Triggering history fetch)...`);
            
            // 1. Grupo
            if (targetJid) {
                addLog(`📡 Solicitando historial del grupo ${targetJid}...`);
                await sock.fetchMessageHistory(100, { id: '', fromMe: false, remoteJid: targetJid }, Date.now());
            }

            // 2. DM 8229
            const dmJid = (process.env.DM_TEST_JID || '');
            addLog(`📡 Solicitando historial del DM ${dmJid}...`);
            await sock.fetchMessageHistory(100, { id: '', fromMe: false, remoteJid: dmJid }, Date.now());

            res.end(JSON.stringify({ ok: true, msg: 'Petición de historial enviada. Los mensajes aparecerán en el panel en unos segundos.' }));
        } catch(e) {
            addLog(`❌ Error Test General: ${e.message}`);
            res.end(JSON.stringify({ ok: false, error: e.message }));
        }
        return;
    }


    if (parsed.pathname === '/api/group-msgs') {
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        try {
            const data = JSON.parse(body);
            const msgs = Object.values(allMessages).flat().filter(m => data.msgIds.includes(m.id));
            if (msgs.length === 0) throw new Error('Mensajes no encontrados');
            
            // Ordenar por fecha: el más antiguo es el ancla
            msgs.sort((a,b) => a.timestamp - b.timestamp);
            const anchor = msgs[0];
            const anchorKey = `${anchor.numero}:${anchor.timestamp}`;
            
            // Asegurar que el ancla sea un reporte base
            const anchorState = getState(anchorKey);
            delete anchorState.manually_attached_to;
            
            // Vincular los demás al ancla
            for (let i = 1; i < msgs.length; i++) {
                setState(`${msgs[i].numero}:${msgs[i].timestamp}`, { manually_attached_to: anchorKey });
            }
            saveState();
            addLog(`✨ Creado nuevo reporte con ${msgs.length} mensajes (Ancla: ${anchor.id.slice(-6)})`);
            res.end(JSON.stringify({ ok: true }));
        } catch(e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
        return;
    }

    if (parsed.pathname === '/api/start') { connect(parsed.searchParams.get('num')); res.end('ok'); return; }
    if (parsed.pathname === '/api/fetch') { sock?.fetchMessageHistory(500, { id:'', fromMe:false, remoteJid: targetJid }, Date.now()).catch(()=>{}); res.end('ok'); return; }

    // GET /api/qr-data — Estado del QR y código de vinculación (para polling sin meta-refresh)
    if (parsed.pathname === '/api/qr-data') {
        const qrImg = (qrReceived && latestQr) ? await QRCode.toDataURL(latestQr).catch(()=>'') : '';
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({
            connected: sockReady,
            hasQR: qrReceived && !!latestQr,
            qrImg,
            pairingCode: pairingCode || ''
        }));
        return;
    }


    // POST /api/force-resync — Limpiar mensajes en memoria y pedir historial completo fresco a WhatsApp
    // Los creds, estados e incidents_state.json se preservan intactos
    if (parsed.pathname === '/api/force-resync') {
        if (!sock || !sockReady || !targetJid) {
            res.statusCode = 503;
            res.end(JSON.stringify({ error: 'Bot no conectado o grupo no configurado' }));
            return;
        }
        try {
            const prevCount = (allMessages[targetJid] || []).length;
            // Limpiar solo mensajes del grupo en memoria (no el archivo aún — se sobrescribirá)
            allMessages[targetJid] = [];
            // Solicitar historial completo con tokens frescos a WhatsApp
            await sock.fetchMessageHistory(500, { id: '', fromMe: false, remoteJid: targetJid }, Date.now());
            addLog(`🔄 force-resync: limpiados ${prevCount} msgs. Historial solicitado. Media se re-descargará.`);
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ ok: true, prev_count: prevCount, status: 'Historial solicitado — espera 30-60s y recarga el panel' }));
        } catch(e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }

    if (parsed.pathname === '/api/retry-media') {
        const specificId = parsed.searchParams.get('id');
        if (specificId && pendingMediaRetry.has(specificId)) {
            // Reintento individual — ejecutar de inmediato
            retryPendingMedia();
        } else if (!specificId) {
            retryPendingMedia();
        }
        const missing = Object.values(allMessages).flat().filter(m => m.hasMedia && !m.media).length;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ ok: true, pending: pendingMediaRetry.size, missing }));
        return;
    }
    if (parsed.pathname === '/api/detach-msg') {
        let body = '';
        req.on('data', d => body += d);
        await new Promise(r => req.on('end', r));
        try {
            const data = JSON.parse(body);
            const msg = Object.values(allMessages).flat().find(m => m.id === data.msgId);
            if (!msg) throw new Error('Mensaje no encontrado');
            const mKey = `${msg.numero}:${msg.timestamp}`;
            setState(mKey, { manually_attached_to: '__detached__' });
            saveState();
            addLog(`🔓 Mensaje ${data.msgId.slice(-6)} desvinculado.`);
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ ok: true }));
        } catch(e) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(JSON.stringify({ error: e.message }));
        }
        return;
    }
    if (parsed.pathname === '/api/set-group') {
        const jid = parsed.searchParams.get('jid');
        if (jid && groupNames[jid]) {
            targetJid = jid;
            addLog(`🔀 Grupo cambiado a: ${groupNames[jid]}`);
            
            // Si no tenemos mensajes, intentar pedir 50 al servidor
            if (!allMessages[jid] || allMessages[jid].length === 0) {
                if (sock && sockReady) {
                    addLog(`? Pidiendo historial para ${groupNames[jid]}...`);
                    try {
                        const history = await sock.fetchMessagesFromId(jid, { count: 50 });
                        if (history && history.length > 0) {
                            await handleMsgs({ messages: history });
                            addLog(`✅ ${history.length} mensajes recuperados del servidor.`);
                        }
                    } catch(e) { addLog(`⚠️ No se pudo recuperar historial: ${e.message}`); }
                }
            }
            
            // Persistir selección
            if (allMessages[jid]) saveToFile(jid, groupNames[jid], allMessages[jid]);
        }
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ ok: true, targetJid, name: groupNames[jid] || '' }));
        return;
    }
    if (parsed.pathname === '/api/reset-all') {
        if (sock) {
            try { sock.ev.removeAllListeners(); sock.logout(); sock.end(undefined); } catch(e) {}
            sock = null;
        }
        try { if (fs.existsSync(AUTH_DIR)) fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch(e) {}
        if (fs.existsSync(OUTPUT_FILE)) fs.unlinkSync(OUTPUT_FILE);
        sockReady = false; qrReceived = false;
        setTimeout(() => connect(BOT_PHONE_NUMBER || null), 1000);
        res.end('ok'); return;
    }
    if (parsed.pathname === '/api/ai-organize') {
        const result = await requestAIOrganization();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify(result));
        return;
    }
    if (parsed.pathname.startsWith('/audit_fotos/')) {
        const fname = path.basename(parsed.pathname);
        const fpath = path.join(FOTOS_DIR, fname);
        if (fs.existsSync(fpath)) { res.setHeader('Content-Type', 'image/jpeg'); res.end(fs.readFileSync(fpath)); }
        else { res.statusCode = 404; res.end(); }
        return;
    }
    if (parsed.pathname.startsWith('/data/')) {
        const baseDir = path.join(__dirname, '../../public');
        const fpath = path.join(baseDir, parsed.pathname);
        const resolvedPath = path.resolve(fpath);
        const resolvedBase = path.resolve(path.join(baseDir, 'data'));
        if (resolvedPath.startsWith(resolvedBase) && fs.existsSync(resolvedPath)) {
            const ext = path.extname(resolvedPath).toLowerCase();
            const mime = ext === '.json' ? 'application/json' : 'application/octet-stream';
            res.setHeader('Content-Type', mime);
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.end(fs.readFileSync(resolvedPath));
        } else { res.statusCode = 404; res.end(); }
        return;
    }

    if (parsed.pathname.startsWith('/api/')) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.end(JSON.stringify({ error: `API route not found: ${parsed.pathname}` }));
        return;
    }

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-Frame-Options', 'ALLOWALL');
    res.setHeader('Content-Security-Policy', 'frame-ancestors *');
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (parsed.query) {
        if (parsed.query.gap) activeGroupingRules.gap = parseInt(parsed.query.gap);
        if (parsed.query.split_cat !== undefined) activeGroupingRules.splitCat = parsed.query.split_cat === '1' || parsed.query.split_cat === 'true';
        if (parsed.query.split_loc !== undefined) activeGroupingRules.splitLoc = parsed.query.split_loc === '1' || parsed.query.split_loc === 'true';
    }

    if (sockReady) {
        // Calentar caché de coordenadas (resuelve short URLs) antes de renderizar
        // Usamos un fake-res para que serveApiReports llene incidentState sin enviar nada
        await serveApiReports({ setHeader: ()=>{}, end: ()=>{} });

        // Fallback: si no hay targetJid, elegir el primer grupo disponible
        if (!targetJid && Object.keys(groupNames).length > 0) {
            targetJid = Object.keys(groupNames)[0];
        }

        const rawMsgs = [...(allMessages[targetJid] || [])].filter(m => m && m.numero && (m.body || m.hasMedia));
        const groups2 = getGroups(rawMsgs);
        const displayReports = [...groups2].sort((a,b) => b.lastTs - a.lastTs);

        // Pre-serialización de datos en el servidor
        const serializedClientReports = JSON.stringify(displayReports.map((r,i)=>{
            const key = r.numero+':'+r.firstTs;
            const st = getState(key);
            const manualType = st.tipo_evento || detectTipo(r.messages.map(m=>m.body||'').join(' '));
            return {
                id: groups2.indexOf(r) + 1,
                numero: r.numero,
                tipo: manualType,
                hora: new Date(r.firstTs*1000).toLocaleTimeString('es-EC',{hour:'2-digit',minute:'2-digit'})
            };
        }));

        const serializedReports = JSON.stringify(displayReports.map((r, idx) => {
          const key = r.numero + ":" + r.firstTs;
          const st = getState(key);
          const textos = r.messages.map(m => m.body || '').join(' ');
          const tipoFinal = st.tipo_evento || detectTipo(textos);
          const lat = st.resolved_lat || null;
          const lng = st.resolved_lng || null;
          const mediaUrls = r.messages.filter(m => m.media).map(m => m.media);
          const auditFotos = (st.auditoria || []).map(a => a.foto);
          
          return {
            id: idx + 1,
            key: key,
            numero: r.numero,
            firstTs: r.firstTs,
            lastTs: r.lastTs,
            messages: r.messages.map(m => ({ id: m.id, body: m.body || '', media: m.media || null, hasMedia: !!m.hasMedia })),
            hasLoc: r.hasLoc,
            lat: lat,
            lng: lng,
            resolved_source: st.resolved_source || null,
            estado: st.estado || 'reportado',
            urgencia: st.urgencia || 'media',
            tipo_evento: tipoFinal,
            notas: st.notas || [],
            auditoria: st.auditoria || [],
            media_urls: [...mediaUrls, ...auditFotos]
          };
        }));

        // Categorías: mismas keys y labels que el frontend :2000
        const TIPO_META = {
            bache:            { icon: '🛣️', color: '#f59e0b', label: 'Bache / Hueco en vía' },
            fuga_agua:        { icon: '💧', color: '#3b82f6', label: 'Fuga de Agua' },
            poste_cables:     { icon: '💡', color: '#eab308', label: 'Poste / Cables' },
            alcantarilla:     { icon: '💦', color: '#6b7280', label: 'Alcantarilla / Desagüe' },
            via_intransitable:{ icon: '🚧', color: '#f97316', label: 'Vía Intransitable' },
            socavon:          { icon: '🕳️', color: '#dc2626', label: 'Socavón / Hundimiento' },
            crecida_quebrada: { icon: '🌊', color: '#06b6d4', label: 'Inundación / Crecida' },
            incendio:         { icon: '🔥', color: '#f97316', label: 'Incendio' },
            deslizamiento:    { icon: '⛰️', color: '#78716c', label: 'Deslizamiento / Derrumbe' },
            basura:           { icon: '🗑️', color: '#84cc16', label: 'Basura' },
            escombros:        { icon: '🧱', color: '#a16207', label: 'Escombros / Obra' },
            animal_peligroso: { icon: '🐾', color: '#a78bfa', label: 'Animal Peligroso' },
            semaforo:         { icon: '🚦', color: '#ef4444', label: 'Semáforo / Señal' },
            arbol_caido:      { icon: '🪵', color: '#22c55e', label: 'Árbol / Rama Caída' },
            seguridad:        { icon: '🚨', color: '#dc2626', label: 'Seguridad / Delincuencia' },
            libador:          { icon: '🍺', color: '#7c3aed', label: 'Libador en Vía Pública' },
            vif:              { icon: '💜', color: '#ec4899', label: 'Violencia Intrafamiliar' },
            grafiti:          { icon: '🎨', color: '#8b5cf6', label: 'Grafiti / Vandalismo' },
            mensaje_odio:     { icon: '🚫', color: '#dc2626', label: 'Mensaje de Odio' },
            otro:             { icon: '❓', color: '#94a3b8', label: 'Otro' }
        };
        const serializedTipoMeta = JSON.stringify(TIPO_META);
        // Estados: mismos que el frontend :2000
        const ESTADO_META = {
            reportado:          { color: '#a39e93', label: '📥 Inbox' },
            verificado:         { color: '#d48806', label: '🔍 Auditado' },
            gestionado:         { color: '#4d5198', label: '🔧 Gestión' },
            arreglado_comunidad:{ color: '#28a745', label: '🤝 Vecinal' },
            arreglado_municipio:{ color: '#28a745', label: '🚧 Obra Ente' },
            stalled:            { color: '#cf1322', label: '⚠️ Estancado' },
            archivado:          { color: '#6b7280', label: '📦 Archivado' },
            falso:              { color: '#000000', label: '🚫 Falso / Spam' },
        };

        res.end(`<!DOCTYPE html><html lang="es"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>San Antonio Responde · Bot Panel</title>
<script>
(function() {
  const urlParams = new URLSearchParams(window.location.search);
  const auth = urlParams.get('auth');
  if (auth) {
    const originalFetch = window.fetch;
    window.fetch = function(url, options = {}) {
      options.headers = options.headers || {};
      options.headers['Authorization'] = 'Basic ' + btoa('admin:' + auth);
      return originalFetch(url, options);
    };
  }
})();
</script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js"></script>
<script src="https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@turf/turf@6/turf.min.js"></script>
<style>
@import url('https://fonts.googleapis.com/css2?family=Outfit:wght@400;600;800;900&display=swap');
:root{--bg:#030712;--glass:rgba(15,23,42,0.8);--border:rgba(255,255,255,0.07);--primary:#10b981;--accent:#3b82f6;--text:#f1f5f9}
*{box-sizing:border-box;margin:0;padding:0}
body{background:radial-gradient(ellipse at top,#1e1b4b 0%,#030712 60%);color:var(--text);font-family:'Outfit',sans-serif;min-height:100vh;padding:0 20px 60px}
select option { background-color: #0f172a; color: #fff; font-weight: 600; }
/* ── HEADER ── */
.top-bar{display:flex;align-items:center;justify-content:space-between;padding:20px 0 40px;max-width:900px;margin:0 auto}
.logo{font-size:1.5rem;font-weight:900;background:linear-gradient(90deg,#10b981,#3b82f6);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.status-pill{display:flex;align-items:center;gap:8px;background:rgba(16,185,129,.1);border:1px solid rgba(16,185,129,.25);padding:8px 18px;border-radius:100px;font-size:.8rem;font-weight:700;color:#10b981}
.dot{width:8px;height:8px;border-radius:50%;background:#10b981;box-shadow:0 0 12px #10b981;animation:pulse 2s infinite}
/* ── STAT BAR ── */
.stat-bar{display:flex;flex-wrap:wrap;gap:12px;max-width:900px;margin:0 auto 40px;justify-content:center}
.stat{background:var(--glass);border:1px solid var(--border);border-radius:20px;padding:20px;text-align:center;backdrop-filter:blur(20px);min-width:140px;flex:1;max-width:200px}
.stat .n{font-size:2.2rem;font-weight:900;display:block}
.stat .l{font-size:.65rem;opacity:.4;letter-spacing:1.5px;text-transform:uppercase;margin-top:4px;display:block}
/* ── ACTIONS ── */
.actions{display:flex;gap:12px;max-width:900px;margin:0 auto 40px}
.btn{padding:14px 24px;border-radius:14px;font-weight:800;border:none;cursor:pointer;font-size:.9rem;transition:.2s;font-family:'Outfit',sans-serif}
.btn-primary{background:linear-gradient(135deg,#10b981,#059669);color:#fff;box-shadow:0 8px 20px rgba(16,185,129,.3)}
.btn-primary:hover{transform:translateY(-2px)}
.btn-danger{background:rgba(239,68,68,.1);color:#ef4444;border:1px solid rgba(239,68,68,.2)}
.btn-danger:hover{background:#ef4444;color:#fff}
/* ── REPORT CARDS ── */
.cards{display:flex;flex-direction:column;gap:20px;max-width:900px;margin:0 auto}
.card{background:var(--glass);border:1px solid var(--border);border-radius:28px;padding:28px;backdrop-filter:blur(20px);transition:.3s}
.card:hover{border-color:rgba(255,255,255,.15);transform:translateY(-2px)}
.card-top{display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:18px}
.card-left{display:flex;flex-direction:column;gap:6px}
.tipo-badge{display:inline-flex;align-items:center;gap:6px;padding:5px 14px;border-radius:100px;font-size:.72rem;font-weight:800;text-transform:uppercase;letter-spacing:1px;border:1px solid}
.num{font-size:.8rem;opacity:.45;font-weight:600;margin-top:2px}
.fecha{font-size:.75rem;opacity:.4;font-weight:600;text-align:right}
.estado-btns{display:flex;gap:8px;margin-top:16px;flex-wrap:wrap}
.ebtn{padding:6px 14px;border-radius:10px;font-size:.72rem;font-weight:800;border:1px solid;cursor:pointer;font-family:'Outfit',sans-serif;transition:.2s;background:transparent}
.ebtn:hover{color:#fff}
.coords-row{display:flex;align-items:center;gap:10px;margin-top:14px;padding:10px 14px;background:rgba(16,185,129,.07);border-radius:12px;border:1px solid rgba(16,185,129,.15)}
.coords-row a{color:#10b981;font-size:.78rem;font-weight:700;text-decoration:none}
.msg-body{margin-top:14px;font-size:.9rem;line-height:1.6;opacity:.85}
.msg-body a{color:var(--accent);font-weight:600}
.media-preview{width:100%;border-radius:16px;margin-top:12px;border:1px solid var(--border);max-height:260px;object-fit:cover}
.no-coords{display:inline-flex;align-items:center;gap:6px;padding:6px 12px;background:rgba(239,68,68,.07);border:1px solid rgba(239,68,68,.15);border-radius:10px;font-size:.72rem;color:#f87171;margin-top:12px}
.notas-box{margin-top:16px;padding:12px;background:rgba(0,0,0,.25);border-radius:14px;border:1px solid var(--border)}
.nota-item{font-size:.78rem;opacity:.7;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.04)}
.nota-item:last-child{border:none}
.add-nota{display:flex;gap:8px;margin-top:10px}
.nota-input{flex:1;background:rgba(255,255,255,.05);border:1px solid var(--border);border-radius:10px;padding:8px 12px;color:var(--text);font-family:'Outfit',sans-serif;font-size:.8rem}
.nota-input:focus{outline:none;border-color:rgba(59,130,246,.4)}
/* ── SCROLLBARS ── */
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-track { background: rgba(0,0,0,0.2); border-radius: 4px; }
::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.15); border-radius: 4px; }
::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.3); }
/* ── LOG ── */
.log-box{max-width:900px;margin:60px auto 0;background:rgba(0,0,0,.4);border-radius:16px;padding:20px;font-family:monospace;font-size:.7rem;opacity:.35;line-height:1.8}
@keyframes pulse{0%{box-shadow:0 0 0 0 rgba(16,185,129,.7)}70%{box-shadow:0 0 0 10px rgba(16,185,129,0)}100%{box-shadow:0 0 0 0 rgba(16,185,129,0)}}
/* ── UI MEJORADA CHAT Y ACCIONES ── */
.msg-row { display: flex; gap: 14px; padding: 16px; border-bottom: 1px solid rgba(255,255,255,0.03); transition: all 0.2s; cursor: pointer; position: relative; border-radius: 16px; margin-bottom: 4px; }
.msg-row:hover { background: rgba(255,255,255,0.02); }
.msg-row.selected { background: rgba(59, 130, 246, 0.08); border: 1px solid rgba(59, 130, 246, 0.3); border-left: 4px solid #3b82f6; }
.msg-check { width: 22px; height: 22px; border-radius: 6px; border: 2px solid rgba(255,255,255,0.25); appearance: none; cursor: pointer; transition: 0.2s; margin-top: 2px; background: rgba(0,0,0,0.3); outline: none; pointer-events: none; }
.floating-actions { position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%); background: rgba(15, 23, 42, 0.95); backdrop-filter: blur(24px); border: 1px solid rgba(255,255,255,0.15); padding: 12px 20px; border-radius: 100px; box-shadow: 0 25px 50px -12px rgba(0,0,0,0.8), 0 0 0 1px rgba(255,255,255,0.05) inset; display: none; gap: 16px; align-items: center; z-index: 9999; animation: slideUp 0.4s cubic-bezier(0.16, 1, 0.3, 1); width: 90%; max-width: 900px; justify-content: space-between; font-family: 'Outfit', sans-serif; }
@keyframes slideUp { from { bottom: -100px; opacity: 0; } to { bottom: 24px; opacity: 1; } }
.floating-left { display: flex; align-items: center; gap: 12px; padding-right: 12px; border-right: 1px solid rgba(255,255,255,0.1); flex-shrink: 0; }
.floating-middle { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.floating-right { display: flex; align-items: center; padding-left: 10px; flex-shrink: 0; gap: 8px; }

@media (max-width: 900px) {
  .floating-actions {
    border-radius: 24px;
    flex-direction: column;
    align-items: stretch;
    width: 92%;
    max-width: 500px;
    padding: 16px;
    bottom: 16px;
    gap: 12px;
  }
  .floating-left {
    border-right: none;
    border-bottom: 1px solid rgba(255,255,255,0.1);
    padding-right: 0;
    padding-bottom: 8px;
    justify-content: center;
  }
  .floating-middle {
    gap: 8px;
  }
  .floating-right {
    padding-left: 0;
    justify-content: space-between;
    gap: 8px;
  }
  .floating-right .action-btn:not(.icon-only) {
    flex: 1;
    justify-content: center;
  }
}


.sel-badge { background: #3b82f6; color: white; width: 34px; height: 34px; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 900; font-size: 0.9rem; box-shadow: 0 0 15px rgba(59,130,246,0.5); }

.action-btn { background: #3b82f6; color: white; border: none; padding: 10px 18px; border-radius: 100px; font-weight: 800; cursor: pointer; font-size: 0.8rem; transition: all 0.2s; display: flex; align-items: center; gap: 8px; font-family: 'Outfit', sans-serif; }
.action-btn:hover { transform: translateY(-2px); box-shadow: 0 5px 15px rgba(59,130,246,0.3); }
.action-btn.green { background: linear-gradient(135deg, #10b981, #059669); }
.action-btn.green:hover { box-shadow: 0 5px 15px rgba(16,185,129,0.3); }
.action-btn.icon-only { flex-shrink: 0 !important; flex-grow: 0 !important; flex-basis: auto !important; width: 36px; height: 36px; padding: 0; display: flex; align-items: center; justify-content: center; border-radius: 50%; background: rgba(255,255,255,0.08); color: rgba(255,255,255,0.6); }
.action-btn.icon-only:hover { background: rgba(239,68,68,0.2); color: #ef4444; transform: none; box-shadow: none; }

.nice-select { background: rgba(0,0,0,0.3); border: 1px solid rgba(255,255,255,0.15); border-radius: 100px; padding: 10px 16px; color: white; font-family: 'Outfit', sans-serif; font-size: 0.8rem; outline: none; cursor: pointer; flex: 1; appearance: none; -webkit-appearance: none; background-image: url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%23FFFFFF%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E"); background-repeat: no-repeat; background-position: right 14px top 50%; background-size: 10px auto; padding-right: 32px; transition: border-color 0.2s; font-weight: 500; }
.nice-select:hover, .nice-select:focus { border-color: #3b82f6; }
.nice-select optgroup { background: #0f172a; color: #94a3b8; font-weight: 800; font-size: 0.75rem; padding: 4px; }
.nice-select option { background: #1e293b; color: white; font-weight: 500; font-size: 0.85rem; padding: 8px; }
    /* ── TABS ── */
    .tabs-nav { display: flex; gap: 30px; margin: 20px auto 0; max-width: 1800px; border-bottom: 1px solid var(--border); padding: 0 20px; }
    .tab-btn { background: none; border: none; color: var(--text); opacity: 0.4; font-family: 'Outfit', sans-serif; font-size: 0.9rem; font-weight: 800; padding: 12px 0; cursor: pointer; position: relative; transition: 0.2s; }
    .tab-btn:hover { opacity: 0.8; }
    .tab-btn.active { opacity: 1; color: var(--primary); }
    .tab-btn.active::after { content: ''; position: absolute; bottom: -1px; left: 0; right: 0; height: 3px; background: var(--primary); border-radius: 3px 3px 0 0; }
    /* Tab content hidden by default — JS shows the active one */
    .tab-content { display: none; }
</style></head><body>

<div class="top-bar">
  <div class="logo">🤖 San Antonio Responde</div>
  <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
    <div class="status-pill"><div class="dot"></div> BOT ACTIVO</div>
    <div style="display:flex;align-items:center;gap:8px">
      <label style="font-size:.7rem;color:rgba(255,255,255,.5);white-space:nowrap">💬 Grupo:</label>
      <select onchange="setGroup(this.value)" style="background:#1e293b;color:white;border:1px solid rgba(255,255,255,0.2);border-radius:10px;padding:5px 10px;font-size:.75rem;font-family:Outfit,sans-serif;cursor:pointer;max-width:260px">
        <option value="" disabled>Selecciona un grupo...</option>
        ${Object.entries(groupNames).map(([jid,name])=>`<option value="${jid}" ${jid===targetJid?'selected':''}>${jid===targetJid?'✅ ':''}${name}</option>`).join('')}
      </select>
    </div>

  </div>
</div>

<div class="stat-bar">
  <div class="stat"><span class="n">${rawMsgs.length}</span><span class="l">Mensajes</span></div>
  <div class="stat"><span class="n" style="color:#10b981">${displayReports.length}</span><span class="l">Reportes</span></div>
  <div class="stat"><span class="n" style="color:#f59e0b">${displayReports.filter(r=>r.hasLoc).length}</span><span class="l">Con Ubicación</span></div>
  <div class="stat"><span class="n" style="color:#8b5cf6">${displayReports.filter(r=>r.messages.some(m=>m.hasMedia)).length}</span><span class="l">Con Fotos</span></div>
  <div class="stat"><span class="n" style="color:#3b82f6">${new Set(rawMsgs.map(m=>m.numero)).size}</span><span class="l">Vecinos</span></div>
</div>

<div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:18px;padding:12px 20px;display:flex;align-items:center;justify-content:center;gap:20px;max-width:900px;margin:20px auto;font-size:0.8rem;flex-wrap:wrap">
  <span style="font-weight:900;color:#10b981">⚙️ Reglas de Agrupación:</span>
  <div style="display:flex;align-items:center;gap:6px">
    <span>Intervalo:</span>
    <select id="group-gap-select" onchange="applyGroupingRules()" style="background:#1e293b;color:white;border:1px solid rgba(255,255,255,0.15);border-radius:8px;padding:4px 8px;font-family:Outfit;font-weight:bold;outline:none">
      <option value="300" ${activeGroupingRules.gap===300?'selected':''}>5 min</option>
      <option value="600" ${activeGroupingRules.gap===600?'selected':''}>10 min</option>
      <option value="900" ${activeGroupingRules.gap===900?'selected':''}>15 min</option>
      <option value="1800" ${activeGroupingRules.gap===1800?'selected':''}>30 min</option>
      <option value="3600" ${activeGroupingRules.gap===3600?'selected':''}>1 hora</option>
    </select>
  </div>
  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:600">
    <input type="checkbox" id="group-split-cat" onchange="applyGroupingRules()" ${activeGroupingRules.splitCat?'checked':''} style="cursor:pointer;width:14px;height:14px">
    <span>Dividir por categorías distintas</span>
  </label>
  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;font-weight:600">
    <input type="checkbox" id="group-split-loc" onchange="applyGroupingRules()" ${activeGroupingRules.splitLoc?'checked':''} style="cursor:pointer;width:14px;height:14px">
    <span>Dividir por múltiples ubicaciones</span>
  </label>
</div>

<nav class="tabs-nav">
  <button class="tab-btn active" onclick="switchTab('grupos')">💬 Mensajes de Grupo</button>
  <button class="tab-btn" onclick="switchTab('dms')">👤 Mensajes Directos (DM)</button>
</nav>

<!-- VISTA GRUPOS -->
<div id="tab-grupos" class="tab-content">
<div class="actions">
  <button class="btn btn-primary" onclick="fetch('/api/fetch').then(()=>setTimeout(()=>location.reload(),1500))">📥 Actualizar historial</button>
  <a class="btn btn-primary" href="/guia" target="_blank" style="text-decoration:none;background:rgba(16,185,129,.15);color:#10b981;border:1px solid rgba(16,185,129,.3)">📖 Guía de Reportes</a>
  <button class="btn btn-danger" onclick="if(confirm('¿Borrar sesión?'))fetch('/api/reset-all').then(()=>setTimeout(()=>location.reload(),2000))">🔴 Resetear sesión</button>
  <button class="btn" style="background:rgba(139,92,246,.15);color:#c4b5fd;border:1px solid rgba(139,92,246,.3)" onclick="organizeAI()">🤖 Organizar con IA</button>
  <button class="btn" style="background:rgba(59,130,246,.15);color:#93c5fd;border:1px solid rgba(59,130,246,.3)" onclick="if(confirm('¿Sincronizar todos los reportes con el mapa?'))fetch('/api/resync-map').then(r=>r.json()).then(d=>alert(d.message || 'Sincronización iniciada'))">🗺️ Sincronizar con el Mapa</button>
  <button class="btn" style="background:rgba(245,158,11,0.15);color:#fbbf24;border:1px solid rgba(245,158,11,0.3)" onclick="sendPendingReplies()">✉️ Enviar Respuestas Pendientes</button>
  <button class="btn" style="background:linear-gradient(135deg,#3b82f6,#2563eb);color:#fff;box-shadow:0 8px 20px rgba(59,130,246,.3)" onclick="openExportModal()">📄 Exportar PDF</button>
</div>

<!-- CONTENEDOR DOBLE PANEL -->
<div style="max-width:1800px;margin:24px auto 0;display:flex;gap:24px;padding:0 20px 200px">

<!-- RAW CHAT VIEW (Panel Izquierdo) -->
<div id="view-chat" style="flex: 1; background:rgba(0,0,0,.3);border-radius:24px;padding:24px 24px 200px;border:1px solid rgba(255,255,255,.08);height: 80vh;overflow-y:auto;position:relative">
  <h2 style="font-size:1.2rem;margin-bottom:12px;color:rgba(255,255,255,0.8)">💬 Chat Raw (${rawMsgs.length} msgs)</h2>
  <div style="margin-bottom:12px; display:flex; gap:8px; flex-wrap:wrap">
    <button onclick="filterRawChat('all')" id="btn-raw-all" class="ebtn" style="background:#3b82f6; color:white; border-color:#3b82f6; padding:4px 10px; font-size:0.75rem">Todos</button>
    <button onclick="filterRawChat('unassigned')" id="btn-raw-unassigned" class="ebtn" style="color:rgba(255,255,255,0.6); border-color:rgba(255,255,255,0.15); padding:4px 10px; font-size:0.75rem">⚠️ Sin Asignar</button>
    <button onclick="filterRawChat('media')" id="btn-raw-media" class="ebtn" style="color:rgba(255,255,255,0.6); border-color:rgba(255,255,255,0.15); padding:4px 10px; font-size:0.75rem">📸 Fotos</button>
    <button onclick="filterRawChat('location')" id="btn-raw-location" class="ebtn" style="color:rgba(255,255,255,0.6); border-color:rgba(255,255,255,0.15); padding:4px 10px; font-size:0.75rem">📍 GPS</button>
  </div>
  <div style="font-size:.75rem;opacity:.4;margin-bottom:16px">Arrastra un mensaje (Drag & Drop) hacia un reporte procesado a la derecha para vincularlos.</div>
  ${(() => {
    const msgIdToReport = {};
    // Usar groups2.indexOf para el ID estable (igual que el reportId de las tarjetas)
    // displayReports.length - i falla cuando hay filtros activos
    displayReports.forEach((r) => {
        const stableId = groups2.indexOf(r) + 1;
        r.messages.forEach(m => msgIdToReport[m.id] = stableId);
    });

    // Ordenar cronológicamente (más nuevo primero)
    return rawMsgs.slice().sort((a,b) => b.timestamp - a.timestamp).map(m => {
      const t = new Date(m.timestamp*1000).toLocaleString('es-EC',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
      const isVideo = m.media && m.media.endsWith('.mp4');
      const mediaEl = m.media
        ? (isVideo
            ? `<video src="${m.media}" controls style="max-width:220px;border-radius:12px;margin-top:8px;display:block;border:1px solid rgba(255,255,255,.1)" preload="metadata"></video>`
            : `<img src="${m.media}" style="max-width:220px;border-radius:12px;margin-top:8px;display:block;border:1px solid rgba(255,255,255,.1)" onerror="this.style.display='none'">`)
        : (m.hasMedia ? `<div style="display:flex;align-items:center;gap:8px;margin-top:8px;padding:8px 12px;background:rgba(255,255,255,.05);border-radius:10px;border:1px dashed rgba(255,255,255,.12)"><span>${m.body && m.body.includes('[video]') ? '🎥' : '📸'}</span><span style="font-size:.72rem;opacity:.5">${m.body && m.body.includes('[video]') ? 'Video pendiente' : 'Foto pendiente'}</span></div>` : '');
      
      const pId = msgIdToReport[m.id];
      const badge = pId 
        ? `<span style="background:rgba(59,130,246,.15);color:#93c5fd;padding:2px 8px;border-radius:100px;font-size:.65rem;margin-left:auto;border:1px solid rgba(59,130,246,.3)">🔗 En Reporte #${pId}</span>` 
        : `<span style="background:rgba(239,68,68,.1);color:#fca5a5;padding:2px 8px;border-radius:100px;font-size:.65rem;margin-left:auto;border:1px dashed rgba(239,68,68,.3)">⚠️ Sin asignar</span>`;

      const hasMediaAttr = m.hasMedia || m.media ? 'true' : 'false';
      const hasLocAttr = (m.body && (m.body.includes('📍') || m.body.includes('\u{1F4CD}') || /https?:\/\//i.test(m.body))) ? 'true' : 'false';
      const assignedAttr = pId ? 'true' : 'false';

      return `<div class="msg-row" id="msg-${m.id}" data-has-media="${hasMediaAttr}" data-has-loc="${hasLocAttr}" data-assigned="${assignedAttr}" style="position:relative" data-numero="${m.numero}" draggable="true" ondragstart="event.dataTransfer.setData('text/plain', '${m.id}'); this.style.opacity='0.5'" ondragend="this.style.opacity='1'" onclick="toggleMsg('${m.id}', this)" title="Arrastra este mensaje a un reporte">
        <input type="checkbox" class="msg-check" id="chk-${m.id}">
        <div style="min-width:36px;text-align:center">
          <div style="font-size:1.2rem">${m.hasMedia?'📸':m.body?'💬':'🔵'}</div>
        </div>
        <div style="flex:1">
          <div style="display:flex;gap:8px;align-items:center;margin-bottom:4px">
            <span style="font-size:.72rem;font-weight:900;color:#10b981">+${m.numero}</span>
            <span style="font-size:.65rem;opacity:.35">${t}</span>
            ${badge}
          </div>
          ${m.body ? `<div style="font-size:.84rem;opacity:.85;line-height:1.5">${(m.body).replace(/</g,'&lt;').replace(/(https?:\/\/\S+)/g,'<a href="$1" target="_blank" style="color:#3b82f6">🔗 enlace</a>')}</div>` : ''}
          ${mediaEl}
        </div>
      </div>`;
    }).join('');
  })()}
</div>

<!-- Barra de Acciones Flotante -->
<div id="floating-bar" class="floating-actions">
  <div class="floating-left">
    <div class="sel-badge" id="sel-count">0</div>
    <div style="font-size:0.75rem; font-weight: 700; color: #e2e8f0; line-height:1.3">
      Mensajes<br><span style="font-size:0.65rem; color: #94a3b8; font-weight:500">Seleccionados</span>
    </div>
  </div>

  <div class="floating-middle">
    <select id="bulk-report-id" class="nice-select">
      <option value="">Elige reporte de destino...</option>
    </select>
    <button class="action-btn" onclick="bulkAttach()">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M12 5l7 7-7 7"/></svg>
      Añadir
    </button>
  </div>

  <div class="floating-right">
    <button class="action-btn green" onclick="createNewReport()">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
      Nuevo Reporte
    </button>
    <button class="action-btn" onclick="deleteSelectedMsgs()" style="background:rgba(239,68,68,.2);border:1px solid rgba(239,68,68,.35);color:#f87171" title="Eliminar seleccionados">
      🗑️ Borrar
    </button>
    <button class="action-btn icon-only" onclick="clearSelection()" title="Cancelar selección">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
    </button>
  </div>
</div>

<!-- CARDS VIEW (Panel Derecho) -->
<!-- CARDS VIEW (Panel Derecho) -->
<div id="view-reports" style="flex: 1.5; height: 80vh; overflow-y:auto; padding-bottom: 200px;">
<h2 style="font-size:1.2rem;margin-bottom:12px;color:#10b981;padding-left:10px">📋 Reportes Procesados (${displayReports.length})</h2>
<div class="cards" style="max-width:100%">
${displayReports.map((r, i) => {
    const key = `${r.numero}:${r.firstTs}`;
    const st = getState(key);
    // Manual override tiene prioridad sobre clasificación automática
    const textos = r.messages
            .map(m => (m.body || '').replace(/https?:\/\/\S+/g, '').replace(/[\uD83C-\uDBFF\uDC00-\uDFFF\u2600-\u27FF][^\n]*/g, '').trim())
            .filter(Boolean)
            .join(' ');
    const tipoFinal = st.tipo_evento || detectTipo(textos);
    const tm = TIPO_META[tipoFinal] || TIPO_META.otro;
    const em = ESTADO_META[st.estado] || ESTADO_META.reportado;
    const lat = st.resolved_lat || null;
    const lng = st.resolved_lng || null;
    const hasShortUrl = r.messages.some(m => m.body && /maps\.app\.goo\.gl|goo\.gl/.test(m.body));
    const reportId = groups2.indexOf(r) + 1;
    const sel = 'background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:7px 10px;color:#f1f5f9;font-family:Outfit,sans-serif;font-size:.78rem;cursor:pointer;flex:1;min-width:0';

    return `<div class="card" id="r${reportId}" ondragover="event.preventDefault(); this.style.borderColor='#10b981'; this.style.transform='scale(1.02)'" ondragleave="this.style.borderColor='rgba(255,255,255,0.07)'; this.style.transform='none'" ondrop="event.preventDefault(); this.style.borderColor='rgba(255,255,255,0.07)'; this.style.transform='none'; let mid = event.dataTransfer.getData('text/plain'); if(mid) { if(confirm('¿Vincular mensaje al Reporte #' + ${reportId} + '?')) asociarMensaje(mid, ${reportId}); }">
  <div class="card-top">
    <div class="card-left">
      <div style="display:flex;align-items:center;gap:10px">
        <span style="font-size:1.1rem;font-weight:900;color:#10b981">#${reportId}</span>
        <span class="tipo-badge" style="color:${tm.color};border-color:${tm.color}33;background:${tm.color}11">${tm.icon} ${tm.label}</span>
      </div>
      <span class="num" style="margin-top:4px;display:inline-block">👤 ${r.numero} · ${r.messages.length} msg${r.hasMedia ? '  📸' : ''}</span>
    </div>
    <div class="fecha">${new Date(r.firstTs*1000).toLocaleString('es-EC',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'})}</div>
  </div>

  <div class="msg-body">${r.messages.map(m => {
    const txt = (m.body||'').replace(/(https?:\/\/\S+)/g,'<a href="$1" target="_blank">🔗 ver enlace</a>');
    let mediaHtml = '';
    if (m.media) {
      const isVid = m.media.endsWith('.mp4');
      mediaHtml = isVid
        ? `<video src="${m.media}" class="media-preview" controls preload="metadata" style="max-width:100%;border-radius:12px;margin-top:8px;display:block"></video>`
        : `<img src="${m.media}" class="media-preview" onerror="this.style.display='none'">`;
    } else if (m.hasMedia) {
      // Media recibida pero no descargada — mostrar placeholder con botón de reintento
      const isVidPending = m.body && (m.body.includes('[video]') || m.body.includes('[media]'));
      mediaHtml = `<div style="display:flex;align-items:center;gap:10px;padding:10px 14px;background:rgba(255,255,255,.04);border:1px dashed rgba(255,255,255,.15);border-radius:12px;margin-top:8px">
        <span style="font-size:1.5rem">${isVidPending ? '🎥' : '📸'}</span>
        <div style="flex:1">
          <div style="font-size:.72rem;opacity:.6">${isVidPending ? 'Video' : 'Foto'} no descargada</div>
          <div style="font-size:.65rem;opacity:.35">msg: ${m.id ? m.id.slice(-8) : '?'}</div>
        </div>
        <button onclick="retryMedia('${m.id}')" style="padding:5px 12px;border-radius:8px;background:rgba(59,130,246,.2);border:1px solid rgba(59,130,246,.4);color:#93c5fd;font-size:.7rem;cursor:pointer;font-family:Outfit,sans-serif">🔄 Reintentar</button>
      </div>`;
    }
    const canDetach = r.messages.length > 1;
    const detachBtn = canDetach 
        ? `<button onclick="desvincularMensaje('${m.id}', event)" style="background:transparent; border:none; color:#ef4444; font-size:0.75rem; cursor:pointer; opacity:0.5; padding: 2px 6px; transition: opacity 0.2s" onmouseover="this.style.opacity='1'" onmouseout="this.style.opacity='0.5'" title="Desvincular de este reporte">🔓 Desvincular</button>` 
        : '';
    // Mostrar div con botón desvincular si procede
    return `<div style="display:flex; justify-content:space-between; align-items:flex-start; gap:10px; margin-top:6px; border-bottom:1px solid rgba(255,255,255,0.02); padding-bottom:4px">
        <div style="flex:1">${txt||'<sin texto>'}</div>
        ${detachBtn}
    </div>${mediaHtml}`;
  }).join('')}</div>

  ${lat ? `<div class="coords-row">📍 <a href="https://www.google.com/maps?q=${lat},${lng}" target="_blank">${lat.toFixed(5)}, ${lng.toFixed(5)} — Ver en mapa</a> <span style="opacity:.4;font-size:.7rem">(${st.resolved_source||''})</span></div>` : hasShortUrl ? `<div class="no-coords">🔗 URL pendiente de resolver</div>` : `<div class="no-coords">📍 Sin coordenadas</div>`}

  <div style="display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;align-items:center">
    <select style="${sel}" onchange="setEstado(${reportId},this.value)">
      ${[['reportado','📥 Inbox'],['verificado','🔍 Auditado'],['gestionado','🔧 Gestión'],['arreglado_comunidad','🤝 Vecinal'],['arreglado_municipio','🚧 Obra Ente'],['stalled','⚠️ Estancado'],['archivado','📦 Archivado'],['falso','🚫 Falso/Spam']].map(([v,l])=>`<option value="${v}" ${(st.estado||'reportado')===v?'selected':''}>${l}</option>`).join('')}
    </select>
    <select style="${sel}" onchange="setUrgencia(${reportId},this.value)">
      ${[['baja','🟢 Baja'],['media','🔵 Media'],['alta','🟠 Alta'],['critica','🔴 Crítica']].map(([v,l])=>`<option value="${v}" ${(st.urgencia||'media')===v?'selected':''}>${l}</option>`).join('')}
    </select>
    <select style="${sel}" onchange="setTipo(${reportId},this.value)">
      ${[['bache','🛣️ Bache'],['fuga_agua','💧 Agua'],['poste_cables','💡 Luz/Cables'],['alcantarilla','💦 Alcantarilla'],['via_intransitable','🚧 Vía Cerrada'],['socavon','🕳️ Socavón'],['basura','🗑️ Basura'],['escombros','🧱 Escombros'],['deslizamiento','⛰️ Derrumbe'],['crecida_quebrada','🌊 Inundación'],['animal_peligroso','🐾 Animales'],['semaforo','🚦 Semáforo'],['arbol_caido','🪵 Árbol'],['incendio','🔥 Incendio'],['seguridad','🚨 Seguridad'],['libador','🍺 Libador'],['vif','💜 VIF'],['grafiti','🎨 Grafiti'],['mensaje_odio','🚫 Odio'],['otro','❓ Otro']].map(([v,l])=>`<option value="${v}" ${tipoFinal===v?'selected':''}>${l}</option>`).join('')}
    </select>
    <button onclick="deleteReport(${reportId})" title="Eliminar Reporte" style="background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.25);color:#f87171;border-radius:10px;padding:7px 12px;font-size:.78rem;cursor:pointer;transition:all .15s;font-family:Outfit,sans-serif;height:38px" onmouseover="this.style.background='rgba(239,68,68,.25)'" onmouseout="this.style.background='rgba(239,68,68,.1)'">🗑️ Eliminar</button>
  </div>

  ${st.notas&&st.notas.length>0?`<div class="notas-box">${st.notas.map(n=>`<div class="nota-item">📝 ${n.texto} <span style="opacity:.4;font-size:.7rem">· ${n.fecha ? new Date(n.fecha).toLocaleString('es-EC',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}) : ''}</span></div>`).join('')}</div>`:''}

  ${st.auditoria&&st.auditoria.length>0?`
    <div style="margin-top:14px; background:rgba(255,255,255,0.02); border:1px solid rgba(255,255,255,0.06); border-radius:14px; padding:12px">
      <div style="font-size:0.75rem; opacity:0.5; font-weight:800; margin-bottom:8px">📸 Fotos de Auditoría / Adjuntas:</div>
      <div style="display:flex; gap:10px; flex-wrap:wrap">
        ${st.auditoria.map(a => `
          <div style="position:relative; display:inline-block">
            <a href="${a.foto}" target="_blank">
              <img src="${a.foto}" style="width:100px; height:75px; object-fit:cover; border-radius:10px; border:1px solid rgba(255,255,255,0.1)">
            </a>
            ${a.nota ? `<div style="font-size:0.65rem; opacity:0.6; margin-top:2px; max-width:100px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap" title="${a.nota}">${a.nota}</div>` : ''}
          </div>
        `).join('')}
      </div>
    </div>
  `:''}

  <div class="add-nota" style="display:flex; flex-direction:column; gap:8px">
    <div style="display:flex; gap:8px">
      <input class="nota-input" id="nota-${reportId}" placeholder="Agregar nota de auditoría...">
      <button class="btn btn-primary" style="padding:8px 16px;font-size:.8rem" onclick="addNota(${reportId})">Guardar</button>
    </div>
    <div style="display:flex; align-items:center; gap:10px; padding:2px 0">
      <label for="foto-upload-${reportId}" class="ebtn" style="padding:6px 14px; font-size:.72rem; border-radius:10px; border:1px solid rgba(16,185,129,.35); background:rgba(16,185,129,.1); color:#34d399; margin:0; display:flex; align-items:center; gap:6px; cursor:pointer">
        📸 Adjuntar Foto
      </label>
      <input type="file" id="foto-upload-${reportId}" accept="image/*" style="display:none" onchange="uploadReportPhoto(${reportId})">
      <span id="foto-status-${reportId}" style="font-size:0.7rem; opacity:0.6"></span>
    </div>
  </div>
</div>`;
}).join('')}
</div> <!-- FIN CARDS -->
</div><!-- /view-reports -->
</div> <!-- FIN CONTENEDOR DOBLE PANEL -->
</div><!-- /tab-grupos -->

<div id="tab-dms" class="tab-content">
  <div style="max-width:1800px;margin:24px auto 0;display:flex;gap:24px;padding:0 20px 200px">

    <!-- PANEL IZQUIERDO: lista de DMs -->
    <div style="flex:1;min-width:0;background:rgba(0,0,0,.3);border-radius:24px;padding:24px;border:1px solid rgba(255,255,255,.08);height:80vh;overflow-y:auto;display:flex;flex-direction:column;gap:16px">

      <!-- Cabecera -->
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px">
        <h2 style="font-size:1.15rem;color:rgba(255,255,255,0.85);margin:0">📩 Mensajes Directos</h2>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <button class="btn btn-primary" style="padding:7px 13px;font-size:.75rem" onclick="loadDms()">🔄 Refrescar</button>
          <button class="btn" style="padding:7px 13px;font-size:.75rem;background:rgba(139,92,246,.15);color:#c4b5fd;border:1px solid rgba(139,92,246,.3)" onclick="fetchAllDmHistory()">📥 Extraer historial</button>
          <button class="btn" style="padding:7px 13px;font-size:.75rem;background:rgba(239,68,68,.12);color:#fca5a5;border:1px solid rgba(239,68,68,.25)" onclick="testAislado()">🧪 Test</button>
          <button class="btn" style="padding:7px 13px;font-size:.75rem;background:rgba(239,68,68,.15);color:#f87171;border:1px solid rgba(239,68,68,.3)" onclick="clearAllDms()">🗑️ Borrar todo</button>
        </div>
      </div>

      <!-- Filtro por número -->
      <div style="display:flex;gap:8px;align-items:center;background:rgba(59,130,246,.06);border:1px solid rgba(59,130,246,.15);border-radius:12px;padding:10px 14px">
        <span style="font-size:.78rem;opacity:.55;white-space:nowrap">📱 N°:</span>
        <input id="dm-num-input" type="tel" placeholder="0998... ó 593998..." style="flex:1;min-width:0;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.15);border-radius:8px;padding:6px 10px;color:#fff;font-size:.8rem;font-family:Outfit,sans-serif" oninput="this.value=this.value.replace(/[^0-9+]/g,'')"/>
        <button class="btn btn-primary" style="padding:6px 12px;font-size:.75rem;white-space:nowrap" onclick="fetchDmByNum()">📡 Extraer</button>
        <button class="btn" style="padding:6px 12px;font-size:.75rem;white-space:nowrap;background:rgba(16,185,129,.1);color:#34d399;border:1px solid rgba(16,185,129,.3)" onclick="filterDmByNum()">🔍 Filtrar</button>
      </div>

      <!-- Lista DMs -->
      <div id="dm-list" style="flex:1"><div style="padding:40px;text-align:center;opacity:0.4">Cargando...</div></div>
    </div>

    <!-- PANEL DERECHO: reportes DMs -->
    <div style="flex:1.5;height:80vh;overflow-y:auto">
      <h2 style="font-size:1.15rem;margin-bottom:12px;color:#3b82f6;padding-left:10px">🛡️ Reportes generados vía DM</h2>
      <div class="cards" style="max-width:100%">
        ${(() => {
            const dmReports = backendIncidents.filter(inc => inc.origen === 'whatsapp_dm');
            if (dmReports.length === 0) return '<div style="padding:40px;text-align:center;opacity:0.4">No hay reportes DM aún.<br><small style="opacity:.5">Envía un mensaje directo al bot para generar uno.</small></div>';
            return dmReports.map(inc => {
                const tm = TIPO_META[inc.tipo_evento] || TIPO_META.otro;
                return `<div class="card">
                  <div class="card-top">
                    <div class="card-left">
                      <span class="tipo-badge" style="color:${tm.color};border-color:${tm.color}33;background:${tm.color}11">${tm.icon} ${tm.label}</span>
                      <span class="num">👤 Anónimo · #${inc.id}</span>
                    </div>
                    <div class="fecha">${new Date(inc.fecha_reporte).toLocaleString('es-EC',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'})}</div>
                  </div>
                  <div class="msg-body">${inc.descripcion||''}</div>
                  ${inc.lat ? `<div class="coords-row">? <a href="https://www.google.com/maps?q=${inc.lat},${inc.lng}" target="_blank">Ver en mapa</a></div>` : '<div class="no-coords">? Sin GPS</div>'}
                  <div style="display:flex;gap:10px;margin-top:12px">
                     <span style="font-size:.7rem;opacity:.5">Estado: <b>${inc.estado}</b></span>
                     <span style="font-size:.7rem;opacity:.5">Urgencia: <b>${inc.urgencia}</b></span>
                  </div>
                </div>`;
            }).join('');
        })()}
      </div>
    </div>
  </div>
</div>

<script>
async function asociarMensaje(msgId, reportId) {
  if (!reportId) return;
  await fetch('/api/reports/'+reportId+'/attach-msg', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ msgId })
  });
  setTimeout(()=>location.reload(), 600);
}
async function setEstado(id, estado) {
  await fetch('/api/reports/'+id+'/estado',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({estado})});
  setTimeout(()=>location.reload(),500);
}
async function setUrgencia(id, urgencia) {
  await fetch('/api/reports/'+id+'/urgencia',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({urgencia})});
  setTimeout(()=>location.reload(),400);
}
async function setTipo(id, tipo_evento) {
  await fetch('/api/reports/'+id+'/tipo',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({tipo_evento})});
  setTimeout(()=>location.reload(),400);
}
async function addNota(id) {
  const inp=document.getElementById('nota-'+id);
  if(!inp.value.trim()) return;
  await fetch('/api/reports/'+id+'/nota',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({texto:inp.value})});
  inp.value=''; setTimeout(()=>location.reload(),400);
}

async function uploadReportPhoto(id) {
  const fileInput = document.getElementById('foto-upload-' + id);
  const statusSpan = document.getElementById('foto-status-' + id);
  if (!fileInput.files.length) return;
  
  const file = fileInput.files[0];
  statusSpan.innerText = '⏳ Subiendo ' + file.name + '...';
  
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => resolve(e.target.result.split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  
  try {
    const res = await fetch('/api/reports/' + id + '/foto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ foto_base64: base64, nota: 'Adjunto manual' })
    });
    const data = res.ok ? await res.json() : null;
    if (data && data.ok) {
      statusSpan.innerHTML = '✅ ¡Subida con éxito!';
      setTimeout(() => location.reload(), 600);
    } else {
      throw new Error('Error al guardar la foto');
    }
  } catch(e) {
    statusSpan.innerHTML = '❌ Error: ' + e.message;
  }
}
async function deleteReport(id) {
  if (!confirm('¿Seguro que deseas eliminar este reporte?')) return;
  try {
    const r = await fetch('/api/reports/' + id, { method: 'DELETE' });
    const d = await r.json();
    if (d.ok) {
      location.reload();
    } else {
      alert('Error: ' + (d.error || 'No se pudo eliminar'));
    }
  } catch(e) {
    alert('Error de red: ' + e.message);
  }
}

async function uploadReportPhoto(id) {
  const input = document.getElementById('foto-upload-' + id);
  const statusEl = document.getElementById('foto-status-' + id);
  if (!input || !input.files || input.files.length === 0) return;
  const file = input.files[0];
  statusEl.textContent = 'Subiendo...';
  statusEl.style.color = '#fbbf24';
  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = e => resolve(e.target.result.split(',')[1]);
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    const res = await fetch('/api/reports/' + id + '/foto', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ foto_base64: base64, nombre: file.name })
    });
    const data = await res.json();
    if (data.ok) {
      statusEl.textContent = '\u2705 Foto subida';
      statusEl.style.color = '#34d399';
      setTimeout(() => location.reload(), 1200);
    } else {
      statusEl.textContent = '\u274c Error: ' + (data.error || 'fallo');
      statusEl.style.color = '#f87171';
    }
  } catch(e) {
    statusEl.textContent = '\u274c ' + e.message;
    statusEl.style.color = '#f87171';
  }
}

function switchTab(tab) {
  document.querySelectorAll('.tab-content').forEach(c => c.style.display = 'none');
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('tab-' + tab).style.display = 'block';
  const btns = document.querySelectorAll('.tab-btn');
  if(tab === 'grupos') btns[0].classList.add('active');
  else btns[1].classList.add('active');
  sessionStorage.setItem('bot_active_tab', tab);
  if (tab === 'dms') loadDms();
}

async function loadDms() {
  const el = document.getElementById('dm-list');
  if (!el) return;
  el.innerHTML = '<div style="padding:20px;text-align:center;opacity:0.5">⌛ Cargando mensajes directos...</div>';
  try {
    const r = await fetch('/api/dms');
    const data = await r.json();
    if (!data.dms || data.dms.length === 0) {
      el.innerHTML = '<div style="padding:40px;text-align:center;opacity:0.4">📩 No hay mensajes directos aún.<br><small style="opacity:.6;margin-top:8px;display:block">Cuando alguien envíe un mensaje privado al número del bot, aparecerá aquí.</small></div>';
      return;
    }
    const sorted = data.dms.sort((a,b) => b.timestamp - a.timestamp);
    el.innerHTML = sorted.map(m => {
      const t = new Date(m.timestamp*1000).toLocaleString('es-EC',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
      const avatar = m.numero ? m.numero.slice(-2) : '??';
      const bodyHtml = (m.body||'').split('<').join('&lt;').split(String.fromCharCode(10)).join('<br>');
      const mediaHtml = m.media
        ? '<div style="margin-top:6px"><a href="' + m.media + '" target="_blank" style="display:inline-flex;align-items:center;gap:5px;font-size:.75rem;color:#60a5fa;text-decoration:none;background:rgba(59,130,246,.1);padding:4px 10px;border-radius:8px;border:1px solid rgba(59,130,246,.2)">📎 Ver media</a></div>'
        : '';
      const dmBadge = m.isDm ? '<span style="font-size:.6rem;background:rgba(16,185,129,.15);color:#34d399;border:1px solid rgba(16,185,129,.3);border-radius:6px;padding:1px 6px">DM</span>' : '';
      return '<div id="dm-card-' + m.id + '" style="display:flex;gap:12px;align-items:flex-start;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.07);border-radius:16px;padding:14px 16px;margin-bottom:10px;transition:all .2s ease" onmouseover="this.style.background=&quot;rgba(255,255,255,.07)&quot;" onmouseout="this.style.background=&quot;rgba(255,255,255,.04)&quot;">' +
        '<div style="width:38px;height:38px;border-radius:50%;background:linear-gradient(135deg,#3b82f6,#8b5cf6);display:flex;align-items:center;justify-content:center;font-size:.75rem;font-weight:900;color:#fff;flex-shrink:0">' + avatar + '</div>' +
        '<div style="flex:1;min-width:0">' +
          '<div style="display:flex;align-items:center;gap:8px;margin-bottom:5px">' +
            '<span style="font-size:.78rem;font-weight:700;color:#60a5fa">+' + m.numero + '</span>' +
            '<span style="font-size:.65rem;opacity:.35">' + t + '</span>' +
            dmBadge +
          '</div>' +
          '<div style="font-size:.84rem;opacity:.82;line-height:1.55;word-break:break-word">' + bodyHtml + '</div>' +
          mediaHtml +
        '</div>' +
        '<button onclick="deleteDm(' + String.fromCharCode(39) + m.id + String.fromCharCode(39) + ')" title="Eliminar" style="background:rgba(239,68,68,.1);border:1px solid rgba(239,68,68,.2);color:#f87171;border-radius:10px;padding:6px 10px;font-size:.8rem;cursor:pointer;flex-shrink:0;transition:all .15s;line-height:1" onmouseover="this.style.background=&quot;rgba(239,68,68,.25)&quot;" onmouseout="this.style.background=&quot;rgba(239,68,68,.1)&quot;">🗑️</button>' +
        '</div>';
    }).join('');
  } catch(e) {
    el.innerHTML = '<div style="padding:20px;color:#ef4444">❌ Error cargando DMs: ' + e.message + '</div>';
  }
}

async function deleteDm(id) {
  const card = document.getElementById('dm-card-' + id);
  if (card) { card.style.opacity = '0.3'; card.style.pointerEvents = 'none'; }
  try {
    await fetch('/api/dms/' + encodeURIComponent(id), { method: 'DELETE' });
    if (card) { card.style.transition = 'all .3s ease'; card.style.maxHeight = '0'; card.style.padding = '0'; card.style.margin = '0'; card.style.overflow = 'hidden'; }
    setTimeout(() => { if (card) card.remove(); }, 320);
  } catch(e) {
    if (card) { card.style.opacity = '1'; card.style.pointerEvents = 'auto'; }
    alert('Error eliminando DM: ' + e.message);
  }
}

async function deleteMsg(id) {
  const rows = document.querySelectorAll('[id="msg-' + id + '"]');
  rows.forEach(row => { row.style.opacity = '0.3'; row.style.pointerEvents = 'none'; });
  try {
    const r = await fetch('/api/messages/' + encodeURIComponent(id), { method: 'DELETE' });
    const d = await r.json();
    if (d.ok) {
      rows.forEach(row => {
        row.style.transition = 'all .3s';
        row.style.maxHeight = '0';
        row.style.padding = '0';
        row.style.margin = '0';
        row.style.overflow = 'hidden';
      });
      setTimeout(() => { rows.forEach(row => row.remove()); }, 320);
    } else { throw new Error(d.error || 'Error'); }
  } catch(e) {
    rows.forEach(row => { row.style.opacity = '1'; row.style.pointerEvents = 'auto'; });
    alert('Error eliminando mensaje: ' + e.message);
  }
}

async function deleteSelectedMsgs() {
  const checked = Array.from(selectedMsgs);
  if (!checked.length) { alert('Selecciona al menos un mensaje'); return; }
  if (!confirm('¿Eliminar ' + checked.length + ' mensaje(s) seleccionado(s)?')) return;
  const r = await fetch('/api/messages', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: checked }) });
  const d = await r.json();
  if (d.ok) {
    checked.forEach(id => {
      document.querySelectorAll('[id="msg-' + id + '"]').forEach(row => row.remove());
    });
    selectedMsgs.clear();
    document.getElementById('sel-count').textContent = '0';
    document.getElementById('floating-bar').style.display = 'none';
  }
}

async function clearAllDms() {
  if (!confirm('¿Eliminar TODOS los mensajes directos? Esta acción no se puede deshacer.')) return;
  await fetch('/api/dms', { method: 'DELETE' });
  loadDms();
}

async function fetchAllDmHistory() {
  if(!confirm('¿Deseas sincronizar el historial de todos los chats directos conocidos?')) return;
  
  const btn = event.target;
  const orig = btn.innerText;
  btn.innerText = '⏳ Extrayendo...';
  btn.disabled = true;
  try {
    const r = await fetch('/api/fetch-all-dms');
    const d = await r.json();
    if (d.ok) {
      btn.innerText = '📡 Esperando WhatsApp...';
      setTimeout(async () => {
        await loadDms();
        btn.innerText = orig;
        btn.disabled = false;
      }, 6000);
    } else {
      alert('Error: ' + (d.error || 'No se pudo extraer historial'));
      btn.innerText = orig;
      btn.disabled = false;
    }
  } catch(e) {
    alert('Error: ' + e.message);
    btn.innerText = orig;
    btn.disabled = false;
  }
}

async function fetchDmByNum() {
  const num = document.getElementById('dm-num-input').value.trim();
  if (!num) { alert('Ingresa un número telefónico'); return; }
  const btn = event.target;
  const orig = btn.innerText;
  btn.innerText = '⏳ Extrayendo...';
  btn.disabled = true;
  try {
    const r = await fetch('/api/fetch-all-dms?num=' + encodeURIComponent(num));
    const d = await r.json();
    if (d.ok) {
      btn.innerText = '📡 Esperando...';
      setTimeout(async () => {
        await loadDms();
        filterDmByNum();
        btn.innerText = orig;
        btn.disabled = false;
      }, 5000);
    } else {
      alert('Error: ' + (d.error || 'No se pudo extraer'));
      btn.innerText = orig; btn.disabled = false;
    }
  } catch(e) {
    alert('Error: ' + e.message);
    btn.innerText = orig; btn.disabled = false;
  }
}

function filterDmByNum() {
  const raw = document.getElementById('dm-num-input').value.trim().replace(/\D/g,'');
  if (!raw) { loadDms(); return; }
  const rows = document.querySelectorAll('#dm-list .dm-row');
  let shown = 0;
  rows.forEach(row => {
    const rn = (row.dataset.numero || '').replace(/\D/g,'');
    const match = rn.includes(raw) || raw.includes(rn.slice(-9));
    row.style.display = match ? '' : 'none';
    if (match) shown++;
  });
  const el = document.getElementById('dm-list');
  const prev = el.querySelector('.dm-filter-info');
  if (prev) prev.remove();
  const badge = Object.assign(document.createElement('div'), {
    className: 'dm-filter-info',
    textContent: shown + ' mensaje(s) de +' + raw
  });
  badge.style.cssText = 'padding:6px 12px;font-size:.75rem;opacity:.6;text-align:center';
  el.insertBefore(badge, el.firstChild);
}

async function loadVifAlerts() {
  const el = document.getElementById('dm-list');
  el.innerHTML = '<div style="padding:20px;text-align:center;opacity:.5">⏳ Cargando alertas VIF/Seguridad...</div>';
  try {
    const r = await fetch('/api/vif-alerts');
    const data = await r.json();
    if (!data.alerts || data.alerts.length === 0) {
      el.innerHTML = '<div style="padding:40px;text-align:center;opacity:.4">✅ Sin alertas activas.<br><small>Los mensajes clasificados como VIF, robo, asalto o seguridad aparecerán aquí.</small></div>';
      return;
    }
    const CMAP = {vif:'#a855f7',seguridad:'#ef4444',robo:'#ef4444',asalto:'#ef4444',libador:'#f97316',mensaje_odio:'#6b7280'};
    el.innerHTML = '<div style="padding:6px 12px;margin-bottom:8px;font-size:.75rem;background:rgba(168,85,247,.1);border:1px solid rgba(168,85,247,.3);border-radius:8px;color:#d8b4fe">🚨 ' +
      data.alerts.length + ' alerta(s) VIF/Seguridad</div>' +
      data.alerts.map(m => {
        const t = new Date(m.timestamp*1000).toLocaleString('es-EC',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'});
        const c = CMAP[m.tipo] || '#94a3b8';
        return '<div class="dm-row" data-numero="' + m.numero + '" style="border-left:3px solid ' + c + ';margin-bottom:10px;padding:12px;background:rgba(0,0,0,.3);border-radius:10px">' +
          '<div style="display:flex;justify-content:space-between;margin-bottom:6px">' +
          '<span style="font-size:.75rem;color:' + c + ';font-weight:700">🚨 ' + (m.tipo||'').toUpperCase() + ' · ' + m.urgencia + '</span>' +
          '<span style="font-size:.7rem;opacity:.5">' + t + '</span></div>' +
          '<div style="font-size:.8rem;opacity:.85">' + (m.body||'') + '</div>' +
          '<div style="font-size:.7rem;opacity:.4;margin-top:4px">+' + m.numero + '</div></div>';
      }).join('');
  } catch(e) {
    el.innerHTML = '<div style="padding:20px;color:#ef4444">❌ Error: ' + e.message + '</div>';
  }
}

async function testAislado() {
  const btn = event.target;
  const orig = btn.innerText;
  btn.innerText = '⚙️ Ejecutando Test...';
  btn.disabled = true;
  try {
    const r = await fetch('/api/test-extract');
    const d = await r.json();
    if (d.ok) {
      alert(d.msg);
      setTimeout(() => btn.innerText = orig, 2000);
    } else { alert('Error: ' + d.error); btn.innerText = orig; btn.disabled=false; }
  } catch(e) { alert('Error de red'); btn.innerText = orig; btn.disabled=false; }
}
// Siempre mostrar Grupos por defecto; solo ir a DMs si hay mensajes
(function initTabs() {
  const saved = sessionStorage.getItem('bot_active_tab');
  const hasDms = ${(allMessages['dm'] || []).length > 0};
  if (saved === 'dms' && hasDms) {
    switchTab('dms');
  } else {
    switchTab('grupos');
  }
  loadGISData(); // Cargar datos geográficos en background
})();
const selectedMsgs = new Set();

function toggleMsg(id, rowEl) {
  const chk = rowEl.querySelector('.msg-check');
  if (selectedMsgs.has(id)) {
    selectedMsgs.delete(id);
    rowEl.classList.remove('selected');
    if (chk) chk.checked = false;
  } else {
    selectedMsgs.add(id);
    rowEl.classList.add('selected');
    if (chk) chk.checked = true;
  }
  updateFloatingBar();
}

function clearSelection() {
  document.querySelectorAll('.msg-row.selected').forEach(row => {
    row.classList.remove('selected');
    const chk = row.querySelector('.msg-check');
    if (chk) chk.checked = false;
  });
  selectedMsgs.clear();
  updateFloatingBar();
}

function applyGroupingRules() {
  const gap = document.getElementById('group-gap-select').value;
  const splitCat = document.getElementById('group-split-cat').checked ? '1' : '0';
  const splitLoc = document.getElementById('group-split-loc').checked ? '1' : '0';
  const url = new URL(window.location.href);
  url.searchParams.set('gap', gap);
  url.searchParams.set('split_cat', splitCat);
  url.searchParams.set('split_loc', splitLoc);
  window.location.href = url.toString();
}

function filterRawChat(type) {
  const rows = document.querySelectorAll('.msg-row');
  rows.forEach(row => {
    const isAssigned = row.getAttribute('data-assigned') === 'true';
    const hasMedia = row.getAttribute('data-has-media') === 'true';
    const hasLoc = row.getAttribute('data-has-loc') === 'true';
    
    let visible = true;
    if (type === 'unassigned') visible = !isAssigned;
    else if (type === 'media') visible = hasMedia;
    else if (type === 'location') visible = hasLoc;
    
    row.style.display = visible ? 'flex' : 'none';
  });
  
  ['all', 'unassigned', 'media', 'location'].forEach(t => {
    const btn = document.getElementById('btn-raw-' + t);
    if (btn) {
      if (t === type) {
        btn.style.background = '#3b82f6';
        btn.style.color = 'white';
        btn.style.borderColor = '#3b82f6';
      } else {
        btn.style.background = 'transparent';
        btn.style.color = 'rgba(255,255,255,0.6)';
        btn.style.borderColor = 'rgba(255,255,255,0.15)';
      }
    }
  });
}

async function desvincularMensaje(msgId, event) {
  if (event) { event.stopPropagation(); event.preventDefault(); }
  if (!confirm('¿Desvincular este mensaje de este reporte?')) return;
  try {
    const res = await fetch('/api/detach-msg', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ msgId })
    });
    const data = await res.json();
    if (data.ok) {
      location.reload();
    } else {
      alert('Error: ' + data.error);
    }
  } catch(e) {
    alert('Error al conectar con el servidor.');
  }
}

async function setGroup(jid) {
  await fetch('/api/set-group?jid='+encodeURIComponent(jid));
  setTimeout(()=>location.reload(),400);
}
async function retryMedia(msgId) {
  if (!msgId) return;
  const btn = event.target;
  btn.innerText = '🔄 Reintentando...';
  btn.disabled = true;
  await fetch('/api/retry-media?id='+encodeURIComponent(msgId));
  setTimeout(()=>location.reload(), 3000);
}
async function organizeAI() {
  if(!confirm('¿Deseas que la IA reorganice todos los reportes del grupo actual? Esto sobrescribirá las agrupaciones automáticas.')) return;
  const btn = event.target;
  const oldText = btn.innerText;
  btn.innerText = '🤖 Procesando con IA...';
  btn.disabled = true;
  try {
    const res = await fetch('/api/ai-organize');
    const data = await res.json();
    if(data.ok) {
        alert('¡Hecho! La IA ha reorganizado los mensajes en ' + data.count + ' incidentes.');
        location.reload();
    } else {
        alert('Error: ' + (data.error || 'No se pudo completar la organización.'));
    }
  } catch(e) {
    alert('Error de conexión con el Kernel IA.');
  } finally {
    btn.innerText = oldText;
    btn.disabled = false;
  }
}

// NUEVAS FUNCIONES DE ASIGNACIÓN MASIVA
const clientReports = ${serializedClientReports};
const TIPO_META_CLI = ${serializedTipoMeta};

// LISTA COMPLETA DE REPORTES SERIALIZADA CON SUS DETALLES
const reportsList = ${serializedReports};

// MARCO LEGAL Y OBLIGATORIEDAD DIRECTA SEGÚN COMPETENCIA
const MARCO_LEGAL = {
  Municipio: {
    titulo: "GOBIERNO AUTÓNOMO DESCENTRALIZADO METROPOLITANO DE QUITO",
    leyes: [
      "Art. 264 de la Constitución de la República: Competencia exclusiva de planificar, construir y mantener la vialidad urbana, y proveer servicios públicos de agua potable, alcantarillado, depuración de aguas residuales y manejo de desechos sólidos.",
      "Art. 55 del COOTAD (literales c y d): Competencias exclusivas de planificar, regular y gestionar el tránsito y transporte terrestre, la vialidad urbana, y prestar los servicios públicos correspondientes."
    ]
  },
  Prefectura: {
    titulo: "GOBIERNO AUTÓNOMO DESCENTRALIZADO PROVINCIAL DE PICHINCHA",
    leyes: [
      "Art. 263 de la Constitución de la República: Competencia exclusiva de planificar, construir y mantener el sistema vial de ámbito provincial, exceptuando las zonas urbanas.",
      "Art. 42 del COOTAD (literal b): Competencia exclusiva del GAD Provincial para planificar, construir y mantener el sistema vial provincial interbarrial e interparroquial."
    ]
  },
  GAD: {
    titulo: "GOBIERNO AUTÓNOMO DESCENTRALIZADO PARROQUIAL RURAL DE SAN ANTONIO DE PICHINCHA",
    leyes: [
      "Art. 267 de la Constitución de la República: Competencia de planificar y mantener, en coordinación con el GAD Provincial, la vialidad parroquial rural.",
      "Art. 65 y 67 del COOTAD: Obligación del GAD Parroquial de gestionar, coordinar y mantener la vialidad vecinal rural y pasajes barriales secundarios para el desarrollo productivo."
    ]
  },
  Privada: {
    titulo: "RÉGIMEN DE PROPIEDAD PRIVADA / COPROPIETARIOS / URBANIZACIÓN",
    leyes: [
      "Art. 314 de la Constitución de la República: La obligatoriedad y eficiencia en servicios generales.",
      "Art. 186 del COOTAD: Regulaciones sobre el cobro de contribuciones especiales de mejoras en zonas privadas.",
      "Art. 31 de la Ley Orgánica de la Contraloría General del Estado: Responsabilidad de los administradores de conjuntos cerrados y urbanizaciones de costear el mantenimiento de sus vías internas."
    ]
  }
};

let gisData = { roads: null, rules: null };

async function loadGISData() {
    try {
        const [roRes, ruRes] = await Promise.all([
            fetch('https://www.sanantonioresponde.org/data/processed/san_antonio_roads.json'),
            fetch('https://www.sanantonioresponde.org/data/processed/competencia_rules.json')
        ]);
        if (roRes.ok) gisData.roads = await roRes.json();
        if (ruRes.ok) gisData.rules = await ruRes.json();
        console.log("✅ Datos GIS cargados en background para cálculo de competencia");
    } catch (e) {
        console.warn('⚠️ No se pudo cargar GIS en el dashboard del bot:', e);
    }
}

function getCompetencia(lat, lng, fallbackName) {
    if (!gisData.roads) return null;
    let targetFeature = null;

    if (lat && lng && typeof turf !== 'undefined') {
        try {
            const pt = turf.point([lng, lat]);
            let minDistance = Infinity;
            gisData.roads.features.forEach(f => {
                const dist = turf.pointToLineDistance(pt, f, {units: 'meters'});
                if (dist < minDistance) {
                    minDistance = dist;
                    targetFeature = f;
                }
            });
            if (minDistance > 50) targetFeature = null;
        } catch(e) {}
    }

    if (!targetFeature && fallbackName) {
        const searchName = fallbackName.toUpperCase();
        targetFeature = gisData.roads.features.find(f => {
            const nam = f.properties.NAM ? f.properties.NAM.toUpperCase() : '';
            return nam && searchName.includes(nam);
        });
    }

    if (!targetFeature) return null;

    const name = (targetFeature.properties.NAM || '').toUpperCase();
    const dtype = targetFeature.properties.d_type || '';
    const id = targetFeature.properties.IDVIA || targetFeature.properties.OBJECTID;
    
    if (gisData.rules && gisData.rules.roads) {
        const rule = gisData.rules.roads.find(r => (r.id && r.id == id) || (r.name && name && (name.includes(r.name) || r.name.includes(name))));
        if (rule) return { competencia: rule.competencia, observaciones: rule.notes, isAuto: false, name: name };
    }

    const privateKeywords = ['PAMPA', 'LIGA DEPORTIVA', 'CONJUNTO', 'URBANIZACION', 'URB.', 'PRIVAD', 'MARCA', 'CASPIGASI', 'CONDOMINIO', 'CLUB', 'HACIENDA', 'QUINTA', 'VILLA'];
    const textToSearch = name + " " + (fallbackName || '').toUpperCase();
    
    const ncj = (targetFeature.properties.NCJ || '').toUpperCase();
    const hasNomenclaturaOficial = ncj.startsWith('E') || ncj.startsWith('OE') || ncj.startsWith('N') || ncj.startsWith('S') || ncj.startsWith('O');
    
    if (name.includes('MANUEL CORDOVA') || name.includes('MANUEL CÓRDOVA') || name.includes('VIA A CALACALI') || name.includes('CATEQUILLA')) return { competencia: 'Prefectura', observaciones: 'Red vial provincial / Interparroquial (Art. 42 COOTAD)', isAuto: true, name: name };
    
    if (dtype === 'Avenida' || dtype === 'Autopista' || ['EQUINOCCIAL', '13 DE JUNIO', 'SIMON BOLIVAR', 'REINO DE QUITO', '21 DE MARZO'].some(k => name.includes(k))) return { competencia: 'Municipio', observaciones: 'Vialidad urbana principal (Art. 55 COOTAD)', isAuto: true, name: name };
    
    if (hasNomenclaturaOficial && (dtype === 'Calle' || dtype === 'Avenida')) return { competencia: 'Municipio', observaciones: 'Vía con nomenclatura oficial DMQ (' + ncj + '). Trazado regularizado. (Art. 55 COOTAD)', isAuto: true, name: name };

    const isThematicFlower = name.startsWith('DE LOS ') || name.startsWith('DE LAS ') || name.startsWith('DEL ');
    if ((privateKeywords.some(k => textToSearch.includes(k)) || isThematicFlower) && !hasNomenclaturaOficial) return { competencia: 'Privada', observaciones: 'Vía temática/interna sin nomenclatura oficial DMQ. Mantenimiento privado.', isAuto: true, name: name };
    
    if (dtype === 'Pasaje' || dtype === 'Pasaje peatonal' || dtype === 'Escalinata' || dtype === 'Callejón' || dtype === 'Sendero') return { competencia: 'GAD', observaciones: 'Infraestructura local ' + dtype + ' (Art. 67 COOTAD)', isAuto: true, name: name };
    if (name === '' || name === 'SIN NOMBRE') return { competencia: 'GAD', observaciones: 'Vía vecinal sin catalogar ni nomenclatura (Art. 67 COOTAD)', isAuto: true, name: name };
    
    return { competencia: 'GAD', observaciones: 'Vialidad vecinal / calle secundaria barrial (Art. 67 COOTAD)', isAuto: true, name: name };
}

function openExportModal() {
  document.getElementById('modal-exportar-pdf').style.display = 'flex';
}

function closeExportModal() {
  document.getElementById('modal-exportar-pdf').style.display = 'none';
}

function loadImageAsBase64(url) {
    return new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = 'Anonymous';
        img.onload = function() {
            const canvas = document.createElement('canvas');
            canvas.width = this.width;
            canvas.height = this.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(this, 0, 0);
            try {
                const dataURL = canvas.toDataURL('image/jpeg');
                resolve(dataURL);
            } catch (e) {
                resolve(null);
            }
        };
        img.onerror = function() {
            resolve(null);
        };
        img.src = url;
    });
}

async function generarReportePDFDesdeModal() {
    if (typeof jspdf === 'undefined') {
        alert('Error: Librería jsPDF no cargada en el navegador.');
        return;
    }
    
    const compFilter = document.getElementById('export-competencia').value;
    const stateFilter = document.getElementById('export-estado').value;
    const formato = document.getElementById('export-formato').value;
    
    const btn = document.getElementById('btn-do-export');
    const originalText = btn.innerText;
    btn.innerText = '⏳ Generando...';
    btn.disabled = true;

    try {
        const filtered = reportsList.filter(inc => {
            const textos = inc.messages.map(m => m.body || '').join(' ');
            const compData = getCompetencia(inc.lat, inc.lng, textos) || { competencia: 'GAD', observaciones: 'Vía local barrial' };
            inc.competencia_resol = compData.competencia;
            inc.competencia_notes = compData.observaciones;
            
            if (compFilter !== 'all' && compData.competencia !== compFilter) return false;
            if (stateFilter !== 'all' && inc.estado !== stateFilter) return false;
            
            return true;
        });

        if (filtered.length === 0) {
            alert('No hay incidentes que coincidan con los filtros seleccionados.');
            btn.innerText = originalText;
            btn.disabled = false;
            return;
        }

        const { jsPDF } = jspdf;
        const doc = new jsPDF({ orientation: 'portrait', format: 'a4', unit: 'mm' });
        
        const estadoLabels = { 
            reportado: 'Inbox (Reportado)', 
            verificado: 'Auditado (Verificado)', 
            gestionado: 'Gestión', 
            arreglado_comunidad: 'Resuelto Vecinal', 
            arreglado_municipio: 'Resuelto Obra Ente', 
            stalled: 'Estancado', 
            archivado: 'Archivado', 
            falso: 'Falso/Spam' 
        };

        if (formato === 'dossier') {
            // 1. PORTADA
            doc.setFillColor(15, 23, 42); 
            doc.rect(0, 0, 210, 45, 'F');

            doc.setFillColor(16, 185, 129); 
            doc.rect(0, 45, 210, 3, 'F');

            doc.setTextColor(255, 255, 255);
            doc.setFont('Helvetica', 'bold');
            doc.setFontSize(14);
            doc.text('INFORME TÉCNICO CIUDADANO DE EXIGENCIA PÚBLICA', 105, 20, { align: 'center' });
            doc.setFontSize(9);
            doc.text('VIGILANCIA VIAL Y SERVICIOS PÚBLICOS DE SAN ANTONIO DE PICHINCHA', 105, 28, { align: 'center' });

            doc.setTextColor(15, 23, 42);
            doc.setFont('Helvetica', 'bold');
            doc.setFontSize(20);
            doc.text('DOSSIER OFICIAL DE\\nREQUERIMIENTOS INSTITUCIONALES', 15, 80);

            doc.setFontSize(11);
            doc.setFont('Helvetica', 'normal');
            doc.setTextColor(100, 116, 139);
            doc.text('Plataforma Comunitaria "San Antonio Responde"', 15, 104);

            doc.setDrawColor(16, 185, 129);
            doc.setLineWidth(0.8);
            doc.line(15, 110, 120, 110);

            doc.setTextColor(15, 23, 42);
            doc.setFont('Helvetica', 'bold');
            doc.setFontSize(9.5);
            doc.text('FECHA DE GENERACIÓN:', 15, 124);
            doc.setFont('Helvetica', 'normal');
            doc.text(new Date().toLocaleString('es-EC'), 62, 124);

            doc.setFont('Helvetica', 'bold');
            doc.text('COMPETENCIA EVALUADA:', 15, 131);
            doc.setFont('Helvetica', 'normal');
            const compLabels = { all: 'Todas las Competencias', Municipio: 'Municipio (EPMMOP/EPMAPS/EMASEO)', Prefectura: 'Prefectura (GAD Provincial)', GAD: 'GAD Parroquial Rural', Privada: 'Propiedad Privada' };
            doc.text(compLabels[compFilter] || compFilter, 65, 131);

            doc.setFont('Helvetica', 'bold');
            doc.text('ESTADOS SELECCIONADOS:', 15, 138);
            doc.setFont('Helvetica', 'normal');
            doc.text(stateFilter === 'all' ? 'Todos los Estados' : estadoLabels[stateFilter], 65, 138);

            // Caja de Métricas
            doc.setFillColor(248, 250, 252);
            doc.setDrawColor(226, 232, 240);
            doc.setLineWidth(0.5);
            doc.rect(15, 155, 180, 50, 'FD');

            doc.setTextColor(15, 23, 42);
            doc.setFont('Helvetica', 'bold');
            doc.setFontSize(11);
            doc.text('RESUMEN ESTADÍSTICO DEL DOSSIER', 22, 166);

            doc.setFontSize(9.5);
            doc.setFont('Helvetica', 'normal');
            doc.text('• Cantidad de requerimientos documentados: ' + filtered.length, 25, 177);
            doc.text('• Casos con geolocalización satelital precisa: ' + filtered.filter(f => f.lat).length, 25, 184);
            doc.text('• Casos en urgencia Alta o Crítica: ' + filtered.filter(f => f.urgencia === 'alta' || f.urgencia === 'critica').length, 25, 191);

            // Párrafo introductorio
            doc.setFontSize(9);
            doc.setTextColor(71, 85, 105);
            const introText = "El presente dossier compila requerimientos y reportes de fallas viales y de servicios públicos presentados formalmente por los ciudadanos a través de WhatsApp. Cada reporte cuenta con soporte geográfico, evidencias recolectadas en territorio y el sustento de obligatoriedad legal que rige para la entidad competente, demandando su inmediata acción según el marco constitucional ecuatoriano.";
            const splitIntro = doc.splitTextToSize(introText, 180);
            doc.text(splitIntro, 15, 222);

            doc.setFontSize(8);
            doc.setTextColor(148, 163, 184);
            doc.text('Este documento sirve como descargo oficial y base de auditoría social comunitaria.', 15, 268);

            // 2. TABLA RESUMEN EN PÁGINA 2
            doc.addPage();
            doc.setTextColor(15, 23, 42);
            doc.setFont('Helvetica', 'bold');
            doc.setFontSize(13);
            doc.text('PLANILLA GENERAL DE REQUERIMIENTOS DETECTADOS', 15, 20);

            const tableColumn = ['ID', 'Categoría', 'Descripción Inicial', 'Competencia', 'Urgencia', 'Estado'];
            const tableRows = [];

            filtered.forEach(inc => {
                const catLabel = TIPO_META_CLI[inc.tipo_evento] ? TIPO_META_CLI[inc.tipo_evento].label : inc.tipo_evento;
                const estLabel = estadoLabels[inc.estado] || inc.estado;
                const rawDesc = inc.messages[0] ? inc.messages[0].body : 'Sin texto';
                const cleanDesc = rawDesc.replace(/\\n/g, ' ').slice(0, 45) + (rawDesc.length > 45 ? '...' : '');
                
                tableRows.push([
                    '#' + inc.id,
                    catLabel,
                    cleanDesc,
                    inc.competencia_resol || 'GAD',
                    inc.urgencia.toUpperCase(),
                    estLabel
                ]);
            });

            doc.autoTable({
                head: [tableColumn],
                body: tableRows,
                startY: 26,
                theme: 'grid',
                headStyles: { fillColor: [15, 23, 42], textColor: 255, fontStyle: 'bold', fontSize: 8.5 },
                bodyStyles: { fontSize: 8 },
                alternateRowStyles: { fillColor: [248, 250, 252] },
                margin: { left: 15, right: 15 }
            });

            // 3. FICHAS DETALLADAS
            for (const inc of filtered) {
                doc.addPage();
                
                doc.setFillColor(241, 245, 249);
                doc.rect(15, 14, 180, 11, 'F');
                
                doc.setTextColor(15, 23, 42);
                doc.setFont('Helvetica', 'bold');
                doc.setFontSize(11);
                doc.text('FICHA TÉCNICA DE REQUERIMIENTO VECINAL #' + inc.id, 20, 21);
                
                let badgeColor = [100, 116, 139];
                if (inc.urgencia === 'critica' || inc.urgencia === 'alta') badgeColor = [220, 38, 38];
                else if (inc.estado === 'arreglado_comunidad' || inc.estado === 'arreglado_municipio') badgeColor = [16, 185, 129];
                else if (inc.estado === 'gestionado') badgeColor = [59, 130, 246];
                
                doc.setFillColor(...badgeColor);
                doc.rect(158, 15.5, 32, 8, 'F');
                doc.setTextColor(255, 255, 255);
                doc.setFontSize(7.5);
                doc.text((estadoLabels[inc.estado] || inc.estado).toUpperCase(), 174, 21, { align: 'center' });
                
                doc.setDrawColor(226, 232, 240);
                doc.setLineWidth(0.5);
                doc.line(15, 28, 195, 28);
                
                doc.setTextColor(15, 23, 42);
                doc.setFontSize(8.5);
                
                doc.setFont('Helvetica', 'bold'); doc.text('Categoría:', 15, 36);
                doc.setFont('Helvetica', 'normal'); 
                const catLabel = TIPO_META_CLI[inc.tipo_evento] ? TIPO_META_CLI[inc.tipo_evento].label : inc.tipo_evento;
                doc.text(catLabel, 34, 36);
                
                doc.setFont('Helvetica', 'bold'); doc.text('Fecha:', 15, 42);
                doc.setFont('Helvetica', 'normal'); doc.text(new Date(inc.firstTs*1000).toLocaleString('es-EC'), 34, 42);
                
                doc.setFont('Helvetica', 'bold'); doc.text('Vecino:', 15, 48);
                doc.setFont('Helvetica', 'normal'); doc.text('+' + inc.numero, 34, 48);
                
                doc.setFont('Helvetica', 'bold'); doc.text('Urgencia:', 15, 54);
                doc.setFont('Helvetica', 'normal'); doc.text(inc.urgencia.toUpperCase(), 34, 54);
                
                doc.setFont('Helvetica', 'bold'); doc.text('Competencia:', 95, 36);
                doc.setFont('Helvetica', 'normal'); doc.text(inc.competencia_resol || 'GAD', 120, 36);
                
                doc.setFont('Helvetica', 'bold'); doc.text('Criterio Vía:', 95, 42);
                doc.setFont('Helvetica', 'normal'); 
                const viaObs = inc.competencia_notes || 'Vía local parroquial';
                const splitViaObs = doc.splitTextToSize(viaObs, 70);
                doc.text(splitViaObs, 120, 42);
                
                doc.setFont('Helvetica', 'bold'); doc.text('GPS:', 95, 54);
                doc.setFont('Helvetica', 'normal'); 
                const gpsText = inc.lat ? inc.lat.toFixed(6) + ', ' + inc.lng.toFixed(6) : 'Sin geolocalización registrada';
                doc.text(gpsText, 120, 54);

                let nextY = 62;

                if (inc.lat) {
                    doc.setFont('Helvetica', 'bold'); doc.text('Google Maps:', 15, nextY);
                    doc.setFont('Helvetica', 'bold');
                    doc.setTextColor(37, 99, 235); 
                    const mapsLink = 'https://www.google.com/maps?q=' + inc.lat + ',' + inc.lng;
                    doc.text('Abrir ubicación satelital interactiva', 36, nextY);
                    doc.link(36, nextY - 3, 60, 4, { url: mapsLink });
                    
                    doc.setTextColor(15, 23, 42);
                    nextY += 8;
                } else {
                    nextY += 4;
                }
                
                doc.setFont('Helvetica', 'bold');
                doc.text('DETALLE Y SEGUIMIENTO DEL INCIDENTE:', 15, nextY);
                nextY += 5;
                doc.setFont('Helvetica', 'normal');
                const fullDesc = inc.messages.map(m => m.body).filter(Boolean).join(' | ');
                const splitDesc = doc.splitTextToSize(fullDesc || 'Sin descripción escrita adjunta.', 180);
                doc.text(splitDesc, 15, nextY);
                
                nextY += (splitDesc.length * 4) + 6;

                // Contenedor de Foto
                const photoBoxY = nextY;
                const photoBoxHeight = 85;
                
                doc.setFillColor(248, 250, 252);
                doc.setDrawColor(203, 213, 225);
                doc.setLineWidth(0.2);
                doc.rect(15, photoBoxY, 180, photoBoxHeight, 'FD');
                
                let photoLoaded = false;
                if (inc.media_urls && inc.media_urls.length > 0) {
                    const photoUrl = inc.media_urls.find(url => url && !url.includes('undefined'));
                    if (photoUrl) {
                        const b64 = await loadImageAsBase64(photoUrl);
                        if (b64) {
                            const imgW = 110;
                            const imgH = 75;
                            const imgX = 15 + (180 - imgW) / 2;
                            const imgY = photoBoxY + (photoBoxHeight - imgH) / 2;
                            doc.addImage(b64, 'JPEG', imgX, imgY, imgW, imgH);
                            photoLoaded = true;
                        }
                    }
                }
                
                if (!photoLoaded) {
                    doc.setTextColor(148, 163, 184);
                    doc.setFont('Helvetica', 'bold');
                    doc.setFontSize(9.5);
                    doc.text('SIN REGISTRO FOTOGRÁFICO ADJUNTO', 105, photoBoxY + 45, { align: 'center' });
                }
                
                // Marco Legal de Obligatoriedad
                const legalY = photoBoxY + photoBoxHeight + 8;
                const legalHeight = 44;
                
                doc.setFillColor(254, 252, 243); 
                doc.setDrawColor(217, 119, 6); 
                doc.setLineWidth(0.4);
                doc.rect(15, legalY, 180, legalHeight, 'FD');
                
                doc.setTextColor(180, 83, 9); 
                doc.setFont('Helvetica', 'bold');
                doc.setFontSize(8.5);
                doc.text('SOPORTE LEGAL Y OBLIGATORIEDAD DIRECTA DE ATENCIÓN:', 20, legalY + 6);
                
                const framework = MARCO_LEGAL[inc.competencia_resol] || MARCO_LEGAL.GAD;
                doc.setTextColor(67, 20, 7); 
                doc.setFont('Helvetica', 'bold');
                doc.setFontSize(8);
                doc.text(framework.titulo, 20, legalY + 12);
                
                doc.setFont('Helvetica', 'normal');
                doc.setFontSize(7.5);
                let bulletY = legalY + 18;
                framework.leyes.forEach(ley => {
                    const splitLey = doc.splitTextToSize('• ' + ley, 172);
                    doc.text(splitLey, 20, bulletY);
                    bulletY += (splitLey.length * 3.3);
                });
            }
        } else {
            // FORMATO RESUMEN
            doc.setTextColor(15, 23, 42);
            doc.setFont('Helvetica', 'bold');
            doc.setFontSize(14);
            doc.text('INFORME RESUMIDO DE REQUERIMIENTOS CIUDADANOS', 15, 20);
            
            doc.setFont('Helvetica', 'normal');
            doc.setFontSize(9.5);
            doc.setTextColor(100, 116, 139);
            doc.text('San Antonio Responde · Generado el ' + new Date().toLocaleString('es-EC'), 15, 26);
            
            const tableColumn = ['ID', 'Categoría', 'Descripción', 'Competencia', 'Urgencia', 'Estado', 'Vecino'];
            const tableRows = [];

            filtered.forEach(inc => {
                const catLabel = TIPO_META_CLI[inc.tipo_evento] ? TIPO_META_CLI[inc.tipo_evento].label : inc.tipo_evento;
                const estLabel = estadoLabels[inc.estado] || inc.estado;
                const rawDesc = inc.messages.map(m => m.body).filter(Boolean).join(' | ');
                const cleanDesc = rawDesc.replace(/\\n/g, ' ').slice(0, 55) + (rawDesc.length > 55 ? '...' : '');
                
                tableRows.push([
                    '#' + inc.id,
                    catLabel,
                    cleanDesc,
                    inc.competencia_resol || 'GAD',
                    inc.urgencia.toUpperCase(),
                    estLabel,
                    '+' + inc.numero
                ]);
            });

            doc.autoTable({
                head: [tableColumn],
                body: tableRows,
                startY: 32,
                theme: 'striped',
                headStyles: { fillColor: [15, 23, 42], textColor: 255, fontStyle: 'bold', fontSize: 9 },
                bodyStyles: { fontSize: 8 },
                margin: { left: 15, right: 15 }
            });
        }

        const totalPages = doc.getNumberOfPages();
        for (let p = 1; p <= totalPages; p++) {
            doc.setPage(p);
            if (formato === 'dossier' && p === 1) continue; 
            
            doc.setFont('Helvetica', 'normal');
            doc.setFontSize(8);
            doc.setTextColor(100, 116, 139);
            doc.text('San Antonio Responde · Dossier de Incidencias Parroquiales', 15, 287);
            doc.text('Página ' + p + ' de ' + totalPages, 195, 287, { align: 'right' });
            
            doc.setDrawColor(226, 232, 240);
            doc.setLineWidth(0.2);
            doc.line(15, 282, 195, 282);
        }

        doc.save('San_Antonio_Reportes_Bot_' + compFilter + '_' + new Date().toISOString().slice(0,10) + '.pdf');
        closeExportModal();

    } catch (e) {
        console.error(e);
        alert('Error al generar PDF: ' + e.message);
    } finally {
        btn.innerText = originalText;
        btn.disabled = false;
    }
}

function updateFloatingBar() {
  const bar = document.getElementById('floating-bar');
  const count = document.getElementById('sel-count');
  const select = document.getElementById('bulk-report-id');
  
  if (selectedMsgs.size > 0) {
    bar.style.display = 'flex';
    count.innerText = selectedMsgs.size;
    
    // Smart Suggestion: Get phone number of the first selected message
    const firstId = Array.from(selectedMsgs)[0];
    const firstRow = document.querySelector('[id="msg-'+firstId+'"]');
    const targetNum = firstRow ? firstRow.getAttribute('data-numero') : null;
    
    // Sort reports: Same number goes first
    const sorted = [...clientReports].sort((a,b) => {
        if (a.numero === targetNum && b.numero !== targetNum) return -1;
        if (b.numero === targetNum && a.numero !== targetNum) return 1;
        return b.id - a.id; // Secondary sort: newest first
    });
    
    // Build dropdown options
    let html = '<option value="">Elige reporte de destino...</option>';
    let foundMatch = false;
    sorted.forEach(r => {
        const icon = TIPO_META_CLI[r.tipo] ? TIPO_META_CLI[r.tipo].icon : '📋';
        const isMatch = r.numero === targetNum;
        if (isMatch && !foundMatch) { html += '<optgroup label="Sugeridos (Mismo Vecino)">'; foundMatch = true; }
        if (!isMatch && foundMatch) { html += '</optgroup><optgroup label="Otros Reportes">'; foundMatch = false; }
        
        html += '<option value="' + r.id + '">' + (isMatch ? '★ ' : '') + 'Reporte #' + r.id + ' · ' + icon + ' · ' + r.hora + ' (' + r.numero.slice(-4) + ')</option>';
    });
    if (foundMatch) html += '</optgroup>';
    select.innerHTML = html;
  } else {
    bar.style.display = 'none';
  }
}

function clearSelection() {
  selectedMsgs.forEach(id => {
    document.getElementById('msg-'+id).classList.remove('selected');
    document.getElementById('chk-'+id).checked = false;
  });
  selectedMsgs.clear();
  updateFloatingBar();
}
async function bulkAttach() {
  const reportId = document.getElementById('bulk-report-id').value;
  if (!reportId) return alert('Selecciona un reporte');
  const ids = Array.from(selectedMsgs);
  
  if(!confirm('¿Vincular ' + ids.length + ' mensajes al Reporte #' + reportId + '?')) return;
  
  // Procesar uno por uno para reutilizar el endpoint actual (o podrías hacer uno bulk)
  for (const msgId of ids) {
    await fetch('/api/reports/'+reportId+'/attach-msg', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ msgId })
    });
  }
  
  alert('¡Vinculados con éxito!');
  location.reload();
}

async function createNewReport() {
  const ids = Array.from(selectedMsgs);
  if (ids.length < 1) return;
  
  if(!confirm('¿Crear un nuevo reporte uniendo estos ' + ids.length + ' mensajes?')) return;
  
  const res = await fetch('/api/group-msgs', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ msgIds: ids })
  });
  
  const data = await res.json();
  if (data.ok) {
    alert('¡Nuevo reporte creado!');
    location.reload();
  } else {
    alert('Error: ' + data.error);
  }
}

async function sendPendingReplies() {
  if (!confirm('¿Deseas enviar todas las respuestas de WhatsApp pendientes en cola?')) return;
  const btn = event ? event.target : null;
  const oldText = btn ? btn.innerText : '';
  if (btn) {
    btn.innerText = '⏳ Enviando...';
    btn.disabled = true;
  }
  
  // Crear un botón de cancelar al lado del botón original
  let cancelBtn = document.getElementById('btn-cancel-pending');
  if (!cancelBtn && btn) {
    cancelBtn = document.createElement('button');
    cancelBtn.id = 'btn-cancel-pending';
    cancelBtn.className = 'btn';
    cancelBtn.style.cssText = 'background:rgba(239,68,68,0.15);color:#ef4444;border:1px solid rgba(239,68,68,0.3);margin-left:8px;';
    cancelBtn.innerText = '🛑 Cancelar Envío';
    cancelBtn.onclick = async () => {
      cancelBtn.disabled = true;
      cancelBtn.innerText = '⏳ Cancelando...';
      try {
        const cRes = await fetch('/api/cancel-pending-replies', { method: 'POST' });
        const cData = await cRes.json();
        if (cData.ok) {
          alert('Se ha solicitado detener el envío. El bot cancelará el envío tras el mensaje actual.');
        }
      } catch(e) {
        alert('Error al enviar solicitud de cancelación: ' + e.message);
      } finally {
        if (cancelBtn) cancelBtn.remove();
        location.reload();
      }
    };
    btn.parentNode.insertBefore(cancelBtn, btn.nextSibling);
  }

  try {
    const res = await fetch('/api/send-pending-replies', {
      method: 'POST'
    });
    const data = await res.json();
    if (data.ok) {
      alert('Se han encolado ' + data.queued + ' respuestas. El bot las enviará con una pausa de 3 segundos entre mensajes para evitar baneos.');
      // Dejar el botón de cancelar por si deciden presionarlo durante el proceso
      setTimeout(() => {
        if (cancelBtn) cancelBtn.remove();
        location.reload();
      }, 5000);
    } else {
      alert('Error: ' + (data.error || 'No se pudo procesar'));
      if (btn) {
        btn.innerText = oldText;
        btn.disabled = false;
      }
      if (cancelBtn) cancelBtn.remove();
    }
  } catch(e) {
    alert('Error al conectar con el bot: ' + e.message);
    if (btn) {
      btn.innerText = oldText;
      btn.disabled = false;
    }
    if (cancelBtn) cancelBtn.remove();
  }
}
</script>
<!-- MODAL DE EXPORTACIÓN PDF -->
<div id="modal-exportar-pdf" style="display:none; position:fixed; top:0; left:0; width:100%; height:100%; background:rgba(3,7,18,0.85); backdrop-filter:blur(12px); z-index:10000; align-items:center; justify-content:center">
  <div style="background:rgba(15,23,42,0.98); border:1px solid rgba(255,255,255,0.12); border-radius:24px; padding:32px; width:92%; max-width:550px; box-shadow:0 30px 60px rgba(0,0,0,0.6); position:relative; font-family:'Outfit',sans-serif">
    <h2 style="font-size:1.6rem; font-weight:900; margin-bottom:20px; background:linear-gradient(90deg,#3b82f6,#10b981); -webkit-background-clip:text; -webkit-text-fill-color:transparent; text-align:center">📄 Exportar Dossier de Incidencias</h2>
    
    <div style="display:flex; flex-direction:column; gap:16px; margin-bottom:24px">
      <!-- Filtro Competencia -->
      <div style="display:flex; flex-direction:column; gap:6px">
        <label style="font-size:0.8rem; font-weight:700; opacity:0.8; color: #fff;">Filtrar por Competencia (Asignación GIS):</label>
        <select id="export-competencia" class="nice-select" style="width:100%">
          <option value="all">Todas las Competencias</option>
          <option value="Municipio">Municipio (EPMMOP / EPMAPS / EMASEO)</option>
          <option value="Prefectura">Prefectura (GAD Provincial)</option>
          <option value="GAD">GAD Parroquial Rural</option>
          <option value="Privada">Vía Privada / Conjunto</option>
        </select>
      </div>

      <!-- Filtro Estado -->
      <div style="display:flex; flex-direction:column; gap:6px">
        <label style="font-size:0.8rem; font-weight:700; opacity:0.8; color: #fff;">Filtrar por Estado:</label>
        <select id="export-estado" class="nice-select" style="width:100%">
          <option value="all">Todos los Estados</option>
          <option value="reportado">📥 Inbox (Reportado)</option>
          <option value="verificado">🔍 Auditado (Verificado)</option>
          <option value="gestionado">🔧 Gestión</option>
          <option value="arreglado_comunidad">🤝 Vecinal (Resuelto Comunidad)</option>
          <option value="arreglado_municipio">🚧 Obra Ente (Resuelto Municipio)</option>
          <option value="stalled">⚠️ Estancado</option>
          <option value="archivado">📦 Archivado</option>
          <option value="falso">🚫 Falso / Spam</option>
        </select>
      </div>

      <!-- Formato de Diseño -->
      <div style="display:flex; flex-direction:column; gap:6px">
        <label style="font-size:0.8rem; font-weight:700; opacity:0.8; color: #fff;">Formato del Documento:</label>
        <select id="export-formato" class="nice-select" style="width:100%">
          <option value="dossier">(Recomendado) Ficha Técnica Completa con Fotos y Leyes</option>
          <option value="resumen">Resumen General (Formato Tabla Simplificado)</option>
        </select>
      </div>
    </div>

    <!-- Botones de Acción -->
    <div style="display:flex; gap:12px; justify-content:flex-end">
      <button class="btn btn-danger" style="margin:0; padding:10px 20px" onclick="closeExportModal()">Cancelar</button>
      <button id="btn-do-export" class="btn btn-primary" style="margin:0; padding:10px 20px" onclick="generarReportePDFDesdeModal()">Generar PDF</button>
    </div>
  </div>
</div>

<div class="log-box">${statusLog.slice(-20).join('<br>').replace(/\x60/g, '\\\x60')}</div>
</body></html>`);
    } else {
        res.setHeader('Content-Type','text/html; charset=utf-8');
        res.end(`<html><head>
            <style>
                @import url('https://fonts.googleapis.com/css2?family=Outfit:wght@400;900&display=swap');
                body { background: #030712; color: white; font-family: 'Outfit', sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; }
                .auth-container { background: rgba(30, 41, 59, 0.6); backdrop-filter: blur(20px); padding: 60px; border-radius: 50px; border: 1px solid rgba(255,255,255,0.1); text-align: center; box-shadow: 0 50px 100px rgba(0,0,0,0.8); width: 100%; max-width: 450px; }
                .qr-frame { background: white; padding: 20px; border-radius: 30px; display: inline-block; margin: 30px 0; box-shadow: 0 0 50px rgba(59, 130, 246, 0.3); }
                .qr-frame img { display: block; width: 250px; height: 250px; }
                .pairing-section { margin-top: 40px; padding-top: 40px; border-top: 1px solid rgba(255,255,255,0.1); }
                .p-input { background: rgba(255,255,255,0.05); border: 2px solid rgba(255,255,255,0.1); padding: 15px; border-radius: 20px; width: 100%; color: white; text-align: center; font-size: 1.2rem; margin-bottom: 15px; box-sizing: border-box; }
                .p-btn { background: #10b981; color: white; border: none; padding: 15px; border-radius: 20px; width: 100%; font-weight: 900; cursor: pointer; font-size: 1rem; }
                .code-display { font-size: 3rem; font-weight: 900; letter-spacing: 10px; color: #10b981; text-shadow: 0 0 20px rgba(16, 185, 129, 0.4); margin: 20px 0; }
                .badge { background: #3b82f6; font-size: 0.7rem; font-weight: 900; padding: 6px 15px; border-radius: 100px; display: inline-block; margin-bottom: 10px; }
                #qr-area { height: 290px; display:flex; align-items:center; justify-content:center; flex-direction:column; gap:10px; }
                .spin { animation: spin 1s linear infinite; font-size:2rem; }
                @keyframes spin { to { transform: rotate(360deg); } }
            </style></head><body>
            <div class="auth-container">
                <h1 style="font-size:2.5rem; font-weight:900; margin:0">Vincular <span style="color:#10b981">Bot</span></h1>
                <p style="opacity:0.4; letter-spacing:1px; font-size:0.8rem">CENTRO DE EXTRACCIÓN SAN ANTONIO</p>
                
                <div class="badge">VÍA QR</div><br>
                <div id="qr-area"><div class="spin">⟳</div><p style="opacity:0.5;font-size:.9rem">Esperando QR...</p></div>
                
                <div class="pairing-section">
                    <div class="badge" style="background:#8b5cf6">VÍA CÓDIGO</div>
                    <div id="code-area">
                        ${pairingCode && pairingCode !== 'GENERANDO...' 
                            ? `<div class="code-display">${pairingCode}</div>` 
                            : `<input id="pn" class="p-input" placeholder="Número (ej: 593...)" autocomplete="off">
                               <button class="p-btn" onclick="getPairingCode()">OBTENER CÓDIGO</button>`
                        }
                    </div>
                </div>
            </div>
            <script>
            async function getPairingCode() {
                const num = document.getElementById('pn')?.value;
                if (!num || num.length < 10) { alert('Ingresa el número completo con código de país (ej: 593987654321)'); return; }
                document.querySelector('.p-btn').textContent = 'Generando...';
                const q = new URLSearchParams(location.search).get('auth');
                await fetch('/api/start?num=' + encodeURIComponent(num) + (q ? '&auth=' + encodeURIComponent(q) : ''));
            }
            async function pollQR() {
                try {
                    const q = new URLSearchParams(location.search).get('auth');
                    const r = await fetch('/api/qr-data' + (q ? '?auth=' + encodeURIComponent(q) : ''));
                    const d = await r.json();
                    if (d.connected) {
                        location.reload(); return;
                    }
                    if (d.pairingCode && d.pairingCode !== 'GENERANDO...') {
                        document.getElementById('code-area').innerHTML = '<div class="code-display">' + d.pairingCode + '</div><p style="opacity:0.5;font-size:.8rem">WhatsApp > Config > Disp. Vinculados > Vincular con número</p>';
                    }
                    if (d.hasQR && d.qrImg) {
                        document.getElementById('qr-area').innerHTML = '<div class="qr-frame"><img src="' + d.qrImg + '" style="width:250px;height:250px"></div>';
                    }
                } catch(e) {}
            }
            pollQR();
            setInterval(pollQR, 3000);
            </script>
        </body></html>`);
    }
});

server.listen(PORT);
connect(BOT_PHONE_NUMBER || null);
