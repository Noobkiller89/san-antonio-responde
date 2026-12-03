from geopy.distance import geodesic
from thefuzz import fuzz
from models import get_db_connection

DISTANCIA_MAXIMA_M = 25
SIMILITUD_MIN_TEXTO = 60

def es_mismo_incidente(nuevo_lat, nuevo_lng, tipo_evento, ubicacion_texto):
    if nuevo_lat is None or nuevo_lng is None or nuevo_lat == 0.0 or nuevo_lng == 0.0:
        return None, 'nuevo'
        
    conn = get_db_connection()
    cursor = conn.cursor()
    
    # Solo buscar entre reportes sin resolver del mismo tipo
    cursor.execute('''
        SELECT id, lat, lng, ubicacion_texto 
        FROM incidentes 
        WHERE estado != 'resuelto' 
        AND tipo_evento = ?
        AND lat IS NOT NULL 
        AND lng IS NOT NULL
    ''', (tipo_evento,))
    
    candidatos = cursor.fetchall()
    conn.close()
    
    mejor_candidato = None
    menor_distancia = float('inf')
    
    for cand in candidatos:
        c_lat = cand['lat']
        c_lng = cand['lng']
        if c_lat == 0.0 and c_lng == 0.0:
            continue
            
        dist = geodesic((nuevo_lat, nuevo_lng), (c_lat, c_lng)).meters
        
        if dist <= DISTANCIA_MAXIMA_M:
            similitud = fuzz.partial_ratio(ubicacion_texto or "", cand['ubicacion_texto'] or "")
            
            if similitud >= SIMILITUD_MIN_TEXTO:
                return cand['id'], 'auto'
            
            if dist < menor_distancia:
                menor_distancia = dist
                mejor_candidato = cand['id']
                
    if mejor_candidato is not None:
        return mejor_candidato, 'revisar'
        
    return None, 'nuevo'
