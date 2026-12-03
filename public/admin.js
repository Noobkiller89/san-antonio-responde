// SAR API Base — set by sar-config.js
var _SAR_BASE = (typeof window !== 'undefined' && window.SAR_API) ? window.SAR_API : '';
var _BOT_BASE = (typeof window !== 'undefined' && window.BOT_API) ? window.BOT_API : _SAR_BASE;

/**
 * fetchBot — wrapper de fetch para el backend del bot (sarbot Cloud Run).
 * Maneja errores de red y devuelve un Response vacío para evitar crashes.
 */
async function fetchBot(url, options = {}) {
    try {
        const res = await fetch(url, {
            ...options,
            headers: {
                'Content-Type': 'application/json',
                ...(options.headers || {})
            }
        });
        return res;
    } catch (err) {
        console.warn('fetchBot error:', url, err.message);
        // Return a fake Response with empty array body to prevent crashes
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
}

let map;
let markers = {};
let allIncidentes = [];
let currentDetailIncId = null; // Movido fuera para acceso global
let gisData = { roads: null, rules: null };

let filters = {
    estado: 'all',
    categoria: 'all',
    urgencia: 'all',
    search: '',
    date: 'all'
};

// Polling simplificado: solo bot. Sin selector de intervalos.
function startPolling() {
    setInterval(fetchIncidentes, 60000);  // refrescar datos cada 60s
    setInterval(fetchBotStats,   30000);  // stats del panel bot cada 30s
    setInterval(fetchBotState,   30000);  // estado del bot cada 30s
}

async function loadGISData() {
    try {
        const [roRes, ruRes] = await Promise.all([

            fetch('/data/processed/san_antonio_roads.json'),
            fetch('/data/processed/competencia_rules.json')
        ]);
        if (roRes.ok) gisData.roads = await roRes.json();
        if (ruRes.ok) gisData.rules = await ruRes.json();
    } catch (e) {
        console.warn('⚠️ No se pudo cargar GIS:', e);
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
    
    // Improved Intelligent Detection Engine
    const ncj = (targetFeature.properties.NCJ || '').toUpperCase();
    const hasNomenclaturaOficial = ncj.startsWith('E') || ncj.startsWith('OE') || ncj.startsWith('N') || ncj.startsWith('S') || ncj.startsWith('O');
    
    if (name.includes('MANUEL CORDOVA') || name.includes('MANUEL CÓRDOVA') || name.includes('VIA A CALACALI') || name.includes('CATEQUILLA')) return { competencia: 'Prefectura', observaciones: 'Red vial provincial / Interparroquial (Art. 42 COOTAD)', isAuto: true, name: name };
    
    if (dtype === 'Avenida' || dtype === 'Autopista' || ['EQUINOCCIAL', '13 DE JUNIO', 'SIMON BOLIVAR', 'REINO DE QUITO', '21 DE MARZO'].some(k => name.includes(k))) return { competencia: 'Municipio', observaciones: 'Vialidad urbana principal (Art. 55 COOTAD)', isAuto: true, name: name };
    
    if (hasNomenclaturaOficial && (dtype === 'Calle' || dtype === 'Avenida')) return { competencia: 'Municipio', observaciones: `Vía con nomenclatura oficial DMQ (${ncj}). Trazado regularizado. (Art. 55 COOTAD)`, isAuto: true, name: name };

    const isThematicFlower = name.startsWith('DE LOS ') || name.startsWith('DE LAS ') || name.startsWith('DEL ');
    if ((privateKeywords.some(k => textToSearch.includes(k)) || isThematicFlower) && !hasNomenclaturaOficial) return { competencia: 'Privada', observaciones: 'Vía temática/interna sin nomenclatura oficial DMQ. Mantenimiento privado.', isAuto: true, name: name };
    
    if (dtype === 'Pasaje' || dtype === 'Pasaje peatonal' || dtype === 'Escalinata' || dtype === 'Callejón' || dtype === 'Sendero') return { competencia: 'GAD', observaciones: `Infraestructura local ${dtype} (Art. 67 COOTAD)`, isAuto: true, name: name };
    if (name === '' || name === 'SIN NOMBRE') return { competencia: 'GAD', observaciones: 'Vía vecinal sin catalogar ni nomenclatura (Art. 67 COOTAD)', isAuto: true, name: name };
    
    return { competencia: 'GAD', observaciones: 'Vialidad vecinal / calle secundaria barrial (Art. 67 COOTAD)', isAuto: true, name: name };
}

document.addEventListener("DOMContentLoaded", () => {
    loadGISData();
    initMap();
    initClock();
    fetchIncidentes();   // carga inicial
    fetchBotStats();     // stats panel bot inicial
    fetchBotState();     // estado del bot inicial
    startPolling();


    function formatInterval(ms) {
        if (ms < 60000)    return (ms / 1000) + 's';
        if (ms < 3600000)  return (ms / 60000) + ' min';
        const h = ms / 3600000;
        return (Number.isInteger(h) ? h : h.toFixed(1)) + (h === 1 ? ' hora' : ' horas');
    }

    // Tab wiring
    const tabInc = document.getElementById('tab-incidentes');
    const tabMsg = document.getElementById('tab-mensajes');
    const listInc = document.getElementById('incident-list');
    const listMsg = document.getElementById('mensajes-list');
    const auditPanel = document.getElementById('audit-form-panel');

    function activarTab(tab) {
        const isInc  = tab === 'incidentes' || tab === 'archivados';
        const isMsg  = tab === 'mensajes';
        const isPend = tab === 'pendientes';

        if (listInc)  listInc.classList.toggle('hidden', !isInc);
        if (listMsg)  listMsg.classList.toggle('hidden', !isMsg);
        const listPend = document.getElementById('pendientes-list');
        if (listPend) listPend.classList.toggle('hidden', !isPend);

        [[tabInc,'incidentes'],[tabMsg,'mensajes'],[document.getElementById('tab-pendientes'),'pendientes'],[document.getElementById('tab-archivados'),'archivados']].forEach(([btn, t]) => {
            if (!btn) return;
            const active = t === tab;
            btn.classList.toggle('text-[#2c2b29]', active);
            btn.classList.toggle('border-[#5A5A40]', active && t !== 'pendientes');
            btn.classList.toggle('border-[#cf8b00]', active && t === 'pendientes');
            btn.classList.toggle('text-[#a39e93]', !active);
            btn.classList.toggle('border-transparent', !active);
        });
    }

    if (tabInc) tabInc.onclick = () => { 
        activarTab('incidentes'); 
        if (filters.estado === 'archivado') document.querySelector('.filter-btn[data-f-val="all"]')?.click();
    };
    if (tabMsg) tabMsg.onclick = () => { activarTab('mensajes'); fetchMessages(); };
    const tabPend = document.getElementById('tab-pendientes');
    if (tabPend) tabPend.onclick = () => { activarTab('pendientes'); fetchPendientes(); };
    const tabArch = document.getElementById('tab-archivados');
    if (tabArch) tabArch.onclick = () => {
        activarTab('archivados');
        document.querySelector('.filter-btn[data-f-val="archivado"]')?.click();
    };

    const AUDIT_FIELDS = {
        bache: [
            { id: 'width', label: 'Ancho (m)', type: 'number', step: '0.01' },
            { id: 'length', label: 'Largo (m)', type: 'number', step: '0.01' },
            { id: 'depth', label: 'Prof. (cm)', type: 'number', step: '1' }
        ],
        fuga_agua: [
            { id: 'caudal', label: 'Caudal est. (L/s)', type: 'number', step: '0.1' },
            { id: 'afectacion', label: 'Afectación', type: 'text' }
        ],
        poste_cables: [
            { id: 'riesgo', label: 'Riesgo Colapso (1-10)', type: 'number', step: '1' },
            { id: 'empresa', label: 'Empresa', type: 'text' }
        ],
        alcantarilla: [
            { id: 'sin_tapa', label: 'Sin Tapa (Sí/No)', type: 'text' },
            { id: 'olor', label: 'Olores Fuertes (Sí/No)', type: 'text' }
        ],
        basura: [
            { id: 'volumen', label: 'Volumen est. (m3)', type: 'number', step: '0.5' },
            { id: 'foco_infeccion', label: 'Foco Infección (Sí/No)', type: 'text' }
        ],
        escombros: [
            { id: 'volumen', label: 'Volumen (m3)', type: 'number', step: '0.5' },
            { id: 'obstruye', label: 'Obstruye Vía (Sí/No)', type: 'text' }
        ],
        deslizamiento: [
            { id: 'magnitud', label: 'Magnitud (Leve/Media/Alta)', type: 'text' },
            { id: 'vias_bloqueadas', label: 'Vías Bloqueadas', type: 'text' }
        ],
        crecida_quebrada: [
            { id: 'nivel', label: 'Nivel Agua (m)', type: 'number', step: '0.1' },
            { id: 'riesgo_desborde', label: 'Riesgo Desborde (1-10)', type: 'number', step: '1' }
        ],
        animal_peligroso: [
            { id: 'especie', label: 'Tipo/Especie', type: 'text' },
            { id: 'agresividad', label: 'Agresividad (1-10)', type: 'number', step: '1' }
        ],
        semaforo: [
            { id: 'interseccion', label: 'Intersección Vías', type: 'text' },
            { id: 'dano', label: 'Daño (Apagado/Roto)', type: 'text' }
        ],
        arbol_caido: [
            { id: 'altura', label: 'Altura aprox. (m)', type: 'number', step: '1' },
            { id: 'cables', label: 'Obstruye Cables (Sí/No)', type: 'text' }
        ],
        incendio: [
            { id: 'tipo', label: 'Tipo (Forestal/Casa)', type: 'text' },
            { id: 'propagacion', label: 'Riesgo Propagación (1-10)', type: 'number', step: '1' }
        ],
        seguridad: [
            { id: 'delito', label: 'Incidente (Robo/Asalto)', type: 'text' },
            { id: 'armas', label: 'Presencia Armas (Sí/No)', type: 'text' }
        ],
        via_intransitable: [
            { id: 'motivo', label: 'Motivo (Lodo/Rocas)', type: 'text' },
            { id: 'vehiculos', label: 'Vehículos Atrapados', type: 'number', step: '1' }
        ],
        socavon: [
            { id: 'diametro', label: 'Diámetro est. (m)', type: 'number', step: '0.1' },
            { id: 'profundidad', label: 'Prof. est. (m)', type: 'number', step: '0.1' }
        ],
        default: [
            { id: 'impacto', label: 'Impacto (Bajo/Medio/Alto)', type: 'text' },
            { id: 'prioridad', label: 'Prioridad (1-5)', type: 'number', step: '1' }
        ]
    };

    window.startAuditoria = function() {
        console.log("Iniciando Auditoría para ID:", currentDetailIncId);
        if (!currentDetailIncId) return;
        const inc = allIncidentes.find(i => i.id == currentDetailIncId);
        if (!inc) return;

        document.getElementById('audit-lat').value = inc.lat;
        document.getElementById('audit-lng').value = inc.lng;
        document.getElementById('audit-obs').value = inc.descripcion || '';
        
        // Cargar campos dinámicos
        const dynamicContainer = document.getElementById('audit-dynamic-fields');
        dynamicContainer.innerHTML = '';
        const fields = AUDIT_FIELDS[inc.tipo_evento] || AUDIT_FIELDS['default'];
        fields.forEach(f => {
            dynamicContainer.innerHTML += `
                <div class="space-y-1">
                    <label class="text-[7px] font-black text-[#a39e93] uppercase">${f.label}</label>
                    <input id="audit-dyn-${f.id}" type="${f.type}" ${f.step ? 'step="'+f.step+'"' : ''} class="w-full bg-white border border-[#e5e0d8] rounded-lg p-2 text-xs font-bold text-[#5A5A40]">
                </div>
            `;
        });
        
        document.getElementById('audit-form-panel').classList.remove('hidden');
        // El panel mismo tiene el scroll — bajar hasta el final
        setTimeout(() => {
            const panel = document.getElementById('incident-detail-panel');
            if (panel) panel.scrollTo({ top: panel.scrollHeight, behavior: 'smooth' });
        }, 100);
    };

    window.saveAudit = async function() {
        console.log("Guardando Auditoría para ID:", currentDetailIncId);
        if (!currentDetailIncId) return;
        
        const inc = allIncidentes.find(i => i.id == currentDetailIncId);
        if (!inc) return;

        const lat = parseFloat(document.getElementById('audit-lat').value);
        const lng = parseFloat(document.getElementById('audit-lng').value);
        const obs = document.getElementById('audit-obs').value;
        const photoInput = document.getElementById('audit-photos');

        // Recolectar campos dinámicos
        const fields = AUDIT_FIELDS[inc.tipo_evento] || AUDIT_FIELDS['default'];
        let dynData = [];
        fields.forEach(f => {
            const el = document.getElementById(`audit-dyn-${f.id}`);
            if (el) dynData.push(`${f.label}: ${el.value || 'N/A'}`);
        });

        const technote = `MEDIDAS/DETALLES: ${dynData.join(' | ')}. OBS: ${obs}`;

        try {
            const isBotReport = String(currentDetailIncId).startsWith('bot-');

            // 1. Guardar nota de texto
            if (isBotReport) {
                const botId = String(currentDetailIncId).replace('bot-', '');
                // botId is exactly the report ID in the backend
                if (botId) {
                    await fetchBot(_BOT_BASE + `/api/reports/${botId}/nota`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ texto: technote, autor: 'Auditoría Admin' })
                    });
                }
            } else {
                await fetch(_SAR_BASE + `/api/incidentes/${currentDetailIncId}/audit`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ type: 'nota', texto: technote })
                });
            }

            // 2. Subir fotos si las hay
            if (photoInput && photoInput.files.length > 0) {
                for (const file of photoInput.files) {
                    const base64 = await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = e => resolve(e.target.result.split(',')[1]);
                        reader.onerror = reject;
                        reader.readAsDataURL(file);
                    });
                    
                    if (isBotReport) {
                        const botId = String(currentDetailIncId).replace('bot-', '');
                        const repRes = await fetchBot(_BOT_BASE + '/api/reportes');
                        const repData = repRes.ok ? await repRes.json() : [];
                        const repList = Array.isArray(repData) ? repData : (repData.reports || []);
                        const repIdx  = repList.findIndex(r => String(r.id) === String(botId));
                        if (repIdx >= 0) {
                            await fetchBot(_BOT_BASE + `/api/reports/${repIdx + 1}/foto`, {
                                method: 'POST',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ foto_base64: base64, nota: file.name })
                            });
                        }
                    } else {
                        await fetch(_SAR_BASE + `/api/incidentes/${currentDetailIncId}/audit`, {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ type: 'foto', foto_base64: base64, nombre: file.name })
                        });
                    }
                }
                addLog(`📸 ${photoInput.files.length} foto(s) subida(s) para #${currentDetailIncId}`);
                photoInput.value = '';
                document.getElementById('audit-photo-previews').innerHTML = '';
            }

            addLog(`AUDITORÍA COMPLETADA: #${currentDetailIncId} verificado. Auditoria completada: ${dynData.join(', ')}m³`);
            document.getElementById('audit-form-panel').classList.add('hidden');
            
            // Call updateEstado directly and await it. This handles the UI refresh automatically without double-fetching
            await updateEstado(currentDetailIncId, 'verificado');

        } catch (err) {
            console.error("Error saving audit:", err);
            alert("Error al guardar: " + err.message);
        }
    };

    window.updateStatusClick = function(estado) {
        if (currentDetailIncId) {
            updateEstado(currentDetailIncId, estado);
            addLog(`Estado de #${currentDetailIncId} cambiado a ${estado.toUpperCase()}`);
            // Ya no cerramos el panel aquí, dejamos que fetchIncidentes y la actualización de UI ocurran
        }
    };

    document.querySelectorAll('.filter-btn').forEach(btn => {
        btn.onclick = async (e) => {
            const fType = btn.dataset.fType;
            const fVal = btn.dataset.fVal;
            
            // Toggle active state in the SAME group
            document.querySelectorAll(`.filter-btn[data-f-type="${fType}"]`).forEach(b => {
                b.classList.remove('active', 'bg-[#5A5A40]', 'text-white');
                b.classList.add('bg-[#f5f2ed]', 'text-[#43413e]');
            });
            
            btn.classList.add('active', 'bg-[#5A5A40]', 'text-white');
            btn.classList.remove('bg-[#f5f2ed]', 'text-[#43413e]');
            
            filters[fType] = fVal;

            // Si es un cambio de estado de archivo, necesitamos re-fetchear
            if (fVal === 'archivado' || filters.estado === 'archivado') {
                await fetchIncidentes();
            } else {
                applyFilters();
            }
            
            addLog(`Filtro ${fType} actualizado a: ${fVal.toUpperCase()}`);
        };
    });

    const searchInput = document.getElementById('search-input');
    if (searchInput) {
        searchInput.oninput = (e) => {
            filters.search = e.target.value.toLowerCase();
            applyFilters();
        };
    }

    const filterDate = document.getElementById('filter-date');
    if (filterDate) {
        filterDate.onchange = (e) => {
            filters.date = e.target.value;
            applyFilters();
        };
    }

    const btnResetFilters = document.getElementById('btn-reset-filters');
    if (btnResetFilters) {
        btnResetFilters.onclick = () => {
            filters = { status: 'all', category: 'all', crit: 'all', search: '', date: '' };
            if (searchInput) searchInput.value = '';
            if (filterDate) filterDate.value = '';
            document.querySelectorAll('.filter-chip').forEach(c => c.classList.remove('active', 'bg-[#5A5A40]', 'text-white'));
            document.querySelectorAll('.filter-btn[data-f-val="all"]').forEach(b => b.click());
            addLog("TODOS LOS FILTROS FUERON RESTABLECIDOS");
            applyFilters();
        };
    }

    // Toggle form
    document.getElementById('btn-toggle-form').onclick = () => {
        document.getElementById('add-form').classList.toggle('hidden');
    };

    document.getElementById('btn-cancel-form').onclick = () => {
        document.getElementById('add-form').classList.add('hidden');
    };

    const manualForm = document.getElementById('manual-incident-form');
    if (manualForm) {
        manualForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            const formData = new FormData(e.target);
            const data = Object.fromEntries(formData.entries());
            data.lat = parseFloat(data.lat);
            data.lng = parseFloat(data.lng);
            
            try {
                const res = await fetch(_SAR_BASE + '/api/incidentes', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(data)
                });
                if (res.ok) {
                    manualForm.reset();
                    document.getElementById('add-form').classList.add('hidden');
                    fetchIncidentes();
                }
            } catch (err) {
                console.error("Error al guardar incidente manual", err);
            }
        });
    }

    // --- Lógica de Ventanas Ajustables (Resizer) ---
    const resizer = document.getElementById('sidebar-resizer');
    const sidebar = document.getElementById('admin-sidebar');
    let isResizing = false;

    if (resizer && sidebar) {
        resizer.addEventListener('mousedown', (e) => {
            isResizing = true;
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none'; // Evitar seleccionar texto al arrastrar
        });

        document.addEventListener('mousemove', (e) => {
            if (!isResizing) return;
            
            const newWidth = e.clientX;
            const minWidth = 280;
            const maxWidth = 700;

            if (newWidth >= minWidth && newWidth <= maxWidth) {
                sidebar.style.width = `${newWidth}px`;
                // Forzar a Leaflet a recalcular el tamaño del mapa
                if (map) map.invalidateSize();
            }
        });

        document.addEventListener('mouseup', () => {
            if (isResizing) {
                isResizing = false;
                document.body.style.cursor = 'default';
                document.body.style.userSelect = 'auto';
                if (map) map.invalidateSize();
            }
        });
    }

    // Detail panel close handler
    const btnCloseDetail = document.getElementById('btn-close-detail');
    if (btnCloseDetail) {
        btnCloseDetail.onclick = () => {
            const panel = document.getElementById('incident-detail-panel');
            panel.classList.add('translate-x-2', 'opacity-0');
            setTimeout(() => panel.classList.add('hidden'), 300);
        };
    }

    // Admin Console
    const btnAdminConsole = document.getElementById('btn-admin-console');
    const adminModal = document.getElementById('admin-console-modal');
    const btnCloseConsole = document.getElementById('btn-close-console');
    const btnClearHistory = document.getElementById('btn-clear-history');

    const closeAdminModal = () => adminModal.classList.add('hidden');

    if (btnAdminConsole) {
        btnAdminConsole.onclick = () => {
            adminModal.classList.remove('hidden');
            updateBotStatus(); // poblar inmediatamente al abrir
        };
    }

    if (btnCloseConsole) {
        btnCloseConsole.onclick = closeAdminModal;
    }

    // Cerrar al hacer click en el fondo oscuro
    if (adminModal) {
        adminModal.addEventListener('click', (e) => {
            if (e.target === adminModal) closeAdminModal();
        });
    }
    // Cerrar con tecla Escape
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            if (!adminModal.classList.contains('hidden')) closeAdminModal();
            // También cerrar el console-overlay con Escape
            const overlay = document.getElementById('console-overlay');
            if (overlay && !overlay.classList.contains('translate-y-full')) toggleConsole();
        }
    });

    // Console Tabs Logic (Removida a favor de vistas lado a lado)
    const viewActivity = document.getElementById('console-activity-view');
    const viewChat = document.getElementById('console-chat-view');

    // Asegurarse de que ambas vistas estén visibles
    if (viewActivity) viewActivity.classList.remove('hidden');
    if (viewChat) viewChat.classList.remove('hidden');

    if (btnClearHistory) {
        btnClearHistory.onclick = async () => {
            if (confirm("¿ESTÁS SEGURO? Se borrarán TODOS los reportes y mensajes permanentemente.")) {
                try {
                    const res = await fetch(_SAR_BASE + '/api/admin/clear', { method: 'POST' });
                    if (res.ok) {
                        alert("Historial borrado con éxito.");
                        adminModal.classList.add('hidden');
                        addLog("BASE DE DATOS PURGADA POR EL ADMINISTRADOR");
                        fetchIncidentes();
                        fetchMessages();
                    }
                } catch (e) {
                    alert("Error al borrar historial.");
                }
            }
        };
    }

    const btnExport = document.getElementById('btn-export-csv');
    if (btnExport) {
        btnExport.onclick = () => {
            if (allIncidentes.length === 0) return alert("No hay datos para exportar");
            const headers = ["ID", "Tipo", "Ubicación", "Lat", "Lng", "Urgencia", "Estado", "Reportes"];
            const rows = allIncidentes.map(i => [
                i.id, i.tipo_evento, i.ubicacion_texto, i.lat, i.lng, i.urgencia, i.estado, i.reportes_agrupados
            ]);
            let csvContent = "data:text/csv;charset=utf-8," 
                + headers.join(",") + "\n"
                + rows.map(e => e.join(",")).join("\n");
            
            const encodedUri = encodeURI(csvContent);
            const link = document.createElement("a");
            link.setAttribute("href", encodedUri);
            link.setAttribute("download", `reporte_san_antonio_${new Date().toISOString().split('T')[0]}.csv`);
            document.body.appendChild(link);
            link.click();
            addLog("DATOS EXPORTADOS A CSV EXITOSAMENTE");
        };
    }

    const btnRefresh = document.getElementById('btn-refresh-map');
    if (btnRefresh) {
        btnRefresh.onclick = () => {
            fetchIncidentes();
            addLog("MAPA ACTUALIZADO MANUALMENTE");
        };
    }

    const btnWaLogout = document.getElementById('btn-wa-logout');
    if (btnWaLogout) {
        btnWaLogout.onclick = async () => {
            if (!confirm('¿Cerrar sesión de WhatsApp? El bot pedirá un QR nuevo.')) return;
            btnWaLogout.disabled = true;
            btnWaLogout.innerText = 'Cerrando...';
            try {
                await fetch(_SAR_BASE + '/api/logout', { method: 'POST' });
                addLog('🔴 Sesión cerrada. Recarga para vincular de nuevo.');
                setTimeout(() => location.reload(), 3000);
            } catch (e) {
                addLog('Error al conectar con el bot.');
                btnWaLogout.disabled = false;
                btnWaLogout.innerText = 'Cerrar Sesión';
            }
        };
    }
    const btnSyncHistory = document.getElementById('btn-sync-history');
    // Sincronizar button removed as bot pushes data automatically
    if (btnSyncHistory) {
        btnSyncHistory.style.display = 'none';
    }
});


