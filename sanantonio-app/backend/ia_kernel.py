"""
ia_kernel.py -- Kernel de Inteligencia Artificial :2005
San Antonio Responde 3.0

Servicio pesado al final de la cadena. Gestiona:
- /api/parse     -> Clasificacion de mensajes con Gemini Pro
- /api/organize  -> Organizacion de flujos de mensajes con Gemini Flash
- /api/describe  -> Descripcion de imagenes (vision)
- /health        -> Estado del servicio

Solo acepta peticiones internas (desde :2002 y :2001).
"""

import os
import sys
import io
import json
import base64
from datetime import datetime
from flask import Flask, request, jsonify
from flask_cors import CORS

# Fix encoding en Windows
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))
except ImportError:
    pass

import google.generativeai as genai

# ── CONFIGURACION GEMINI ──────────────────────────────────────────────────
API_KEY = os.environ.get('GEMINI_API_KEY')
if API_KEY:
    genai.configure(api_key=API_KEY)
    print(f'[IA] Gemini configurado.')
else:
    print('[IA] ADVERTENCIA: GEMINI_API_KEY no configurada. Modo fallback activo.')

# ── APP ───────────────────────────────────────────────────────────────────
app = Flask(__name__)
# Solo acepta requests internos (bot :2001, seguridad :2002)
CORS(app, origins=['http://localhost:2001', 'http://localhost:2002'])

# ── PROMPTS ───────────────────────────────────────────────────────────────
PARSE_PROMPT = """
Eres un filtro inteligente para un chat comunitario de WhatsApp del sector San Antonio, parroquia rural en Ecuador.
Tu unica funcion es analizar cada mensaje y determinar si contiene un reporte de incidente.

Eventos a identificar: bache, hundimiento, socavon, crecida de quebrada, deslizamiento, arbol caido,
alcantarilla, semaforo danado, poste/cables, fuga de agua, incendio, basura/escombros, animal peligroso,
robo, asalto, sospechoso, libador/borracho en via publica, violencia, accidente de transito, fuga de gas, rescate.

REGLAS CRITICAS:
- Si hay [COORDENADAS EXTRAIDAS: lat=X, lng=Y] en el texto, usa ESAS coordenadas exactas.
- No incluyas nombres ni telefonos (privacidad).
- Si no es reporte: responde SOLO {"es_reporte": false}.

RESPUESTA JSON OBLIGATORIA:
{
  "es_reporte": true,
  "tipo_evento": "bache|robo|asalto|sospechoso|libador|seguridad|incendio|fuga_gas|rescate|accidente|deslizamiento|fuga_agua|alcantarilla|semaforo|poste_cables|basura|arbol_caido|hundimiento|crecida_quebrada|via_intransitable|animal_peligroso|vif|otro",
  "subtipo": "texto breve opcional",
  "ubicacion_texto": "referencia tal cual se menciona",
  "coordenadas": {"lat": 0.0, "lng": 0.0, "origen": "explicito|estimado|no_disponible"},
  "descripcion_hechos": "resumen objetivo en 1-2 frases",
  "descripcion_foto": "descripcion si hay foto, o cadena vacia",
  "urgencia": "baja|media|alta|critica",
  "fecha_hora_estimada": "YYYY-MM-DD HH:MM",
  "persona_reporta": "anonimo"
}
"""

ORGANIZE_PROMPT = """
Eres un organizador de reportes ciudadanos para San Antonio.
Agrupa mensajes de WhatsApp en incidentes logicos distintos.

REGLAS:
1. Una UBICACION GPS es el ancla definitiva de un incidente.
2. Si hay varias ubicaciones -> incidentes distintos (salvo que una corrija a la anterior).
3. Orden tipico: [Texto] -> [Foto] -> [Ubicacion].

ENTRADA: lista de mensajes [{id, timestamp, body, hasMedia}]
SALIDA JSON ESTRICTA:
{
  "incidentes": [
    {
      "tipo_evento": "bache|robo|incendio|fuga_agua|accidente|otro",
      "descripcion": "resumen breve",
      "mensaje_ids": ["id1", "id2"],
      "tiene_ubicacion": true
    }
  ]
}
"""


# ── HELPERS ───────────────────────────────────────────────────────────────
def _clean_json_response(text: str) -> dict:
    """Limpia respuesta de Gemini y parsea JSON."""
    text = text.strip()
    if text.startswith('```json'):
        text = text[7:]
    if text.startswith('```'):
        text = text[3:]
    if text.endswith('```'):
        text = text[:-3]
    return json.loads(text.strip())


