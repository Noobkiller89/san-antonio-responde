"""
models.py — Schema v4.0
San Antonio Responde 4.0
Tablas: incidentes, vif_reports, audit_log, mensajes_raw
"""

import sqlite3
import os
from datetime import datetime

# Cargar .env si existe
try:
    from dotenv import load_dotenv
    load_dotenv(os.path.join(os.path.dirname(__file__), '..', '..', '.env'))
except ImportError:
    pass

DB_PATH = os.environ.get(
    'DATABASE_PATH',
    os.path.join(os.path.dirname(__file__), 'data', 'incidentes.db')
)

# Tiempo de expiración por tipo (30 días = 720 horas)
TTL_30_DAYS = 30 * 24  # 720 horas

TTL_MAP = {
    'robo': TTL_30_DAYS, 'asalto': TTL_30_DAYS, 'sospechoso': TTL_30_DAYS, 'libador': TTL_30_DAYS,
    'seguridad': TTL_30_DAYS, 'violencia': TTL_30_DAYS,
    'incendio': TTL_30_DAYS, 'fuga_gas': TTL_30_DAYS, 'rescate': TTL_30_DAYS, 'accidente': TTL_30_DAYS, 'explosion': TTL_30_DAYS,
    'bache': TTL_30_DAYS, 'fuga_agua': TTL_30_DAYS, 'poste_cables': TTL_30_DAYS, 'basura': TTL_30_DAYS,
    'deslizamiento': TTL_30_DAYS, 'crecida_quebrada': TTL_30_DAYS, 'arbol_caido': TTL_30_DAYS,
    'default': TTL_30_DAYS
}


def get_ttl_hours(tipo_evento: str) -> int:
    return TTL_MAP.get(tipo_evento, TTL_30_DAYS)