window.deleteIncident = async function(id, event) {
    if(event) { event.stopPropagation(); event.preventDefault(); }
    if(!confirm('¿Estás seguro de que deseas eliminar este incidente permanentemente? Esta acción no se puede deshacer.')) return;
    
    try {
        const res = await fetch(window.SAR_API + '/api/incidentes/' + id, { method: 'DELETE' });
        if(res.ok) {
            alert('Incidente eliminado correctamente');
            if(window.loadIncidentes) window.loadIncidentes();
            if(typeof forceMapRefresh === 'function') forceMapRefresh();
        } else {
            alert('Error al eliminar el incidente');
        }
    } catch(e) {
        console.error(e);
        alert('Error de conexión');
    }
};

window.deleteMessage = async function(id, event) {
    if(event) { event.stopPropagation(); event.preventDefault(); }
    if(!confirm('¿Estás seguro de que deseas eliminar este mensaje del historial?')) return;
    
    try {
        const res = await fetch(window.SAR_API + '/api/mensajes/' + id, { method: 'DELETE' });
        if(res.ok) {
            if(window.loadFeedMessages) window.loadFeedMessages();
        } else {
            alert('Error al eliminar el mensaje');
        }
    } catch(e) {
        console.error(e);
        alert('Error de conexión');
    }
};


window.shareIncident = function(id, e) {
    if (e) e.stopPropagation();
    const inc = allIncidentes.find(i => String(i.id) === String(id));
    if (!inc) return;
    const text = `*REPORTE CIUDADANO #${inc.id}*\n📍 *Ubicación:* ${inc.ubicacion_texto}\n⚠️ *Urgencia:* ${inc.urgencia.toUpperCase()}\n📋 *Estado:* ${(inc.estado||'pendiente').toUpperCase()}\n💬 *Descripción:* ${inc.descripcion || 'Sin descripción'}\n\nVer en mapa: https://www.google.com/maps?q=${inc.lat},${inc.lng}`;
    const url = `https://wa.me/?text=${encodeURIComponent(text)}`;
    window.open(url, '_blank');
    addLog(`Reporte #${inc.id} compartido vía WhatsApp`);
};

window.viewDetail = function(id, e) {
    if (e) e.stopPropagation();
    showIncidentDetailById(id);
};

function initClock() {
    setInterval(() => {
        const now = new Date();
        const time = now.getHours().toString().padStart(2, '0') + ":" + 
                     now.getMinutes().toString().padStart(2, '0') + ":" + 
                     now.getSeconds().toString().padStart(2, '0');
        const clockEl = document.getElementById('clock');
        if (clockEl) clockEl.innerText = time;
    }, 1000);
}

function addLog(msg) {
    const marquee = document.getElementById('marquee-text');
    if (marquee) {
        marquee.innerText = `[${new Date().toLocaleTimeString()}] ${msg} • ${marquee.innerText}`;
    }
    
    // Add to console history
    const history = document.getElementById('console-history');
    if (history) {
        const entry = document.createElement('div');
        entry.className = 'border-l border-white/5 pl-2 py-0.5 hover:bg-white/5 transition-colors';
        entry.innerHTML = `<span class="opacity-40">[${new Date().toLocaleTimeString()}]</span> <span class="text-white/80">${msg}</span>`;
        history.prepend(entry);
    }
}

window.toggleConsole = function() {
    const overlay = document.getElementById('console-overlay');
    if (overlay.classList.contains('translate-y-full')) {
        overlay.classList.remove('translate-y-full', 'opacity-0');
        overlay.classList.add('translate-y-0', 'opacity-100');
    } else {
        overlay.classList.add('translate-y-full', 'opacity-0');
        overlay.classList.remove('translate-y-0', 'opacity-100');
    }
}

function applyFilters() {
    const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
    const now = Date.now();

    // Marcar caducidad en todos los incidentes según timestamp (> 30 días)
    allIncidentes.forEach(i => {
        if (i.fecha_reporte) {
            const t = new Date(i.fecha_reporte).getTime();
            if (!isNaN(t) && (now - t) >= THIRTY_DAYS_MS) {
                i.caducado = true;
            }
        }
    });

    let filtered = [...allIncidentes];

    if (filters.estado === 'archivado') {
        // Vista de archivados: solo muestran los archivados
        filtered = filtered.filter(i => i.estado === 'archivado' || i.archivado === 1);
    } else if (filters.estado === 'caducado') {
        // Vista de caducados (30+ días)
        filtered = filtered.filter(i => i.caducado || i.estado === 'caducado');
    } else {
        // Siempre ocultar archivados y caducados de la vista activa a menos que se filtren explícitamente
        filtered = filtered.filter(i => i.estado !== 'archivado' && !i.archivado && !i.caducado && i.estado !== 'caducado');

        // Filtrar por Estado
        if (filters.estado === 'reportado') {
            filtered = filtered.filter(i => !i.estado || i.estado === 'reportado' || i.estado === 'pendiente');
        } else if (filters.estado === 'verificado') {
            filtered = filtered.filter(i => i.estado === 'verificado');
        } else if (filters.estado === 'gestionado') {
            filtered = filtered.filter(i => i.estado === 'gestionado' || i.estado === 'en_progreso');
        } else if (filters.estado === 'arreglado_comunidad') {
            filtered = filtered.filter(i => i.estado === 'arreglado_comunidad');
        } else if (filters.estado === 'arreglado_municipio') {
            filtered = filtered.filter(i => i.estado === 'arreglado_municipio');
        } else if (filters.estado === 'stalled') {
            filtered = filtered.filter(i => i.estado === 'stalled');
        }
    }

    // Filtrar por Categoría
    if (filters.categoria !== 'all') {
        filtered = filtered.filter(i => i.tipo_evento === filters.categoria);
    }
    // Filtrar por Urgencia
    if (filters.urgencia !== 'all') {
        filtered = filtered.filter(i => i.urgencia === filters.urgencia);
    }

    // Filtrar por Texto (Búsqueda)
    if (filters.search) {
        const s = filters.search;
        filtered = filtered.filter(i => 
            (i.id && String(i.id).toLowerCase().includes(s)) ||
            (i.ubicacion_texto && i.ubicacion_texto.toLowerCase().includes(s)) ||
            (i.descripcion && i.descripcion.toLowerCase().includes(s)) ||
            (i.telefono && i.telefono.includes(s)) ||
            (i.nombre && i.nombre.toLowerCase().includes(s))
        );
    }

    // Filtrar por Fecha
    if (filters.date !== 'all') {
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const yesterday = today - (24 * 60 * 60 * 1000);
        const week = today - (7 * 24 * 60 * 60 * 1000);

        filtered = filtered.filter(i => {
            const d = new Date(i.fecha_reporte).getTime();
            if (filters.date === 'today')     return d >= today;
            if (filters.date === 'yesterday') return d >= yesterday && d < today;
            if (filters.date === 'week')      return d >= week;
            return true;
        });
    }

    renderList(filtered);
    renderMarkers(filtered);
}

function updateStats(incidentes) {
    const total     = incidentes.length;
    const arrComunidad = incidentes.filter(i => i.estado === 'arreglado_comunidad').length;
    const arrMunicipio = incidentes.filter(i => i.estado === 'arreglado_municipio').length;
    const criticos  = incidentes.filter(i => i.urgencia === 'critica').length;

    // Contadores por categoría
    const byType = (tipo) => incidentes.filter(i => i.tipo_evento === tipo).length;

    const set = (id, val) => { const el = document.getElementById(id); if (el) el.innerText = val; };

    set('counter-baches',       byType('bache'));
    set('counter-alcantarillas', byType('alcantarilla'));
    set('counter-fugas',         byType('fuga_agua'));
    set('counter-cables',        byType('poste_cables'));
    set('counter-incendios',     byType('incendio'));
    set('counter-basura',        byType('basura'));
    set('counter-escombros',     byType('escombros'));
    set('counter-derrumbes',     byType('deslizamiento'));
    set('counter-inundaciones',  byType('crecida_quebrada'));

    // Stats de cabecera
    const inboxCount = incidentes.filter(i => !i.estado || i.estado === 'reportado' || i.estado === 'pendiente').length;
    set('stat-total',               total);
    set('stat-arreglado-comunidad', arrComunidad);
    set('stat-arreglado-municipio', arrMunicipio);
    set('stat-pendientes',          inboxCount);

    // Stats del sidebar
    set('sidebar-stat-total',               total);
    set('sidebar-stat-arreglado-comunidad', arrComunidad);
    set('sidebar-stat-arreglado-municipio', arrMunicipio);
    set('sidebar-stat-criticos',            criticos);
}

function initMap() {
    // Coordenadas centrales de San Antonio de Pichincha (Quito, Ecuador) cerca de la Mitad del Mundo
    map = L.map('map').setView([-0.0049, -78.445], 14);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '© OpenStreetMap contributors',
        maxZoom: 19
    }).addTo(map);
}

