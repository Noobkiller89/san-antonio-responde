// SAR API Base — injected by sar-config.js in production
var _SAR_BASE = (typeof window !== 'undefined' && window.SAR_API) ? window.SAR_API : '';
// BOT API Base — sarbot Cloud Run (for /api/reportes, /api/reports/*, /api/state)
var _BOT_BASE = (typeof window !== 'undefined' && window.BOT_API) ? window.BOT_API : _SAR_BASE;

function escapeHTML(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}
// -- GIS: Datos de competencia vial --------------------------------------
let gisData = { roads: null, rules: null };

async function loadGISData() {
    try {
        const roRes = await fetch('/data/processed/san_antonio_roads.json').catch(() => null);
        const ruRes = await fetch('/data/processed/competencia_rules.json').catch(() => null);
        if (roRes && roRes.ok) gisData.roads = await roRes.json();
        if (ruRes && ruRes.ok) gisData.rules = await ruRes.json();
    } catch (e) {
        console.warn('GIS: No se pudo cargar datos de competencia:', e);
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
                if (dist < minDistance) { minDistance = dist; targetFeature = f; }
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

    const name  = (targetFeature.properties.NAM || '').toUpperCase();
    const dtype = targetFeature.properties.d_type || '';
    const id    = targetFeature.properties.IDVIA || targetFeature.properties.OBJECTID;
    const ncj   = (targetFeature.properties.NCJ  || '').toUpperCase();

    if (gisData.rules && gisData.rules.roads) {
        const rule = gisData.rules.roads.find(r =>
            (r.id && r.id == id) ||
            (r.name && name && (name.includes(r.name) || r.name.includes(name)))
        );
        if (rule) return { competencia: rule.competencia, observaciones: rule.notes, isAuto: false, name };
    }

    const privateKeywords = ['PAMPA','LIGA DEPORTIVA','CONJUNTO','URBANIZACION','URB.','PRIVAD','MARCA','CASPIGASI','CONDOMINIO','CLUB','HACIENDA','QUINTA','VILLA'];
    const textToSearch = name + ' ' + (fallbackName || '').toUpperCase();
    const hasNomenclaturaOficial = /^(E|OE|N|S|O)\d/.test(ncj);

    if (['MANUEL CORDOVA','VIA A CALACALI','CATEQUILLA'].some(k => name.includes(k)))
        return { competencia: 'Prefectura', observaciones: 'Red vial provincial / Interparroquial (Art. 42 COOTAD)', isAuto: true, name };

    if (dtype === 'Avenida' || dtype === 'Autopista' || ['EQUINOCCIAL','13 DE JUNIO','SIMON BOLIVAR','REINO DE QUITO','21 DE MARZO'].some(k => name.includes(k)))
        return { competencia: 'Municipio', observaciones: 'Vialidad urbana principal (Art. 55 COOTAD)', isAuto: true, name };

    if (hasNomenclaturaOficial && (dtype === 'Calle' || dtype === 'Avenida'))
        return { competencia: 'Municipio', observaciones: `Vía con nomenclatura oficial DMQ (${ncj}). (Art. 55 COOTAD)`, isAuto: true, name };

    const isThematicFlower = name.startsWith('DE LOS ') || name.startsWith('DE LAS ') || name.startsWith('DEL ');
    if ((privateKeywords.some(k => textToSearch.includes(k)) || isThematicFlower) && !hasNomenclaturaOficial)
        return { competencia: 'Privada', observaciones: 'Vía temática/interna sin nomenclatura oficial DMQ.', isAuto: true, name };

    if (['Pasaje','Pasaje peatonal','Escalinata','Callejón','Sendero'].includes(dtype))
        return { competencia: 'GAD', observaciones: `Infraestructura local ${dtype} (Art. 67 COOTAD)`, isAuto: true, name };

    if (!name || name === 'SIN NOMBRE')
        return { competencia: 'GAD', observaciones: 'Vía vecinal sin catalogar (Art. 67 COOTAD)', isAuto: true, name };

    return { competencia: 'GAD', observaciones: 'Vialidad vecinal / calle secundaria barrial (Art. 67 COOTAD)', isAuto: true, name };
}
// ------------------------------------------------------------------------


let map;
let markers = {};
let allIncidentes = [];
let currentDetailIncId = null; // Movido fuera para acceso global
let filters = {
    estado: 'all',
    categoria: 'all',
    urgencia: 'all',
    fecha: '30d'
};

// Polling simplificado: solo incidentes para el mapa público.
function startPolling() {
    setInterval(fetchIncidentes, 60000);  // refrescar datos cada 60s
    setInterval(fetchBotStats,   30000);
    setInterval(fetchBotState,   30000);
}

document.addEventListener("DOMContentLoaded", () => {
    loadGISData(); // Carga datos de competencia vial
    initMap();
    initClock();
    fetchIncidentes();   // carga inicial
    fetchBotStats();     // Habilitado
    fetchBotState();     // Habilitado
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
            { id: 'tuberia', label: 'Tipo Tubería', type: 'text' }
        ],
        poste_cables: [
            { id: 'riesgo', label: 'Riesgo Colapso (1-10)', type: 'number', step: '1' },
            { id: 'empresa', label: 'Empresa', type: 'text' }
        ],
        basura: [
            { id: 'volumen', label: 'Volumen est. (m3)', type: 'number', step: '0.5' },
            { id: 'foco_infeccion', label: 'Foco Infección (Si/No)', type: 'text' }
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
                // Resolve repIdx from the bot API
                const repRes = await fetch(_BOT_BASE + '/api/reportes');
                const repData = repRes.ok ? await repRes.json() : [];
                const repList = Array.isArray(repData) ? repData : (repData.reports || []);
                const repIdx  = repList.findIndex(r => String(r.id) === String(botId));
                if (repIdx >= 0) {
                    await fetch(_BOT_BASE + `/api/reports/${repIdx + 1}/nota`, {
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
                        const repRes = await fetch(_BOT_BASE + '/api/reportes');
                        const repData = repRes.ok ? await repRes.json() : [];
                        const repList = Array.isArray(repData) ? repData : (repData.reports || []);
                        const repIdx  = repList.findIndex(r => String(r.id) === String(botId));
                        if (repIdx >= 0) {
                            await fetch(_BOT_BASE + `/api/reports/${repIdx + 1}/foto`, {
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

            addLog(`AUDITORÍA COMPLETADA: #${currentDetailIncId} verificado. Volumen estimado: ${volumen}m³`);
            const afp = document.getElementById('audit-form-panel'); if(afp) afp.classList.add('hidden');
            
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

    const filterDateEl = document.getElementById('filter-date');
    if (filterDateEl) {
        filterDateEl.addEventListener('change', (e) => {
            filters.fecha = e.target.value;
            applyFilters();
            addLog(`Filtro de fecha actualizado a: ${e.target.value.toUpperCase()}`);
        });
    }

    document.getElementById('btn-reset-filters').onclick = () => {
        document.querySelectorAll('.filter-btn[data-f-val="all"]').forEach(b => b.click());
        filters.fecha = '30d';
        if (filterDateEl) filterDateEl.value = '30d';
        applyFilters();
        addLog("TODOS LOS FILTROS FUERON RESTABLECIDOS (VISTA PREDETERMINADA 30 DÍAS)");
    };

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

    // Console Tabs Logic
    const tabActivity = document.getElementById('console-tab-activity');
    const tabChat = document.getElementById('console-tab-chat');
    const viewActivity = document.getElementById('console-activity-view');
    const viewChat = document.getElementById('console-chat-view');

    if (tabActivity && tabChat) {
        tabActivity.onclick = () => {
            viewActivity.classList.remove('hidden');
            viewChat.classList.add('hidden');
            tabActivity.classList.add('text-[#2c2b29]', 'border-[#4d5198]');
            tabActivity.classList.remove('text-[#a39e93]', 'border-transparent');
            tabChat.classList.add('text-[#a39e93]', 'border-transparent');
            tabChat.classList.remove('text-[#2c2b29]', 'border-[#4d5198]');
        };
        tabChat.onclick = () => {
            viewActivity.classList.add('hidden');
            viewChat.classList.remove('hidden');
            tabChat.classList.add('text-[#2c2b29]', 'border-[#4d5198]');
            tabChat.classList.remove('text-[#a39e93]', 'border-transparent');
            tabActivity.classList.add('text-[#a39e93]', 'border-transparent');
            tabActivity.classList.remove('text-[#2c2b29]', 'border-[#4d5198]');
        };
    }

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
                await fetch(_BOT_BASE + '/api/logout', { method: 'POST' });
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
    const thirtyDaysAgo = now - THIRTY_DAYS_MS;

    let filtered = [...allIncidentes];

    // 1. Filtrado por Rango de Fecha / Histórico
    const fechaVal = filters.fecha || '30d';

    if (fechaVal === '30d' && filters.estado !== 'historico') {
        // PREDETERMINADO: Solo reportes del último mes (< 30 días)
        filtered = filtered.filter(i => {
            const ts = i.timestamp ? (i.timestamp > 1e11 ? i.timestamp : i.timestamp * 1000) : (i.fecha_reporte ? new Date(i.fecha_reporte).getTime() : 0);
            return !ts || ts >= thirtyDaysAgo;
        });
    } else if (fechaVal === 'historico' || filters.estado === 'historico') {
        // FILTRO HISTÓRICO: Reportes más antiguos de un mes (> 30 días)
        filtered = filtered.filter(i => {
            const ts = i.timestamp ? (i.timestamp > 1e11 ? i.timestamp : i.timestamp * 1000) : (i.fecha_reporte ? new Date(i.fecha_reporte).getTime() : 0);
            return ts && ts < thirtyDaysAgo;
        });
    } else if (fechaVal === 'today') {
        const startOfToday = new Date().setHours(0,0,0,0);
        filtered = filtered.filter(i => {
            const ts = i.timestamp ? (i.timestamp > 1e11 ? i.timestamp : i.timestamp * 1000) : (i.fecha_reporte ? new Date(i.fecha_reporte).getTime() : 0);
            return ts >= startOfToday;
        });
    } else if (fechaVal === 'yesterday') {
        const startOfYesterday = new Date().setHours(0,0,0,0) - (24 * 60 * 60 * 1000);
        const startOfToday = new Date().setHours(0,0,0,0);
        filtered = filtered.filter(i => {
            const ts = i.timestamp ? (i.timestamp > 1e11 ? i.timestamp : i.timestamp * 1000) : (i.fecha_reporte ? new Date(i.fecha_reporte).getTime() : 0);
            return ts >= startOfYesterday && ts < startOfToday;
        });
    } else if (fechaVal === 'week') {
        const sevenDaysAgo = now - (7 * 24 * 60 * 60 * 1000);
        filtered = filtered.filter(i => {
            const ts = i.timestamp ? (i.timestamp > 1e11 ? i.timestamp : i.timestamp * 1000) : (i.fecha_reporte ? new Date(i.fecha_reporte).getTime() : 0);
            return ts >= sevenDaysAgo;
        });
    }

    // 2. Filtrado por Estado del Proceso
    if (filters.estado === 'archivado') {
        filtered = filtered.filter(i => i.estado === 'archivado' || i.archivado === 1);
    } else if (filters.estado === 'caducado') {
        filtered = filtered.filter(i => i.caducado || i.estado === 'caducado');
    } else if (filters.estado === 'reportado') {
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

    // Filtrar por Categoría
    if (filters.categoria !== 'all') {
        filtered = filtered.filter(i => i.tipo_evento === filters.categoria);
    }
    // Filtrar por Urgencia
    if (filters.urgencia !== 'all') {
        filtered = filtered.filter(i => i.urgencia === filters.urgencia);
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
        const botRes = await fetch(_BOT_BASE + '/api/reportes');
        const botData = botRes.ok ? await botRes.json() : [];
        const tipoPrefix = {
            bache: 'BACHE', fuga_agua: 'AGUA', poste_cables: 'LUZ',
            alcantarilla: 'ALCANT', basura: 'BASURA', escombros: 'ESCOM',
            deslizamiento: 'DERRUMBE', crecida_quebrada: 'INUND',
            animal_peligroso: 'ANIMAL', semaforo: 'SEMAF',
            arbol_caido: 'ARBOL', incendio: 'INCEND',
            seguridad: 'SEG', via_intransitable: 'VIA', socavon: 'SOCAVON',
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

        // Fuente secundaria: incidentes del backend Flask (incluir todos los válidos)
        let backendIncidentes = [];
        try {
            const includeArchived = filters.estado === 'archivado';
            const backRes = await fetch(_SAR_BASE + `/api/incidentes?includeArchived=${includeArchived}`);
            if (backRes.ok) {
                const raw = await backRes.json();
                backendIncidentes = raw.filter(i =>
                    i.lat && i.lng &&
                    Math.abs(i.lat) > 0.0001 && Math.abs(i.lng) > 0.0001
                );
            }
        } catch(_) {}

        // Combinar: bot primero (fuente de verdad), luego backend (solo únicos por ID y coords)
        const botIds = new Set(botReports.map(r => String(r.id)));
        const botKeys = new Set(botReports.map(r => `${r.lat.toFixed(4)},${r.lng.toFixed(4)}`));
        const uniqueBackend = backendIncidentes.filter(i => 
            !botIds.has(String(i.id)) && 
            !botKeys.has(`${(i.lat||0).toFixed(4)},${(i.lng||0).toFixed(4)}`)
        );
        allIncidentes = [...botReports, ...uniqueBackend];

        updateStats(allIncidentes);
        applyFilters();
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
            fetch(_BOT_BASE + '/api/bot-state'),
            fetch(_BOT_BASE + '/api/reportes')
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
        const res = await fetch(_BOT_BASE + '/api/bot-state');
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
                            const bodyText = m.body ? escapeHTML(m.body) : (m.tipo === 'location' ? '📍 Ubicación compartida' : '📎 Archivo');
                            div.innerHTML = `
                                <div class="font-black text-[8px] text-[#128C7E] mb-0.5">${isMe ? 'Tú' : escapeHTML(m.author || m.autor || 'Vecino')}</div>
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
    listMsg.innerHTML = '';

    if (!msgs || msgs.length === 0) {
        listMsg.innerHTML = '<div class="flex flex-col items-center justify-center h-40 text-[#a39e93]"><p class="text-xs font-bold mt-2">Sin mensajes del grupo</p></div>';
        return;
    }

    // Mostrar en orden cronológico inverso (más nuevo primero)
    [...msgs].reverse().forEach(m => {
        const card = document.createElement('div');

        // Normalizar campos: soporta formato bot (body/author/timestamp) y legado (texto/telefono/fecha)
        const texto   = m.body   || m.texto  || '';
        const autor   = m.author || m.telefono || 'Desconocido';
        const ts      = m.timestamp ? new Date(m.timestamp * 1000) : (m.fecha ? new Date(m.fecha) : null);
        const fechaStr = ts ? ts.toLocaleString('es-EC', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit' }) : '—';
        const hayMedia = m.hasMedia || m.tiene_imagen || false;
        const mediaUrl = m.media ? m.media : null;

        // Determinar si tiene coordenadas (es un reporte con ubicación)
        const tieneUbi  = texto.includes('📍');
        const borderCls = tieneUbi ? 'border-l-[#128C7E]' : 'border-l-[#5A5A40]';
        const badgeCls  = tieneUbi ? 'bg-[#d4edda] text-[#1e7e34]' : 'bg-[#f5f2ed] text-[#5A5A40]';
        const badgeTxt  = tieneUbi ? '📍 Con Ubicación' : '💬 Mensaje';
        const imgIcon   = hayMedia ? '📸' : '📍';

        let imgPreview = '';
        if (mediaUrl) {
            imgPreview = `<div class="mt-2 rounded-lg overflow-hidden border border-[#e5e0d8] h-24 bg-[#f5f2ed]">
                            <img src="${mediaUrl}" class="w-full h-full object-cover" onerror="this.parentElement.style.display='none'">
                          </div>`;
        }

        card.className = `p-3 text-xs rounded-xl border border-l-4 shadow-sm bg-white font-mono break-words ${borderCls}`;
        card.innerHTML = `
            <div class="flex justify-between items-center mb-1">
                <span class="font-bold text-[10px] text-[#a39e93]">${fechaStr} · ${escapeHTML(autor)}</span>
                <span class="px-2 py-[2px] rounded text-[9px] font-bold uppercase ${badgeCls}">${badgeTxt}</span>
            </div>
            ${imgPreview}
            <p class="text-[#43413e] mt-2 whitespace-pre-wrap">${imgIcon} ${escapeHTML(texto) || '<sin texto>'}</p>
        `;
        listMsg.appendChild(card);
    });
}

function renderList(incidentes) {
    const listDiv = document.getElementById('incident-list');
    listDiv.innerHTML = '';
    
    incidentes.forEach(inc => {
        const card = document.createElement('div');
        card.className = 'bg-white p-4 rounded-2xl border border-[#e5e0d8] shadow-sm relative';
        
        let possibleDup = inc.posible_duplicado_de ? `<div class="px-2 py-1 mb-2 bg-[#ffecec] text-[#cf1322] text-[10px] font-bold rounded uppercase inline-block">⚠️ Posible duplicado de #${inc.posible_duplicado_de}</div>` : '';
        
        let colorCls = '';
        if (inc.urgencia === 'critica') colorCls = 'bg-[#ffecec] text-[#cf1322]';
        else if (inc.urgencia === 'alta') colorCls = 'bg-[#fff4e5] text-[#d48806]';
        else if (inc.urgencia === 'media') colorCls = 'bg-[#f0f2ff] text-[#4d5198]';
        else colorCls = 'bg-[#f0f9f0] text-[#28a745] border border-[#d4edda]';

        let estCls = '';
        if (inc.estado && inc.estado.startsWith('arreglado')) estCls = 'bg-[#f0f9f0] text-[#28a745]';
        else if (inc.estado === 'gestionado') estCls = 'bg-[#f0f2ff] text-[#4d5198]';
        else if (inc.estado === 'verificado') estCls = 'bg-[#fff4e5] text-[#d48806]';
        else if (inc.estado === 'stalled') estCls = 'bg-[#ffecec] text-[#cf1322] border border-[#cf1322]/20';
        else estCls = 'bg-[#f5f2ed] text-[#a39e93]';

        let estadoFormat = inc.estado ? inc.estado.replace(/_/g, ' ').toUpperCase() : 'INBOX';
        if (estadoFormat === 'REPORTADO') estadoFormat = 'INBOX';
        if (estadoFormat === 'PENDIENTE') estadoFormat = 'INBOX';
        if (estadoFormat === 'EN PROGRESO') estadoFormat = '🔧 GESTIONADO';
        if (estadoFormat === 'RESUELTO') estadoFormat = '✅ RESUELTO';
        if (estadoFormat === 'STALLED') estadoFormat = '⚠️ ESTANCADO';
        
        card.innerHTML = `
            ${possibleDup}
            <div class="flex justify-between items-start mb-2">
                <span class="px-2 py-0.5 ${colorCls} text-[10px] font-bold rounded uppercase">${inc.urgencia}</span>
                <span class="text-[10px] text-[#a39e93] font-medium">${inc.fecha_reporte ? inc.fecha_reporte.substring(11,16) : ''}</span>
            </div>
            <h3 class="font-bold text-sm text-[#2c2b29] mb-1">${escapeHTML(inc.nombre || ('#'+inc.id+' — '+inc.tipo_evento.replace(/_/g,' ').toUpperCase()))}</h3>
            <p class="text-xs text-[#6b6761] line-clamp-2 leading-relaxed mb-3">${escapeHTML(inc.descripcion || inc.ubicacion_texto || 'Sin descripción adicional.')}</p>
            <div class="flex flex-col gap-2 mb-3 border-b border-[#f5f2ed] pb-3">
                <div class="flex items-center gap-1.5">
                   <span class="text-[11px] font-medium text-[#5A5A40] truncate max-w-[300px]">📍 ${escapeHTML(inc.ubicacion_texto || 'Ubicación Desconocida')}</span>
                </div>
                <div class="flex items-center justify-between mt-1">
                    <span class="px-2 py-0.5 ${estCls} rounded text-[10px] font-bold uppercase">${estadoFormat}</span>
                    <span class="text-[10px] font-bold text-[#5A5A40]">💬 ${inc.reportes_agrupados} Mensajes</span>
                </div>
            </div>
        `;
        // Toda la tarjeta es clickable: pan al mapa + abrir panel de gestión
        card.style.cursor = 'pointer';
        card.onclick = (e) => {
            // Evitar activar si el usuario hizo click en el botón de duplicado
            if (e.target.closest('button')) return;
            showIncidentDetailById(inc.id);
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
    const afp = document.getElementById('audit-form-panel'); if(afp) afp.classList.add('hidden');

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
            const repRes = await fetch(_BOT_BASE + '/api/reportes');
            const repData = repRes.ok ? await repRes.json() : [];
            const repList = Array.isArray(repData) ? repData : (repData.reports || []);
            const repIdx  = repList.findIndex(r => String(r.id) === String(botId));
            
            if (repIdx >= 0) {
            res = await fetch(_BOT_BASE + `/api/reports/${repIdx + 1}/estado`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ estado })
                });
            } else {
                throw new Error('Reporte del bot no encontrado');
            }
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
            const repRes = await fetch(_BOT_BASE + '/api/reportes');
            const repData = repRes.ok ? await repRes.json() : [];
            const repList = Array.isArray(repData) ? repData : (repData.reports || []);
            const repIdx  = repList.findIndex(r => String(r.id) === String(botId));
            if (repIdx >= 0) {
                const nuevoEstado = isArchived ? 'reportado' : 'archivado';
                await fetch(_BOT_BASE + `/api/reports/${repIdx + 1}/estado`, {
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
    { value: 'bache',            label: '🕳️ Bache / Vía pública' },
    { value: 'fuga_agua',        label: '💧 Fuga de agua' },
    { value: 'poste_cables',     label: '💡 Alumbrado / Cables' },
    { value: 'alcantarilla',     label: '🚧 Alcantarilla / Desagüe' },
    { value: 'basura_escombros', label: '🗑️ Basura / Escombros' },
    { value: 'deslizamiento',    label: '⛰️ Derrumbe / Deslizamiento' },
    { value: 'crecida_quebrada', label: '🌊 Crecida / Inundación' },
    { value: 'animal_peligroso', label: '🐾 Animal peligroso' },
    { value: 'semaforo',         label: '🚥 Semáforo / Señal' },
    { value: 'arbol_caido',      label: '🌳 Árbol caído' },
    { value: 'incendio',         label: '🔥 Incendio' },
    { value: 'seguridad',        label: '🚨 Seguridad / Delincuencia' },
    { value: 'via_intransitable',label: '⛔ Vía intransitable' },
    { value: 'socavon',          label: '🌋 Socavón' },
    { value: 'infraestructura',  label: '🏗️ Infraestructura' },
    { value: 'otro',             label: '📋 Otro' },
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
                '<p class="text-xs text-[#43413e] leading-snug">' + escapeHTML(texto) + (item.texto && item.texto.length > 130 ? '...' : '') + '</p>' +
                (item.telefono ? '<p class="text-[9px] text-[#a39e93] mt-1">' + escapeHTML(item.telefono) + '</p>' : '') +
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
        const res = await fetch(_BOT_BASE + '/api/bot-state');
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
            const res = await fetch(_BOT_BASE + '/api/bot-state');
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

        function setFullscreen(isFullscreen) {
            const section = document.querySelector('section');
            let innerDiv = null;
            if(section) {
                innerDiv = section.querySelector('.bg-\\[\\#e5e0d8\\]');
            }
            
            if (isFullscreen) {
                sidebar.classList.add('hidden'); sidebar.classList.remove('flex');
                toggleBtn.innerHTML = '🔼 Mostrar Panel';
                if(section) section.classList.add('h-full');
                if(innerDiv) innerDiv.classList.add('h-full');
            } else {
                sidebar.classList.remove('hidden'); sidebar.classList.add('flex');
                toggleBtn.innerHTML = '🔽 Panel';
                if(section) section.classList.remove('h-full');
                if(innerDiv) innerDiv.classList.remove('h-full');
                sidebar.scrollIntoView({ behavior: 'smooth' });
            }
            setTimeout(() => { if(typeof map !== 'undefined' && map.invalidateSize) map.invalidateSize(); }, 300);
        }
        
        // Let's also make map click hide the sidebar if on mobile
        if (typeof map !== 'undefined' && map.on) {
            map.on('click', () => {
                if (window.innerWidth < 768 && !sidebar.classList.contains('hidden')) {
                    setFullscreen(true);
                }
            });
        }
        
        toggleBtn.addEventListener('click', () => {
            const isHidden = sidebar.classList.contains('hidden');
            setFullscreen(!isHidden);
        });
    }
});

// --- HERRAMIENTA VECINAL: EXPORTACIÓN DE OFICIOS INSTITUCIONALES PARA CIUDADANÍA ---
window.abrirModalOficioCiudadano = function() {
    const modal = document.getElementById('modal-exportar-pdf-ciudadano');
    if (modal) modal.style.display = 'flex';
};

window.cerrarModalOficioCiudadano = function() {
    const modal = document.getElementById('modal-exportar-pdf-ciudadano');
    if (modal) modal.style.display = 'none';
};

window.generarOficioCiudadano = function(targetIncId = null) {
    let incsToPrint = [];
    if (targetIncId) {
        const found = allIncidentes.find(i => String(i.id) === String(targetIncId));
        if (found) incsToPrint = [found];
    } else {
        const sector = document.getElementById('citizen-export-sector')?.value || 'all';
        const estado = document.getElementById('citizen-export-estado')?.value || 'all';
        incsToPrint = allIncidentes.filter(i => {
            const matchEstado = (estado === 'all') || (i.estado === estado) || (!i.estado && estado === 'pendiente');
            const txt = ((i.ubicacion_texto || '') + ' ' + (i.descripcion || '')).toUpperCase();
            const matchSector = (sector === 'all') || txt.includes(sector.toUpperCase());
            return matchEstado && matchSector;
        });
    }

    if (incsToPrint.length === 0) return alert('No hay reportes que coincidan con el filtro seleccionado.');

    const timestamp = new Date().toLocaleDateString('es-EC', { year: 'numeric', month: 'long', day: 'numeric' });
    
    const pagesHtml = incsToPrint.map((inc, idx) => {
        const catUpper = (inc.tipo_evento || 'INCIDENCIA').toUpperCase().replace(/_/g, ' ');
        const comp = getCompetencia(inc.lat, inc.lng, inc.ubicacion_texto) || { competencia: 'Municipio', observaciones: 'Competencia Vial General DMQ' };
        
        let targetEntidad = 'ALCALDÍA DEL DISTRITO METROPOLITANO DE QUITO / EPMOP';
        if (comp.competencia === 'Prefectura') targetEntidad = 'GOBIERNO AUTÓNOMO DESCENTRALIZADO PROVINCIAL DE PINCHINCHA (PREFECTURA)';
        else if (comp.competencia === 'GAD') targetEntidad = 'GAD PARROQUIAL DE SAN ANTONIO DE PICHINCHA';
        else if (comp.competencia === 'Privada') targetEntidad = 'ADMINISTRACIÓN DE URBANIZACIÓN / VÍA PRIVADA';

        const latVal = (inc.lat || 0).toFixed(5);
        const lngVal = (inc.lng || 0).toFixed(5);
        const mapsLink = inc.maps_url || `https://www.google.com/maps?q=${latVal},${lngVal}`;

        return `
        <div class="oficio-page">
            <table class="header-tbl">
                <tr>
                    <td style="width:70px"><div class="logo">SAR</div></td>
                    <td>
                        <div class="title">SAN ANTONIO RESPONDE &middot; PLATAFORMA VECINAL</div>
                        <div class="subtitle">SAN ANTONIO DE PICHINCHA &middot; QUITO, ECUADOR</div>
                    </td>
                    <td style="text-align:right">
                        <div style="font-size:10px; font-weight:bold; color:#5A5A40">OFICIO N° SAR-2026-${String(inc.id).padStart(4,'0')}</div>
                        <div style="font-size:9px; color:#888">${timestamp}</div>
                    </td>
                </tr>
            </table>

            <div class="meta-box">
                <table>
                    <tr><td><b>DIRIGIDO A:</b></td><td><b>${targetEntidad}</b></td></tr>
                    <tr><td><b>COMPETENCIA:</b></td><td>${comp.competencia.toUpperCase()} (${comp.observaciones})</td></tr>
                    <tr><td><b>ASUNTO:</b></td><td>SOLICITUD URGENTE DE INTERVENCIÓN PARA REPARACIÓN DE ${catUpper} EN SAN ANTONIO DE PICHINCHA</td></tr>
                </table>
            </div>

            <p>De nuestra consideración:</p>
            <p>Por medio del presente documento, los ciudadanos y vecinos organizados de San Antonio de Pichincha hacemos llegar a su conocimiento la novedad técnica registrada en el sistema comunitario <b>San Antonio Responde</b> referente a <b>${catUpper}</b>:</p>

            <table class="data-tbl">
                <tr><th>ID Reporte</th><td>#${inc.id}</td><th>Categoría</th><td>${catUpper}</td></tr>
                <tr><th>Ubicación</th><td colspan="3">${escapeHTML(inc.ubicacion_texto || 'San Antonio de Pichincha')}</td></tr>
                <tr><th>Coordenadas GPS</th><td>${latVal}, ${lngVal}</td><th>Enlace Satelital</th><td><a href="${mapsLink}" target="_blank">${mapsLink}</a></td></tr>
                <tr><th>Nivel de Urgencia</th><td><b>${(inc.urgencia || 'media').toUpperCase()}</b></td><th>Estado Actual</th><td>${(inc.estado || 'pendiente').toUpperCase()}</td></tr>
            </table>

            <p><b>DESCRIPCIÓN DE LA NOVEDAD EN CAMPO:</b><br>${escapeHTML(inc.descripcion || 'Se solicita la inspección técnica e intervención oportuna por parte de la cuadrilla municipal.')}</p>

            <div class="signature-box">
                <div class="sig-line">
                    <b>Firma del Ciudadano / Dirigencia Barrial</b><br>
                    C.I.: ___________________________<br>
                    Teléfono: _______________________
                </div>
                <div class="sig-line">
                    <b>Sello de Recepción Institución</b><br>
                    Fecha: _____ / _____ / 2026<br>
                    Hora: _____:_____
                </div>
            </div>

            <div class="footer-note">
                Documento generado por la Plataforma Vecinal San Antonio Responde (sanantonioresponde.org) &middot; Válido para trámites del COOTAD.
            </div>
        </div>
        `;
    }).join('');

    const fullHtml = `
    <!DOCTYPE html>
    <html lang="es">
    <head>
    <meta charset="UTF-8">
    <title>Oficio Oficial para Instituciones - San Antonio Responde</title>
    <style>
        body { font-family: 'Helvetica Neue', Arial, sans-serif; background: #f4f4f4; margin: 0; padding: 20px; }
        .oficio-page { background: #fff; max-width: 21cm; margin: 0 auto 30px auto; padding: 2cm; border-radius: 8px; box-shadow: 0 4px 15px rgba(0,0,0,0.1); box-sizing: border-box; page-break-after: always; }
        .header-tbl { width: 100%; border-bottom: 2px solid #5A5A40; padding-bottom: 12px; margin-bottom: 20px; }
        .logo { width: 55px; height: 55px; background: #5A5A40; color: white; border-radius: 50%; display: flex; align-items: center; justify-content: center; font-weight: 900; font-size: 18px; }
        .title { font-size: 14px; font-weight: 900; color: #2c2b29; }
        .subtitle { font-size: 9px; font-weight: 700; color: #5A5A40; letter-spacing: 1px; }
        .meta-box { background: #f9f9f6; border-left: 4px solid #5A5A40; padding: 12px; margin-bottom: 20px; font-size: 11px; }
        .meta-box td { padding: 3px 6px; }
        p { font-size: 11px; line-height: 1.6; color: #333; }
        .data-tbl { width: 100%; border-collapse: collapse; margin: 15px 0; font-size: 10px; }
        .data-tbl th, .data-tbl td { border: 1px solid #ddd; padding: 8px; text-align: left; }
        .data-tbl th { background: #f5f2ed; font-weight: 700; color: #43413e; }
        .signature-box { margin-top: 50px; display: flex; justify-content: space-between; }
        .sig-line { width: 42%; border-top: 1px solid #333; padding-top: 6px; font-size: 10px; text-align: center; }
        .footer-note { margin-top: 40px; border-top: 1px solid #eee; padding-top: 8px; font-size: 8px; color: #999; text-align: center; }
        .btn-print-floating { position: fixed; top: 20px; right: 20px; background: #10b981; color: white; border: none; padding: 14px 24px; border-radius: 100px; font-weight: 900; cursor: pointer; box-shadow: 0 10px 25px rgba(16,185,129,0.4); font-size: 13px; }
        @media print { .btn-print-floating { display: none; } body { background: white; padding: 0; } .oficio-page { box-shadow: none; margin: 0; padding: 1.5cm; } }
    </style>
    </head>
    <body>
        <button class="btn-print-floating" onclick="window.print()">🖨️ Imprimir / Guardar en PDF</button>
        ${pagesHtml}
    </body>
    </html>
    `;

    const printWin = window.open('', '_blank');
    if (printWin) {
        printWin.document.write(fullHtml);
        printWin.document.close();
    } else {
        alert('Por favor permite las ventanas emergentes en tu navegador para ver e imprimir el Oficio PDF.');
    }
};

