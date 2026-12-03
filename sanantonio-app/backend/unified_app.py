"""
unified_app.py — SAR API Unificado para Cloud Run
San Antonio Responde 4.0 — sanantonioresponde.org

Consolida: Seguridad (Policía), Bomberos, Competencias, IA Kernel, Webhook
Puerto: 8080 (Cloud Run standard)
"""

import os
import sys
import io
import json
import base64
import functools
from datetime import datetime, timedelta
from flask import Flask, request, jsonify, Response, render_template
from flask_cors import CORS

# Fix encoding Windows
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

import models
import location_extractor
import deduplication
from crypto_utils import encrypt_field, decrypt_field
from ia_kernel_inline import parse_message_ia, organize_messages_ia

# ── ORÍGENES PERMITIDOS ────────────────────────────────────────────────────
ALLOWED_ORIGINS = [
    'https://sanantonioresponde.org',
    'https://www.sanantonioresponde.org',
    'https://your-app.web.app',
    'https://your-firebase-project-2.firebaseapp.com',
    'https://your-app-alt.web.app',
    'https://your-firebase-project.firebaseapp.com',
    'http://localhost:2000',   # dev local
    'http://localhost:3000',
]


app = Flask(
    __name__,
    template_folder=os.path.join(os.path.dirname(__file__), 'templates')
)
app.debug = (os.environ.get('FLASK_ENV') == 'development') and (os.environ.get('FLASK_DEBUG', 'False').lower() == 'true')
app.config['DEBUG'] = app.debug
app.secret_key = os.environ.get('FLASK_SECRET_KEY', os.urandom(24).hex())
CORS(app, origins=ALLOWED_ORIGINS, supports_credentials=True)

models.init_db()

# ── CREDENCIALES (Seguras en Producción, Fallback en Desarrollo) ────────────
IS_DEV = os.environ.get('FLASK_ENV') == 'development' or app.debug

if IS_DEV:
    SEGURIDAD_USER     = os.environ.get('SEGURIDAD_USER', 'policia')
    SEGURIDAD_PASSWORD = os.environ.get('SEGURIDAD_PASSWORD', 'SAR_Policia_2026!')
    BOMBEROS_USER      = os.environ.get('BOMBEROS_USER', 'bomberos')
    BOMBEROS_PASSWORD  = os.environ.get('BOMBEROS_PASSWORD', 'SAR_Bomberos_2026!')
    VIF_ADMIN_USER     = os.environ.get('VIF_ADMIN_USER', 'admin_vif')
    VIF_ADMIN_PASSWORD = os.environ.get('VIF_ADMIN_PASSWORD', 'SAR_VIF_Admin_2026!')
    SAR_ADMIN_USER     = os.environ.get('ADMIN_USER', 'admin')
    SAR_ADMIN_PASSWORD = os.environ.get('ADMIN_PASS', 'sanantonio2026')
else:
    SEGURIDAD_USER     = os.environ.get('SEGURIDAD_USER')
    SEGURIDAD_PASSWORD = os.environ.get('SEGURIDAD_PASSWORD')
    BOMBEROS_USER      = os.environ.get('BOMBEROS_USER')
    BOMBEROS_PASSWORD  = os.environ.get('BOMBEROS_PASSWORD')
    VIF_ADMIN_USER     = os.environ.get('VIF_ADMIN_USER')
    VIF_ADMIN_PASSWORD = os.environ.get('VIF_ADMIN_PASSWORD')
    SAR_ADMIN_USER     = os.environ.get('ADMIN_USER')
    SAR_ADMIN_PASSWORD = os.environ.get('ADMIN_PASS')

TIPOS_BOMBEROS = {
    'incendio', 'fuga_gas', 'rescate', 'accidente',
    'explosion', 'derrumbe', 'deslizamiento', 'crecida_quebrada',
    'arbol_caido', 'via_intransitable'
}