async function fetchIncidentes() {
    try {
        // Fuente primaria: reportes consolidados del bot (ya tienen lat/lng y estado extraídas)
        const botRes = await fetchBot(_BOT_BASE + '/api/reportes');
        const botData = botRes.ok ? await botRes.json() : [];
        const tipoPrefix = {
            bache: 'BACHE', fuga_agua: 'AGUA', poste_cables: 'LUZ',
            alcantarilla: 'ALCANT', basura: 'BASURA', escombros: 'ESCOM',
            deslizamiento: 'DERRUMBE', crecida_quebrada: 'INUND',
            animal_peligroso: 'ANIMAL', semaforo: 'SEMAF',
            arbol_caido: 'ARBOL', incendio: 'INCEND',
            seguridad: 'SEG', via_intransitable: 'VIA', socavon: 'SOCAVON',
            grafiti: 'GRAFITI', mensaje_odio: 'ODIO',
            otro: 'BOT'
        };
        const tipoCounter = {};
        const botReports = (Array.isArray(botData) ? botData : (botData.reports || []))
            .filter(r => r.lat && r.lng)  // solo con coordenadas
            .map((r, i) => {
                // Normalizar categorías del bot al formato del frontend
                const tipoMap = {
                    // Pasados
                    basura_escombros: 'basura',
                    animales:         'animal_peligroso',
                    derrumbe:         'deslizamiento',
                    inundacion:       'crecida_quebrada',
                    arbol:            'arbol_caido',
                    hundimiento:      'socavon',
                    // Actuales (ya normalizados desde el bot)
                    bache:            'bache',
                    fuga_agua:        'fuga_agua',
                    poste_cables:     'poste_cables',
                    alcantarilla:     'alcantarilla',
                    basura:           'basura',
                    escombros:        'escombros',
                    incendio:         'incendio',
                    semaforo:         'semaforo',
                    arbol_caido:      'arbol_caido',
                    deslizamiento:    'deslizamiento',
                    crecida_quebrada: 'crecida_quebrada',
                    animal_peligroso: 'animal_peligroso',
                    seguridad:        'seguridad',
                    via_intransitable:'via_intransitable',
                    socavon:          'socavon',
                    grafiti:          'grafiti',
                    mensaje_odio:     'mensaje_odio',
                    otro:             'otro'
                };
                const tipoKey = tipoMap[r.tipo_evento] || r.tipo_evento || 'otro';
                const prefix  = tipoPrefix[tipoKey] || 'BOT';
                tipoCounter[prefix] = (tipoCounter[prefix] || 0) + 1;
                const nombre  = `${prefix}-${String(tipoCounter[prefix]).padStart(3,'0')}`;
                return {
                    id:                 `bot-${r.id || i}`,
                    nombre,
                    tipo_evento:        tipoKey,
                    ubicacion_texto:    nombre + (r.descripcion ? ` · ${r.descripcion}` : ''),
                    descripcion:        r.descripcion || null,
                    lat:                r.lat,
                    lng:                r.lng,
                    urgencia:           r.urgencia || 'media',
                    estado:             r.estado || 'pendiente',
                    notas:              r.notas || [],
                    reportes_agrupados: r.messages || 1,
                    fecha_reporte:      new Date(r.timestamp * 1000).toISOString(),
                    origen:             'whatsapp',
                    telefono:           r.numero,
                    name:               'Vecino',
                    fromMe:             false,
                    maps_url:           r.maps_url,
                    media_urls:         r.media_urls || [],
                    ultima_foto_url:    r.ultima_foto_url || null
                };
            });

        // Fuente secundaria: incidentes del backend Flask (solo los válidos, no los ghost)
        let backendIncidentes = [];
        try {
            const includeArchived = filters.estado === 'archivado';
            const backRes = await fetch(_SAR_BASE + `/api/incidentes?includeArchived=${includeArchived}`);
            if (backRes.ok) {
                const raw = await backRes.json();
                // Filtrar registros malformados (sin descripción real o sin coords válidas)
                backendIncidentes = raw.filter(i =>
                    i.lat && i.lng &&
                    Math.abs(i.lat) > 0.001 && Math.abs(i.lng) > 0.001 &&
                    i.ubicacion_texto && i.ubicacion_texto !== 'Reporte WhatsApp'
                );
            }
        } catch(_) {}

        // Combinar: bot primero (fuente de verdad), luego backend (solo únicos por coords)
        const botKeys = new Set(botReports.map(r => `${r.lat.toFixed(4)},${r.lng.toFixed(4)}`));
        const uniqueBackend = backendIncidentes.filter(i => !botKeys.has(`${(i.lat||0).toFixed(4)},${(i.lng||0).toFixed(4)}`));
        // ✅ Ordenar cronológicamente: más reciente primero
        allIncidentes = [...botReports, ...uniqueBackend]
            .sort((a, b) => new Date(b.fecha_reporte) - new Date(a.fecha_reporte));

        // Actualizar contador de la columna de incidentes
        const incCount = document.getElementById('incident-count');
        if (incCount) incCount.textContent = allIncidentes.length;

        updateStats(allIncidentes);
        applyFilters();
        // Poblar el feed del bot (columna izquierda) en paralelo
        fetchMessages();
    } catch (err) {
        console.error('fetchIncidentes error:', err);
    }
}

async function fetchMessages() {
    try {
        const res = await fetch(_SAR_BASE + '/api/mensajes');
        const msgs = await res.json();
        renderMessages(msgs);
    } catch (err) {
        console.error("Msg API error:", err);
    }
}

async function fetchBotStats() {
    try {
        const [stateRes, reportsRes] = await Promise.all([
            fetchBot(_BOT_BASE + '/api/bot-state'),
            fetchBot(_BOT_BASE + '/api/reportes')
        ]);
        const state   = stateRes.ok   ? await stateRes.json()   : {};
        const reportsData = reportsRes.ok ? await reportsRes.json() : [];
        const reports = Array.isArray(reportsData) ? { total: reportsData.length, reports: reportsData } : reportsData;

        let history = [];
        try { history = JSON.parse(state.chat_history || '[]'); } catch(e) {}

        const elTotal    = document.getElementById('wa-stat-total');
        const elReportes = document.getElementById('wa-stat-reportes');
        const elFotos    = document.getElementById('wa-stat-fotos');
        const elVecinos  = document.getElementById('wa-stat-vecinos');
        const elLastMsg  = document.getElementById('wa-last-msg');
        const elGroup    = document.getElementById('wa-group-name');

        if (elGroup && state.target_group) elGroup.innerText = state.target_group;
        if (elTotal)    elTotal.innerText    = history.length;
        if (elReportes) elReportes.innerText = reports.total;  // Cuenta correcta del bot
        if (elFotos && reports.reports) elFotos.innerText = reports.reports.filter(r => r.hasMedia).length;
        if (elVecinos)  elVecinos.innerText  = new Set(history.map(m => m.author).filter(Boolean)).size;

        if (elLastMsg && history.length > 0) {
            const last = history[history.length - 1];
            const diff = Math.floor((Date.now() - last.timestamp * 1000) / 1000);
            if (diff < 60)        elLastMsg.innerText = `hace ${diff}s`;
            else if (diff < 3600) elLastMsg.innerText = `hace ${Math.floor(diff/60)}min`;
            else if (diff < 86400)elLastMsg.innerText = `hace ${Math.floor(diff/3600)}h`;
            else                  elLastMsg.innerText = new Date(last.timestamp*1000).toLocaleDateString('es-EC',{day:'2-digit',month:'short'});
        } else if (elLastMsg) {
            elLastMsg.innerText = 'Sin mensajes aún';
        }
    } catch (err) { }
}

async function fetchBotState() {
    try {
        const res = await fetchBot(_BOT_BASE + '/api/bot-state');
        if (!res.ok) return;
        const state = await res.json();

        const qrContainer     = document.getElementById('wa-qr-container');
        const activeContainer = document.getElementById('wa-active-container');
        const badge           = document.getElementById('wa-status-badge');
        const dot             = document.getElementById('wa-status-dot');

        if (state.status === 'qr' && state.qr_code) {
            qrContainer?.classList.remove('hidden');
            activeContainer?.classList.add('hidden');
            if (badge) { badge.innerText = 'esperando qr'; badge.style.backgroundColor = 'rgba(212,136,6,0.2)'; }
            if (dot)   dot.style.backgroundColor = '#d48806';

            const canvas = document.getElementById('wa-qr-canvas');
            if (window.QRCode && canvas) {
                window.QRCode.toCanvas(canvas, state.qr_code, { width: 200, margin: 2 });
            }
            if (!window._qrFastPoll) {
                window._qrFastPoll = setInterval(() => {
                    if (document.visibilityState !== 'hidden') fetchBotState();
                }, 5000);
            }
        } else if (state.status === 'connected') {
            if (window._qrFastPoll) { clearInterval(window._qrFastPoll); window._qrFastPoll = null; }
            qrContainer?.classList.add('hidden');
            activeContainer?.classList.remove('hidden');
            if (badge) { badge.innerText = 'activo'; badge.style.backgroundColor = 'rgba(37,211,102,0.25)'; }
            if (dot)   dot.style.backgroundColor = '#25D366';

            // Actualizar nombre del grupo
            const groupEl = document.getElementById('wa-group-name');
            if (groupEl && state.target_group) groupEl.innerText = state.target_group;
        } else {
            // disconnected
            qrContainer?.classList.add('hidden');
            activeContainer?.classList.add('hidden');
            if (badge) { badge.innerText = 'conectando...'; badge.style.backgroundColor = 'rgba(0,0,0,0.1)'; }
            if (dot)   dot.style.backgroundColor = '#e5e0d8';
        }

        if (state.logs) {
            try {
                const botLogs = JSON.parse(state.logs);
                const consoleHistory = document.getElementById('console-history');
                const activityLog = document.getElementById('console-activity-log');
                if ((consoleHistory || activityLog) && botLogs.length > 0) {
                    const lastLog = botLogs[botLogs.length - 1];
                    if (consoleHistory && consoleHistory.dataset.lastLog !== lastLog) {
                        consoleHistory.innerHTML = '';
                        [...botLogs].reverse().forEach(log => {
                            const entry = document.createElement('div');
                            entry.className = 'border-l border-white/5 pl-2 py-0.5 hover:bg-white/5 transition-colors';
                            entry.innerHTML = `<span class="text-white/80 font-mono text-[11px]">${log}</span>`;
                            consoleHistory.appendChild(entry);
                        });
                        consoleHistory.dataset.lastLog = lastLog;
                    }
                    if (activityLog && activityLog.dataset.lastLog !== lastLog) {
                        activityLog.innerHTML = '';
                        botLogs.forEach(log => {
                            const entry = document.createElement('div');
                            entry.className = 'text-[10px] py-0.5';
                            entry.innerHTML = `<span class="opacity-50">${new Date().toLocaleTimeString()}</span> <span class="text-white/80">${log}</span>`;
                            activityLog.appendChild(entry);
                        });
                        activityLog.scrollTop = activityLog.scrollHeight;
                        activityLog.dataset.lastLog = lastLog;
                    }
                }
            } catch (e) { console.error("Error parsing bot logs:", e); }
        }

        // --- NUEVO: Renderizar Chat del Grupo ---
        if (state.chat_history && state.status === 'connected') {
            try {
                const history = JSON.parse(state.chat_history);
                const chatLog = document.getElementById('console-chat-log');
                const chatGroupName = document.getElementById('chat-group-name');
                if (chatGroupName) chatGroupName.innerText = state.target_group;
                
                if (chatLog && history.length > 0) {
                    const last = history[history.length - 1];
                    const lastHash = (last.timestamp || 0) + (last.body || '').substring(0, 10);
                    if (chatLog.dataset.lastHash !== lastHash) {
                        chatLog.innerHTML = '';
                        history.forEach(m => {
                            if (!m.body && !m.tipo) return; // saltar vacios
                            const div = document.createElement('div');
                            const isMe = m.fromMe;
                            div.className = `max-w-[85%] p-2 rounded-xl text-[10px] ${isMe ? 'bg-[#dcf8c6] self-end ml-auto' : 'bg-white self-start shadow-sm'}`;
                            const bodyText = m.body || (m.tipo === 'location' ? '📍 Ubicación compartida' : '📎 Archivo');
                            div.innerHTML = `
                                <div class="font-black text-[8px] text-[#128C7E] mb-0.5">${isMe ? 'Tú' : (m.author || m.autor || 'Vecino')}</div>
                                <div class="text-[#2c2b29] break-words">${bodyText}</div>
                                <div class="text-[7px] text-right opacity-40 mt-0.5">${m.timestamp ? new Date(m.timestamp * 1000).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'}) : ''}</div>
                            `;
                            chatLog.appendChild(div);
                        });
                        chatLog.scrollTop = chatLog.scrollHeight;
                        chatLog.dataset.lastHash = lastHash;
                    }
                } else if (chatLog && history.length === 0) {
                    chatLog.innerHTML = '<div class="text-[10px] text-center text-[#a39e93] mt-8">Sin mensajes aún en el grupo.<br>Envía un mensaje para verlo aquí.</div>';
                }
            } catch (e) { console.error("Error parsing chat history:", e); }
        }

    } catch (e) {
        const dot = document.getElementById('wa-status-dot');
        const badge = document.getElementById('wa-status-badge');
        if (dot) dot.style.backgroundColor = '#cf1322';
        if (badge) { badge.innerText = 'sin conexión'; badge.style.backgroundColor = 'rgba(207,19,34,0.2)'; }
    }
}


function renderMessages(msgs) {
    const listMsg = document.getElementById('mensajes-list');
    if (!listMsg) return;
    listMsg.innerHTML = '';

    if (!msgs || msgs.length === 0) {
        listMsg.innerHTML = '<div class="flex flex-col items-center justify-center h-32 text-[#a39e93] text-center px-3"><span class="text-2xl mb-1">📬</span><p class="text-[10px] font-bold">Sin mensajes del grupo</p></div>';
        return;
    }

    // Ordenar más nuevo primero
    const sorted = [...msgs].sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    // Actualizar contador del feed
    const feedCount = document.getElementById('feed-count');
    if (feedCount) feedCount.textContent = sorted.length;

    sorted.forEach(m => {
        const card = document.createElement('div');

        const texto    = m.body || m.texto || '';
        const autor    = m.author || m.telefono || '?';
        const ts       = m.timestamp ? new Date(m.timestamp * 1000) : null;
        const horaStr  = ts ? ts.toLocaleTimeString('es-EC', { hour: '2-digit', minute: '2-digit' }) : '—';
        const diaStr   = ts ? ts.toLocaleDateString('es-EC', { day: '2-digit', month: 'short' }) : '';
        const hayMedia = m.hasMedia || m.tiene_imagen || !!m.media;
        const tieneUbi = texto.includes('📍') || texto.includes('maps') || texto.includes('goo.gl');

        // Indicador de tipo compacto
        let tipoBadge = '';
        if (tieneUbi && hayMedia)    tipoBadge = '<span class="text-[8px] font-black bg-[#d4edda] text-[#1e7e34] px-1.5 py-0.5 rounded-full">📍📸</span>';
        else if (tieneUbi)           tipoBadge = '<span class="text-[8px] font-black bg-[#d4edda] text-[#1e7e34] px-1.5 py-0.5 rounded-full">📍</span>';
        else if (hayMedia)           tipoBadge = '<span class="text-[8px] font-black bg-[#f0f2ff] text-[#4d5198] px-1.5 py-0.5 rounded-full">📸</span>';

        // Mini-imagen si existe
        const imgHtml = m.media
            ? `<img src="${m.media}" class="w-full h-14 object-cover rounded mt-1.5 border border-[#e5e0d8]" onerror="this.style.display='none'">`
            : '';

        const leftBorder = tieneUbi ? 'border-l-[3px] border-l-[#128C7E]' : (hayMedia ? 'border-l-[3px] border-l-[#4d5198]' : 'border-l-[3px] border-l-[#e5e0d8]');

        card.className = `bg-white rounded-xl p-2.5 shadow-sm ${leftBorder} hover:shadow-md transition-shadow cursor-pointer`;
        card.title = 'Arrastra hacia un incidente para agruparlo, o haz clic para ver en Maps';
        card.draggable = true;
        
        card.ondragstart = (e) => {
            const dataToTransfer = { autor, texto, ts: m.timestamp, media: m.media };
            e.dataTransfer.setData('application/json', JSON.stringify(dataToTransfer));
            e.dataTransfer.effectAllowed = 'copy';
            card.classList.add('opacity-50');
        };
        card.ondragend = (e) => {
            card.classList.remove('opacity-50');
        };

        card.innerHTML = `<button onclick="window.deleteMessage('${m.id}', event)" class="absolute top-2 right-2 text-[#a39e93] hover:text-[#cf1322] w-5 h-5 flex items-center justify-center rounded-full hover:bg-[#ffecec] transition-colors" title="Borrar Mensaje">✕</button>
            <div class="flex items-start justify-between gap-1 mb-1">
                <span class="text-[9px] font-black text-[#5A5A40] truncate">+${autor}</span>
                <div class="flex items-center gap-1 shrink-0">
                    ${tipoBadge}
                    <span class="text-[8px] text-[#a39e93] whitespace-nowrap">${horaStr}</span>
                </div>
            </div>
            <p class="text-[10px] text-[#43413e] line-clamp-3 leading-snug break-words">${texto || '<sin texto>'}</p>
            ${imgHtml}
            <div class="text-[8px] text-[#a39e93] mt-1">${diaStr}</div>
        `;
        // Click abre la ubicación en Google Maps si la hay
        if (tieneUbi) {
            const urlMatch = texto.match(/https?:\/\/\S+/);
            if (urlMatch) card.onclick = () => window.open(urlMatch[0], '_blank');
        }
        listMsg.appendChild(card);
    });
}


