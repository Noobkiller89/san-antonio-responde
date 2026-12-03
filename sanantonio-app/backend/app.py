"""
app.py — Servicio de Seguridad :2002
San Antonio Responde 3.0
Maneja: incidentes públicos, módulo policial (auth), VIF (admin), Kernel IA
"""

import os
import json
import base64
import functools
from datetime import datetime, timedelta

from flask import Flask, request, jsonify, send_from_directory, Response, render_template
from flask_cors import CORS

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))
except ImportError:
    pass

import models
import location_extractor
import deduplication
from crypto_utils import encrypt_field, decrypt_field, mask_phone
import urllib.request

# URL del Kernel de IA (proceso pesado en :2005)
IA_KERNEL_URL = os.environ.get('IA_KERNEL_URL', 'http://localhost:2005')


def _call_ia(endpoint: str, payload: dict) -> dict:
    """Llama al Kernel IA via HTTP. Fallback a dict vacio si no responde."""
    try:
        data = json.dumps(payload).encode('utf-8')
        req  = urllib.request.Request(
            f'{IA_KERNEL_URL}{endpoint}',
            data=data,
            headers={'Content-Type': 'application/json'},
            method='POST'
        )
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except Exception as e:
        print(f'[WARN] IA Kernel no disponible ({endpoint}): {e}')
        return {}

# ── APP SETUP ──────────────────────────────────────────────────────────────
app = Flask(
    __name__,
    static_folder=os.path.join(os.path.dirname(__file__), '..', 'static'),
    template_folder=os.path.join(os.path.dirname(__file__), 'templates')
)
app.secret_key = os.environ.get('FLASK_SECRET_KEY', os.urandom(24).hex())
CORS(app, origins=['http://localhost:2000', 'http://localhost:2001'])

models.init_db()

# ── CREDENCIALES (Seguras en Producción, Fallback en Desarrollo) ────────────
IS_DEV = os.environ.get('FLASK_ENV') == 'development' or os.environ.get('FLASK_DEBUG', 'False').lower() == 'true'

if IS_DEV:
    SEGURIDAD_USER     = os.environ.get('SEGURIDAD_USER', 'policia')
    SEGURIDAD_PASSWORD = os.environ.get('SEGURIDAD_PASSWORD', 'SAR_Policia_2025!')
    VIF_ADMIN_USER     = os.environ.get('VIF_ADMIN_USER', 'admin_vif')
    VIF_ADMIN_PASSWORD = os.environ.get('VIF_ADMIN_PASSWORD', 'SAR_VIF_Admin_2025!')
else:
    SEGURIDAD_USER     = os.environ.get('SEGURIDAD_USER')
    SEGURIDAD_PASSWORD = os.environ.get('SEGURIDAD_PASSWORD')
    VIF_ADMIN_USER     = os.environ.get('VIF_ADMIN_USER')
    VIF_ADMIN_PASSWORD = os.environ.get('VIF_ADMIN_PASSWORD')

TIPOS_SEGURIDAD = {'robo', 'asalto', 'sospechoso', 'libador', 'seguridad', 'violencia', 'otro_seguridad'}


# ── DECORADORES DE AUTENTICACIÓN ───────────────────────────────────────────
def _parse_basic_auth(auth_header):
    if not auth_header or not auth_header.startswith('Basic '):
        return None, None
    try:
        creds = base64.b64decode(auth_header[6:]).decode('utf-8')
        user, pwd = creds.split(':', 1)
        return user, pwd
    except Exception:
        return None, None


def require_seguridad(f):
    @functools.wraps(f)
    def decorated(*args, **kwargs):
        user, pwd = _parse_basic_auth(request.headers.get('Authorization'))
        if not SEGURIDAD_USER or not SEGURIDAD_PASSWORD or user != SEGURIDAD_USER or pwd != SEGURIDAD_PASSWORD:
            models.log_audit('anonimo', 'ACCESO_DENEGADO', '/seguridad',
                             ip=request.remote_addr)
            return Response('Acceso denegado', 401,
                            {'WWW-Authenticate': 'Basic realm="San Antonio Seguridad"'})
        return f(*args, **kwargs)
    return decorated


def require_vif_admin(f):
    @functools.wraps(f)
    def decorated(*args, **kwargs):
        user, pwd = _parse_basic_auth(request.headers.get('Authorization'))
        if user != VIF_ADMIN_USER or pwd != VIF_ADMIN_PASSWORD:
            models.log_audit('anonimo', 'ACCESO_VIF_DENEGADO', '/api/vif',
                             ip=request.remote_addr)
            return Response('Acceso denegado', 401,
                            {'WWW-Authenticate': 'Basic realm="SAR VIF Admin"'})
        return f(*args, **kwargs)
    return decorated