# ── COMPETENCIAS — LIBRERÍA LEGAL ──────────────────────────────────────────
LEGAL_LIBRARY = {
    'CONSTITUCION': {
        'ART_264': 'Competencia exclusiva municipal: Planificar, construir y mantener la vialidad urbana.',
        'ART_267': 'Competencia exclusiva parroquial: Planificar y mantener vialidad parroquial y vecinal.',
    },
    'COOTAD': {
        'ART_55': 'Competencias municipales: Mantener la vialidad urbana.',
        'ART_67': 'Competencias parroquiales: Mantener vialidad vecinal.',
        'ART_186': 'Prohibición de inversión en bienes ajenos al dominio público.',
    },
}

# ── HELPERS AUTH ───────────────────────────────────────────────────────────
def _parse_basic_auth(auth_header):
    if not auth_header or not auth_header.startswith('Basic '):
        return None, None
    try:
        creds = base64.b64decode(auth_header[6:]).decode('utf-8')
        user, pwd = creds.split(':', 1)
        return user, pwd
    except Exception:
        return None, None


def _make_auth_decorator(user_env, pass_env, realm):
    def decorator(f):
        @functools.wraps(f)
        def decorated(*args, **kwargs):
            u, p = _parse_basic_auth(request.headers.get('Authorization'))
            if not user_env or not pass_env or u != user_env or p != pass_env:
                return Response('Acceso denegado: Credenciales no configuradas o incorrectas', 401,
                                {'WWW-Authenticate': f'Basic realm="{realm}"',
                                 'Access-Control-Allow-Origin': request.headers.get('Origin', '*')})
            return f(*args, **kwargs)
        return decorated
    return decorator


require_seguridad = _make_auth_decorator(SEGURIDAD_USER, SEGURIDAD_PASSWORD, 'SAR Policía')
require_bomberos  = _make_auth_decorator(BOMBEROS_USER,  BOMBEROS_PASSWORD,  'SAR Bomberos')
require_vif_admin = _make_auth_decorator(VIF_ADMIN_USER, VIF_ADMIN_PASSWORD,  'SAR VIF Admin')
require_admin     = _make_auth_decorator(SAR_ADMIN_USER, SAR_ADMIN_PASSWORD,  'SAR Admin')


# ══════════════════════════════════════════════════════════════════════════
# ── HEALTH ────────────────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
@app.route('/health')
def health():
    return jsonify({'status': 'ok', 'service': 'sarapi', 'version': '4.0',
                    'timestamp': datetime.now().isoformat()})


# ══════════════════════════════════════════════════════════════════════════
# ── API PÚBLICA ───────────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════

# ── DATOS GEO ESTÁTICOS (redirige a Firebase Hosting) ─────────────────────
from flask import redirect as flask_redirect
FIRE_STATIC = 'https://sanantonioresponde.org'

@app.route('/roads')
def serve_roads():
    return flask_redirect(f'{FIRE_STATIC}/data/processed/san_antonio_roads.json', 302)

@app.route('/boundary')
def serve_boundary():
    return flask_redirect(f'{FIRE_STATIC}/data/processed/san_antonio_boundary.json', 302)

@app.route('/rules')
def serve_rules():
    return flask_redirect(f'{FIRE_STATIC}/data/processed/competencia_rules.json', 302)