function renderList(incidentes) {
    const listDiv = document.getElementById('incident-list');
    listDiv.innerHTML = '';
    
    incidentes.forEach(inc => {
        const card = document.createElement('div');
        card.className = 'bg-white p-4 rounded-2xl border border-[#e5e0d8] shadow-sm relative hover:border-[#5A5A40] transition-all group';
        
        let possibleDup = inc.posible_duplicado_de ? `<div class="px-2 py-1 mb-2 bg-[#ffecec] text-[#cf1322] text-[10px] font-bold rounded uppercase inline-block">⚠️ Posible duplicado de #${inc.posible_duplicado_de}</div>` : '';
        
        let colorCls = '';
        if (inc.urgencia === 'critica') colorCls = 'bg-[#ffecec] text-[#cf1322]';
        else if (inc.urgencia === 'alta') colorCls = 'bg-[#fff4e5] text-[#d48806]';
        else if (inc.urgencia === 'media') colorCls = 'bg-[#f0f2ff] text-[#4d5198]';
        else colorCls = 'bg-[#f0f9f0] text-[#28a745] border border-[#d4edda]';

        let estCls = '';
        if (inc.caducado || inc.estado === 'caducado') estCls = 'bg-[#ffecec] text-[#cf1322] border border-[#cf1322]/20';
        else if (inc.estado && inc.estado.startsWith('arreglado')) estCls = 'bg-[#f0f9f0] text-[#28a745]';
        else if (inc.estado === 'gestionado') estCls = 'bg-[#f0f2ff] text-[#4d5198]';
        else if (inc.estado === 'verificado') estCls = 'bg-[#fff4e5] text-[#d48806]';
        else if (inc.estado === 'stalled') estCls = 'bg-[#ffecec] text-[#cf1322] border border-[#cf1322]/20';
        else estCls = 'bg-[#f5f2ed] text-[#a39e93]';

        const totalReportes = inc.reportes_agrupados || 1;
        const agrupadoBadge = totalReportes > 1 ? `<div class="absolute -top-2 -right-2 w-6 h-6 bg-[#2c2b29] text-white text-[10px] font-black rounded-full flex items-center justify-center shadow-lg z-10" title="${totalReportes} reportes agrupados">${totalReportes}</div>` : '';

        const estadoTxt = (inc.caducado || inc.estado === 'caducado') ? '⏱️ CADUCADO (30D+)' : (inc.estado || 'pendiente').replace(/_/g, ' ').toUpperCase();

        card.innerHTML = `
            ${agrupadoBadge}
            ${possibleDup}
            <div class="flex justify-between items-start mb-2">
                <span class="px-2 py-0.5 rounded text-[8px] font-black uppercase tracking-widest ${colorCls}">${inc.urgencia}</span>
                <span class="text-[8px] font-black text-[#a39e93] uppercase tracking-tighter">${new Date(inc.fecha_reporte).toLocaleString('es-EC', {day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit'})}</span>
            </div>
            <h3 class="font-black text-xs text-[#2c2b29] mb-1 uppercase tracking-tight truncate">${inc.nombre || inc.tipo_evento}</h3>
            <p class="text-[10px] text-[#6b6761] line-clamp-2 mb-3 h-8 leading-snug">${inc.ubicacion_texto || 'Sin ubicación'}</p>
            <div class="flex items-center justify-between">
                <div class="px-2 py-1 rounded text-[8px] font-black uppercase tracking-widest ${estCls}">${estadoTxt}</div>
                <div class="flex gap-1">
                    <button onclick="window.shareIncident('${inc.id}', event)" class="p-1.5 bg-[#f5f2ed] rounded-lg text-[#5A5A40] hover:bg-[#25D366] hover:text-white transition-all shadow-sm" title="Compartir Reporte">
                        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"/></svg>
                    </button>
                    <button onclick="window.viewDetail('${inc.id}', event)" class="px-3 py-1.5 bg-[#2c2b29] text-white rounded-lg text-[9px] font-black uppercase tracking-widest hover:bg-black transition-all shadow-md">Detalle</button><button onclick="window.deleteIncident('${inc.id}', event)" class="ml-1 px-2 py-1.5 bg-[#ffecec] text-[#cf1322] rounded-lg hover:bg-[#cf1322] hover:text-white transition-colors" title="Borrar Reporte">✕</button>
                </div>
            </div>
        `;
        card.style.cursor = 'pointer';
        card.onclick = (e) => {
            if (e.target.closest('button')) return;
            showIncidentDetailById(inc.id);
        };

        // DRAG AND DROP: Zona para soltar mensajes
        card.ondragover = (e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            card.classList.add('border-[#28a745]', 'bg-[#f0f9f0]', 'scale-[1.02]');
        };
        card.ondragleave = (e) => {
            card.classList.remove('border-[#28a745]', 'bg-[#f0f9f0]', 'scale-[1.02]');
        };
        card.ondrop = async (e) => {
            e.preventDefault();
            card.classList.remove('border-[#28a745]', 'bg-[#f0f9f0]', 'scale-[1.02]');
            try {
                const dataStr = e.dataTransfer.getData('application/json');
                if (!dataStr) return;
                const data = JSON.parse(dataStr);
                
                if(!confirm(`¿Vincular el mensaje de ${data.autor} al incidente ${inc.nombre}?`)) return;
                
                // Animación de loading
                card.style.opacity = '0.5';
                
                const payload = {
                    nota: `[MERGE VISUAL] Mensaje de ${data.autor}: ${data.texto.substring(0, 150)}`
                };
                
                // Si el ID es del bot ('bot-...') tenemos que convertirlo si es necesario, 
                // pero la API de agrupar en el backend espera el ID de backend.
                // Como "allIncidentes" incluye los reportes del bot y del backend,
                // si es un id del bot, en realidad deberíamos estar agrupando a un incidente real,
                // o usar la API correspondiente. Afortunadamente el bot-handler intercepta esto.
                let targetId = inc.id;
                if(String(targetId).startsWith('bot-')) targetId = targetId.replace('bot-', '');

                const res = await fetch(_SAR_BASE + `/api/incidentes/${targetId}/agrupar`, {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify(payload)
                });
                
                if(res.ok) {
                    addLog(`Mensaje unido exitosamente a ${inc.nombre}`);
                    fetchIncidentes(); // Refrescar listas
                } else {
                    alert('Error al agrupar el mensaje. Revisa la consola.');
                }
            } catch(err) {
                console.error("Drop error:", err);
            } finally {
                card.style.opacity = '1';
            }
        };

        listDiv.appendChild(card);
    });

    // Pestaña de archivados al final de la lista
    const archivedCount = allIncidentes.filter(i => i.estado === 'archivado' || i.archivado === 1).length;
    if (archivedCount > 0 && filters.estado !== 'archivado') {
        const archBtn = document.createElement('button');
        archBtn.className = 'w-full mt-3 py-2.5 px-4 rounded-xl border border-dashed border-[#d1d5db] text-[#9ca3af] text-[10px] font-bold uppercase tracking-wider hover:border-[#6b7280] hover:text-[#6b7280] transition-all flex items-center justify-center gap-2';
        archBtn.innerHTML = `📦 Ver ${archivedCount} archivado${archivedCount !== 1 ? 's' : ''}`;
        archBtn.onclick = () => {
            // Activar filtro de archivados
            document.querySelector('.filter-btn[data-f-val="archivado"]')?.click();
        };
        listDiv.appendChild(archBtn);
    }
    if (filters.estado === 'archivado') {
        const backBtn = document.createElement('button');
        backBtn.className = 'w-full mt-3 py-2.5 px-4 rounded-xl border border-[#d1d5db] text-[#6b7280] text-[10px] font-bold uppercase tracking-wider hover:bg-[#f9fafb] transition-all flex items-center justify-center gap-2';
        backBtn.innerHTML = '← Volver a reportes activos';
        backBtn.onclick = () => document.querySelector('.filter-btn[data-f-val="all"]')?.click();
        listDiv.appendChild(backBtn);
    }
}

function renderMarkers(incidentes) {
    for (let id in markers) {
        map.removeLayer(markers[id]);
    }
    markers = {};

    incidentes.forEach(inc => {
        if (inc.lat && inc.lng && inc.lat !== 0 && inc.lng !== 0) {
            
                        // -- MAPA DE ICONOS POR TIPO DE INCIDENTE --
            const TIPO_ICON = {
                bache:             '\u{1F573}', // Hole
                fuga_agua:         '\u{1F4A7}', // Droplet
                poste_cables:      '\u{26A1}',  // High Voltage
                alcantarilla:      '\u{1F6BD}', // Toilet/Drain
                basura:            '\u{1F5D1}', // Wastebasket
                escombros:         '\u{1F9F1}', // Brick
                deslizamiento:     '\u{26F0}',  // Mountain
                crecida_quebrada:  '\u{1F30A}', // Water Wave
                animal_peligroso:  '\u{1F43A}', // Wolf/Dangerous Animal
                semaforo:          '\u{1F6A6}', // Traffic Light
                arbol_caido:       '\u{1F333}', // Deciduous Tree
                incendio:          '\u{1F525}', // Fire
                seguridad:         '\u{1F6A8}', // Police Car Light
                robo:              '\u{1F977}', // Ninja/Thief
                asalto:            '\u{1F52A}', // Hocho/Knife
                sospechoso:        '\u{1F575}', // Detective
                libador:           '\u{1F37A}', // Beer Mug
                vif:               '\u{1F494}', // Broken Heart
                via_intransitable: '\u{1F6A7}', // Construction
                socavon:           '\u{26A0}',  // Warning
                grafiti:           '\u{1F3A8}', // Palette
                mensaje_odio:      '\u{26D4}',  // No Entry
                otro:              '\u{1F4CD}'  // Round Pushpin
            };
            const TIPO_COLOR = {
                bache:             '#8B4513',
                fuga_agua:         '#1E90FF',
                poste_cables:      '#FFD700',
                alcantarilla:      '#708090',
                basura:            '#556B2F',
                escombros:         '#A0522D',
                deslizamiento:     '#8B6914',
                crecida_quebrada:  '#00688B',
                animal_peligroso:  '#8B0000',
                semaforo:          '#228B22',
                arbol_caido:       '#2E8B57',
                incendio:          '#FF4500',
                seguridad:         '#1a237e',
                robo:              '#1a237e',
                asalto:            '#b71c1c',
                sospechoso:        '#4a148c',
                libador:           '#ff6f00',
                vif:               '#d50000',
                via_intransitable: '#FF8C00',
                socavon:           '#8B0000',
                grafiti:           '#800080',
                mensaje_odio:      '#CC0000',
                otro:              '#4d5198'
            };
            let iconText = TIPO_ICON[inc.tipo_evento] || '\u{1F4CD}';
            let color    = TIPO_COLOR[inc.tipo_evento] || '#4d5198';

            if (inc.urgencia === 'critica') color = '#cf1322';

            // Map marker color reflects the status
            if (inc.estado && inc.estado.startsWith('arreglado')) {
                color = '#28a745';
            } else if (inc.estado === 'gestionado') {
                color = '#4d5198';
            } else if (inc.estado === 'verificado') {
                color = '#d48806';
            } else if (inc.estado === 'stalled') {
                color = '#cf1322';
            } else {
                color = '#737373'; // Reportado/Pendiente (gris oscuro para legibilidad)
            }

            const customIcon = L.divIcon({
                className: 'custom-div-icon',
                html: `<div class="marker-container group ${inc.urgencia === 'critica' ? 'pulse-critico' : ''}" style="background-color: ${color}; transform: scale(${inc.urgencia === 'critica' ? '1.3' : '1'});">
                          <span class="marker-icon">${iconText}</span>
                          <div class="pulse-ring" style="border-color: ${color}"></div>
                       </div>`,
                iconSize: [30, 30],
                iconAnchor: [15, 15]
            });

            const marker = L.marker([inc.lat, inc.lng], {icon: customIcon}).addTo(map);
            
            marker.on('click', () => {
                showIncidentDetail(inc);
            });

            markers[inc.id] = marker;
        }
    });
}

function showIncidentDetail(inc, isRefresh = false) {
    currentDetailIncId = inc.id;
    const panel = document.getElementById('incident-detail-panel');
    // Si ya está abierto el mismo y se hace click de nuevo, no actualizar el DOM para evitar parpadeos
    if (!isRefresh && panel.dataset.currentId == inc.id && !panel.classList.contains('hidden')) {
        return;
    }
    panel.dataset.currentId = inc.id;

    // Hacer pan al mapa si el incidente tiene coordenadas (solo si no es un refresh)
    if (!isRefresh && inc.lat && inc.lng && map) {
        map.flyTo([inc.lat, inc.lng], 17, { animate: true, duration: 0.8 });
    }
    const title = document.getElementById('detail-title');
    const idTag = document.getElementById('detail-id-tag');
    const category = document.getElementById('detail-category');
    const date = document.getElementById('detail-date');
    const locationText = document.getElementById('detail-location-text');
    const description = document.getElementById('detail-description');
    const urgency = document.getElementById('detail-urgency');
    const count = document.getElementById('detail-count');
    const imgContainer = document.getElementById('detail-image-container');
    
    title.innerText = inc.nombre || inc.tipo_evento.replace(/_/g, ' ').toUpperCase();
    idTag.innerText = `#${inc.id}`;
    category.innerText = inc.subtipo || inc.tipo_evento.replace(/_/g, ' ');
    date.innerText = `Reportado el ${inc.fecha_reporte ? inc.fecha_reporte.substring(0, 16) : 'N/A'}`;
    locationText.innerText = inc.ubicacion_texto || 'Ubicación sin descripción';
    // Descripción: texto libre > fallback compuesto para reportes del bot sin texto
    const descFallback = inc.telefono
        ? `📱 Reporte WhatsApp · Vecino ${inc.telefono} · ${inc.reportes_agrupados || 1} mensaje(s)`
        : '📋 Sin descripción adicional.';
    description.innerText = inc.descripcion || descFallback;

    urgency.innerText = inc.urgencia;
    count.innerText = inc.reportes_agrupados;

    // Competencia UI
    const compData = getCompetencia(inc.lat, inc.lng, inc.ubicacion_texto);
    const badgeEl = document.getElementById('detail-competencia-badge');
    const notesEl = document.getElementById('detail-competencia-notes');
    
    if (badgeEl && notesEl) {
        if (compData) {
            let bgCls = 'bg-[#a39e93]', txtCls = 'text-white';
            if (compData.competencia === 'GAD') bgCls = 'bg-[#22c55e]';
            else if (compData.competencia === 'Municipio') bgCls = 'bg-[#eab308]';
            else if (compData.competencia === 'Prefectura') bgCls = 'bg-[#f97316]';
            else if (compData.competencia === 'Privada') bgCls = 'bg-[#cbd5e1]', txtCls = 'text-[#43413e]';
            
            const autoHtml = compData.isAuto ? '<span class="ml-1 font-normal opacity-80">(IA)</span>' : '<span class="ml-1 text-green-200">✓</span>';
            badgeEl.innerHTML = `<span class="px-2 py-0.5 ${bgCls} ${txtCls} text-[9px] font-bold rounded uppercase shadow-sm">${compData.competencia} ${autoHtml}</span>`;
            notesEl.innerHTML = `<strong class="text-[#5A5A40]">Vía:</strong> ${compData.name || 'Desconocida'}<br/><strong class="text-[#5A5A40]">Base Legal:</strong> ${compData.observaciones}`;
        } else {
            badgeEl.innerHTML = `<span class="px-2 py-0.5 bg-[#f5f2ed] text-[#a39e93] text-[9px] font-bold rounded uppercase">Desconocida</span>`;
            notesEl.innerText = 'No se encontraron vías cercanas en la Cartografía GIS (Fuera de cobertura o sin datos).';
        }
    }

    // Actualizar Progress Bar
    const pPercent = document.getElementById('progress-percent');
    const s1 = document.getElementById('prog-step-1');
    const s2 = document.getElementById('prog-step-2');
    const s3 = document.getElementById('prog-step-3');
    const s4 = document.getElementById('prog-step-4');
    
    // Reset colors
    [s1, s2, s3, s4].forEach(s => s.className = 'h-full w-1/4 border-r border-white/20 transition-all duration-500 bg-[#e5e0d8]');
    s4.classList.remove('border-r');

    let percent = "25%";
    if (inc.estado === 'verificado') {
        percent = "50%";
        s1.classList.replace('bg-[#e5e0d8]', 'bg-[#5A5A40]');
        s2.classList.replace('bg-[#e5e0d8]', 'bg-[#d48806]');
    } else if (inc.estado === 'gestionado') {
        percent = "75%";
        s1.classList.replace('bg-[#e5e0d8]', 'bg-[#5A5A40]');
        s2.classList.replace('bg-[#e5e0d8]', 'bg-[#d48806]');
        s3.classList.replace('bg-[#e5e0d8]', 'bg-[#4d5198]');
    } else if (inc.estado === 'stalled') {
        percent = "GESTIÓN TRABADA";
        s1.classList.replace('bg-[#e5e0d8]', 'bg-[#5A5A40]');
        s2.classList.replace('bg-[#e5e0d8]', 'bg-[#d48806]');
        s3.classList.replace('bg-[#e5e0d8]', 'bg-[#cf1322]'); // Rojo en el paso 3
    } else if (inc.estado && inc.estado.startsWith('arreglado')) {
        percent = "100%";
        s1.classList.replace('bg-[#e5e0d8]', 'bg-[#5A5A40]');
        s2.classList.replace('bg-[#e5e0d8]', 'bg-[#d48806]');
        s3.classList.replace('bg-[#e5e0d8]', 'bg-[#4d5198]');
        s4.classList.replace('bg-[#e5e0d8]', 'bg-[#28a745]');
    } else {
        // Inbox/Reportado
        s1.classList.replace('bg-[#e5e0d8]', 'bg-[#5A5A40]');
    }
    pPercent.innerText = percent;

    // Colores de urgencia
    urgency.className = 'text-[10px] font-bold uppercase px-2 py-1 rounded';
    if (inc.urgencia === 'critica') urgency.classList.add('bg-[#ffecec]', 'text-[#cf1322]');
    else if (inc.urgencia === 'alta') urgency.classList.add('bg-[#fff4e5]', 'text-[#d48806]');
    else urgency.classList.add('bg-[#f0f9f0]', 'text-[#28a745]');

    // Mostrar imagen si existe (base64 Flask o URL bot)
    if (inc.ultima_foto) {
        document.getElementById('detail-image').src = `data:image/jpeg;base64,${inc.ultima_foto}`;
        imgContainer.classList.remove('hidden');
    } else if (inc.ultima_foto_url) {
        let u = inc.ultima_foto_url; if(u && u.includes('localhost:8080')) u = u.replace('http://localhost:8080', window.BOT_API); document.getElementById('detail-image').src = u;
        imgContainer.classList.remove('hidden');
    } else {
        imgContainer.classList.add('hidden');
    }
    // Galería de fotos del reporte (múltiples imágenes del bot)
    const gallery = document.getElementById('detail-media-gallery');
    if (gallery) {
        gallery.innerHTML = '';
        const urls = (inc.media_urls || []).map(u => u.includes('localhost:8080') ? u.replace('http://localhost:8080', window.BOT_API) : u);
        if (urls.length > 0) {
            urls.forEach(url => {
                const img = document.createElement('img');
                img.src = url;
                img.className = 'w-20 h-20 object-cover rounded-xl border border-[#e5e0d8] cursor-pointer hover:scale-105 transition-transform shadow-sm';
                img.title = 'Clic para ampliar';
                img.onclick = () => { document.getElementById('detail-image').src = url; imgContainer.classList.remove('hidden'); };
                gallery.appendChild(img);
            });
        }
    }

    // WhatsApp Link
    const whatsappContainer = document.getElementById('contact-whatsapp-container');
    const whatsappBtn = document.getElementById('btn-contact-whatsapp');
    if (inc.telefono) {
        whatsappContainer.classList.remove('hidden');
        const cleanPhone = inc.telefono.replace(/\D/g, '');
        const message = encodeURIComponent(`Hola, soy del equipo de San Antonio Responde. Estamos gestionando tu reporte #${inc.id} (${inc.tipo_evento.toUpperCase()}). ¿Podrías darnos más detalles?`);
        whatsappBtn.href = `https://wa.me/${cleanPhone.startsWith('593') ? cleanPhone : '593'+(cleanPhone.startsWith('0') ? cleanPhone.substring(1) : cleanPhone)}?text=${message}`;
    } else {
        whatsappContainer.classList.add('hidden');
    }

    // Ocultar formulario de auditoría al abrir un incidente nuevo
    document.getElementById('audit-form-panel').classList.add('hidden');

    if (panel.classList.contains('hidden')) {
        panel.classList.remove('hidden');
        setTimeout(() => {
            panel.classList.remove('translate-x-2', 'opacity-0');
        }, 10);
    }
    // Volver al tope del panel siempre que no sea un refresco
    if (!isRefresh) panel.scrollTo({ top: 0, behavior: 'smooth' });
}