def _log(msg: str):
    ts = datetime.now().strftime('%H:%M:%S')
    print(f'[{ts}][IA] {msg}', flush=True)


# ── ENDPOINTS ─────────────────────────────────────────────────────────────

@app.route('/api/parse', methods=['POST'])
def parse_message():
    """
    Clasifica un mensaje de WhatsApp con Gemini Pro.
    Body: { "texto": str, "imagen_b64": str (optional) }
    """
    if not API_KEY:
        return jsonify({'es_reporte': False, 'error': 'GEMINI_API_KEY no configurada'}), 503

    data = request.json or {}
    texto       = data.get('texto', '')
    imagen_b64  = data.get('imagen_b64')

    if not texto and not imagen_b64:
        return jsonify({'es_reporte': False}), 400

    try:
        model    = genai.GenerativeModel('gemini-1.5-pro', system_instruction=PARSE_PROMPT)
        contents = []
        if texto:
            contents.append(texto)
        if imagen_b64:
            contents.append({'mime_type': 'image/jpeg', 'data': imagen_b64})

        response = model.generate_content(
            contents,
            generation_config=genai.GenerationConfig(response_mime_type='application/json')
        )
        result = _clean_json_response(response.text)
        _log(f"Parse: es_reporte={result.get('es_reporte')} tipo={result.get('tipo_evento','?')}")
        return jsonify(result)

    except Exception as e:
        _log(f'Error en /api/parse: {e}')
        return jsonify({'es_reporte': False, 'error': str(e)}), 500


@app.route('/api/organize', methods=['POST'])
def organize_stream():
    """
    Organiza un flujo de mensajes en incidentes logicos con Gemini Flash.
    Body: { "messages": [{id, timestamp, body, hasMedia}] }
    """
    if not API_KEY:
        return jsonify({'error': 'GEMINI_API_KEY no configurada'}), 503

    data = request.json or {}
    messages = data.get('messages')
    if not messages:
        return jsonify({'error': 'No messages provided'}), 400

    try:
        model  = genai.GenerativeModel('gemini-1.5-flash', system_instruction=ORGANIZE_PROMPT)
        prompt = f'Organiza estos mensajes en incidentes:\n{json.dumps(messages, ensure_ascii=False, indent=2)}'

        response = model.generate_content(
            prompt,
            generation_config=genai.GenerationConfig(response_mime_type='application/json')
        )
        result = _clean_json_response(response.text)
        n = len(result.get('incidentes', []))
        _log(f'Organize: {len(messages)} mensajes -> {n} incidentes')
        return jsonify(result)

    except Exception as e:
        _log(f'Error en /api/organize: {e}')
        return jsonify({'error': str(e)}), 500


@app.route('/api/describe', methods=['POST'])
def describe_image():
    """
    Describe una imagen para validar tipo de incidente.
    Body: { "imagen_b64": str, "contexto": str }
    """
    if not API_KEY:
        return jsonify({'error': 'GEMINI_API_KEY no configurada'}), 503

    data      = request.json or {}
    img_b64   = data.get('imagen_b64')
    contexto  = data.get('contexto', 'imagen de un posible incidente en vía pública')

    if not img_b64:
        return jsonify({'error': 'imagen_b64 requerida'}), 400

    try:
        model = genai.GenerativeModel('gemini-1.5-flash')
        response = model.generate_content([
            f'Describe brevemente en español qué muestra esta imagen en el contexto de: {contexto}. '
            f'Incluye: tipo de incidente visible, gravedad aparente, elementos relevantes. Maximo 3 frases.',
            {'mime_type': 'image/jpeg', 'data': img_b64}
        ])
        _log(f'Describe: OK')
        return jsonify({'descripcion': response.text.strip()})

    except Exception as e:
        _log(f'Error en /api/describe: {e}')
        return jsonify({'error': str(e)}), 500


@app.route('/health')
def health():
    return jsonify({
        'status': 'ok',
        'service': 'ia-kernel',
        'port': int(os.environ.get('IA_PORT', 2005)),
        'gemini': 'configurado' if API_KEY else 'SIN_API_KEY',
        'timestamp': datetime.now().isoformat()
    })


# ── MAIN ──────────────────────────────────────────────────────────────────
if __name__ == '__main__':
    port = int(os.environ.get('IA_PORT', 2005))
    _log(f'Kernel de IA arrancando en :{port}')
    app.run(host='0.0.0.0', port=port, debug=False, threaded=True)