@app.route('/api/incidentes/add_manual', methods=['POST'])
def add_manual():
    data = request.json or {}
    tipo_evento     = data.get('tipo_evento', 'otro')
    lat             = data.get('lat')
    lng             = data.get('lng')
    ubicacion_texto = data.get('ubicacion_texto', '')
    numero          = data.get('numero_reportante', '')
    ttl_hours       = models.get_ttl_hours(tipo_evento)
    expira_en       = (datetime.now() + timedelta(hours=ttl_hours)).isoformat()
    contacto_enc    = encrypt_field(numero) if numero else None

    candidato_id, accion = deduplication.es_mismo_incidente(lat, lng, tipo_evento, ubicacion_texto)
    conn = models.get_db_connection()
    if accion == 'auto':
        conn.execute('UPDATE incidentes SET reportes_agrupados = reportes_agrupados + 1 WHERE id = ?', (candidato_id,))
        conn.commit()
        conn.close()
        return jsonify({'success': True, 'id': candidato_id, 'agrupado': True})

    fecha_reporte = datetime.now().isoformat()
    posible_dup   = candidato_id if accion == 'revisar' else None
    conn.execute('''
        INSERT INTO incidentes
            (tipo_evento, ubicacion_texto, lat, lng, urgencia, descripcion,
             foto_url, expira_en, fecha_reporte, estado, reportes_agrupados,
             origen, posible_duplicado_de, numero_contacto_enc)
        VALUES (?,?,?,?,?,?,?,?,?,'pendiente',1,'whatsapp',?,?)
    ''', (tipo_evento, ubicacion_texto, lat, lng,
          data.get('urgencia', 'media'), data.get('descripcion', ''),
          data.get('foto_url', ''), expira_en, fecha_reporte,
          posible_dup, contacto_enc))
    new_id = conn.execute('SELECT last_insert_rowid()').fetchone()[0]
    conn.commit()
    conn.close()
    return jsonify({'success': True, 'id': new_id, 'agrupado': False})


@app.route('/api/incidentes/<int:id>/estado', methods=['PUT'])
def update_estado(id):
    data         = request.json or {}
    nuevo_estado = data.get('estado')
    valid = {'pendiente','en_progreso','gestionado','arreglado_comunidad',
             'arreglado_municipio','stalled','archivado','falso','expirado'}
    if nuevo_estado not in valid:
        return jsonify({'error': 'Estado inválido'}), 400
    fecha_sol = datetime.now().isoformat() if nuevo_estado.startswith('arreglado') else None
    conn = models.get_db_connection()
    conn.execute('UPDATE incidentes SET estado=?, fecha_solucion=? WHERE id=?',
                 (nuevo_estado, fecha_sol, id))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/api/incidentes/<int:id>/agrupar', methods=['POST'])