async function updateEstado(id, estado) {
    try {
        const isBotReport = String(id).startsWith('bot-');
        let res;
        
        if (isBotReport) {
            const botId = String(id).replace('bot-', '');
            res = await fetchBot(_BOT_BASE + `/api/reports/${botId}/estado`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ estado })
            });
        } else {
            res = await fetch(_SAR_BASE + `/api/incidentes/${id}/estado`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ estado })
            });
        }
        
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            throw new Error(data.error || 'Error al actualizar');
        }

        addLog(`EXITO: #${id} actualizado a ${estado.toUpperCase()}`);
        await fetchIncidentes();
        
        // Mantener el panel abierto con los nuevos datos sin saltos bruscos
        const updatedInc = allIncidentes.find(i => i.id == id);
        if(updatedInc) showIncidentDetail(updatedInc, true);
    } catch (err) {
        console.error("Error updating status:", err);
        addLog(`ERROR: No se pudo cambiar el estado de #${id}`);
        alert("Error: " + err.message);
    }
}

async function agrupar(id) {
    await fetch(_SAR_BASE + `/api/incidentes/${id}/agrupar`, { method: 'POST' });
    addLog(`Detección de duplicado para #${id} confirmada`);
    fetchIncidentes();
}

function showIncidentDetailById(id) {
    const inc = allIncidentes.find(i => i.id == id);
    if(inc) showIncidentDetail(inc);
}

async function separar(id) {
    await fetch(_SAR_BASE + `/api/incidentes/${id}/separar`, { method: 'POST' });
    fetchIncidentes();
}

window.archiveIncident = async function() {
    if (!currentDetailIncId) return;
    const inc = allIncidentes.find(i => i.id == currentDetailIncId);
    if (!inc) return;

    const isBotReport = String(inc.id).startsWith('bot-');
    const isArchived  = inc.estado === 'archivado' || inc.archivado === 1;
    const actionText  = isArchived ? 'DESARCHIVAR' : 'ARCHIVAR';

    if (!confirm(`¿Estás seguro de que deseas ${actionText} este reporte?`)) return;

    try {
        if (isBotReport) {
            // Reporte del bot: cambiar estado vía bot API
            const botId = String(inc.id).replace('bot-', '');
            // Buscar el índice en el bot por coincidencia de id
            const repRes = await fetchBot(_BOT_BASE + '/api/reportes');
            const repData = repRes.ok ? await repRes.json() : [];
            const repList = Array.isArray(repData) ? repData : (repData.reports || []);
            const repIdx  = repList.findIndex(r => String(r.id) === String(botId));
            if (repIdx >= 0) {
                const nuevoEstado = isArchived ? 'reportado' : 'archivado';
                await fetchBot(_BOT_BASE + `/api/reports/${repIdx + 1}/estado`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ estado: nuevoEstado })
                });
            }
        } else {
            // Reporte Flask
            const newStatus = isArchived ? 0 : 1;
            await fetch(_SAR_BASE + `/api/incidentes/${currentDetailIncId}/archive`, {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ archivado: newStatus })
            });
        }
        addLog(`${actionText} OK: #${currentDetailIncId}`);
        const panel = document.getElementById('incident-detail-panel');
        panel.classList.add('translate-x-2', 'opacity-0');
        setTimeout(() => panel.classList.add('hidden'), 300);
        fetchIncidentes();
    } catch (err) {
        console.error('Error archivando:', err);
        alert('Error al archivar');
    }
}

// ── Sección "Revisar" — mensajes inclasificables ──────────────────────────────

const TIPOS_EVENTO = [
    { value: 'bache',            label: '🛣️ Bache / Hueco en vía' },
    { value: 'fuga_agua',        label: '💧 Fuga de agua' },
    { value: 'poste_cables',     label: '💡 Alumbrado / Cables' },
    { value: 'alcantarilla',     label: '💦 Alcantarilla / Desagüe' },
    { value: 'via_intransitable',label: '🚧 Vía intransitable / Cerrada' },
    { value: 'socavon',          label: '🕳️ Socavón / Hundimiento' },
    { value: 'incendio',         label: '🔥 Incendio' },
    { value: 'basura',           label: '🗑️ Basura' },
    { value: 'escombros',        label: '🧱 Escombros / Obra' },
    { value: 'deslizamiento',    label: '⛰️ Derrumbe / Deslizamiento' },
    { value: 'crecida_quebrada', label: '🌊 Crecida / Inundación' },
    { value: 'animal_peligroso', label: '🐾 Animal peligroso' },
    { value: 'semaforo',         label: '🚥 Semáforo / Señal vial' },
    { value: 'arbol_caido',      label: '🪵 Árbol / Rama caída' },
    { value: 'seguridad',        label: '🚨 Seguridad / Delincuencia' },
    { value: 'libador',          label: '🍺 Libador en vía pública' },
    { value: 'vif',              label: '💜 Violencia intrafamiliar' },
    { value: 'grafiti',          label: '🎨 Grafiti / Vandalismo' },
    { value: 'mensaje_odio',     label: '🚫 Mensaje de odio / Xenofobia' },
    { value: 'otro',             label: '❓ Otro' },
];

async function fetchPendientes() {
    try {
        const res  = await fetch(_SAR_BASE + '/api/pendientes');
        const data = await res.json();
        renderPendientes(Array.isArray(data) ? data : []);
    } catch (e) { console.error('fetchPendientes:', e); }
}

function renderPendientes(items) {
    const container = document.getElementById('pendientes-list');
    const badge     = document.getElementById('badge-pendientes');
    if (!container) return;

    if (badge) {
        badge.textContent = String(items.length);
        badge.classList.toggle('hidden', items.length === 0);
    }

    if (items.length === 0) {
        container.innerHTML = '<div class="flex flex-col items-center justify-center h-40 text-[#a39e93]"><p class="text-xs font-bold mt-2">Sin mensajes pendientes</p></div>';
        return;
    }

    const tipoOpts = TIPOS_EVENTO.map(t => '<option value="' + t.value + '">' + t.label + '</option>').join('');

    container.innerHTML = items.map(function(item) {
        const texto = (item.texto || '').substring(0, 130);
        const fecha = (item.fecha || '').substring(0, 16);
        return '<div id="pend-card-' + item.id + '" class="bg-white rounded-2xl border border-[#f0e8d8] shadow-sm overflow-hidden">' +
            '<div class="px-4 pt-3 pb-2">' +
                '<div class="flex justify-between mb-1">' +
                    '<span class="text-[9px] font-black text-[#cf8b00] uppercase">Pendiente</span>' +
                    '<span class="text-[9px] text-[#a39e93]">' + fecha + '</span>' +
                '</div>' +
                '<p class="text-xs text-[#43413e] leading-snug">' + texto + (item.texto && item.texto.length > 130 ? '...' : '') + '</p>' +
                (item.telefono ? '<p class="text-[9px] text-[#a39e93] mt-1">' + item.telefono + '</p>' : '') +
            '</div>' +
            '<div class="border-t border-[#f5f0e8] px-4 py-3 bg-[#fdfbf7] space-y-2">' +
                '<select id="pend-tipo-' + item.id + '" class="w-full text-xs font-bold bg-white border border-[#e5e0d8] rounded-lg px-3 py-2 outline-none">' + tipoOpts + '</select>' +
                '<div class="flex gap-2">' +
                    '<select id="pend-urg-' + item.id + '" class="text-xs font-bold bg-white border border-[#e5e0d8] rounded-lg px-2 py-2 outline-none">' +
                        '<option value="baja">Baja</option>' +
                        '<option value="media">Media</option>' +
                        '<option value="alta">Alta</option>' +
                        '<option value="critica">Critica</option>' +
                    '</select>' +
                    '<input id="pend-ubi-' + item.id + '" type="text" placeholder="Ubicacion (opcional)" class="flex-1 text-xs bg-white border border-[#e5e0d8] rounded-lg px-2 py-2 outline-none">' +
                '</div>' +
                '<div class="flex gap-2">' +
                    '<button onclick="clasificarPendiente(' + item.id + ')" class="flex-1 py-1.5 bg-[#5A5A40] text-white rounded-lg text-[9px] font-black uppercase tracking-widest hover:bg-[#43413e] transition-colors">Clasificar</button>' +
                    '<button onclick="descartarPendiente(' + item.id + ')" class="px-3 py-1.5 bg-[#f5f0e8] text-[#a39e93] rounded-lg text-[9px] font-black uppercase hover:bg-[#e8e3d8] transition-colors">Descartar</button>' +
                '</div>' +
            '</div>' +
        '</div>';
    }).join('');
}

window.clasificarPendiente = async function(id) {
    var tipo     = document.getElementById('pend-tipo-' + id) ? document.getElementById('pend-tipo-' + id).value : 'otro';
    var urgencia = document.getElementById('pend-urg-'  + id) ? document.getElementById('pend-urg-'  + id).value : 'baja';
    var ubicacion= document.getElementById('pend-ubi-'  + id) ? document.getElementById('pend-ubi-'  + id).value : '';
    try {
        var res  = await fetch(_SAR_BASE + '/api/pendientes/' + id + '/clasificar', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tipo_evento: tipo, urgencia: urgencia, ubicacion_texto: ubicacion })
        });
        var data = await res.json();
        if (data.success) {
            addLog('Mensaje #' + id + ' clasificado como ' + tipo + ' -> Incidente #' + data.incidente_id);
            var card = document.getElementById('pend-card-' + id);
            if (card) card.remove();
            var badge = document.getElementById('badge-pendientes');
            if (badge) { var n = Math.max(0, parseInt(badge.textContent||'0')-1); badge.textContent=String(n); if(n===0)badge.classList.add('hidden'); }
            fetchIncidentes();
        }
    } catch(e) { addLog('Error al clasificar.'); }
};

window.descartarPendiente = async function(id) {
    try {
        await fetch(_SAR_BASE + '/api/pendientes/' + id + '/clasificar', { method: 'DELETE' });
        var card = document.getElementById('pend-card-' + id);
        if (card) card.remove();
        addLog('Mensaje #' + id + ' descartado.');
        var badge = document.getElementById('badge-pendientes');
        if (badge) { var n = Math.max(0, parseInt(badge.textContent||'0')-1); badge.textContent=String(n); if(n===0)badge.classList.add('hidden'); }
    } catch(e) { addLog('Error al descartar.'); }
};

// --- GESTIÓN DE CONSOLA DE SISTEMA ---
const consoleModal = document.getElementById('admin-console-modal');
const activityLog = document.getElementById('console-activity-log');

window.openConsole = function() {
    consoleModal.classList.remove('hidden');
    updateBotStatus();
};

document.getElementById('btn-close-console').onclick = () => consoleModal.classList.add('hidden');

// Polling unificado — la ÚNICA fuente de verdad para la consola modal
async function updateBotStatus() {
    if (consoleModal.classList.contains('hidden')) return;

    try {
        const res = await fetchBot(_BOT_BASE + '/api/bot-state');
        if (!res.ok) throw new Error('no ok');
        const state = await res.json();
        
        // Indicador de conexión del modal
        const dot = document.getElementById('bot-status-dot');
        const text = document.getElementById('bot-status-text');
        if (dot && text) {
            if (state.status === 'connected') {
                dot.className = 'w-2 h-2 rounded-full bg-[#28a745] shadow-[0_0_8px_#28a745]';
                text.innerText = 'CONECTADO';
                const qrMini = document.getElementById('qr-mini-container');
                if (qrMini) qrMini.classList.add('hidden');
            } else if (state.status === 'qr') {
                dot.className = 'w-2 h-2 rounded-full bg-[#d48806] animate-pulse';
                text.innerText = 'ESPERANDO QR';
                if (state.qr_code) {
                    const qrMini = document.getElementById('qr-mini-container');
                    const qrImg  = document.getElementById('qr-mini-img');
                    if (qrMini) qrMini.classList.remove('hidden');
                    if (qrImg)  qrImg.src = `https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(state.qr_code)}`;
                }
            } else {
                dot.className = 'w-2 h-2 rounded-full bg-[#cf1322]';
                text.innerText = 'DESCONECTADO';
            }
        }

        // Reportes Hoy
        let historyAll = [];
        try { historyAll = JSON.parse(state.chat_history || '[]'); } catch(e) {}
        const todayStart = new Date(); todayStart.setHours(0,0,0,0);
        const todayCount = historyAll.filter(m => m.timestamp && m.timestamp * 1000 >= todayStart.getTime()).length;
        const elToday = document.getElementById('stats-today-count');
        if (elToday) elToday.innerText = todayCount;

        // Logs de Actividad — sólo actualiza si hay datos nuevos
        if (state.logs && activityLog) {
            let logs = [];
            try { logs = JSON.parse(state.logs); } catch(e) {}
            if (Array.isArray(logs) && state.logs !== activityLog.dataset.lastLogs) {
                activityLog.innerHTML = '';
                logs.forEach(l => {
                    const div = document.createElement('div');
                    div.className = 'text-[10px] py-0.5 border-l border-green-400/20 pl-2';
                    div.textContent = l;
                    activityLog.appendChild(div);
                });
                activityLog.scrollTop = activityLog.scrollHeight;
                activityLog.dataset.lastLogs = state.logs;
            }
        }

        // Chat del Grupo
        if (state.chat_history) {
            let history = [];
            try { history = JSON.parse(state.chat_history); } catch(e) {}
            const chatLog = document.getElementById('console-chat-log');
            const chatGroupName = document.getElementById('chat-group-name');
            if (chatGroupName && state.target_group) chatGroupName.innerText = state.target_group;
            if (chatLog && Array.isArray(history) && history.length > 0) {
                const lastHash = String(history[history.length - 1].timestamp) + (history[history.length - 1].body || '').substring(0, 10);
                if (chatLog.dataset.lastHash !== lastHash) {
                    chatLog.innerHTML = '';
                    history.forEach(m => {
                        const div = document.createElement('div');
                        div.className = `max-w-[85%] p-2 rounded-xl text-[10px] leading-relaxed ${m.fromMe ? 'bg-[#dcf8c6] self-end ml-auto' : 'bg-white self-start shadow-sm'}`;
                        const author = m.fromMe ? 'Tú' : (m.author || 'Vecino').replace('@c.us','').slice(-10);
                        const time   = m.timestamp ? new Date(m.timestamp * 1000).toLocaleTimeString([], {hour:'2-digit', minute:'2-digit'}) : '';
                        const mediaHtml = m.media
                            ? `<a href="${m.media.startsWith('/') ? m.media : '/'+m.media}" target="_blank">
                                <img src="${m.media.startsWith('/') ? m.media : '/'+m.media}"
                                     style="max-width:140px;border-radius:8px;margin-top:4px;display:block"
                                     onerror="this.style.display='none'">
                               </a>`
                            : (m.hasMedia ? `<div style="opacity:.5;font-size:9px;margin-top:3px">📸 Foto (no disponible)</div>` : '');
                        div.innerHTML = `<div class="font-black text-[8px] text-[#128C7E] mb-0.5">${author}</div><div class="text-[#2c2b29]">${(m.body||'').replace(/</g,'&lt;')}</div>${mediaHtml}<div class="text-[7px] text-right opacity-40 mt-0.5">${time}</div>`;
                        chatLog.appendChild(div);
                    });
                    chatLog.scrollTop = chatLog.scrollHeight;
                    chatLog.dataset.lastHash = lastHash;
                }
            }
        }

    } catch (e) {
        // Servidor caído — no crashear, solo reintentar
    }
    
    // Solo re-programar si la consola sigue abierta
    if (consoleModal && !consoleModal.classList.contains('hidden')) {
        setTimeout(updateBotStatus, 5000);
    }
}

