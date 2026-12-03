"""
cron_expiry.py - Sistema de Caducidad TTL (M6)
San Antonio Responde 3.0
Corre como proceso independiente. Marca incidentes como 'expirado' cada 15 min.
Iniciar con: python cron_expiry.py
"""

import os
import sys
import io
import time
from datetime import datetime

# Fix encoding Windows (CP1252 no soporta emojis)
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))
except ImportError:
    pass

import models

INTERVALO_SEGUNDOS = 15 * 60  # 15 minutos


def run_expiry_check():
    now = datetime.now().isoformat()
    conn = models.get_db_connection()

    # Incidentes principales expirados
    result = conn.execute('''
        UPDATE incidentes
        SET estado = 'expirado'
        WHERE expira_en IS NOT NULL
          AND expira_en < ?
          AND estado NOT IN ('expirado', 'archivado', 'falso',
                             'arreglado_municipio', 'arreglado_comunidad')
    ''', (now,))
    n_inc = result.rowcount

    # VIF expirados
    result_vif = conn.execute('''
        UPDATE vif_reports
        SET estado = 'expirado'
        WHERE expira_en IS NOT NULL
          AND expira_en < ?
          AND estado NOT IN ('expirado', 'archivado')
    ''', (now,))
    n_vif = result_vif.rowcount

    conn.commit()
    conn.close()

    if n_inc > 0 or n_vif > 0:
        models.log_audit(
            'sistema_cron', 'EXPIRY_CHECK',
            f'incidentes:{n_inc} vif:{n_vif}',
            detalle=f'Corrido a {now}'
        )
        print(f'[{now}] [CRON] Caducidad: {n_inc} incidentes + {n_vif} VIF marcados expirado.', flush=True)
    else:
        print(f'[{now}] [CRON] Sin nuevos expirados.', flush=True)


if __name__ == '__main__':
    models.init_db()
    print(f'[CRON] Caducidad iniciado. Intervalo: {INTERVALO_SEGUNDOS // 60} min.', flush=True)
    while True:
        try:
            run_expiry_check()
        except Exception as e:
            print(f'[ERROR CRON] {e}')
        time.sleep(INTERVALO_SEGUNDOS)
