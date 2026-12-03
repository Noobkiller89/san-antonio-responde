"""
crypto_utils.py — Módulo de Encriptación AES-256-GCM
San Antonio Responde 3.0 — Capa de Seguridad
Todos los datos sensibles (números de teléfono, VIF) pasan por aquí.
"""

import os
import base64
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC
from cryptography.hazmat.primitives import hashes


def _load_key() -> bytes:
    """Carga la clave AES-256 desde variable de entorno."""
    key_hex = os.environ.get('ENCRYPTION_KEY_HEX')
    if key_hex:
        try:
            # Limpiar posibles espacios o saltos de línea de Windows
            key_hex = key_hex.strip()
            key_bytes = bytes.fromhex(key_hex)
            if len(key_bytes) == 32:
                return key_bytes
            print(f"[CRYPTO] Error: La clave debe ser de 32 bytes (64 chars hex), se recibio: {len(key_bytes)} bytes.")
        except Exception as e:
            print(f"[CRYPTO] Error al procesar ENCRYPTION_KEY_HEX: {e}")

    password_env = os.environ.get('ENCRYPTION_PASSWORD')
    salt_env = os.environ.get('ENCRYPTION_SALT')
    if not password_env:
        import secrets
        print("[CRYPTO] WARNING: ENCRYPTION_PASSWORD is not set. Using a random one-time key; data encrypted in this session cannot be read after a restart.")
        return secrets.token_bytes(32)
    if not salt_env:
        raise RuntimeError("ENCRYPTION_SALT must be set together with ENCRYPTION_PASSWORD")
    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt_env.encode('utf-8'),
        iterations=200_000,
    )
    password = password_env.encode()
    return kdf.derive(password)


# Instancia global — se inicializa una vez al importar
_KEY: bytes = _load_key()
_AESGCM: AESGCM = AESGCM(_KEY)


def encrypt_field(plaintext: str) -> str:
    """
    Encripta un campo de texto con AES-256-GCM.
    Devuelve un string base64 con nonce (12 bytes) + ciphertext + tag.
    """
    if not plaintext:
        return plaintext
    nonce = os.urandom(12)  # 96 bits, único por operación
    ciphertext = _AESGCM.encrypt(nonce, plaintext.encode('utf-8'), None)
    return base64.b64encode(nonce + ciphertext).decode('utf-8')


def decrypt_field(ciphertext_b64: str) -> str:
    """
    Desencripta un campo cifrado con AES-256-GCM.
    Devuelve el texto original o '[PROTEGIDO]' si falla.
    """
    if not ciphertext_b64:
        return ciphertext_b64
    try:
        raw = base64.b64decode(ciphertext_b64.encode('utf-8'))
        nonce, ciphertext = raw[:12], raw[12:]
        return _AESGCM.decrypt(nonce, ciphertext, None).decode('utf-8')
    except Exception:
        return '[PROTEGIDO]'


def mask_phone(phone: str) -> str:
    """
    Enmascara un número de teléfono para display público.
    Ej: '593987654321' → '***654321'
    """
    if not phone or len(phone) < 6:
        return '***'
    return '*' * (len(phone) - 4) + phone[-4:]