// Botones de la consola
const btnRefreshAlt = document.getElementById('btn-refresh-map-alt');
const btnExportAlt  = document.getElementById('btn-export-csv-alt');
const btnClearAlt   = document.getElementById('btn-clear-history-alt');

if (btnRefreshAlt) btnRefreshAlt.onclick = () => { fetchIncidentes(); addLog('Mapa refrescado.'); };
if (btnExportAlt)  btnExportAlt.onclick  = () => { if (typeof window.exportCSV === 'function') window.exportCSV(); };
if (btnClearAlt)   btnClearAlt.onclick   = async () => {
    if (confirm('🚨 ¿ESTÁS SEGURO? Se borrarán todos los incidentes y mensajes.')) {
        try {
            await fetch(_SAR_BASE + '/api/admin/clear', { method: 'POST' });
            location.reload();
        } catch(e) { alert('Error al borrar.'); }
    }
};

// Actualizar indicador del bot en el top-bar solo cuando la consola está abierta
function startBotIndicatorPoll() {
    if (window._botIndicatorTimer) return;
    window._botIndicatorTimer = setInterval(async () => {
        if (consoleModal && consoleModal.classList.contains('hidden')) return; // no molestar si está cerrada
        try {
            const res = await fetchBot(_BOT_BASE + '/api/bot-state');
            const state = await res.json();
            const botIndicator = document.getElementById('bot-ready-indicator');
            if (botIndicator) {
                botIndicator.classList.toggle('bg-[#28a745]', state.status === 'connected');
                botIndicator.classList.toggle('bg-[#cf1322]', state.status !== 'connected');
            }
        } catch(_) {}
    }, 15000);
}
startBotIndicatorPoll();

// Foto preview en el formulario de auditoría
window.previewAuditPhotos = function(input) {
    const container = document.getElementById('audit-photo-previews');
    if (!container) return;
    container.innerHTML = '';
    for (const file of input.files) {
        const url = URL.createObjectURL(file);
        const img = document.createElement('img');
        img.src = url;
        img.className = 'w-16 h-16 object-cover rounded-lg border border-[#e5e0d8] shadow-sm';
        img.title = file.name;
        container.appendChild(img);
    }
};

window.exportarExcel = function() {
    if (typeof XLSX === 'undefined') { alert('Librería Excel no cargada'); return; }
    const ws = XLSX.utils.json_to_sheet(allIncidentes);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Reportes');
    XLSX.writeFile(wb, 'San_Antonio_Reportes.xlsx');
};

window.exportarPDF = function() {
    if (typeof jspdf === 'undefined') { alert('Librería PDF no cargada'); return; }
    const { jsPDF } = jspdf;
    const doc = new jsPDF('landscape');
    doc.text('Reportes San Antonio Responde', 14, 15);
    
    const tableColumn = ['ID', 'Categoria', 'Ubicacion', 'Urgencia', 'Estado', 'Fecha'];
    const tableRows = [];

    allIncidentes.forEach(inc => {
        tableRows.push([
            inc.id, inc.tipo_evento, inc.ubicacion_texto, inc.urgencia, inc.estado, inc.fecha_reporte
        ]);
    });

    doc.autoTable({
        head: [tableColumn],
        body: tableRows,
        startY: 20,
        theme: 'striped'
    });
    doc.save('San_Antonio_Reportes.pdf');
};


// Mobile map expand logic
document.addEventListener('DOMContentLoaded', () => {
    const mapDiv = document.getElementById('map');
    const sidebar = document.getElementById('admin-sidebar');
    if (mapDiv && sidebar) {
        // Create a floating toggle button for mobile
        const toggleBtn = document.createElement('button');
        toggleBtn.innerHTML = '🔽 Panel';
        toggleBtn.className = 'md:hidden absolute bottom-4 left-1/2 -translate-x-1/2 z-[2000] bg-[#5A5A40] text-white px-4 py-2 rounded-full font-bold shadow-xl border-2 border-white text-xs uppercase tracking-widest';
        
        mapDiv.parentElement.appendChild(toggleBtn);
        
        // Let's also make map click hide the sidebar if on mobile
        if (typeof map !== 'undefined' && map.on) {
            map.on('click', () => {
                if (window.innerWidth < 768 && !sidebar.classList.contains('hidden')) {
                    sidebar.classList.add('hidden');
                    toggleBtn.innerHTML = '🔼 Mostrar Panel';
                }
            });
        }
        
        toggleBtn.addEventListener('click', () => {
            sidebar.classList.toggle('hidden');
            if (sidebar.classList.contains('hidden')) {
                toggleBtn.innerHTML = '🔼 Mostrar Panel';
            } else {
                toggleBtn.innerHTML = '🔽 Panel';
                sidebar.scrollIntoView({ behavior: 'smooth' });
            }
        });
    }
});


window.showTopReporters = function() {
    if (!allIncidentes || allIncidentes.length === 0) return;

    // Aggregate by phone number
    const counts = {};
    allIncidentes.forEach(inc => {
        if (!inc.telefono || inc.telefono.trim() === '' || inc.telefono === 'N/A' || inc.telefono === 'Admin' || inc.telefono.includes('bot')) return;
        
        let tel = inc.telefono;
        // Optionally clean up phone number formatting for consistency
        tel = tel.replace(/[^0-9+]/g, '');
        
        if (!counts[tel]) counts[tel] = { count: 0, msgs: 0, lastDate: inc.fecha_reporte };
        counts[tel].count += 1;
        counts[tel].msgs += parseInt(inc.reportes_agrupados || 1);
        
        // Keep track of the most recent report date
        if (new Date(inc.fecha_reporte) > new Date(counts[tel].lastDate)) {
            counts[tel].lastDate = inc.fecha_reporte;
        }
    });

    // Convert to array and sort
    const sorted = Object.keys(counts)
        .map(tel => ({ tel, ...counts[tel] }))
        .sort((a, b) => b.count - a.count || b.msgs - a.msgs); // sort by count, then by messages

    const listContainer = document.getElementById('top-vecinos-list');
    if (!listContainer) return;
    listContainer.innerHTML = '';

    if (sorted.length === 0) {
        listContainer.innerHTML = '<div class="p-6 text-center text-[#a39e93] text-xs font-bold uppercase">No hay datos de vecinos disponibles.</div>';
    } else {
        // Render top 50
        sorted.slice(0, 50).forEach((user, idx) => {
            let medal = '';
            if (idx === 0) medal = '🥇';
            else if (idx === 1) medal = '🥈';
            else if (idx === 2) medal = '🥉';
            else medal = `<span class="text-[#a39e93] text-[10px]">#${idx + 1}</span>`;

            // Mask phone number slightly for privacy if needed, but admin can see full
            const displayTel = user.tel.length > 10 ? '+' + user.tel : user.tel;
            
            // Generate a deterministic random color for avatar based on phone number
            const colors = ['bg-[#5A5A40]', 'bg-[#28a745]', 'bg-[#0095ff]', 'bg-[#cf1322]', 'bg-[#d48806]', 'bg-[#4d5198]'];
            const colorClass = colors[user.tel.charCodeAt(user.tel.length - 1) % colors.length];

            listContainer.innerHTML += `
                <div class="flex items-center justify-between p-4 bg-white hover:bg-[#fdfbf7] transition-colors">
                    <div class="flex items-center gap-4">
                        <div class="w-8 h-8 flex items-center justify-center font-black">${medal}</div>
                        <div class="w-10 h-10 ${colorClass} rounded-full flex items-center justify-center text-white font-bold text-sm shadow-md">
                            ${displayTel.slice(-2)}
                        </div>
                        <div>
                            <div class="font-black text-[#2c2b29] text-sm">${displayTel}</div>
                            <div class="text-[9px] uppercase tracking-widest text-[#a39e93] font-bold mt-1">Último: ${new Date(user.lastDate).toLocaleDateString('es-EC')}</div>
                        </div>
                    </div>
                    <div class="text-right">
                        <div class="text-xl font-black text-[#5A5A40]">${user.count}</div>
                        <div class="text-[8px] uppercase font-bold text-[#a39e93]">Reportes</div>
                    </div>
                </div>
            `;
        });
    }

    const modal = document.getElementById('modal-top-vecinos');
    if (modal) {
        modal.classList.remove('hidden');
        // small delay to allow display:block to apply before opacity transition
        setTimeout(() => {
            modal.classList.remove('opacity-0');
            modal.querySelector('div').classList.remove('scale-95');
        }, 10);
    }
};

// Also update the close button logic to reverse the transition
document.querySelectorAll('#modal-top-vecinos button').forEach(btn => {
    btn.onclick = function() {
        const modal = document.getElementById('modal-top-vecinos');
        modal.classList.add('opacity-0');
        modal.querySelector('div').classList.add('scale-95');
        setTimeout(() => {
            modal.classList.add('hidden');
        }, 300);
    };
});