@app.route('/')
def index_redirect():
    from flask import redirect
    return redirect('/seguridad')


# ── WEBAPP POLICIAL ────────────────────────────────────────────────────────
@app.route('/seguridad')
@require_seguridad
def seguridad_webapp():
    user, _ = _parse_basic_auth(request.headers.get('Authorization'))
    models.log_audit(user, 'ACCESO_WEBAPP', '/seguridad', ip=request.remote_addr)
    resp = Response(render_template('seguridad.html'))
    resp.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
    resp.headers['X-Frame-Options'] = 'DENY'
    return resp


# ── API PÚBLICA (Frontend :2000 la consume — SIN datos sensibles) ──────────
@app.route('/api/incidentes', methods=['GET'])
def get_incidentes_publicos():
    """Incidentes para el mapa público — sin número de contacto, sin VIF."""
    conn = models.get_db_connection()
    rows = conn.execute('''
        SELECT id, tipo_evento, subtipo, ubicacion_texto, lat, lng,
               descripcion, urgencia, estado, reportes_agrupados,
               origen, fecha_reporte, fecha_solucion, expira_en, foto_url
        FROM incidentes
        WHERE estado NOT IN ('archivado','falso','expirado')
          AND tipo_evento NOT IN ('vif','violencia_intrafamiliar')
        ORDER BY fecha_reporte DESC
    ''').fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


# ── API POLICIAL (Auth requerida — incluye datos de contacto desencriptados) ─
@app.route('/api/seguridad/incidentes', methods=['GET'])
@require_seguridad
def get_incidentes_seguridad():
    user, _ = _parse_basic_auth(request.headers.get('Authorization'))
    models.log_audit(user, 'CONSULTA_INCIDENTES_SEGURIDAD', '/api/seguridad/incidentes',
                     ip=request.remote_addr)
    conn = models.get_db_connection()
    rows = conn.execute('''
        SELECT id, tipo_evento, subtipo, ubicacion_texto, lat, lng,
               descripcion, urgencia, estado, reportes_agrupados,
               fecha_reporte, expira_en, foto_url, numero_contacto_enc
        FROM incidentes
        WHERE tipo_evento IN ('robo','asalto','sospechoso','libador','seguridad','violencia','otro_seguridad')
          AND estado NOT IN ('archivado','falso','expirado')
        ORDER BY fecha_reporte DESC
        LIMIT 200
    ''').fetchall()
    conn.close()
    result = []
    for r in rows:
        d = dict(r)
        enc = d.pop('numero_contacto_enc', None)
        d['contacto'] = decrypt_field(enc) if enc else None
        result.append(d)
    return jsonify(result)