def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    c = conn.cursor()

    # ── Tabla principal de incidentes ────────────────────────────────
    c.execute('''
        CREATE TABLE IF NOT EXISTS incidentes (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            tipo_evento         TEXT,
            subtipo             TEXT,
            ubicacion_texto     TEXT,
            lat                 REAL,
            lng                 REAL,
            descripcion         TEXT,
            foto_descripcion    TEXT,
            foto_url            TEXT,
            urgencia            TEXT DEFAULT 'media',
            fecha_reporte       TEXT,
            fecha_solucion      TEXT,
            expira_en           TEXT,
            estado              TEXT DEFAULT 'pendiente',
            reportes_agrupados  INTEGER DEFAULT 1,
            id_grupo            TEXT,
            origen              TEXT DEFAULT 'automatico',
            posible_duplicado_de INTEGER,
            numero_contacto_enc TEXT,
            notas_admin         TEXT
        )
    ''')

    # Migrar columnas faltantes si la tabla ya existe (idempotente)
    existing_cols = [row[1] for row in c.execute("PRAGMA table_info(incidentes)")]
    migrations = {
        'expira_en':           'ALTER TABLE incidentes ADD COLUMN expira_en TEXT',
        'numero_contacto_enc': 'ALTER TABLE incidentes ADD COLUMN numero_contacto_enc TEXT',
        'foto_url':            'ALTER TABLE incidentes ADD COLUMN foto_url TEXT',
        'notas_admin':         'ALTER TABLE incidentes ADD COLUMN notas_admin TEXT',
    }
    for col, sql in migrations.items():
        if col not in existing_cols:
            c.execute(sql)

    # ── Tabla VIF (datos altamente sensibles, encriptados a nivel app) ──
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
            -- Campos encriptados AES-256-GCM (base64)
            victima_enc     TEXT,
            agresor_enc     TEXT,
            contacto_enc    TEXT,
            descripcion_enc TEXT,
            notas_admin_enc TEXT
        )
    ''')

    # ── Tabla de auditoría (inmutable: solo INSERT) ───────────────────
    c.execute('''
        CREATE TABLE IF NOT EXISTS audit_log (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp   TEXT NOT NULL,
            usuario     TEXT NOT NULL,
            accion      TEXT NOT NULL,
            recurso     TEXT,
            detalle     TEXT,
            ip_origen   TEXT
        )
    ''')

    # ── Tabla mensajes_raw (bot WhatsApp → webhook → aquí) ────────────
    # Almacena cada mensaje procesado del bot antes y después de pasar por IA.
    # Es la fuente de verdad para /api/reportes y el panel de mensajes del admin.
    c.execute('''
        CREATE TABLE IF NOT EXISTS mensajes_raw (
            id                  INTEGER PRIMARY KEY AUTOINCREMENT,
            waha_msg_id         TEXT UNIQUE,          -- ID nativo de WAHA/Baileys
            timestamp           INTEGER,               -- Unix timestamp
            fecha_reporte       TEXT,                  -- ISO datetime
            numero              TEXT,                  -- Número de teléfono del remitente
            nombre              TEXT,                  -- Nombre del contacto (pushName)
            origen_jid          TEXT,                  -- JID del chat (grupo o DM)
            es_grupo            INTEGER DEFAULT 0,
            body                TEXT,                  -- Texto del mensaje
            tipo_evento         TEXT DEFAULT \'otro\',
            subtipo             TEXT,
            ubicacion_texto     TEXT,
            lat                 REAL,
            lng                 REAL,
            urgencia            TEXT DEFAULT \'media\',
            descripcion         TEXT,
            estado              TEXT DEFAULT \'pendiente\',
            foto_url            TEXT,
            nota                TEXT,
            origen              TEXT DEFAULT \'whatsapp\',
            reportes_agrupados  INTEGER DEFAULT 1,
            archivado           INTEGER DEFAULT 0,
            incidente_id        INTEGER               -- FK a incidentes si fue procesado
        )
    ''')

    # Migrar columnas faltantes de mensajes_raw si la tabla ya existía
    existing_raw_cols = [row[1] for row in c.execute("PRAGMA table_info(mensajes_raw)")]
    raw_migrations = {
        'waha_msg_id':        'ALTER TABLE mensajes_raw ADD COLUMN waha_msg_id TEXT',
        'nombre':             'ALTER TABLE mensajes_raw ADD COLUMN nombre TEXT',
        'origen_jid':         'ALTER TABLE mensajes_raw ADD COLUMN origen_jid TEXT',
        'es_grupo':           'ALTER TABLE mensajes_raw ADD COLUMN es_grupo INTEGER DEFAULT 0',
        'subtipo':            'ALTER TABLE mensajes_raw ADD COLUMN subtipo TEXT',
        'descripcion':        'ALTER TABLE mensajes_raw ADD COLUMN descripcion TEXT',
        'nota':               'ALTER TABLE mensajes_raw ADD COLUMN nota TEXT',
        'reportes_agrupados': 'ALTER TABLE mensajes_raw ADD COLUMN reportes_agrupados INTEGER DEFAULT 1',
        'archivado':          'ALTER TABLE mensajes_raw ADD COLUMN archivado INTEGER DEFAULT 0',
        'incidente_id':       'ALTER TABLE mensajes_raw ADD COLUMN incidente_id INTEGER',
    }
    for col, sql in raw_migrations.items():
        if col not in existing_raw_cols:
            c.execute(sql)

    # ── Tabla outgoing_messages (cola de mensajes a enviar via WAHA) ───
    c.execute('''
        CREATE TABLE IF NOT EXISTS outgoing_messages (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at  TEXT NOT NULL,
            chat_jid    TEXT NOT NULL,    -- destino: numero@c.us o grupo@g.us
            text        TEXT NOT NULL,
            sent        INTEGER DEFAULT 0,
            sent_at     TEXT,
            error       TEXT
        )
    ''')

    conn.commit()
    conn.close()


def get_db_connection():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def log_audit(usuario: str, accion: str, recurso: str = '', detalle: str = '', ip: str = ''):
    """Registra un evento de auditoría. No se puede borrar (tabla append-only)."""
    conn = get_db_connection()
    conn.execute(
        'INSERT INTO audit_log (timestamp, usuario, accion, recurso, detalle, ip_origen) VALUES (?,?,?,?,?,?)',
        (datetime.now().isoformat(), usuario, accion, recurso, detalle, ip)
    )
    conn.commit()
    conn.close()
