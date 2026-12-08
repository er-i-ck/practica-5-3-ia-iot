/**
 * Configuración global y contratos oficiales del backend principal (Práctica 5.3).
 */

export const API_BASE_URL = "https://api-vehiculo-erick.duckdns.org";
export const WS_BASE_URL = "wss://api-vehiculo-erick.duckdns.org";
export const SWAGGER_URL = `${API_BASE_URL}/docs`;

export const VOICE_SERVICE_LOCAL_URL = "http://127.0.0.1:8001";
export const VOICE_SERVICE_PROD_URL = "https://api-vehiculo-erick.duckdns.org";

export const DEFAULT_VEHICLE_ID = 1;
export const ORIGEN_CLIENTE = "Voz-IA-Lab-5.3";
export const SESSION_TOKEN_KEY = "voice_lab_5_3_access_token";

export const STOP_COMMAND_CODE = 5;
export const MAX_AUDIO_BYTES = 2_097_152;
export const MAX_AUDIO_SECONDS = 8;
export const MIN_PULSE_DURATION_MS = 500;
export const MAX_PULSE_DURATION_MS = 1000;
export const PROPOSAL_TTL_MS = 15_000;

export const WS_PING_INTERVAL_MS = 25_000;
export const WS_MAX_RECONNECT_ATTEMPTS = 6;
export const REQUEST_TIMEOUT_MS = 12_000;
export const AI_TIMEOUT_MS = 22_000;
export const MAX_CONSOLE_LINES = 150;

/**
 * Catálogo real de 13 comandos en RDS para vehículo #1 (el código 10 NO existe).
 */
export const OFFICIAL_COMMAND_CATALOG = Object.freeze({
  1: Object.freeze({ nombre: "AVANZAR", descripcion: "mover hacia adelante", temporal: true }),
  2: Object.freeze({ nombre: "RETROCEDER", descripcion: "mover hacia atrás / reversa", temporal: true }),
  3: Object.freeze({ nombre: "GIRAR_IZQUIERDA", descripcion: "girar cabina a la izquierda", temporal: true }),
  4: Object.freeze({ nombre: "GIRAR_DERECHA", descripcion: "girar cabina a la derecha", temporal: true }),
  5: Object.freeze({ nombre: "PARAR", descripcion: "detener todo", temporal: false }),
  6: Object.freeze({ nombre: "GRUA_SUBIR", descripcion: "subir brazo / levantar pala", temporal: true }),
  7: Object.freeze({ nombre: "GRUA_BAJAR", descripcion: "bajar brazo / descender pala", temporal: true }),
  8: Object.freeze({ nombre: "DIAG_IZQ", descripcion: "desplazar carrito en diagonal / lado izquierdo", temporal: true }),
  9: Object.freeze({ nombre: "DIAG_DER", descripcion: "desplazar carrito en diagonal / lado derecho", temporal: true }),
  11: Object.freeze({ nombre: "SONIDO", descripcion: "activar/silenciar sonido o bocina", temporal: false }),
  12: Object.freeze({ nombre: "ENCENDER", descripcion: "prender control / vehículo RC", temporal: false }),
  13: Object.freeze({ nombre: "APAGAR", descripcion: "apagar control / vehículo RC", temporal: false }),
  14: Object.freeze({ nombre: "LUZ", descripcion: "encender o apagar luz LED", temporal: false }),
});

export const TEMPORAL_MOVEMENT_CODES = new Set([1, 2, 3, 4, 6, 7, 8, 9]);
export const DISCRETE_COMMAND_CODES = new Set([11, 12, 13, 14]);

/**
 * Resuelve la URL del servicio auxiliar de voz según el hostname actual.
 * @param {string} [hostname]
 * @returns {string}
 */
export function resolveVoiceServiceUrl(hostname = "") {
  const host = String(hostname || "").trim().toLowerCase();
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") {
    return VOICE_SERVICE_LOCAL_URL;
  }
  return VOICE_SERVICE_PROD_URL;
}

/**
 * Enmascara tokens Bearer o query params ?token=... antes de escribir logs.
 * @param {string} text
 * @returns {string}
 */
export function maskTokenInText(text) {
  return String(text || "")
    .replace(/([?&]token=)[^&\s]+/gi, "$1***")
    .replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]+/gi, "$1***");
}
