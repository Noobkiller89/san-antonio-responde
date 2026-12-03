"""
bomberos_app.py — Servicio de Bomberos :2003
San Antonio Responde 3.0
Mapa filtrado para emergencias de bomberos. Auth independiente.
"""

import os
import sys
import io
import base64
import functools
from datetime import datetime

# Fix encoding Windows
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

from flask import Flask, request, jsonify, Response, render_template
from flask_cors import CORS

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))
except ImportError:
    pass

import models

app = Flask(
    __name__,
    template_folder=os.path.join(os.path.dirname(__file__), 'templates')
)
app.secret_key = os.environ.get('FLASK_SECRET_KEY', os.urandom(24).hex())
CORS(app, origins=['http://localhost:2000'])

models.init_db()

# ── CREDENCIALES (Seguras en Producción, Fallback en Desarrollo) ────────────
IS_DEV = os.environ.get('FLASK_ENV') == 'development' or os.environ.get('FLASK_DEBUG', 'False').lower() == 'true'

if IS_DEV:
    BOMBEROS_USER     = os.environ.get('BOMBEROS_USER', 'bomberos')
    BOMBEROS_PASSWORD = os.environ.get('BOMBEROS_PASSWORD', 'SAR_Bomberos_2025!')
else:
    BOMBEROS_USER     = os.environ.get('BOMBEROS_USER')
    BOMBEROS_PASSWORD = os.environ.get('BOMBEROS_PASSWORD')

TIPOS_BOMBEROS = {
    'incendio', 'fuga_gas', 'rescate', 'accidente',
    'explosion', 'derrumbe', 'deslizamiento', 'crecida_quebrada',
    'arbol_caido', 'via_intransitable'
}


def require_bomberos(f):
    @functools.wraps(f)
    def decorated(*args, **kwargs):
        auth = request.headers.get('Authorization', '')
        if not auth.startswith('Basic '):
            return Response('Autenticación requerida', 401,
                            {'WWW-Authenticate': 'Basic realm="San Antonio Bomberos"'})
        try:
            creds = base64.b64decode(auth[6:]).decode('utf-8')
            user, pwd = creds.split(':', 1)
            if not BOMBEROS_USER or not BOMBEROS_PASSWORD or user != BOMBEROS_USER or pwd != BOMBEROS_PASSWORD:
                models.log_audit('anonimo', 'ACCESO_BOMBEROS_DENEGADO', request.path,
                                 ip=request.remote_addr)
                return Response('Credenciales incorrectas o no configuradas', 401,
                                {'WWW-Authenticate': 'Basic realm="San Antonio Bomberos"'})
        except Exception:
            return Response('Error de autenticación', 401,
                            {'WWW-Authenticate': 'Basic realm="San Antonio Bomberos"'})
        models.log_audit(user, 'ACCESO', request.path, ip=request.remote_addr)
        return f(*args, **kwargs)
    return decorated


@app.route('/')
def index_redirect():
    from flask import redirect
    return redirect('/bomberos')


@app.route('/bomberos')
@require_bomberos
def bomberos_webapp():
    resp = Response(render_template('bomberos.html'))
    resp.headers['Cache-Control'] = 'no-store, no-cache, must-revalidate'
    resp.headers['X-Frame-Options'] = 'DENY'
    return resp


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
          AND estado NOT IN ('archivado', 'falso', 'expirado')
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
    data = request.json or {}
    nuevo_estado = data.get('estado', 'gestionado')
    conn = models.get_db_connection()
    conn.execute('UPDATE incidentes SET estado=? WHERE id=?', (nuevo_estado, id))
    conn.commit()
    conn.close()
    return jsonify({'success': True})


@app.route('/health')
def health():
    return jsonify({'status': 'ok', 'service': 'bomberos', 'port': 2003})


if __name__ == '__main__':
    port = int(os.environ.get('BOMBEROS_PORT', 2003))
    print(f'[BOMBEROS] Servicio arrancando en :{port}')
    debug_mode = (os.environ.get('FLASK_ENV') == 'development') and (os.environ.get('FLASK_DEBUG', 'False').lower() == 'true')
    app.run(host='0.0.0.0', port=port, debug=debug_mode)
