# App de Reportes Ciudadanos - San Antonio

Este sistema permite recoger reportes ciudadanos (ej. baches, caídas de árboles, fugas de agua) mediante un bot de WhatsApp, procesarlos con Inteligencia Artificial (Google Gemini), y visualizarlos en un panel administrativo con mapa en tiempo real.

## 📚 Arquitectura
*   **Bot WhatsApp:** Node.js + `@whiskeysockets/baileys` (Puerto 2001)
*   **Backend:** Python 3.10+ + Flask + SQLite (Puerto 5000)
*   **NLP:** Google Gemini (gemini-1.5-pro)
*   **Frontend/Proxy:** Next.js (Vanilla JS / HTML / CSS + Leaflet Maps) (Puerto 2000)

## ⚙️ Instrucciones de Instalación y Ejecución

### Requisitos Previos
1.  Tener instalado **Node.js** (versión 18 o superior).
2.  Tener instalado **Python** (versión 3.10 o superior).
3.  Tener una API Key de Google Gemini. (Obtenla en [Google AI Studio](https://aistudio.google.com/)).

### Paso 1: Configurar el Entorno
1.  Abre una terminal y dirígete a la carpeta raíz `San Antonio Responde`.
2.  Instala las dependencias del frontend:
    ```bash
    npm install
    ```
3.  Ve a la carpeta del bot y configura las variables:
    ```bash
    cd sanantonio-app/bot
    npm install
    cp .env.example .env
    ```
    Edita `.env` y asegúrate de agregar tu `GEMINI_API_KEY`.
4.  Configura el entorno de Python:
    ```bash
    cd ../backend
    python -m venv venv
    ```
    *   **Windows:** `venv\Scripts\activate`
    *   **Mac/Linux:** `source venv/bin/activate`
    ```bash
    pip install -r ../requirements.txt
    ```

### Paso 2: Iniciar el Sistema Completo
Todo el ecosistema (Frontend Next.js, Backend Flask y Bot Node.js) se orquesta mediante `concurrently`. 
Desde la raíz del proyecto (`San Antonio Responde`), ejecuta:
```bash
npm run dev
```
Esto levantará:
- **Frontend / Proxy:** en `http://localhost:2000`
- **Backend Flask:** en `http://localhost:5000`
- **Bot WhatsApp:** en la consola, donde te pedirá escanear un QR la primera vez.

### Paso 3: Uso y Pruebas
*   **El Bot:** En el grupo de WhatsApp que se llame **exactamente "San Antonio"**, pide a un vecino (o usa otro número) que envíe un reporte. Ej: *"Hay un bache gigante en la esquina de la iglesia"* o *"se cayó un árbol en la calle sucre [enlace mapa]"*.
*   **El Panel:** Abre tu navegador y dirígete a [http://localhost:2000](http://localhost:2000). Serás redirigido al panel administrativo.

## 🛡️ Despliegue en Producción
*   Usa **PM2** para mantener los servicios en ejecución:
    - Frontend: `pm2 start npm --name "sanantonio-frontend" -- run start`
    - Bot: `pm2 start sanantonio-app/bot/baileys_extractor.js --name "sanantonio-bot"`
*   Usa **Gunicorn** o **Waitress** para servir el backend de Flask detrás de un proxy reverso como **Nginx**.
