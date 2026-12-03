/**
 * San Antonio Responde 4.0 — Configuración de API
 */
(function () {
  var isDev = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';

  var SARAPI = !isDev
    ? 'https://YOUR-SAR-API.example.run.app'
    : '';

  var SARBOT = !isDev
    ? 'https://YOUR-SAR-BOT.example.run.app'
    : 'http://localhost:2001';

  window.SAR_API = SARAPI;
  window.BOT_API = SARBOT;

  window.NEXT_PUBLIC_SEGURIDAD_URL    = !isDev ? SARAPI : 'http://localhost:2002';
  window.NEXT_PUBLIC_BOMBEROS_URL     = !isDev ? SARAPI : 'http://localhost:2003';
  window.NEXT_PUBLIC_BOT_URL          = SARBOT;
  window.NEXT_PUBLIC_MAP_DATA_URL     = !isDev ? SARAPI : 'http://localhost:2004';
  window.NEXT_PUBLIC_COMPETENCIAS_URL = !isDev ? SARAPI : 'http://localhost:2004';
  window.NEXT_PUBLIC_IA_URL           = !isDev ? SARAPI : 'http://localhost:2005';
})();
