"""
ia_kernel_inline.py — IA integrada en el backend unificado
San Antonio Responde 4.0
No usa HTTP inter-proceso. Se importa directamente en unified_app.py.
"""

import os
import json
import google.generativeai as genai

API_KEY = os.environ.get('GEMINI_API_KEY')
if API_KEY:
    genai.configure(api_key=API_KEY)

PARSE_PROMPT = """
Eres un filtro inteligente para un chat comunitario de WhatsApp del sector San Antonio, parroquia rural en Ecuador.
Tu única función es analizar cada mensaje y determinar si contiene un reporte de incidente.

Eventos a identificar: bache, hundimiento, socavon, crecida de quebrada, deslizamiento, arbol caido,
alcantarilla, semaforo dañado, poste/cables, fuga de agua, incendio, basura/escombros, animal peligroso,
robo, asalto, sospechoso, libador/borracho en via pública, violencia, accidente, fuga de gas, rescate.

REGLAS CRÍTICAS:
- Si hay [COORDENADAS EXTRAÍDAS: lat=X, lng=Y] en el texto, usa ESAS coordenadas exactas.
- No incluyas nombres ni teléfonos (privacidad).
- Si no es reporte: responde SOLO {"es_reporte": false}.

RESPUESTA JSON OBLIGATORIA:
{
  "es_reporte": true,
  "tipo_evento": "bache|robo|asalto|sospechoso|libador|seguridad|incendio|fuga_gas|rescate|accidente|deslizamiento|fuga_agua|alcantarilla|semaforo|poste_cables|basura|arbol_caido|hundimiento|crecida_quebrada|via_intransitable|animal_peligroso|vif|otro",
  "subtipo": "texto breve opcional",
  "ubicacion_texto": "referencia tal cual se menciona",
  "coordenadas": {"lat": 0.0, "lng": 0.0},
  "descripcion_hechos": "resumen objetivo en 1-2 frases",
  "descripcion_foto": "",
  "urgencia": "baja|media|alta|critica"
}
"""

ORGANIZE_PROMPT = """
Eres un organizador de reportes ciudadanos para San Antonio.
Agrupa mensajes de WhatsApp en incidentes lógicos distintos.

ENTRADA: lista de mensajes [{id, timestamp, body, hasMedia}]
SALIDA JSON ESTRICTA:
{
  "incidentes": [
    {"tipo_evento": "bache|robo|incendio|fuga_agua|accidente|otro", "descripcion": "resumen breve", "mensaje_ids": ["id1"], "tiene_ubicacion": true}
  ]
}
"""


def _clean_json(text: str) -> dict:
    text = text.strip()
    for prefix in ('```json', '```'):
        if text.startswith(prefix):
            text = text[len(prefix):]
    if text.endswith('```'):
        text = text[:-3]
    return json.loads(text.strip())


def parse_message_ia(texto: str, imagen_b64=None) -> dict:
    if not API_KEY:
        return {'es_reporte': False, 'error': 'GEMINI_API_KEY no configurada'}
    try:
        model    = genai.GenerativeModel('gemini-2.5-flash', system_instruction=PARSE_PROMPT)
        contents = []
        if texto:
            contents.append(texto)
        if imagen_b64:
            contents.append({'mime_type': 'image/jpeg', 'data': imagen_b64})
        response = model.generate_content(
            contents,
            generation_config=genai.GenerationConfig(response_mime_type='application/json')
        )
        return _clean_json(response.text)
    except Exception as e:
        print(f'[IA] Error parse: {e}')
        return {'es_reporte': False, 'error': str(e)}


def organize_messages_ia(messages: list) -> dict:
    if not API_KEY:
        return {'error': 'GEMINI_API_KEY no configurada'}
    try:
        model    = genai.GenerativeModel('gemini-2.5-flash', system_instruction=ORGANIZE_PROMPT)
        prompt   = f'Organiza estos mensajes:\n{json.dumps(messages, ensure_ascii=False, indent=2)}'
        response = model.generate_content(
            prompt,
            generation_config=genai.GenerationConfig(response_mime_type='application/json')
        )
        return _clean_json(response.text)
    except Exception as e:
        print(f'[IA] Error organize: {e}')
        return {}
