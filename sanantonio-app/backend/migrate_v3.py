"""
migrate_v3.py -- Script de Migracion SQLite -> Schema v3.0 (M7)
San Antonio Responde 3.0
"""

import sys, io
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8')


import os
import sqlite3
from datetime import datetime, timedelta

try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))
except ImportError:
    pass

import models

DB_PATH = models.DB_PATH
TTL_MAP = models.TTL_MAP


def migrate_sqlite():
    print(f'\n[MIGRATE] SQLite: {DB_PATH}')
    if not os.path.exists(DB_PATH):
        print('  -> Base de datos no encontrada. Se creara nueva con init_db().')
        models.init_db()
        print('  [OK] BD nueva inicializada.')
        return

    conn = sqlite3.connect(DB_PATH)
    c = conn.cursor()

    # Columnas a agregar si no existen
    existing = {row[1] for row in c.execute("PRAGMA table_info(incidentes)")}

    alterations = {
        'expira_en':           'ALTER TABLE incidentes ADD COLUMN expira_en TEXT',
        'numero_contacto_enc': 'ALTER TABLE incidentes ADD COLUMN numero_contacto_enc TEXT',
        'foto_url':            'ALTER TABLE incidentes ADD COLUMN foto_url TEXT',
        'notas_admin':         'ALTER TABLE incidentes ADD COLUMN notas_admin TEXT',
    }
    for col, sql in alterations.items():
        if col not in existing:
            c.execute(sql)
            print(f'  + Columna agregada: {col}')
        else:
            print(f'  . Ya existe: {col}')

    # Poblar expira_en en registros existentes que no lo tengan
    rows = c.execute(
        "SELECT id, tipo_evento, fecha_reporte FROM incidentes WHERE expira_en IS NULL"
    ).fetchall()
    print(f'  -> Calculando TTL para {len(rows)} incidentes sin expira_en...')
    updated = 0
    for row in rows:
        rid, tipo, fecha_str = row
        ttl_h = TTL_MAP.get(tipo, TTL_MAP['default'])
        try:
            base = datetime.fromisoformat(fecha_str)
        except Exception:
            base = datetime.now()
        expira = (base + timedelta(hours=ttl_h)).isoformat()
        c.execute('UPDATE incidentes SET expira_en=? WHERE id=?', (expira, rid))
        updated += 1
    print(f'  [OK] TTL calculado para {updated} incidentes.')

    # Crear tablas nuevas si no existen
    c.execute('''
        CREATE TABLE IF NOT EXISTS vif_reports (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            fecha_reporte   TEXT NOT NULL,
            expira_en       TEXT,
            lat             REAL,
            lng             REAL,
            ubicacion_texto TEXT,
            urgencia        TEXT DEFAULT 'alta',
            estado          TEXT DEFAULT 'pendiente',
            victima_enc     TEXT,
            agresor_enc     TEXT,
            contacto_enc    TEXT,
            descripcion_enc TEXT,
            notas_admin_enc TEXT
        )
    ''')
    c.execute('''
        CREATE TABLE IF NOT EXISTS audit_log (
            id        INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            usuario   TEXT NOT NULL,
            accion    TEXT NOT NULL,
            recurso   TEXT,
            detalle   TEXT,
            ip_origen TEXT
        )
    ''')
    conn.commit()
    conn.close()
    print('  [OK] Tablas vif_reports y audit_log verificadas.')


def migrate_postgres():
    db_url = os.environ.get('DATABASE_URL')
    if not db_url:
        print('\n[SKIP] DATABASE_URL no configurado. Saltando migracion PostgreSQL.')
        return

    try:
        import psycopg2
    except ImportError:
        print('\n[WARN] psycopg2 no instalado. Ejecuta: pip install psycopg2-binary')
        return

    print(f'\n[MIGRATE] PostgreSQL: {db_url[:30]}...')
    pg = psycopg2.connect(db_url)
    cur = pg.cursor()

    cur.execute('''
        CREATE TABLE IF NOT EXISTS incidentes (
            id                   SERIAL PRIMARY KEY,
            tipo_evento          VARCHAR(100),
            subtipo              VARCHAR(100),
            ubicacion_texto      TEXT,
            lat                  DOUBLE PRECISION,
            lng                  DOUBLE PRECISION,
            descripcion          TEXT,
            foto_descripcion     TEXT,
            foto_url             TEXT,
            urgencia             VARCHAR(50) DEFAULT 'media',
            fecha_reporte        TIMESTAMPTZ,
            fecha_solucion       TIMESTAMPTZ,
            expira_en            TIMESTAMPTZ,
            estado               VARCHAR(50) DEFAULT 'pendiente',
            reportes_agrupados   INTEGER DEFAULT 1,
            id_grupo             VARCHAR(100),
            origen               VARCHAR(50) DEFAULT 'automatico',
            posible_duplicado_de INTEGER,
            numero_contacto_enc  TEXT,
            notas_admin          TEXT
        )
    ''')
    cur.execute('''
        CREATE TABLE IF NOT EXISTS vif_reports (
            id              SERIAL PRIMARY KEY,
            fecha_reporte   TIMESTAMPTZ NOT NULL,
            expira_en       TIMESTAMPTZ,
            lat             DOUBLE PRECISION,
            lng             DOUBLE PRECISION,
            ubicacion_texto TEXT,
            urgencia        VARCHAR(50) DEFAULT 'alta',
            estado          VARCHAR(50) DEFAULT 'pendiente',
            victima_enc     TEXT,
            agresor_enc     TEXT,
            contacto_enc    TEXT,
            descripcion_enc TEXT,
            notas_admin_enc TEXT
        )
    ''')
    cur.execute('''
        CREATE TABLE IF NOT EXISTS audit_log (
            id        SERIAL PRIMARY KEY,
            timestamp TIMESTAMPTZ NOT NULL,
            usuario   VARCHAR(100) NOT NULL,
            accion    VARCHAR(200) NOT NULL,
            recurso   TEXT,
            detalle   TEXT,
            ip_origen VARCHAR(45)
        )
    ''')

    # Migrar datos desde SQLite
    sqlite_conn = sqlite3.connect(DB_PATH)
    sqlite_conn.row_factory = sqlite3.Row
    rows = sqlite_conn.execute('SELECT * FROM incidentes').fetchall()
    print(f'  -> Migrando {len(rows)} incidentes a PostgreSQL...')
    for r in rows:
        cols = r.keys()
        vals = [r[c] for c in cols]
        placeholders = ','.join(['%s'] * len(cols))
        cur.execute(
            f"INSERT INTO incidentes ({','.join(cols)}) VALUES ({placeholders}) ON CONFLICT DO NOTHING",
            vals
        )
    sqlite_conn.close()
    pg.commit()
    cur.close()
    pg.close()
    print(f'  [OK] PostgreSQL migrado con {len(rows)} registros.')


if __name__ == '__main__':
    print('=== SAN ANTONIO RESPONDE 3.0 - MIGRACION v3 ===')
    migrate_sqlite()
    migrate_postgres()
    print('\n[OK] Migracion completa.')