def agrupar(id):
    conn = models.get_db_connection()
    conn.execute('UPDATE incidentes SET reportes_agrupados = reportes_agrupados + 1 WHERE id=?', (id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


# ══════════════════════════════════════════════════════════════════════════
# ── MÓDULO SEGURIDAD / POLICÍA ────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
@app.route('/api/seguridad/incidentes', methods=['GET'])
@require_seguridad
def get_incidentes_seguridad():
    conn = models.get_db_connection()
    rows = conn.execute('''
        SELECT id, tipo_evento, subtipo, ubicacion_texto, lat, lng,
               descripcion, urgencia, estado, reportes_agrupados,
               fecha_reporte, expira_en, foto_url, numero_contacto_enc
        FROM incidentes
        WHERE tipo_evento IN ('robo','asalto','sospechoso','libador','seguridad','violencia','otro_seguridad')
          AND estado NOT IN ('archivado','falso','expirado')
        ORDER BY fecha_reporte DESC LIMIT 200
    ''').fetchall()
    conn.close()
    result = []
    for r in rows:
        d    = dict(r)
        enc  = d.pop('numero_contacto_enc', None)
        d['contacto'] = decrypt_field(enc) if enc else None
        result.append(d)
    return jsonify(result)


# ══════════════════════════════════════════════════════════════════════════
# ── MÓDULO VIF (ADMIN) ────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
@app.route('/api/vif', methods=['GET'])
@require_vif_admin
def get_vif():
    conn = models.get_db_connection()
    rows = conn.execute('''
        SELECT id, fecha_reporte, expira_en, lat, lng, ubicacion_texto,
               urgencia, estado, victima_enc, agresor_enc,
               contacto_enc, descripcion_enc, notas_admin_enc
        FROM vif_reports ORDER BY fecha_reporte DESC
    ''').fetchall()
    conn.close()
    result = []
    for r in rows:
        d = dict(r)
        d['victima']     = decrypt_field(d.pop('victima_enc', ''))
        d['agresor']     = decrypt_field(d.pop('agresor_enc', ''))
        d['contacto']    = decrypt_field(d.pop('contacto_enc', ''))
        d['descripcion'] = decrypt_field(d.pop('descripcion_enc', ''))
        d['notas_admin'] = decrypt_field(d.pop('notas_admin_enc', ''))
        result.append(d)
    return jsonify(result)


@app.route('/api/vif', methods=['POST'])
@require_vif_admin
def create_vif():
    data      = request.json or {}
    ttl_hours = models.get_ttl_hours('vif')
    expira_en = (datetime.now() + timedelta(hours=ttl_hours)).isoformat()
    conn = models.get_db_connection()
    conn.execute('''
        INSERT INTO vif_reports
            (fecha_reporte, expira_en, lat, lng, ubicacion_texto, urgencia,
             victima_enc, agresor_enc, contacto_enc, descripcion_enc)
        VALUES (?,?,?,?,?,?,?,?,?,?)
    ''', (datetime.now().isoformat(), expira_en,
          data.get('lat'), data.get('lng'), data.get('ubicacion_texto'),
          data.get('urgencia', 'alta'),
          encrypt_field(data.get('victima', '')),
          encrypt_field(data.get('agresor', '')),
          encrypt_field(data.get('contacto', '')),
          encrypt_field(data.get('descripcion', ''))))
    new_id = conn.execute('SELECT last_insert_rowid()').fetchone()[0]
    conn.commit()
    conn.close()
    return jsonify({'success': True, 'id': new_id})


# ══════════════════════════════════════════════════════════════════════════
# ── MÓDULO BOMBEROS ───────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
@app.route('/api/bomberos/incidentes', methods=['GET'])
@require_bomberos
def get_incidentes_bomberos():
    tipos_sql = ','.join(f"'{t}'" for t in TIPOS_BOMBEROS)
    conn = models.get_db_connection()
    rows = conn.execute(f'''
        SELECT id, tipo_evento, subtipo, ubicacion_texto, lat, lng,
               descripcion, urgencia, estado, reportes_agrupados,
               fecha_reporte, expira_en, foto_url
        FROM incidentes
        WHERE tipo_evento IN ({tipos_sql})
          AND estado NOT IN ('archivado','falso','expirado')
        ORDER BY
            CASE urgencia WHEN 'critica' THEN 1 WHEN 'alta' THEN 2
                          WHEN 'media' THEN 3 ELSE 4 END,
            fecha_reporte DESC
        LIMIT 100
    ''').fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route('/api/bomberos/incidentes/<int:id>/estado', methods=['PUT'])
@require_bomberos
def update_estado_bomberos(id):
    data         = request.json or {}
    nuevo_estado = data.get('estado', 'gestionado')
    conn = models.get_db_connection()
    conn.execute('UPDATE incidentes SET estado=? WHERE id=?', (nuevo_estado, id))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


# ══════════════════════════════════════════════════════════════════════════
# ── MÓDULO COMPETENCIAS ───────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
import os as _os

RULES_PATH = _os.path.join(_os.path.dirname(__file__), '..', '..', 'public', 'data', 'processed', 'competencia_rules.json')


@app.route('/api/competencias/rules', methods=['GET'])
def get_rules():
    try:
        if _os.path.exists(RULES_PATH):
            with open(RULES_PATH, 'r', encoding='utf-8') as f:
                return jsonify(json.load(f))
        return jsonify({'roads': []})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


@app.route('/api/competencias/save-rule', methods=['POST'])
def save_rule():
    try:
        body = request.json or {}
        road_id, road_name = body.get('roadId'), body.get('roadName', '')
        competencia, notes  = body.get('competencia'), body.get('notes', '')
        data = {'roads': []}
        if _os.path.exists(RULES_PATH):
            with open(RULES_PATH, 'r', encoding='utf-8') as f:
                data = json.load(f)
        idx = next((i for i, r in enumerate(data['roads']) if r['id'] == road_id), -1)
        entry = {'id': road_id, 'name': road_name.upper() if road_name else '', 'competencia': competencia, 'notes': notes}
        if idx > -1:
            data['roads'][idx] = {**data['roads'][idx], **entry}
        else:
            data['roads'].append(entry)
        with open(RULES_PATH, 'w', encoding='utf-8') as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
        return jsonify({'success': True})
    except Exception as e:
        return jsonify({'success': False, 'error': str(e)}), 500


@app.route('/api/competencias/investigate', methods=['POST'])
def investigate():
    try:
        body        = request.json or {}
        road_id     = body.get('roadId', '')
        road_name   = (body.get('roadName') or '').upper()
        dtype       = body.get('dtype', '')
        nomenclatura = (body.get('nomenclatura') or '').upper()
        is_osm      = str(road_id).startswith('OSM-')

        comp, notes, confianza = 'GAD', '', 50

        if is_osm or 'GATE' in str(road_id):
            comp, confianza = 'Privada', 99
            notes = '[CLASIFICACIÓN - RÉGIMEN PRIVADO]\n1. Vía fuera del catálogo municipal de uso público.\n2. RIESGO LEGAL (CONTRALORÍA Art. 31): inversión constituye malversación.\n3. BASE: Art. 186 COOTAD.'
        elif 'MANUEL CORDOVA' in road_name or 'VIA A CALACALI' in road_name:
            comp, confianza = 'Prefectura', 99
            notes = '[CLASIFICACIÓN - RED PROVINCIAL]\n1. Eje intercantonal/interparroquial.\n2. BASE: Art. 42(b) COOTAD — Competencia exclusiva GAD Provincial Pichincha.'
        elif dtype in ('Avenida', 'Autopista') or road_name in ('SIMON BOLIVAR', 'EQUINOCCIAL', 'REINO DE QUITO', '13 DE JUNIO', 'MARISCAL SUCRE'):
            comp, confianza = 'Municipio', 99
            notes = '[CLASIFICACIÓN - EJE METROPOLITANO]\n1. Vía colectora/arterial principal DMQ.\n2. BASE: Art. 8 Ley Régimen DMQ + Art. 55 COOTAD.\n3. Jurisdicción EPMMOP (Municipio).'
        elif nomenclatura and (nomenclatura[0] in ('E', 'N', 'S') or nomenclatura[:2] == 'OE'):
            comp, confianza = 'Municipio', 90
            notes = '[CLASIFICACIÓN - VIALIDAD URBANA DMQ]\n1. Vía con nomenclatura alfanumérica DMQ consolidada.\n2. BASE: Art. 55 COOTAD — Adm. Zonal La Delicia.'
        else:
            private_kw = ['PAMPA', 'CONJUNTO', 'URBANIZACION', 'URB.', 'PRIVAD', 'CONDOMINIO', 'CLUB', 'HACIENDA', 'QUINTA', 'VILLA', 'RESIDENCIAL', 'LOMAS', 'BOSQUE', 'JARDIN']
            if any(k in road_name for k in private_kw) and not nomenclatura:
                comp, confianza = 'Privada', 95
                notes = '[CLASIFICACIÓN SUGERIDA - VERIFICAR]\n1. Denominación típica de propiedad horizontal.\n2. ADVERTENCIA: Art. 264 Constitución impide inversión en bienes privados.\n3. Comprobar cerramiento/garita antes de asignar presupuesto.'
            else:
                comp, confianza = 'GAD', 85
                notes = '[CLASIFICACIÓN - VIALIDAD PARROQUIAL]\n1. Vía local/vecinal rural.\n2. BASE: Art. 67(b) COOTAD — Competencia GAD Parroquial San Antonio.'

        return jsonify({'competencia': comp, 'notes': notes, 'confianza': confianza})
    except Exception as e:
        return jsonify({'error': str(e)}), 500


# ══════════════════════════════════════════════════════════════════════════
# ── WEBHOOK (Bot WhatsApp → Backend) ─────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
@app.route('/webhook', methods=['POST'])
def webhook():
    data = request.json
    if not data:
        return jsonify({'error': 'No data'}), 400

    texto           = data.get('texto', '')
    imagen_bytes    = data.get('imagen_bytes')
    numero_reportante = data.get('numero_reportante', '')

    if not texto and not imagen_bytes:
        return jsonify({'error': 'Empty message'}), 400

    lat, lng, _ = location_extractor.extraer_coordenadas(texto)
    if lat is not None:
        texto += f'\n[COORDENADAS EXTRAÍDAS: lat={lat}, lng={lng}]'

    parsed_data = parse_message_ia(texto, imagen_bytes)
    if not parsed_data.get('es_reporte', False):
        return jsonify({'es_reporte': False})

    tipo_evento     = parsed_data.get('tipo_evento', 'otro')
    subtipo         = parsed_data.get('subtipo', '')
    ubicacion_texto = parsed_data.get('ubicacion_texto', '')
    descripcion     = parsed_data.get('descripcion_hechos', '')
    urgencia        = parsed_data.get('urgencia', 'baja')
    coord_dict      = parsed_data.get('coordenadas', {})
    p_lat = coord_dict.get('lat') or None
    p_lng = coord_dict.get('lng') or None

    fecha_reporte = datetime.now().isoformat()
    ttl_hours     = models.get_ttl_hours(tipo_evento)
    expira_en     = (datetime.now() + timedelta(hours=ttl_hours)).isoformat()
    contacto_enc  = encrypt_field(numero_reportante) if numero_reportante else None

    candidato_id, accion = deduplication.es_mismo_incidente(p_lat, p_lng, tipo_evento, ubicacion_texto)
    conn = models.get_db_connection()

    if accion == 'auto':
        conn.execute('UPDATE incidentes SET reportes_agrupados = reportes_agrupados + 1 WHERE id = ?', (candidato_id,))
        conn.commit()
        conn.close()
        return jsonify({'agrupado': True, 'id': candidato_id})

    posible_dup = candidato_id if accion == 'revisar' else None
    conn.execute('''
        INSERT INTO incidentes
            (tipo_evento, subtipo, ubicacion_texto, lat, lng,
             descripcion, urgencia, fecha_reporte, expira_en,
             estado, reportes_agrupados, origen, posible_duplicado_de, numero_contacto_enc)
        VALUES (?,?,?,?,?,?,?,?,?,'pendiente',1,'automatico',?,?)
    ''', (tipo_evento, subtipo, ubicacion_texto, p_lat, p_lng,
          descripcion, urgencia, fecha_reporte, expira_en,
          posible_dup, contacto_enc))
    new_id = conn.execute('SELECT last_insert_rowid()').fetchone()[0]

    # ── Persistir también en mensajes_raw ─────────────────────────────
    import time as _t
    try:
        conn.execute('''
            INSERT OR IGNORE INTO mensajes_raw
                (waha_msg_id, timestamp, fecha_reporte, numero, body,
                 tipo_evento, ubicacion_texto, lat, lng, urgencia,
                 descripcion, estado, origen, incidente_id)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,\'pendiente\',\'webhook\',?)
        ''', (data.get('msg_id', f'legacy-{int(_t.time())}'),
              int(_t.time()), fecha_reporte, numero_reportante, texto,
              tipo_evento, ubicacion_texto, p_lat, p_lng,
              urgencia, descripcion, new_id))
    except Exception:
        pass

    conn.commit()
    conn.close()
    return jsonify({'nuevo': True, 'id': new_id, 'tipo': tipo_evento})


# ══════════════════════════════════════════════════════════════════════════
# ── IA KERNEL ─────────────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════
@app.route('/api/organize', methods=['POST'])
def organize_stream():
    data = request.json
    if not data or 'messages' not in data:
        return jsonify({'error': 'No messages'}), 400
    result = organize_messages_ia(data['messages'])
    if not result:
        return jsonify({'error': 'IA Kernel no disponible'}), 500
    return jsonify(result)


@app.route('/api/ia/parse', methods=['POST'])
def ia_parse():
    data    = request.json or {}
    result  = parse_message_ia(data.get('texto', ''), data.get('imagen_b64'))
    return jsonify(result)


# ══════════════════════════════════════════════════════════════════════════
# ── ADMIN — Incidentes extendidos ────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════

@app.route('/api/incidentes', methods=['GET'])
def get_incidentes_admin():
    """Incidentes con soporte includeArchived. Filtra VIF en modo público."""
    include_archived = request.args.get('includeArchived', 'false').lower() == 'true'
    # Detectar si viene con credenciales de admin
    u, p = _parse_basic_auth(request.headers.get('Authorization'))
    is_admin = (u == SAR_ADMIN_USER and p == SAR_ADMIN_PASSWORD)
    conn = models.get_db_connection()
    if include_archived and is_admin:
        rows = conn.execute('SELECT * FROM incidentes ORDER BY fecha_reporte DESC').fetchall()
    elif is_admin:
        rows = conn.execute(
            "SELECT * FROM incidentes WHERE estado NOT IN ('archivado','falso','expirado') ORDER BY fecha_reporte DESC"
        ).fetchall()
    else:
        # Público: sin VIF, sin archivados
        rows = conn.execute("""
            SELECT id, tipo_evento, subtipo, ubicacion_texto, lat, lng,
                   descripcion, urgencia, estado, reportes_agrupados,
                   origen, fecha_reporte, fecha_solucion, expira_en, foto_url
            FROM incidentes
            WHERE estado NOT IN ('archivado','falso','expirado')
              AND tipo_evento NOT IN ('vif','violencia_intrafamiliar')
            ORDER BY fecha_reporte DESC
        """).fetchall()
    conn.close()
    result = []
    for r in rows:
        d = dict(r)
        enc = d.pop('numero_contacto_enc', None)
        d['contacto'] = decrypt_field(enc) if enc else None
        result.append(d)
    return jsonify(result)



@app.route('/api/incidentes/<int:id>/separar', methods=['POST'])
@require_admin
def separar_incidente(id):
    conn = models.get_db_connection()
    conn.execute('UPDATE incidentes SET posible_duplicado_de=NULL WHERE id=?', (id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/api/incidentes/<int:id>/archive', methods=['POST'])
@require_admin
def archive_incidente(id):
    conn = models.get_db_connection()
    conn.execute("UPDATE incidentes SET estado='archivado' WHERE id=?", (id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/api/incidentes/<int:id>/audit', methods=['POST'])
@require_admin
def audit_incidente(id):
    data = request.json or {}
    conn = models.get_db_connection()
    fields, vals = [], []
    for key in ('lat', 'lng', 'ubicacion_texto', 'descripcion', 'foto_url'):
        if key in data:
            fields.append(f'{key}=?')
            vals.append(data[key])
    if fields:
        vals.append(id)
        conn.execute(f"UPDATE incidentes SET {', '.join(fields)} WHERE id=?", vals)
        conn.commit()
    conn.close()
    return jsonify({'success': True})


# ══════════════════════════════════════════════════════════════════════════
# ── REPORTES (mensajes procesados del bot) ────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════

@app.route('/api/reportes', methods=['GET'])
def get_reportes():
    """Devuelve mensajes del bot (tabla mensajes_raw si existe, si no vacío)."""
    try:
        conn = models.get_db_connection()
        rows = conn.execute(
            'SELECT * FROM mensajes_raw ORDER BY timestamp DESC LIMIT 200'
        ).fetchall()
        conn.close()
        return jsonify([dict(r) for r in rows])
    except Exception:
        return jsonify([])


@app.route('/api/reports/<int:id>/estado', methods=['PUT'])
@require_admin
def update_reporte_estado(id):
    data = request.json or {}
    try:
        conn = models.get_db_connection()
        conn.execute('UPDATE mensajes_raw SET estado=? WHERE id=?',
                     (data.get('estado'), id))
        conn.commit()
        conn.close()
    except Exception:
        pass
    return jsonify({'success': True})


@app.route('/api/reports/<int:id>/nota', methods=['PUT'])
@require_admin
def update_reporte_nota(id):
    data = request.json or {}
    try:
        conn = models.get_db_connection()
        conn.execute('UPDATE mensajes_raw SET nota=? WHERE id=?',
                     (data.get('nota', ''), id))
        conn.commit()
        conn.close()
    except Exception:
        pass
    return jsonify({'success': True})


@app.route('/api/reports/<int:id>/foto', methods=['PUT'])
@require_admin
def update_reporte_foto(id):
    data = request.json or {}
    try:
        conn = models.get_db_connection()
        conn.execute('UPDATE mensajes_raw SET foto_url=? WHERE id=?',
                     (data.get('foto_url', ''), id))
        conn.commit()
        conn.close()
    except Exception:
        pass
    return jsonify({'success': True})


# ══════════════════════════════════════════════════════════════════════════
# ── BOT STATE & MENSAJES ──────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════

@app.route('/api/bot-state', methods=['GET'])
def get_bot_state():
    """Estado del bot WhatsApp (en cloud, el bot es externo)."""
    return jsonify({
        'estado': 'cloud',
        'connected': True,
        'info': 'Bot operando via webhook externo'
    })


@app.route('/api/mensajes', methods=['GET'])
def get_mensajes():
    """Mensajes raw del bot desde la base de datos."""
    try:
        conn = models.get_db_connection()
        rows = conn.execute(
            'SELECT * FROM mensajes_raw ORDER BY timestamp DESC LIMIT 500'
        ).fetchall()
        conn.close()
        return jsonify([dict(r) for r in rows])
    except Exception:
        return jsonify([])


# ══════════════════════════════════════════════════════════════════════════
# ── PENDIENTES ───────────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════

@app.route('/api/pendientes', methods=['GET'])
def get_pendientes():
    try:
        conn = models.get_db_connection()
        rows = conn.execute(
            "SELECT * FROM incidentes WHERE estado='pendiente' ORDER BY fecha_reporte DESC"
        ).fetchall()
        conn.close()
        return jsonify([dict(r) for r in rows])
    except Exception:
        return jsonify([])


@app.route('/api/pendientes/<int:id>/clasificar', methods=['POST'])
@require_admin
def clasificar_pendiente(id):
    data = request.json or {}
    conn = models.get_db_connection()
    conn.execute("UPDATE incidentes SET estado='gestionado', tipo_evento=? WHERE id=?",
                 (data.get('tipo_evento', 'otro'), id))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/api/pendientes/<int:id>/clasificar', methods=['DELETE'])
@require_admin
def descartar_pendiente(id):
    conn = models.get_db_connection()
    conn.execute("UPDATE incidentes SET estado='archivado' WHERE id=?", (id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


# ══════════════════════════════════════════════════════════════════════════
# ── ADMIN UTILS ───────────────────────────────────────────────────────────
# ══════════════════════════════════════════════════════════════════════════

@app.route('/api/admin/clear', methods=['POST'])
@require_admin
def admin_clear():
    """Borra todos los incidentes (solo admin)."""
    conn = models.get_db_connection()
    conn.execute('DELETE FROM incidentes')
    conn.commit()
    conn.close()
    return jsonify({'success': True, 'cleared': True})


@app.route('/api/logout', methods=['POST'])
def logout():
    """Stub de logout — en cloud no hay sesión de bot que cerrar."""
    return jsonify({'success': True, 'message': 'Sesión cerrada'})


# ══════════════════════════════════════════════════════════════════════════
if __name__ == '__main__':
    port = int(os.environ.get('PORT', 8080))
    print(f'[SAR API] Servicio unificado en :{port}')
    debug_mode = (os.environ.get('FLASK_ENV') == 'development') and (os.environ.get('FLASK_DEBUG', 'False').lower() == 'true')
    app.run(host='0.0.0.0', port=port, debug=debug_mode, threaded=True)