# ── API VIF (Solo Admin) ───────────────────────────────────────────────────
@app.route('/api/vif', methods=['GET'])
@require_vif_admin
def get_vif():
    user, _ = _parse_basic_auth(request.headers.get('Authorization'))
    models.log_audit(user, 'CONSULTA_VIF', '/api/vif', ip=request.remote_addr)
    conn = models.get_db_connection()
    rows = conn.execute('''
        SELECT id, fecha_reporte, expira_en, lat, lng, ubicacion_texto,
               urgencia, estado, victima_enc, agresor_enc,
               contacto_enc, descripcion_enc, notas_admin_enc
        FROM vif_reports
        ORDER BY fecha_reporte DESC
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
    user, _ = _parse_basic_auth(request.headers.get('Authorization'))
    data = request.json or {}
    ttl_hours = models.get_ttl_hours('vif')
    expira_en = (datetime.now() + timedelta(hours=ttl_hours)).isoformat()
    conn = models.get_db_connection()
    conn.execute('''
        INSERT INTO vif_reports
            (fecha_reporte, expira_en, lat, lng, ubicacion_texto, urgencia,
             victima_enc, agresor_enc, contacto_enc, descripcion_enc)
        VALUES (?,?,?,?,?,?,?,?,?,?)
    ''', (
        datetime.now().isoformat(), expira_en,
        data.get('lat'), data.get('lng'), data.get('ubicacion_texto'),
        data.get('urgencia', 'alta'),
        encrypt_field(data.get('victima', '')),
        encrypt_field(data.get('agresor', '')),
        encrypt_field(data.get('contacto', '')),
        encrypt_field(data.get('descripcion', ''))
    ))
    new_id = conn.execute('SELECT last_insert_rowid()').fetchone()[0]
    conn.commit()
    conn.close()
    models.log_audit(user, 'CREAR_VIF', f'/api/vif/{new_id}', ip=request.remote_addr)
    return jsonify({'success': True, 'id': new_id})


# ── WEBHOOK (Bot → Backend) ────────────────────────────────────────────────
@app.route('/webhook', methods=['POST'])
def webhook():
    data = request.json
    if not data:
        return jsonify({'error': 'No data'}), 400

    texto = data.get('texto', '')
    imagen_bytes = data.get('imagen_bytes')
    numero_reportante = data.get('numero_reportante', '')

    if not texto and not imagen_bytes:
        return jsonify({'error': 'Empty message'}), 400

    lat, lng, fuente = location_extractor.extraer_coordenadas(texto)
    if lat is not None:
        texto += f'\n[COORDENADAS EXTRAÍDAS: lat={lat}, lng={lng}]'

    # Llamar al Kernel IA en :2005
    parsed_data = _call_ia('/api/parse', {'texto': texto, 'imagen_b64': imagen_bytes})
    if not parsed_data.get('es_reporte', False):
        return jsonify({'es_reporte': False})

    tipo_evento    = parsed_data.get('tipo_evento', 'otro')
    subtipo        = parsed_data.get('subtipo', '')
    ubicacion_texto = parsed_data.get('ubicacion_texto', '')
    descripcion    = parsed_data.get('descripcion_hechos', '')
    foto_desc      = parsed_data.get('descripcion_foto', '')
    urgencia       = parsed_data.get('urgencia', 'baja')
    coord_dict     = parsed_data.get('coordenadas', {})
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
             descripcion, foto_descripcion, urgencia, fecha_reporte, expira_en,
             estado, reportes_agrupados, origen, posible_duplicado_de, numero_contacto_enc)
        VALUES (?,?,?,?,?,?,?,?,?,?,'pendiente',1,'automatico',?,?)
    ''', (tipo_evento, subtipo, ubicacion_texto, p_lat, p_lng,
          descripcion, foto_desc, urgencia, fecha_reporte, expira_en,
          posible_dup, contacto_enc))
    new_id = conn.execute('SELECT last_insert_rowid()').fetchone()[0]
    conn.commit()
    conn.close()

    res = {'nuevo': True, 'id': new_id, 'tipo': tipo_evento}
    if accion == 'revisar':
        res['posible_duplicado'] = candidato_id
    return jsonify(res)


@app.route('/api/incidentes/add_manual', methods=['POST'])
def add_manual():
    data = request.json or {}
    tipo_evento    = data.get('tipo_evento', 'otro')
    lat            = data.get('lat')
    lng            = data.get('lng')
    ubicacion_texto = data.get('ubicacion_texto', '')
    numero         = data.get('numero_reportante', '')
    ttl_hours      = models.get_ttl_hours(tipo_evento)
    expira_en      = (datetime.now() + timedelta(hours=ttl_hours)).isoformat()
    contacto_enc   = encrypt_field(numero) if numero else None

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
    data = request.json or {}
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


@app.route('/api/incidentes/<int:id>/separar', methods=['POST'])
def separar(id):
    conn = models.get_db_connection()
    conn.execute('UPDATE incidentes SET reportes_agrupados=1, posible_duplicado_de=NULL WHERE id=?', (id,))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


# ── KERNEL IA ─────────────────────────────────────────────────────────────
@app.route('/api/organize', methods=['POST'])
def organize_stream():
    data = request.json
    if not data or 'messages' not in data:
        return jsonify({'error': 'No messages'}), 400
    result = _call_ia('/api/organize', {'messages': data['messages']})
    if not result:
        return jsonify({'error': 'IA Kernel no disponible'}), 500
    return jsonify(result)


# ── STATIC / INDEX ─────────────────────────────────────────────────────────
@app.route('/')
def index():
    return app.send_static_file('admin.html')


if __name__ == '__main__':
    port = int(os.environ.get('SEGURIDAD_PORT', 2002))
    print(f'[SEGURIDAD] Servicio arrancando en :{port}')
    debug_mode = (os.environ.get('FLASK_ENV') == 'development') and (os.environ.get('FLASK_DEBUG', 'False').lower() == 'true')
    app.run(host='0.0.0.0', port=port, debug=debug_mode)
