import sqlite3
import os
import sys

# Asegúrate de tener instalada la librería psycopg2 antes de correr este script:
# pip install psycopg2-binary

try:
    import psycopg2
    from psycopg2 import sql
except ImportError:
    print("Error: Por favor instala psycopg2 primero -> pip install psycopg2-binary")
    sys.exit(1)

# === CONFIGURACIÓN ===
SQLITE_DB_PATH = 'incidentes.db'
POSTGRES_URI = os.getenv('DATABASE_URL', 'postgresql://usuario:contraseña@localhost:5432/sanantonio')

def main():
    print(f"--- Iniciando Migración a PostgreSQL ---")
    print(f"Fuente (SQLite): {SQLITE_DB_PATH}")
    print(f"Destino (Postgres): {POSTGRES_URI}")

    if not os.path.exists(SQLITE_DB_PATH):
        print("Error: No se encontró la base de datos local SQLite.")
        return

    # Conectar a SQLite
    sqlite_conn = sqlite3.connect(SQLITE_DB_PATH)
    sqlite_cursor = sqlite_conn.cursor()

    # Conectar a PostgreSQL
    try:
        pg_conn = psycopg2.connect(POSTGRES_URI)
        pg_cursor = pg_conn.cursor()
    except Exception as e:
        print(f"Error al conectar con PostgreSQL: {e}")
        return

    # 1. Crear Tabla en Postgres si no existe
    create_table_query = '''
    CREATE TABLE IF NOT EXISTS incidentes (
        id SERIAL PRIMARY KEY,
        tipo_evento VARCHAR(255),
        subtipo VARCHAR(255),
        ubicacion_texto TEXT,
        lat REAL,
        lng REAL,
        descripcion TEXT,
        foto_descripcion TEXT,
        urgencia VARCHAR(50),
        fecha_reporte TIMESTAMP,
        estado VARCHAR(100),
        fecha_solucion TIMESTAMP,
        reportes_agrupados INTEGER DEFAULT 1,
        origen VARCHAR(100),
        posible_duplicado_de INTEGER,
        notas_admin TEXT
    );
    '''
    pg_cursor.execute(create_table_query)
    pg_conn.commit()

    # 2. Leer registros de SQLite
    sqlite_cursor.execute("SELECT * FROM incidentes")
    columnas = [description[0] for description in sqlite_cursor.description]
    registros = sqlite_cursor.fetchall()

    print(f"Migrando {len(registros)} registros...")

    # 3. Insertar en Postgres
    # Construimos un query dinámico basado en las columnas de SQLite
    placeholders = ', '.join(['%s'] * len(columnas))
    columnas_str = ', '.join(columnas)
    insert_query = f"INSERT INTO incidentes ({columnas_str}) VALUES ({placeholders}) ON CONFLICT (id) DO NOTHING;"

    try:
        for registro in registros:
            pg_cursor.execute(insert_query, registro)
        pg_conn.commit()
        print("¡Migración completada con éxito!")
    except Exception as e:
        pg_conn.rollback()
        print(f"Error durante la migración de datos: {e}")

    # Cerrar conexiones
    sqlite_cursor.close()
    sqlite_conn.close()
    pg_cursor.close()
    pg_conn.close()

if __name__ == "__main__":
    main()
