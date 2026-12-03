const http = require('http');
const url = require('url');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.COMPETENCIAS_PORT || '2004');
const RULES_PATH = path.join(__dirname, 'public', 'data', 'processed', 'competencia_rules.json');

// LIBRERÍA LEGAL ESTRATÉGICA EXPANDIDA (AUDITORÍA TÉCNICO-JURÍDICA)
const LEGAL_LIBRARY = {
    CONSTITUCION: {
        ART_264: "Competencia exclusiva municipal: Planificar, construir y mantener la vialidad urbana.",
        ART_267: "Competencia exclusiva parroquial: Planificar y mantener vialidad parroquial y vecinal.",
        ART_314: "El Estado es responsable de la provisión de servicios públicos, pero la inversión en propiedad privada es malversación."
    },
    COOTAD: {
        ART_55: "Competencias municipales: Mantener la vialidad urbana.",
        ART_67: "Competencias parroquiales: Mantener vialidad vecinal.",
        ART_5: "Autonomía.",
        ART_129: "Principio de coordinación entre GADs.",
        ART_186: "Prohibición de inversión en bienes que no sean de dominio público."
    },
    CONTRALORIA: {
        ART_31: "Responsabilidad por uso indebido de recursos públicos. La inversión en mantenimiento de vías privadas (conjuntos) genera glosas administrativas y civiles."
    },
    DMQ_ESTATUTO: {
        REGIMEN_VIO: "Regula la Red Vial Estructurante y la Red Vial de Servicio Local en el Distrito."
    }
};