window.generateOfficialDocument = function() {
    if (!currentDetailIncId) return;
    const inc = allIncidentes.find(i => i.id == currentDetailIncId);
    if (!inc) return;

    let entidad = "ENTIDAD PÚBLICA METROPOLITANA COMPETENTE";
    let tituloEntidad = "SR. DIRECTOR GENERAL";
    const tipo = inc.tipo_evento || '';

    if (['fuga_agua', 'alcantarilla'].includes(tipo)) {
        entidad = "EPMAPS - Empresa Pública Metropolitana de Agua Potable y Saneamiento";
        tituloEntidad = "GERENCIA DE OPERACIONES EPMAPS";
    } else if (['bache', 'via_intransitable', 'socavon', 'semaforo'].includes(tipo)) {
        entidad = "EPMMOP - Empresa Pública Metropolitana de Movilidad y Obras Públicas";
        tituloEntidad = "GERENCIA DE OBRAS PÚBLICAS EPMMOP";
    } else if (['poste_cables'].includes(tipo)) {
        entidad = "EEQ - Empresa Eléctrica Quito";
        tituloEntidad = "DIRECCIÓN DE MANTENIMIENTO EEQ";
    } else if (['basura', 'escombros'].includes(tipo)) {
        entidad = "EMASEO - Empresa Pública Metropolitana de Aseo";
        tituloEntidad = "DIRECCIÓN DE OPERACIONES EMASEO";
    } else if (['arbol_caido', 'incendio', 'crecida_quebrada', 'deslizamiento'].includes(tipo)) {
        entidad = "Cuerpo de Bomberos de Quito / COE Metropolitano";
        tituloEntidad = "COMANDANCIA GENERAL";
    } else if (['seguridad', 'animal_peligroso', 'grafiti', 'mensaje_odio'].includes(tipo)) {
        entidad = "Policía Nacional del Ecuador / Agencia Metropolitana de Control (AMC)";
        tituloEntidad = "COMANDO ZONAL / SUPERINTENDENCIA DE CONTROL";
    }

    let auditoriaTexto = "La incidencia fue reportada mediante el canal de atención ciudadana y verificada superficialmente. Se requiere la inspección técnica urgente en el punto señalado para su resolución inmediata.";
    if (inc.notas && inc.notas.length > 0) {
        const auditNotes = inc.notas.filter(n => typeof n === 'string' ? n.includes('MEDIDAS') : (n.texto && n.texto.includes('MEDIDAS')));
        if (auditNotes.length > 0) {
            const lastNote = auditNotes[auditNotes.length - 1];
            auditoriaTexto = typeof lastNote === 'string' ? lastNote : lastNote.texto;
        } else {
            const lastNote = inc.notas[inc.notas.length - 1];
            auditoriaTexto = typeof lastNote === 'string' ? lastNote : lastNote.texto;
        }
    }

    const fechaHoy = new Date().toLocaleDateString('es-EC', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    const idAbreviado = String(inc.id).replace(/\D/g, '').padStart(4, '0');
    const aleatorio = Math.floor(Math.random() * 900 + 100);
    const numOficio = `OFICIO-SAR-2026-${idAbreviado}-${aleatorio}`;
    const mapLink = inc.lat && inc.lng ? `https://www.google.com/maps?q=${inc.lat},${inc.lng}` : 'No disponible';

    const html = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
        <meta charset="UTF-8">
        <title>Documento Oficial - ${numOficio}</title>
        <style>
            @import url('https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400&family=Inter:wght@400;700;900&display=swap');
            body { font-family: 'Inter', sans-serif; font-size: 11pt; line-height: 1.6; padding: 2cm; max-width: 21cm; margin: 0 auto; color: #1a1a1a; background: #fff; }
            .header-table { width: 100%; margin-bottom: 30px; border-bottom: 3px double #1a1a1a; padding-bottom: 15px; }
            .header-table td { vertical-align: middle; }
            .logo-placeholder { width: 80px; height: 80px; background-color: #5A5A40; border-radius: 50%; color: white; text-align: center; line-height: 80px; font-weight: 900; font-size: 28px; letter-spacing: 2px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
            .title-gov { font-family: 'Playfair Display', serif; font-size: 20pt; font-weight: 700; color: #2c2b29; margin: 0; line-height: 1.2; text-transform: uppercase;}
            .subtitle-gov { font-family: 'Inter', sans-serif; font-size: 10pt; font-weight: 700; color: #5A5A40; letter-spacing: 2px; text-transform: uppercase; margin-top: 5px; }
            .text-right { text-align: right; }
            .bold { font-weight: bold; }
            .oficio-meta { background-color: #f8f9fa; border: 1px solid #e9ecef; padding: 15px; border-radius: 8px; margin-bottom: 30px; }
            .oficio-meta table { width: 100%; }
            .oficio-meta td { padding: 3px 0; }
            .oficio-meta td:first-child { font-weight: 700; color: #495057; width: 120px; }
            .asunto-box { border-left: 4px solid #5A5A40; padding-left: 15px; margin: 25px 0; font-size: 12pt; font-weight: bold; text-transform: uppercase; background: linear-gradient(90deg, rgba(90,90,64,0.05) 0%, rgba(255,255,255,0) 100%); padding-top: 10px; padding-bottom: 10px; }
            p { margin-bottom: 15px; text-align: justify; }
            .datos-tecnicos { width: 100%; border-collapse: collapse; margin: 25px 0; border: 1px solid #dee2e6; box-shadow: 0 2px 4px rgba(0,0,0,0.02); }
            .datos-tecnicos th, .datos-tecnicos td { padding: 12px; border: 1px solid #dee2e6; text-align: left; }
            .datos-tecnicos th { background-color: #f1f3f5; font-weight: 700; color: #495057; width: 35%; text-transform: uppercase; font-size: 9pt; letter-spacing: 1px; }
            .datos-tecnicos td { background-color: #fff; font-family: monospace; font-size: 10pt; }
            .auditoria-box { border: 1px solid #5A5A40; background-color: #fdfbf7; padding: 20px; border-radius: 8px; margin: 25px 0; position: relative; }
            .auditoria-box::before { content: 'INFORME TÉCNICO DE CAMPO'; position: absolute; top: -10px; left: 15px; background: #5A5A40; color: white; padding: 2px 10px; font-size: 8pt; font-weight: bold; border-radius: 4px; letter-spacing: 1px; }
            .auditoria-box p { margin: 0; font-family: monospace; font-size: 11pt; color: #2c2b29; }
            .firma-container { margin-top: 80px; display: flex; justify-content: space-around; }
            .firma-box { text-align: center; width: 250px; }
            .linea-firma { border-top: 1px solid #000; padding-top: 8px; font-weight: bold; }
            .footer { margin-top: 50px; border-top: 1px solid #dee2e6; padding-top: 10px; font-size: 8pt; color: #868e96; text-align: center; font-family: monospace; }
            .watermark { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-45deg); font-size: 120pt; color: rgba(90,90,64,0.03); z-index: -1; pointer-events: none; font-weight: 900; white-space: nowrap; font-family: 'Playfair Display', serif; }
            .barcode { font-family: 'Libre Barcode 39', cursive; font-size: 40px; margin-top: 5px; opacity: 0.7; }
            @media print { 
                body { padding: 0; } 
                .watermark { color: rgba(90,90,64,0.04) !important; -webkit-print-color-adjust: exact; }
                .logo-placeholder { -webkit-print-color-adjust: exact; }
                .asunto-box { -webkit-print-color-adjust: exact; }
                .datos-tecnicos th { -webkit-print-color-adjust: exact; }
                .auditoria-box { -webkit-print-color-adjust: exact; }
                .auditoria-box::before { -webkit-print-color-adjust: exact; }
            }
        </style>
        <link href="https://fonts.googleapis.com/css2?family=Libre+Barcode+39&display=swap" rel="stylesheet">
    </head>
    <body>
        <div class="watermark">OFICIAL - S.A.R.</div>
        <table class="header-table">
            <tr>
                <td style="width: 100px;">
                    <div class="logo-placeholder">SAR</div>
                </td>
                <td>
                    <h1 class="title-gov">República del Ecuador</h1>
                    <div class="subtitle-gov">Gestión Territorial Inteligente "San Antonio Responde"</div>
                </td>
                <td class="text-right" style="vertical-align: bottom;">
                    <div class="barcode">*${numOficio}*</div>
                </td>
            </tr>
        </table>
        <div class="oficio-meta">
            <table>
                <tr><td>FECHA:</td><td>Quito D.M., ${fechaHoy}</td></tr>
                <tr><td>OFICIO NRO:</td><td class="bold">${numOficio}</td></tr>
                <tr><td>DIRIGIDO A:</td><td><span class="bold">${tituloEntidad}</span><br>${entidad}</td></tr>
            </table>
        </div>
        <div class="asunto-box">ASUNTO: REQUERIMIENTO FORMAL DE ATENCIÓN URGENTE - ${tipo.replace(/_/g, ' ').toUpperCase()} EN ESPACIO PÚBLICO.</div>
        <div class="cuerpo">
            <p>De mi consideración:</p>
            <p>Por medio del presente documento legal, generado y validad a través de la plataforma tecnológica <strong>"San Antonio Responde"</strong>, elevamos a su conocimiento la notificación formal sobre una grave afectación en el espacio público que recae bajo la competencia legal e institucional de la entidad que usted acertadamente dirige.</p>
            <p>De acuerdo a las auditorías técnicas realizadas en campo y los reportes ciudadanos validados, se exige la intervención de una cuadrilla de atención prioritaria de acuerdo al siguiente detalle técnico y geolocalizado:</p>
            <table class="datos-tecnicos">
                <tr><th>Categoría de Afectación</th><td>${tipo.replace(/_/g, ' ').toUpperCase()}</td></tr>
                <tr><th>ID de Trazabilidad Sistema</th><td>${inc.nombre}</td></tr>
                <tr><th>Coordenadas Geográficas GPS</th><td>${inc.lat}, ${inc.lng}</td></tr>
                <tr><th>Enlace a Cartografía Base</th><td><a href="${mapLink}">Ver en Google Maps</a></td></tr>
                <tr><th>Referencia Geográfica Visual</th><td style="font-family: 'Inter', sans-serif;">${inc.descripcion || 'Sin descripción referencial'}</td></tr>
                <tr><th>Fecha de Ingreso al Sistema</th><td>${new Date(inc.fecha_reporte).toLocaleString('es-EC')}</td></tr>
            </table>
            <div class="auditoria-box"><p>${auditoriaTexto}</p></div>
            <p>Hacemos un respetuoso pero imperativo llamado para que, en ejercicio de sus funciones, disponga el despliegue del personal operativo y la maquinaria necesaria para resolver la problemática expuesta. La falta de atención a este incidente compromete la seguridad y movilidad de los moradores del sector.</p>
            <p>Agradecemos de antemano su gestión oportuna, misma que será monitoreada a través de los índices de eficiencia de nuestra plataforma.</p>
            <p>Atentamente,</p>
        </div>
        <div class="firma-container">
            <div class="firma-box">
                <div class="linea-firma">Coordinación Operativa</div>
                <div style="font-size: 10pt; color: #495057;">Plataforma San Antonio Responde</div>
            </div>
            <div class="firma-box">
                <div class="linea-firma">Auditoría en Campo</div>
                <div style="font-size: 10pt; color: #495057;">Inspección Técnica Validada</div>
            </div>
        </div>
        <div class="footer">Documento Oficial Generado Automáticamente mediante Inteligencia de Datos (AI) - San Antonio Responde &copy; 2026<br>Cualquier alteración a este documento invalida su autenticidad.</div>
        <script>setTimeout(function() { window.print(); }, 500);</script>
    </body>
    </html>
    `;

    const printWindow = window.open('', '_blank');
    printWindow.document.write(html);
    printWindow.document.close();

    // AUTO-ACTUALIZAR ESTADO A GESTIONADO DESPUÉS DE GENERAR EL DOCUMENTO
    if (window.updateStatusClick) {
        window.updateStatusClick('gestionado');
    }
};

function showLoteBlockedModal(totalGroups, totalIncidentsCount) {
    let modal = document.getElementById('lote-blocked-modal');
    if (!modal) {
        modal = document.createElement('div');
        modal.id = 'lote-blocked-modal';
        modal.className = 'fixed inset-0 bg-black/60 backdrop-blur-sm z-[99999] flex items-center justify-center p-4';
        modal.innerHTML = `
            <div class="bg-white rounded-[2rem] border border-[#e5e0d8] max-w-md w-full p-8 shadow-2xl relative overflow-hidden animate-in fade-in zoom-in duration-200">
                <div class="absolute top-0 left-0 w-full h-1.5 bg-[#d48806]"></div>
                <div class="w-16 h-16 bg-[#fff4e5] text-[#d48806] rounded-2xl flex items-center justify-center text-3xl mx-auto mb-6">
                    ⚠️
                </div>
                <h3 class="text-lg font-black text-[#2c2b29] text-center uppercase tracking-wider mb-2">Ventana Bloqueada</h3>
                <p class="text-xs text-[#6b6761] text-center leading-relaxed mb-6">
                    Tu navegador bloqueó la apertura automática de los documentos. Por favor, haz clic en el botón de abajo para abrir y procesar los <strong>${totalGroups} oficios</strong> agrupados (<strong>${totalIncidentsCount} reportes</strong>).
                </p>
                <div class="space-y-2">
                    <button id="lote-btn-open-fallback" class="w-full py-3.5 bg-[#d48806] text-white rounded-xl text-xs font-black uppercase tracking-widest hover:bg-[#b27205] transition-all shadow-lg active:scale-[0.98]">
                        📂 Abrir Lote de Impresión
                    </button>
                    <button id="lote-btn-close-fallback" class="w-full py-3 bg-[#f5f2ed] text-[#a39e93] rounded-xl text-xs font-black uppercase hover:bg-[#e5e0d8] transition-all">
                        Cancelar
                    </button>
                </div>
            </div>
        `;
        document.body.appendChild(modal);
    } else {
        modal.classList.remove('hidden');
        modal.querySelector('p').innerHTML = `Tu navegador bloqueó la apertura automática de los documentos. Por favor, haz clic en el botón de abajo para abrir y procesar los <strong>${totalGroups} oficios</strong> agrupados (<strong>${totalIncidentsCount} reportes</strong>).`;
    }

    document.getElementById('lote-btn-open-fallback').onclick = function() {
        const printWindow = window.open('', '_blank');
        if (printWindow) {
            printWindow.document.write(window.SAR_LOTE_PENDING_HTML);
            printWindow.document.close();
            modal.classList.add('hidden');
            
            Promise.all(window.SAR_LOTE_UPDATE_PROMISES).then(() => {
                addLog(`📂 SE HAN GENERADO OFICIOS EN LOTE PARA LAS ENTIDADES COMPETENTES (FALLBACK)`);
                alert(`¡Listo! Se ha abierto el lote de impresión. Los estados de los incidentes se han actualizado automáticamente a 'Gestión'.`);
                fetchIncidentes();
            });
        } else {
            alert("No se pudo abrir la ventana. Por favor, permite las ventanas emergentes (popups) en la barra de direcciones de tu navegador y vuelve a intentarlo.");
        }
    };

    document.getElementById('lote-btn-close-fallback').onclick = function() {
        modal.classList.add('hidden');
    };
}

window.generarReclamosLote = function() {
    // Filtrar solo incidentes activos (omitir archivados, falsos y ya arreglados)
    const activeIncidents = allIncidentes.filter(i => 
        i.estado !== 'archivado' && 
        i.estado !== 'falso' && 
        i.estado !== 'arreglado_comunidad' && 
        i.estado !== 'arreglado_municipio'
    );
    
    if (activeIncidents.length === 0) {
        alert("No hay incidentes activos/pendientes para generar reclamos en lote.");
        return;
    }

    // Estructura de grupos de destino basados en jurisdicción y entidad municipal
    const groups = {
        epmaps: {
            name: "EPMAPS - Empresa Pública Metropolitana de Agua Potable y Saneamiento",
            title: "GERENCIA DE OPERACIONES EPMAPS",
            jurisd: "Municipio",
            types: ['fuga_agua', 'alcantarilla'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 226: Principio de coordinación institucional.
• Art. 264, Numeral 4: Competencia exclusiva municipal de prestar los servicios públicos de agua potable, alcantarillado y depuración de aguas residuales.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 55, Literal d): Competencia exclusiva de prestar los servicios de agua potable, alcantarillado, depuración de aguas residuales.
• Art. 137: Ejercicio de la competencia de servicios públicos.`
        },
        epmmop: {
            name: "EPMMOP - Empresa Pública Metropolitana de Movilidad y Obras Públicas",
            title: "GERENCIA DE OBRAS PÚBLICAS EPMMOP",
            jurisd: "Municipio",
            types: ['bache', 'via_intransitable', 'socavon', 'semaforo'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 226: Deber de coordinación interinstitucional para la eficiencia pública.
• Art. 264, Numeral 2: Competencia exclusiva municipal de planificar, regular y controlar el tránsito y el transporte terrestre, y la vialidad urbana.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 55, Literales c) y q): Planificar, regular y controlar el tránsito y transporte, así como regular y controlar el uso del espacio público y vialidad urbana.
• Art. 136: Competencias de tránsito, transporte y seguridad vial.`
        },
        eeq: {
            name: "EEQ - Empresa Eléctrica Quito",
            title: "DIRECCIÓN DE MANTENIMIENTO EEQ",
            jurisd: "Municipio",
            types: ['poste_cables'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 314: Responsabilidad del Estado en la provisión del servicio público de energía eléctrica bajo principios de obligatoriedad, generalidad, uniformidad, eficiencia y calidad.
Ley Orgánica del Servicio Público de Energía Eléctrica (LOSPEE):
• Art. 1 y 2: Garantizar el suministro de energía eléctrica y el alumbrado público general.`
        },
        emaseo: {
            name: "EMASEO - Empresa Pública Metropolitana de Aseo",
            title: "DIRECCIÓN DE OPERACIONES EMASEO",
            jurisd: "Municipio",
            types: ['basura', 'escombros'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 264, Numeral 4: Competencia de gestión y manejo de desechos sólidos en el cantón.
• Art. 15: Derecho a vivir en un ambiente sano y ecológicamente equilibrado.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 55, Literal d): Prestar los servicios de aseo de calles y recolección de desechos.`
        },
        bomberos: {
            name: "Cuerpo de Bomberos de Quito / COE Metropolitano",
            title: "COMANDANCIA GENERAL DEL CUERPO DE BOMBEROS DE QUITO",
            jurisd: "Municipio",
            types: ['arbol_caido', 'incendio', 'crecida_quebrada', 'deslizamiento'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 389: Obligación del Estado de proteger a las personas, colectividades y naturaleza frente a los efectos negativos de los desastres de origen natural o antrópico.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 140: Competencia de gestión de riesgos y bomberos, coordinando la prevención, protección, socorro y extinción de incendios.`
        },
        amc: {
            name: "Agencia Metropolitana de Control (AMC) / Policía Nacional",
            title: "SUPERINTENDENCIA DE LA AGENCIA METROPOLITANA DE CONTROL",
            jurisd: "Municipio",
            types: ['seguridad', 'animal_peligroso', 'grafiti', 'mensaje_odio'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 264, Numeral 5: Regular el uso y la ocupación del suelo cantonal.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 55, Literal e): Controlar el uso del suelo y la ocupación del espacio público cantonal de conformidad con las ordenanzas metropolitanas.`
        },
        otros: {
            name: "Municipio del Distrito Metropolitano de Quito (Administración Zonal La Delicia)",
            title: "ALCALDE METROPOLITANO DE QUITO / ADMINISTRADOR ZONAL LA DELICIA",
            jurisd: "Municipio",
            types: ['otro'],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 264: Competencias exclusivas de los gobiernos municipales.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 54 y 55: Funciones y competencias del GAD Municipal para promover el desarrollo y la seguridad ciudadana territorial.`
        },
        prefectura: {
            name: "Gobierno Autónomo Descentralizado Provincial de Pichincha",
            title: "PREFECTA DE LA PROVINCIA DE PICHINCHA",
            jurisd: "Prefectura",
            types: [],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 263, Numeral 2: Competencia exclusiva de planificar, construir y mantener el sistema vial de ámbito provincial, que no incluya las zonas urbanas.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 42, Literal b): Planificar, construir y mantener el sistema vial de ámbito provincial, coordinando con otros niveles de gobierno.`
        },
        gad: {
            name: "Gobierno Autónomo Descentralizado Parroquial Rural de San Antonio de Pichincha",
            title: "PRESIDENTE DEL GAD PARROQUIAL DE SAN ANTONIO DE PICHINCHA",
            jurisd: "GAD",
            types: [],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 267, Numeral 2: Planificar, construir y mantener la infraestructura física, los equipamientos y los espacios públicos de la parroquia.
COOTAD (Código Orgánico de Organización Territorial):
• Art. 65, Literal b): Planificar, construir y mantener la vialidad parroquial rural, coordinando acciones con el GAD municipal y provincial.`
        },
        privada: {
            name: "Comité de Copropietarios y Autogestión Vecinal",
            title: "ADMINISTRACIÓN / CONSEJO DE COPROPIETARIOS",
            jurisd: "Privada",
            types: [],
            incidents: [],
            legal: `Constitución de la República del Ecuador:
• Art. 66, Numeral 26: Reconocimiento y garantía del derecho a la propiedad privada con función y responsabilidad social y ambiental.
• Art. 96: Reconocimiento de la libre organización ciudadana para la gestión de sus propios recursos y problemáticas de interés común.`
        }
    };

    // Clasificar incidentes por su competencia resuelta por GIS
    activeIncidents.forEach(inc => {
        const compData = getCompetencia(inc.lat, inc.lng, inc.ubicacion_texto);
        const compName = compData ? compData.competencia : 'Municipio'; // Si no se puede resolver, asume Municipio por defecto

        if (compName === 'Prefectura') {
            groups.prefectura.incidents.push(inc);
        } else if (compName === 'GAD') {
            groups.gad.incidents.push(inc);
        } else if (compName === 'Privada') {
            groups.privada.incidents.push(inc);
        } else {
            // Municipio o Indeterminado -> Subdividir por tipo de evento
            const type = inc.tipo_evento || '';
            let matched = false;
            for (const key in groups) {
                if (groups[key].jurisd === 'Municipio' && groups[key].types.includes(type)) {
                    groups[key].incidents.push(inc);
                    matched = true;
                    break;
                }
            }
            if (!matched) {
                groups.otros.incidents.push(inc);
            }
        }
    });

    const targetGroups = Object.values(groups).filter(g => g.incidents.length > 0);

    if (targetGroups.length === 0) {
        alert("No hay incidentes clasificados bajo ninguna institución.");
        return;
    }

    if (!confirm(`Se generarán ${targetGroups.length} oficio(s) en lote agrupando un total de ${activeIncidents.length} reporte(s). Se abrirá una pestaña de impresión unificada para todas las instituciones. ¿Deseas continuar?`)) {
        return;
    }

    let oficiosHtml = [];
    const updatePromises = [];
    let totalIncidentsCount = 0;

    targetGroups.forEach(group => {
        const fechaHoy = new Date().toLocaleDateString('es-EC', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
        const aleatorio = Math.floor(Math.random() * 900 + 100);
        const numOficio = `OFICIO-SAR-LOTE-2026-${aleatorio}`;

        let rowsHtml = '';
        group.incidents.forEach((inc, idx) => {
            const mapLink = inc.lat && inc.lng ? `https://www.google.com/maps?q=${inc.lat},${inc.lng}` : 'No disponible';
            const catLabel = inc.tipo_evento ? inc.tipo_evento.replace(/_/g, ' ').toUpperCase() : 'OTRO';
            
            // Recopilar fotos de evidencia del reporte
            let photosHtml = '';
            const uniqueUrls = new Set();
            const botBase = window.BOT_API || _BOT_BASE || '';

            if (inc.ultima_foto) {
                uniqueUrls.add(`data:image/jpeg;base64,${inc.ultima_foto}`);
            }
            if (inc.ultima_foto_url) {
                let u = inc.ultima_foto_url;
                if (u.includes('localhost:8080')) u = u.replace('http://localhost:8080', botBase);
                else if (u.startsWith('/')) u = botBase + u;
                uniqueUrls.add(u);
            }
            if (inc.media_urls && inc.media_urls.length > 0) {
                inc.media_urls.forEach(u => {
                    if (!u) return;
                    if (u.includes('localhost:8080')) u = u.replace('http://localhost:8080', botBase);
                    else if (u.startsWith('/')) u = botBase + u;
                    uniqueUrls.add(u);
                });
            }

            const urlList = Array.from(uniqueUrls);
            if (urlList.length > 0) {
                photosHtml += '<div style="display: flex; gap: 4px; flex-wrap: wrap; justify-content: flex-start;">';
                urlList.forEach((url, pidx) => {
                    photosHtml += `<img src="${url}" style="width: 70px; height: 70px; object-fit: cover; border: 1px solid #dee2e6; border-radius: 4px;" alt="Evidencia ${pidx+1}">`;
                });
                photosHtml += '</div>';
            } else {
                photosHtml = '<span style="color: #a39e93; font-style: italic; font-size: 8.5px;">Sin fotos</span>';
            }

            rowsHtml += `
                <tr style="border-bottom: 1px solid #dee2e6; page-break-inside: avoid;">
                    <td style="padding: 8px; font-weight: bold; text-align: center; font-size: 9pt;">${idx + 1}</td>
                    <td style="padding: 8px; font-weight: bold; color: #5A5A40; font-size: 9pt;">SAR-${inc.id}</td>
                    <td style="padding: 8px; font-size: 9pt;">${catLabel}</td>
                    <td style="padding: 8px; font-size: 9pt;">${inc.ubicacion_texto || 'Reporte de Campo'}</td>
                    <td style="padding: 8px; font-family: monospace; font-size: 8.5pt;">
                        ${inc.lat && !isNaN(parseFloat(inc.lat)) ? parseFloat(inc.lat).toFixed(5) : 'N/A'}, ${inc.lng && !isNaN(parseFloat(inc.lng)) ? parseFloat(inc.lng).toFixed(5) : 'N/A'}
                        <br><a href="${mapLink}" target="_blank" style="color: #5A5A40; font-weight: bold; text-decoration: underline; font-size: 8pt;">Ver Mapa</a>
                    </td>
                    <td style="padding: 8px; vertical-align: middle;">
                        ${photosHtml}
                    </td>
                    <td style="padding: 8px; font-size: 8.5pt; color: #495057;">
                        ${inc.descripcion || 'Verificación en campo realizada.'}
                    </td>
                </tr>
            `;
        });

        const singleOficioHtml = `
        <div class="oficio-container">
            <div class="watermark">SAR - LOTE</div>
            <table class="header-table">
                <tr>
                    <td style="width: 80px;">
                        <div class="logo-placeholder">SAR</div>
                    </td>
                    <td>
                        <h1 class="title-gov">República del Ecuador</h1>
                        <div class="subtitle-gov">Gestión Territorial Inteligente "San Antonio Responde"</div>
                    </td>
                    <td class="text-right" style="vertical-align: bottom;">
                        <div class="barcode">*${numOficio}*</div>
                    </td>
                </tr>
            </table>
            <div class="oficio-meta">
                <table>
                    <tr><td>FECHA:</td><td>Quito D.M., ${fechaHoy}</td></tr>
                    <tr><td>OFICIO NRO:</td><td class="bold">${numOficio}</td></tr>
                    <tr><td>DIRIGIDO A:</td><td><span class="bold">${group.title}</span><br>${group.name}</td></tr>
                </table>
            </div>
            <div class="asunto-box">ASUNTO: REQUERIMIENTO FORMAL DE INTERVENCIÓN PÚBLICA EN LOTE - JURISDICCIÓN Y COMPETENCIA TERRITORIAL.</div>
            <div class="cuerpo">
                <p>De mi consideración:</p>
                <p>Por medio del presente instrumento técnico-jurídico, sustentado en la participación ciudadana y el control social de la gestión pública, elevamos a su conocimiento el requerimiento formal para la atención prioritaria de un lote de incidencias críticas reportadas y auditadas en la Parroquia de San Antonio de Pichincha que se encuentran bajo la competencia directa y exclusiva de su representada.</p>
                
                <div style="background-color: #fdfbf7; border-left: 4px solid #5A5A40; padding: 10px; margin-top: 12px; margin-bottom: 15px; font-size: 9pt; border-radius: 0 8px 8px 0; border: 1px solid #e9ecef;">
                    <strong style="color: #2c2b29; text-transform: uppercase; font-size: 8.5pt; display: block; margin-bottom: 4px;">Fundamentación Jurídica (Constitución, COOTAD y POAs):</strong>
                    <div style="white-space: pre-line; color: #495057; font-size: 8.5pt; line-height: 1.35;">${group.legal}</div>
                    <p style="margin-top: 6px; margin-bottom: 0; font-size: 8.5pt; line-height: 1.3;">
                        Bajo los principios de corresponsabilidad, descentralización y eficiencia, y de conformidad con la planificación operativa territorial y los Planes Operativos Anuales (POA) correspondientes, se solicita la incorporación y ejecución inmediata de estas reparaciones en las asignaciones de mantenimiento de su respectiva jurisdicción.
                    </p>
                </div>
                
                <p>A continuación se detalla la información georreferenciada y las evidencias fotográficas de las incidencias que demandan la intervención de sus cuadrillas operativas:</p>
                
                <table class="datos-tecnicos">
                    <thead>
                        <tr style="background-color: #f1f3f5;">
                            <th style="width: 5%; text-align: center;">Nº</th>
                            <th style="width: 10%;">ID Reporte</th>
                            <th style="width: 12%;">Categoría</th>
                            <th style="width: 20%;">Ubicación</th>
                            <th style="width: 15%;">GPS / Enlace</th>
                            <th style="width: 23%;">Evidencia Fotográfica</th>
                            <th style="width: 15%;">Observación</th>
                        </tr>
                    </thead>
                    <tbody>
                        ${rowsHtml}
                    </tbody>
                </table>
                
                <p>Hacemos un respetuoso pero imperativo llamado para que, en ejercicio de sus competencias exclusivas estipuladas en el COOTAD y la Constitución de la República del Ecuador, disponga el despliegue del personal operativo y la maquinaria necesaria para resolver las problemáticas expuestas. La falta de atención a estos incidentes compromete la seguridad, movilidad y bienestar general de los moradores de la Parroquia de San Antonio de Pichincha.</p>
                <p>Agradecemos de antemano su gestión oportuna, misma que será monitoreada e informada a la comunidad a través de la plataforma ciudadana.</p>
                <p>Atentamente,</p>
            </div>
            <div class="firma-container">
                <div class="firma-box">
                    <div class="linea-firma">Coordinación Operativa</div>
                    <div style="font-size: 8.5pt; color: #495057;">Plataforma San Antonio Responde</div>
                </div>
                <div class="firma-box">
                    <div class="linea-firma">Auditoría en Campo</div>
                    <div style="font-size: 8.5pt; color: #495057;">Inspección Técnica Validada</div>
                </div>
            </div>
            <div class="footer">Documento Oficial Generado Automáticamente mediante Inteligencia de Datos (AI) - San Antonio Responde &copy; 2026<br>Cualquier alteración a este documento invalida su autenticidad.</div>
        </div>
        `;
        
        oficiosHtml.push(singleOficioHtml);
        totalIncidentsCount += group.incidents.length;

        // Encolar actualizaciones de estado de incidentes
        group.incidents.forEach(inc => {
            if (inc.estado !== 'gestionado') {
                const isBotReport = String(inc.id).startsWith('bot-');
                const updatePromise = (async () => {
                    try {
                        if (isBotReport) {
                            const botId = String(inc.id).replace('bot-', '');
                            await fetchBot(_BOT_BASE + `/api/reports/${botId}/estado`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ estado: 'gestionado' })
                            });
                        } else {
                            await fetch(_SAR_BASE + `/api/incidentes/${inc.id}/estado`, {
                                method: 'PUT',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ estado: 'gestionado' })
                            });
                        }
                        addLog(`LOTE: #${inc.id} actualizado a GESTIONADO`);
                    } catch (e) {
                        console.error("Error al actualizar reporte en lote: " + inc.id, e);
                    }
                })();
                updatePromises.push(updatePromise);
            }
        });
    });

    const fullHtml = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
        <meta charset="UTF-8">
        <title>Oficios en Lote (${targetGroups.length}) - San Antonio Responde</title>
        <style>
            @import url('https://fonts.googleapis.com/css2?family=Playfair+Display:ital,wght@0,400;0,700;1,400&family=Inter:wght@400;700;900&display=swap');
            body { font-family: 'Inter', sans-serif; font-size: 10pt; line-height: 1.4; margin: 0; padding: 0; color: #1a1a1a; background: #faf9f6; }
            .oficio-container {
                background: #fff;
                padding: 1.5cm;
                max-width: 28cm;
                margin: 20px auto;
                box-shadow: 0 4px 10px rgba(0,0,0,0.05);
                box-sizing: border-box;
                page-break-after: always;
                break-after: page;
                position: relative;
            }
            .oficio-container:last-child {
                page-break-after: avoid;
                break-after: avoid;
            }
            .header-table { width: 100%; margin-bottom: 20px; border-bottom: 3px double #1a1a1a; padding-bottom: 10px; }
            .header-table td { vertical-align: middle; }
            .logo-placeholder { width: 65px; height: 65px; background-color: #5A5A40; border-radius: 50%; color: white; text-align: center; line-height: 65px; font-weight: 900; font-size: 22px; letter-spacing: 2px; box-shadow: 0 4px 6px rgba(0,0,0,0.1); }
            .title-gov { font-family: 'Playfair Display', serif; font-size: 16pt; font-weight: 700; color: #2c2b29; margin: 0; line-height: 1.2; text-transform: uppercase;}
            .subtitle-gov { font-family: 'Inter', sans-serif; font-size: 8.5pt; font-weight: 700; color: #5A5A40; letter-spacing: 1.5px; text-transform: uppercase; margin-top: 4px; }
            .text-right { text-align: right; }
            .bold { font-weight: bold; }
            .oficio-meta { background-color: #f8f9fa; border: 1px solid #e9ecef; padding: 10px; border-radius: 8px; margin-bottom: 20px; }
            .oficio-meta table { width: 100%; }
            .oficio-meta td { padding: 2px 0; font-size: 9.5pt; }
            .oficio-meta td:first-child { font-weight: 700; color: #495057; width: 120px; }
            .asunto-box { border-left: 4px solid #5A5A40; padding-left: 12px; margin: 15px 0; font-size: 10pt; font-weight: bold; text-transform: uppercase; background: linear-gradient(90deg, rgba(90,90,64,0.05) 0%, rgba(255,255,255,0) 100%); padding-top: 6px; padding-bottom: 6px; }
            p { margin-bottom: 10px; text-align: justify; font-size: 9.5pt; }
            .datos-tecnicos { width: 100%; border-collapse: collapse; margin: 15px 0; border: 1px solid #dee2e6; box-shadow: 0 2px 4px rgba(0,0,0,0.02); }
            .datos-tecnicos th, .datos-tecnicos td { padding: 6px 8px; border: 1px solid #dee2e6; text-align: left; }
            .datos-tecnicos th { background-color: #f1f3f5; font-weight: 700; color: #495057; text-transform: uppercase; font-size: 7.5pt; letter-spacing: 1px; }
            .firma-container { margin-top: 40px; display: flex; justify-content: space-around; }
            .firma-box { text-align: center; width: 230px; }
            .linea-firma { border-top: 1px solid #000; padding-top: 4px; font-weight: bold; font-size: 9pt; }
            .footer { margin-top: 30px; border-top: 1px solid #dee2e6; padding-top: 6px; font-size: 7.5pt; color: #868e96; text-align: center; font-family: monospace; }
            .watermark { position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%) rotate(-45deg); font-size: 90pt; color: rgba(90,90,64,0.015); z-index: -1; pointer-events: none; font-weight: 900; white-space: nowrap; font-family: 'Playfair Display', serif; }
            .barcode { font-family: 'Libre Barcode 39', cursive; font-size: 30px; margin-top: 4px; opacity: 0.6; }
            
            /* Controles flotantes en pantalla, ocultos en impresión */
            .control-panel {
                position: fixed;
                top: 20px;
                right: 20px;
                background: rgba(255, 255, 255, 0.95);
                backdrop-filter: blur(10px);
                border: 1px solid #e5e0d8;
                padding: 15px;
                border-radius: 16px;
                box-shadow: 0 10px 25px rgba(0,0,0,0.1);
                z-index: 9999;
                display: flex;
                flex-direction: column;
                gap: 10px;
                width: 220px;
            }
            .control-btn {
                background: #5A5A40;
                color: white;
                border: none;
                padding: 10px 15px;
                font-family: 'Inter', sans-serif;
                font-size: 11px;
                font-weight: bold;
                text-transform: uppercase;
                letter-spacing: 1px;
                border-radius: 10px;
                cursor: pointer;
                transition: all 0.2s;
                text-align: center;
                display: flex;
                align-items: center;
                justify-content: center;
                gap: 8px;
            }
            .control-btn:hover {
                background: #43432f;
            }
            .control-btn-secondary {
                background: #f5f2ed;
                color: #43413e;
                border: 1px solid #e5e0d8;
            }
            .control-btn-secondary:hover {
                background: #e5e0d8;
            }

            @media print { 
                body { background: #fff; }
                .oficio-container { 
                    padding: 1.5cm; 
                    margin: 0; 
                    box-shadow: none; 
                    page-break-after: always; 
                    break-after: page; 
                }
                .oficio-container:last-child { 
                    page-break-after: avoid; 
                    break-after: avoid; 
                }
                .watermark { color: rgba(90,90,64,0.02) !important; -webkit-print-color-adjust: exact; }
                .logo-placeholder { -webkit-print-color-adjust: exact; }
                .asunto-box { -webkit-print-color-adjust: exact; }
                .datos-tecnicos th { -webkit-print-color-adjust: exact; }
                .control-panel { display: none !important; }
            }
        </style>
        <link href="https://fonts.googleapis.com/css2?family=Libre+Barcode+39&display=swap" rel="stylesheet">
    </head>
    <body>
        <div class="control-panel">
            <h3 style="margin: 0; font-size: 12px; font-weight: 900; color: #2c2b29; text-transform: uppercase; tracking-wider">Impresión en Lote</h3>
            <p style="margin: 0; font-size: 10px; color: #6b6761; line-height: 1.2">Se han agrupado <strong>${targetGroups.length} oficios</strong> con un total de <strong>${totalIncidentsCount} reportes</strong>.</p>
            <button onclick="window.print()" class="control-btn">
                🖨️ Imprimir Todo
            </button>
            <button onclick="window.close()" class="control-btn control-btn-secondary">
                ✕ Cerrar Ventana
            </button>
        </div>

        ${oficiosHtml.join('')}

        <script>
            // Disparar la impresión automáticamente
            setTimeout(function() { 
                window.print(); 
            }, 800);
        </script>
    </body>
    </html>
    `;

    // Intentar abrir la pestaña unificada
    window.SAR_LOTE_PENDING_HTML = fullHtml;
    window.SAR_LOTE_UPDATE_PROMISES = updatePromises;

    const printWindow = window.open('', '_blank');
    if (printWindow) {
        printWindow.document.write(fullHtml);
        printWindow.document.close();
        
        Promise.all(updatePromises).then(() => {
            addLog(`📂 SE HAN GENERADO OFICIOS EN LOTE PARA LAS ENTIDADES COMPETENTES`);
            alert(`¡Listo! Se ha abierto el lote de impresión con ${targetGroups.length} oficios correspondientes. Los estados de los incidentes se han actualizado automáticamente a 'Gestión'.`);
            fetchIncidentes();
        });
    } else {
        console.warn("Popup blocked, trying fallback modal...");
        showLoteBlockedModal(targetGroups.length, totalIncidentsCount);
    }
};

window.enviarRespuestasPendientes = async function() {
    if (!confirm('¿Deseas enviar todas las respuestas de WhatsApp pendientes en cola?')) return;
    const btn = event ? event.target : null;
    const oldText = btn ? btn.innerText : '';
    if (btn) {
        btn.innerText = '⏳ Enviando...';
        btn.disabled = true;
    }
    
    // Crear un botón de cancelar al lado del botón original
    let cancelBtn = document.getElementById('admin-btn-cancel-pending');
    if (!cancelBtn && btn) {
        cancelBtn = document.createElement('button');
        cancelBtn.id = 'admin-btn-cancel-pending';
        cancelBtn.className = 'text-[9px] font-bold text-[#cf1322] hover:underline uppercase ml-2 flex items-center gap-1';
        cancelBtn.innerText = '🛑 Cancelar';
        cancelBtn.onclick = async () => {
            cancelBtn.disabled = true;
            cancelBtn.innerText = '⏳ Cancelando...';
            try {
                const cRes = await fetchBot(_BOT_BASE + '/api/cancel-pending-replies', { method: 'POST' });
                const cData = await cRes.json();
                if (cData.ok) {
                    alert('Se ha solicitado detener el envío. El bot cancelará el envío tras el mensaje actual.');
                }
            } catch(e) {
                alert('Error al enviar solicitud de cancelación: ' + e.message);
            } finally {
                if (cancelBtn) cancelBtn.remove();
                if (btn) {
                    btn.innerText = oldText;
                    btn.disabled = false;
                }
            }
        };
        btn.parentNode.insertBefore(cancelBtn, btn.nextSibling);
    }

    try {
        const res = await fetchBot(_BOT_BASE + '/api/send-pending-replies', {
            method: 'POST'
        });
        const data = await res.json();
        if (data.ok) {
            alert('Se han encolado ' + data.queued + ' respuestas. El bot las enviará con una pausa de 3 segundos entre mensajes para evitar baneos.');
            setTimeout(() => {
                if (cancelBtn) cancelBtn.remove();
                if (btn) {
                    btn.innerText = oldText;
                    btn.disabled = false;
                }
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
};
