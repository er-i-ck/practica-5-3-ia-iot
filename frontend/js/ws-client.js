/**
 * Cliente WebSocket (WSS) con ping cada 25s, reconexión exponencial limitada
 * y enmascaramiento estricto del token en logs. NUNCA reenvía comandos acumulados.
 */

import {
  WS_BASE_URL,
  WS_MAX_RECONNECT_ATTEMPTS,
  WS_PING_INTERVAL_MS,
  maskTokenInText,
} from "./config.js";

export class WsClient {
  constructor({
    baseUrl = WS_BASE_URL,
    pingIntervalMs = WS_PING_INTERVAL_MS,
    maxReconnectAttempts = WS_MAX_RECONNECT_ATTEMPTS,
    onStatusChange = () => {},
    onEvent = () => {},
    onLog = () => {},
    onAuthRevoked = () => {},
  } = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.pingIntervalMs = pingIntervalMs;
    this.maxReconnectAttempts = maxReconnectAttempts;
    this.onStatusChange = onStatusChange;
    this.onEvent = onEvent;
    this.onLog = onLog;
    this.onAuthRevoked = onAuthRevoked;

    this.socket = null;
    this.vehicleId = null;
    this.token = null;
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this.status = "DESCONECTADO";
  }

  isConnected() {
    return this.status === "CONECTADO" && this.socket && this.socket.readyState === WebSocket.OPEN;
  }

  _setStatus(nextStatus, detail = "") {
    this.status = nextStatus;
    this.onStatusChange(nextStatus, detail);
  }

  _clearTimers() {
    if (this._pingTimer !== null) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  connect(vehicleId, token) {
    if (!vehicleId || !token) {
      this.onLog("warn", "No se puede abrir WSS sin id_vehiculo y token Bearer.");
      return;
    }

    this.disconnect({ manual: true, silent: true });
    this.vehicleId = Number(vehicleId);
    this.token = String(token).trim();
    this.manualClose = false;
    this.reconnectAttempts = 0;
    this._openSocket();
  }

  _openSocket() {
    if (this.manualClose || !this.vehicleId || !this.token) {
      return;
    }

    const rawUrl = `${this.baseUrl}/ws/${encodeURIComponent(this.vehicleId)}?token=${encodeURIComponent(this.token)}`;
    const maskedUrl = maskTokenInText(rawUrl);
    this._setStatus("CONECTANDO", maskedUrl);
    this.onLog("info", `Conectando WSS a ${maskedUrl}`);

    let ws;
    try {
      ws = new WebSocket(rawUrl);
    } catch (err) {
      this.onLog("error", `Error al instanciar WebSocket: ${maskTokenInText(err?.message || err)}`);
      this._scheduleReconnect();
      return;
    }

    this.socket = ws;

    ws.addEventListener("open", () => {
      if (this.socket !== ws) {
        return;
      }
      this.reconnectAttempts = 0;
      this._setStatus("CONECTADO", maskedUrl);
      this.onLog("ok", `WSS conectado (${maskedUrl}). Keep-alive cada ${this.pingIntervalMs} ms.`);
      this._startPingLoop();
    });

    ws.addEventListener("message", (event) => {
      if (this.socket !== ws) {
        return;
      }
      this._handleMessage(event.data);
    });

    ws.addEventListener("error", () => {
      if (this.socket !== ws) {
        return;
      }
      this.onLog("error", "Error de transporte en canal WSS.");
    });

    ws.addEventListener("close", (event) => {
      if (this.socket !== ws) {
        return;
      }
      this._clearTimers();
      this.socket = null;

      if (this.manualClose) {
        this._setStatus("DESCONECTADO", "Cierre manual");
        return;
      }

      if (event.code === 4401 || event.code === 4403) {
        this._setStatus("REVOCADO", `Código WSS ${event.code}`);
        this.onLog("error", `WSS cerró por autenticación/permiso (${event.code}).`);
        this.onAuthRevoked(event.code);
        return;
      }

      this._setStatus("DESCONECTADO", `Código ${event.code || "N/A"}`);
      this.onLog("warn", `WSS desconectado (código ${event.code || "N/A"}).`);
      this._scheduleReconnect();
    });
  }

  _startPingLoop() {
    if (this._pingTimer !== null) {
      clearInterval(this._pingTimer);
    }
    this._pingTimer = setInterval(() => {
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        try {
          this.socket.send("ping");
        } catch {
          // El evento close gestionará la reconexión.
        }
      }
    }, this.pingIntervalMs);
  }

  _scheduleReconnect() {
    if (this.manualClose) {
      return;
    }
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this._setStatus("FALLA", "Límite de reconexiones alcanzado");
      this.onLog(
        "error",
        `WSS agotó ${this.maxReconnectAttempts} intentos de reconexión. Sin reenvío automático de comandos.`
      );
      return;
    }

    const delayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.onLog(
      "warn",
      `Reintentando WSS (${this.reconnectAttempts}/${this.maxReconnectAttempts}) en ${delayMs} ms...`
    );
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._openSocket();
    }, delayMs);
  }

  _handleMessage(rawData) {
    let parsed = null;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      this.onLog("warn", `Mensaje WSS no JSON recibido: ${maskTokenInText(String(rawData))}`);
      return;
    }

    const evento = parsed?.evento || "DESCONOCIDO";
    const localTime = new Date().toLocaleTimeString("es-MX", { hour12: false });

    if (evento === "PONG") {
      return;
    }

    if (evento === "ERROR_AUTH" || evento === "SOPORTE_REVOCADO") {
      this.onLog("error", `Evento WSS ${evento} recibido a las ${localTime}.`);
      this.onEvent({ ...parsed, receivedAtLocal: localTime });
      this.onAuthRevoked(evento);
      return;
    }

    if (evento === "NUEVO_MOVIMIENTO") {
      this.onLog(
        "ok",
        `WSS NUEVO_MOVIMIENTO [${localTime}]: cmd=${parsed.codigo_comando ?? parsed.id_comando} (${parsed.nombre_comando || "?"}) origen=${parsed.origen || "?"} [eco backend, NO confirmación física ESP8266]`
      );
    } else if (evento === "ESTADO_ACTUAL") {
      this.onLog("info", `WSS ESTADO_ACTUAL recibido [${localTime}].`);
    } else {
      this.onLog("info", `WSS ${evento} recibido [${localTime}].`);
    }

    this.onEvent({
      ...parsed,
      receivedAtLocal: localTime,
    });
  }

  disconnect({ manual = true, silent = false } = {}) {
    this.manualClose = manual;
    this._clearTimers();
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      try {
        ws.close(1000, "Cierre controlado");
      } catch {
        // Ignorar errores al cerrar un socket ya cerrado.
      }
    }
    this._setStatus("DESCONECTADO", manual ? "Desconectado" : "Interrumpido");
    if (!silent) {
      this.onLog("info", "Canal WSS cerrado.");
    }
  }
}
