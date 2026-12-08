/**
 * Cliente REST para el backend principal (FastAPI + MySQL RDS en AWS).
 * Todas las llamadas usan AbortController y cache: "no-store".
 */

import {
  API_BASE_URL,
  OFFICIAL_COMMAND_CATALOG,
  ORIGEN_CLIENTE,
  REQUEST_TIMEOUT_MS,
} from "./config.js";

/**
 * Cruza el catálogo real activo (activo === 1) con comandos_permitidos del vehículo.
 * @param {object|null} vehicleRecord
 * @param {Array<object>} catalogItems
 * @returns {{ allowedCodes: Set<number>, catalogEntries: Array<object> }}
 */
export function computeAllowedCodes(vehicleRecord, catalogItems) {
  const permittedSet = Array.isArray(vehicleRecord?.comandos_permitidos)
    ? new Set(vehicleRecord.comandos_permitidos.map((c) => Number(c)).filter(Number.isInteger))
    : null;

  const allowedCodes = new Set();
  const catalogEntries = [];

  for (const item of Array.isArray(catalogItems) ? catalogItems : []) {
    if (!item || (item.activo !== 1 && item.activo !== true)) {
      continue;
    }
    const code = Number(item.codigo);
    if (!Number.isInteger(code) || !OFFICIAL_COMMAND_CATALOG[code]) {
      continue;
    }
    if (permittedSet && !permittedSet.has(code)) {
      continue;
    }
    if (!allowedCodes.has(code)) {
      allowedCodes.add(code);
      const official = OFFICIAL_COMMAND_CATALOG[code];
      catalogEntries.push({
        id_comando: item.id_comando ?? code,
        codigo: code,
        nombre: String(item.nombre || official.nombre),
        descripcion: String(item.descripcion || official.descripcion),
        temporal: official.temporal,
      });
    }
  }

  catalogEntries.sort((a, b) => a.codigo - b.codigo);
  return { allowedCodes, catalogEntries };
}

export class ApiError extends Error {
  constructor(message, status = 0, payload = null) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.payload = payload;
  }
}

export class ApiClient {
  constructor(baseUrl = API_BASE_URL, timeoutMs = REQUEST_TIMEOUT_MS) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this.token = null;
  }

  setToken(token) {
    this.token = token ? String(token).trim() : null;
  }

  hasToken() {
    return Boolean(this.token);
  }

  async _request(path, { method = "GET", body = null, auth = true, timeoutMs = this.timeoutMs } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers = {
      Accept: "application/json",
    };

    if (auth) {
      if (!this.token) {
        clearTimeout(timer);
        throw new ApiError("No hay token de sesión activo.", 401);
      }
      headers.Authorization = `Bearer ${this.token}`;
    }

    let serializedBody;
    if (body !== null && body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(body);
    }

    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: serializedBody,
        cache: "no-store",
        signal: controller.signal,
      });

      const rawText = await response.text();
      let payload = null;
      if (rawText) {
        try {
          payload = JSON.parse(rawText);
        } catch {
          payload = { detail: rawText };
        }
      }

      if (!response.ok) {
        const detail =
          (payload && typeof payload.detail === "string" && payload.detail) ||
          (payload && typeof payload.mensaje === "string" && payload.mensaje) ||
          `Error HTTP ${response.status}`;
        throw new ApiError(detail, response.status, payload);
      }

      return payload;
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      if (error && error.name === "AbortError") {
        throw new ApiError(`Tiempo de espera agotado (${timeoutMs} ms) en ${path}.`, 504);
      }
      throw new ApiError(error?.message || "Error de red con el backend principal.", 0);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * GET /salud (sin auth)
   */
  async getHealth() {
    return this._request("/salud", { method: "GET", auth: false, timeoutMs: 8000 });
  }

  /**
   * POST /auth/login
   */
  async login(correo, password) {
    return this._request("/auth/login", {
      method: "POST",
      auth: false,
      body: { correo, password },
    });
  }

  /**
   * GET /auth/me
   */
  async getMe() {
    return this._request("/auth/me", { method: "GET", auth: true });
  }

  /**
   * POST /auth/logout
   */
  async logout() {
    return this._request("/auth/logout", { method: "POST", auth: true });
  }

  /**
   * GET /mis-vehiculos
   */
  async getMyVehicles() {
    return this._request("/mis-vehiculos", { method: "GET", auth: true });
  }

  /**
   * GET /comandos/vehiculo/{id_vehiculo}
   */
  async getVehicleCommands(vehicleId) {
    return this._request(`/comandos/vehiculo/${encodeURIComponent(vehicleId)}`, {
      method: "GET",
      auth: true,
    });
  }

  /**
   * GET /estado/{id_vehiculo} -> array, tomar [0]
   */
  async getVehicleState(vehicleId) {
    const data = await this._request(`/estado/${encodeURIComponent(vehicleId)}`, {
      method: "GET",
      auth: true,
    });
    if (Array.isArray(data)) {
      return data[0] ?? null;
    }
    return data ?? null;
  }

  /**
   * POST /movimientos/ (NUNCA GET)
   * @param {number} vehicleId
   * @param {number} commandCode Código estándar 1..14 (sin 10)
   * @param {string} [origin]
   */
  async sendMovement(vehicleId, commandCode, origin = ORIGEN_CLIENTE) {
    return this._request("/movimientos/", {
      method: "POST",
      auth: true,
      body: {
        id_vehiculo: Number(vehicleId),
        id_comando: Number(commandCode),
        origen: origin,
      },
    });
  }
}
