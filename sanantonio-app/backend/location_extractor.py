import re
import requests

def extraer_coordenadas(texto):
    if not texto:
        return None, None, None

    # Coordenadas numéricas directas en texto ej: "-0.3345, -78.118"
    geo_match = re.search(r'(-?\d{1,2}\.\d+)[,\s]+(-?\d{1,3}\.\d+)', texto)
    
    # Enlaces cortos de maps
    maps_short_match = re.search(r'https://maps\.app\.goo\.gl/[a-zA-Z0-9]+', texto)
    
    # Enlaces largos o ubicacion de Whatsapp
    maps_long_match = re.search(r'https://(?:www\.)?google\.com/maps.*(?:q=|@)(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)', texto)
    
    # Prioridad: 1. Enlace Corto -> 2. Enlace Largo -> 3. Texto decimal crudo
    if maps_short_match:
        try:
            url = maps_short_match.group(0)
            resp = requests.head(url, allow_redirects=True, timeout=5)
            final_url = resp.url
            res_match = re.search(r'@(-?\d{1,2}\.\d+),(-?\d{1,3}\.\d+)', final_url)
            if res_match:
                return float(res_match.group(1)), float(res_match.group(2)), "explicito"
        except Exception as e:
            print(f"[LocationExtractor] Error resolviendo redireccion: {e}")

    if maps_long_match:
        return float(maps_long_match.group(1)), float(maps_long_match.group(2)), "explicito"

    if geo_match:
        return float(geo_match.group(1)), float(geo_match.group(2)), "explicito"

    return None, None, None
