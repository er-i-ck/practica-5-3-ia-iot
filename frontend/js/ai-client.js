/**
 * Cliente Fetch para el servicio auxiliar de voz IA (GET /voice/health, POST /voice/interpret).
 * Usa FormData sin establecer Content-Type manualmente y mide la latencia en ms.
 */

import { AI_TIMEOUT_MS } from "./config.js";

export class AiClientError extends Error {
  constructor(message, { status = 0, kind = "UNKNOWN", payload = null } = {}) {
    super(message);
    this.name = "AiClientError";
    this.status = status;
    this.kind = kind;
    this.payload = payload;
  }
}

function classifyHttpStatus(status, detail) {
  if (status === 401) {
    return { kind: "AUTH", message: detail || "Sesión expirada o no autorizada (401)." };
  }
  if (status === 413) {
    return { kind: "PAYLOAD_TOO_LARGE", message: detail || "El audio supera el límite de 2 MB (413)." };
  }
  if (status === 415) {
    return { kind: "UNSUPPORTED_MEDIA", message: detail || "Formato de audio no permitido (415)." };
  }
  if (status === 422) {
    return { kind: "VALIDATION", message: detail || "Parámetros de solicitud inválidos (422)." };
  }
  if (status === 429) {
    return {
      kind: "QUOTA_EXCEEDED",
      message: detail || "Cuota gratuita del proveedor de IA agotada temporalmente (429).",
    };
  }
  if (status === 503) {
    return { kind: "SERVICE_UNAVAILABLE", message: detail || "Proveedor o servicio IA no disponible (503)." };
  }
  if (status === 504) {
    return { kind: "TIMEOUT", message: detail || "Tiempo de espera agotado en el proveedor de IA (504)." };
  }
  return { kind: "HTTP_ERROR", message: detail || `Error HTTP ${status} en servicio IA.` };
}

export class AiClient {
  constructor(baseUrl, timeoutMs = AI_TIMEOUT_MS) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.timeoutMs = timeoutMs;
    this._activeController = null;
  }

  setBaseUrl(baseUrl) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
  }

  abortPending() {
    if (this._activeController) {
      this._activeController.abort();
      this._activeController = null;
    }
  }

  async getHealth() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7000);
    try {
      const response = await fetch(`${this.baseUrl}/voice/health`, {
        method: "GET",
        headers: { Accept: "application/json" },
        cache: "no-store",
        signal: controller.signal,
      });
      const text = await response.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        throw new AiClientError("JSON inválido en /voice/health.", {
          status: response.status,
          kind: "INVALID_JSON",
        });
      }
      if (!response.ok) {
        const info = classifyHttpStatus(response.status, payload?.detail);
        throw new AiClientError(info.message, { status: response.status, kind: info.kind, payload });
      }
      return payload;
    } catch (error) {
      if (error instanceof AiClientError) {
        throw error;
      }
      if (error?.name === "AbortError") {
        throw new AiClientError("Timeout al consultar /voice/health.", { status: 504, kind: "TIMEOUT" });
      }
      throw new AiClientError("Servicio auxiliar IA no alcanzable.", { status: 0, kind: "NETWORK" });
    } finally {
      clearTimeout(timer);
    }
  }

  async _postInterpret(formData, token) {
    if (!token) {
      throw new AiClientError("Debes iniciar sesión antes de consultar la IA.", {
        status: 401,
        kind: "AUTH",
      });
    }

    this.abortPending();
    const controller = new AbortController();
    this._activeController = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const started = performance.now();

    try {
      const response = await fetch(`${this.baseUrl}/voice/interpret`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body: formData,
        cache: "no-store",
        signal: controller.signal,
      });

      const clientLatencyMs = Math.round(performance.now() - started);
      const rawText = await response.text();
      let payload = null;
      try {
        payload = rawText ? JSON.parse(rawText) : null;
      } catch {
        throw new AiClientError("El servicio IA devolvió una respuesta no JSON.", {
          status: response.status,
          kind: "INVALID_JSON",
        });
      }

      if (!response.ok) {
        const info = classifyHttpStatus(response.status, payload?.detail);
        throw new AiClientError(info.message, {
          status: response.status,
          kind: info.kind,
          payload,
        });
      }

      if (!payload || typeof payload !== "object") {
        throw new AiClientError("Estructura JSON vacía en respuesta IA.", {
          status: response.status,
          kind: "INVALID_JSON",
        });
      }

      return {
        proposal: payload,
        clientLatencyMs,
      };
    } catch (error) {
      if (error instanceof AiClientError) {
        throw error;
      }
      if (error?.name === "AbortError") {
        throw new AiClientError("Solicitud de interpretación cancelada o agotó el tiempo límite.", {
          status: 504,
          kind: "TIMEOUT",
        });
      }
      throw new AiClientError(error?.message || "No se pudo conectar con el servicio IA.", {
        status: 0,
        kind: "NETWORK",
      });
    } finally {
      clearTimeout(timer);
      if (this._activeController === controller) {
        this._activeController = null;
      }
    }
  }

  async interpretAudio({ provider, vehicleId, audioBlob, durationMs, token }) {
    const formData = new FormData();
    formData.append("provider", provider);
    formData.append("id_vehiculo", String(vehicleId));
    formData.append("duration_ms", String(Math.round(durationMs || 0)));

    const mime = audioBlob?.type || "audio/webm";
    const ext = mime.includes("ogg")
      ? "ogg"
      : mime.includes("mp4") || mime.includes("m4a")
        ? "m4a"
        : mime.includes("mpeg")
          ? "mp3"
          : mime.includes("wav")
            ? "wav"
            : "webm";
    formData.append("audio", audioBlob, `comando.${ext}`);
    return this._postInterpret(formData, token);
  }

  async interpretText({ provider, vehicleId, textoPrueba, token }) {
    const formData = new FormData();
    formData.append("provider", provider);
    formData.append("id_vehiculo", String(vehicleId));
    formData.append("texto_prueba", String(textoPrueba || "").trim());
    return this._postInterpret(formData, token);
  }
}