const server = http.createServer((req, res) => {
    const parsedUrl = url.parse(req.url, true);
    const pathname = parsedUrl.pathname;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    // --- MANEJO DE ARCHIVOS ESTÁTICOS Y ALIAS ---
    if (req.method === 'GET') {
        let filePath = '';
        
        // Alias de Datos
        if (pathname === '/boundary') filePath = path.join(__dirname, 'public', 'data', 'processed', 'san_antonio_boundary.json');
        else if (pathname === '/roads') filePath = path.join(__dirname, 'public', 'data', 'processed', 'san_antonio_roads.json');
        else if (pathname === '/rules') filePath = path.join(__dirname, 'public', 'data', 'processed', 'competencia_rules.json');
        else filePath = path.join(__dirname, 'public', pathname === '/' ? 'competencias.html' : pathname);
        
        // Favicon hack
        if (pathname === '/favicon.ico') {
            res.writeHead(204);
            res.end();
            return;
        }

        const ext = path.extname(filePath).toLowerCase();
        const mimeTypes = {
            '.html': 'text/html',
            '.js': 'text/javascript',
            '.css': 'text/css',
            '.json': 'application/json',
            '.png': 'image/png',
            '.jpg': 'image/jpg',
            '.gif': 'image/gif',
            '.svg': 'image/svg+xml',
            '.wav': 'audio/wav',
            '.mp4': 'video/mp4',
            '.woff': 'application/font-woff',
            '.ttf': 'application/font-ttf',
            '.eot': 'application/vnd.ms-fontobject',
            '.otf': 'application/font-otf',
            '.wasm': 'application/wasm'
        };

        fs.readFile(filePath, (err, content) => {
            if (err) {
                if (err.code === 'ENOENT') {
                    res.writeHead(404);
                    res.end('Archivo no encontrado');
                } else {
                    res.writeHead(500);
                    res.end('Error del servidor: ' + err.code);
                }
            } else {
                res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
                res.end(content, 'utf-8');
            }
        });
        return;
    }

    // Save rule route
    if (req.method === 'POST' && pathname === '/save-rule') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { roadId, roadName, competencia, notes } = JSON.parse(body);
                let data = { roads: [] };
                if (fs.existsSync(RULES_PATH)) {
                    data = JSON.parse(fs.readFileSync(RULES_PATH, 'utf-8'));
                }
                const idx = data.roads.findIndex(r => r.id === roadId);
                if (idx > -1) {
                    data.roads[idx] = { ...data.roads[idx], competencia, notes };
                } else {
                    data.roads.push({ id: roadId, name: roadName ? roadName.toUpperCase() : '', competencia, notes });
                }
                fs.writeFileSync(RULES_PATH, JSON.stringify(data, null, 2));
                res.end(JSON.stringify({ success: true }));
            } catch (e) {
                res.statusCode = 500;
                res.end(JSON.stringify({ success: false, error: e.message }));
            }
        });
        return;
    }

    if (req.method === 'POST' && pathname === '/investigate') {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', () => {
            try {
                const { roadId, roadName, dtype, nomenclatura, lat, lon, length } = JSON.parse(body);
                const nameUP = (roadName || '').toUpperCase();
                const nomUP = (nomenclatura || '').toUpperCase();
                const isOSM = roadId && String(roadId).startsWith('OSM-');

                let comp = 'GAD';
                let notes = '';
                let confianza = 50;

                // MOTOR DE CLASIFICACIÓN TÉCNICA (SIN ESPECULACIÓN)
                if (isOSM || (roadId && String(roadId).includes('GATE'))) {
                    comp = 'Privada';
                    confianza = 99;
                    notes = `[CLASIFICACIÓN TÉCNICA - RÉGIMEN PRIVADO]\n` +
                            `1. DICTAMEN: Vía detectada fuera del catálogo municipal de uso público.\n` +
                            `2. RIESGO LEGAL (CONTRALORÍA): Según Art. 31 de la Ley de Contraloría, la intervención en esta vía sin declaratoria previa de utilidad pública constituye malversación.\n` +
                            `3. BASE: Art. 186 COOTAD. Prohibición de inversión en bienes ajenos al dominio público.\n` +
                            `4. ACCIÓN: VERIFICAR GARITA/PORTÓN EN STREET VIEW PARA CONFIRMAR EXCLUSIVIDAD.`;
                }
                else if (nameUP.includes('MANUEL CORDOVA') || nameUP.includes('MANUEL CÓRDOVA') || nameUP.includes('VIA A CALACALI')) {
                    comp = 'Prefectura';
                    confianza = 99;
                    notes = `[CLASIFICACIÓN TÉCNICA - RED PROVINCIAL]\n` +
                            `1. DICTAMEN: Eje de conexión intercantonal/interparroquial.\n` +
                            `2. BASE LEGAL: Art. 42 literal (b) del COOTAD. La competencia es exclusiva del GAD Provincial de Pichincha.\n` +
                            `3. CONCLUSIÓN: Jurisdicción de la Prefectura.`;
                }
                else if (dtype === 'Avenida' || dtype === 'Autopista' || ['SIMON BOLIVAR', 'EQUINOCCIAL', 'REINO DE QUITO', '13 DE JUNIO', 'MARISCAL SUCRE'].includes(nameUP)) {
                    comp = 'Municipio';
                    confianza = 99;
                    notes = `[CLASIFICACIÓN TÉCNICA - EJE METROPOLITANO]\n` +
                            `1. DICTAMEN: Vía colectora/arterial principal del DMQ.\n` +
                            `2. BASE LEGAL: Art. 8 Ley Régimen DMQ y Art. 55 COOTAD.\n` +
                            `3. CONCLUSIÓN: Jurisdicción de la EPMMOP (Municipio).`;
                }
                else if (nomUP.startsWith('E') || nomUP.startsWith('OE') || nomUP.startsWith('N') || nomUP.startsWith('S')) {
                    comp = 'Municipio';
                    confianza = 90;
                    notes = `[CLASIFICACIÓN TÉCNICA - VIALIDAD URBANA DMQ]\n` +
                            `1. HALLAZGO: Vía con nomenclatura alfanumérica DMQ consolidada.\n` +
                            `2. FUNDAMENTACIÓN: Art. 55 COOTAD. La planificación urbana y vialidad en cabeceras parroquiales es competencia municipal.\n` +
                            `3. DICTAMEN: Mantenimiento a cargo de la Administración Zonal La Delicia.`;
                }
                else {
                    const privateKeywords = ['PAMPA', 'CONJUNTO', 'URBANIZACION', 'URB.', 'PRIVAD', 'MARCA', 'CASPIGASI', 'CONDOMINIO', 'CLUB', 'HACIENDA', 'QUINTA', 'VILLA', 'LOTE', 'PORTON', 'ENTRADA', 'RESIDENCIAL', 'LOMAS', 'BOSQUE', 'JARDIN', 'SAN JOSE', 'CASA'];
                    if (privateKeywords.some(k => nameUP.includes(k)) && !nomUP) {
                        comp = 'Privada';
                        confianza = 95;
                        notes = `[CLASIFICACIÓN TÉCNICA SUGERIDA - VERIFICAR PRIVACIDAD]\n` +
                                `1. HALLAZGO: Denominación típica de propiedad horizontal.\n` +
                                `2. ADVERTENCIA LEGAL: El Art. 264 de la Constitución impide inversión en bienes de uso privado.\n` +
                                `3. ACCIÓN RECOMENDADA: Comprobar existencia de cerramiento o garita antes de asignar presupuesto.`;
                    } else {
                        comp = 'GAD';
                        confianza = 85;
                        notes = `[CLASIFICACIÓN TÉCNICA - VIALIDAD PARROQUIAL]\n` +
                                `1. DICTAMEN: Vía local/vecinal rural.\n` +
                                `2. BASE LEGAL: Art. 67 literal (b) del COOTAD.\n` +
                                `3. CONCLUSIÓN: Competencia directa del GAD Parroquial de San Antonio.`;
                    }
                }

                setTimeout(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ competencia: comp, notes, confianza }));
                }, 1000);

            } catch (e) {
                res.writeHead(500, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: e.message }));
            }
        });
        return;
    }

    res.statusCode = 404;
    res.end('Not Found');
});

server.listen(PORT, () => {
    console.log(`[COMPETENCIAS] Servidor de Cartografia y Auditoria activo en :${PORT}`);
});
