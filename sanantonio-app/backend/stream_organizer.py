import os
import json
import google.generativeai as genai

API_KEY = os.environ.get("GEMINI_API_KEY")
if API_KEY:
    genai.configure(api_key=API_KEY)

SYSTEM_PROMPT = """
Eres un organizador experto de reportes ciudadanos para la parroquia San Antonio.
Tu tarea es recibir un flujo de mensajes de WhatsApp de UN SOLO usuario y agruparlos en incidentes lógicos.

REGLAS:
1. Un usuario puede reportar varios incidentes en una misma sesión (ej: un bache en una calle y luego otro bache en otra calle).
2. Los mensajes suelen seguir este orden: [Texto descriptivo] -> [Foto] -> [Ubicación GPS].
3. Una UBICACIÓN GPS (enlace de Google Maps o coordenadas) es el ancla definitiva de un incidente.
4. Si hay varias ubicaciones, casi siempre son incidentes distintos, a menos que una corrija a la anterior.
5. Agrupa los mensajes (por su ID) que pertenezcan al mismo hecho físico.

FORMATO DE ENTRADA:
Recibirás una lista de mensajes: [{"id": "...", "timestamp": ..., "body": "...", "hasMedia": true/false}, ...]

FORMATO DE SALIDA (JSON ESTRICTO):
{
  "incidentes": [
    {
      "tipo_evento": "bache|hundimiento|fuga_agua|alcantarilla|poste_cables|seguridad|otro",
      "descripcion": "Resumen breve del incidente",
      "mensaje_ids": ["id1", "id2", ...],
      "tiene_ubicacion": true/false
    }
  ]
}
"""

def organizar_flujo(mensajes):
    if not API_KEY:
        return None

    try:
        model = genai.GenerativeModel(
            model_name="gemini-1.5-flash", # Flash es más rápido para esto
            system_instruction=SYSTEM_PROMPT
        )
        
        prompt = f"Organiza estos mensajes del usuario en incidentes lógicos:\n{json.dumps(mensajes, indent=2)}"
        
        response = model.generate_content(
            prompt,
            generation_config=genai.GenerationConfig(
                response_mime_type="application/json"
            )
        )
        
        return json.loads(response.text)
    except Exception as e:
        print(f"Error en stream_organizer: {e}")
        return None
