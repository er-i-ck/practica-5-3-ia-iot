/**
 * Orquestador principal de la aplicación web Práctica 5.3 (Control por Voz con IA).
 */

import { AiClient, AiClientError } from "./ai-client.js";
import { ApiClient, ApiError, computeAllowedCodes } from "./api-client.js";
import { AudioManager } from "./audio-manager.js";
import { VoiceCommandController, VOICE_STATES } from "./command-controller.js";
import {
  DEFAULT_VEHICLE_ID,
  MAX_AUDIO_SECONDS,
  ORIGEN_CLIENTE,
  SESSION_TOKEN_KEY,
  STOP_COMMAND_CODE,
  maskTokenInText,
  resolveVoiceServiceUrl,
} from "./config.js";
import { UiController } from "./ui.js";
import { WsClient } from "./ws-client.js";

const voiceServiceUrl = resolveVoiceServiceUrl(window.location.hostname);
console.info(`[Voz-IA-Lab-5.3] VOICE_SERVICE_URL activa: ${voiceServiceUrl}`);

const ui = new UiController();
const apiClient = new ApiClient();
const aiClient = new AiClient(voiceServiceUrl);

let currentVehicleId = DEFAULT_VEHICLE_ID;
let authorizedVehicles = [];
let allowedCodes = new Set();
let hasSession = false;
let micAvailable = AudioManager.isCaptureSupported();

ui.setVoiceServiceUrl(voiceServiceUrl);
ui.appendLog("info", `URL del servicio IA resuelta: ${voiceServiceUrl}`);

const wsClient = new WsClient({
  onStatusChange: (status) => {
    ui.setWssStatus(status);
    if (
      (status === "DESCONECTADO" || status === "FALLA" || status === "REVOCADO") &&
      !controller.modoLocal &&
      (controller.habilitado ||
        controller.state === VOICE_STATES.GRABANDO ||
        controller.state === VOICE_STATES.INTERPRETANDO ||
        controller.state === VOICE_STATES.PROPUESTA ||
        controller.state === VOICE_STATES.CONFIRMADO)
    ) {
      controller.handleFault("WSS_DESCONECTADO", `Canal WSS en estado ${status}.`);
      ui.renderProposal(null, null, `WSS ${status}: control desarmado de forma segura.`);
    }
  },
  onEvent: (evt) => {
    const evento = evt?.evento || "EVENTO";
    const time = evt?.receivedAtLocal || "--:--:--";
    if (evento === "NUEVO_MOVIMIENTO") {
      const code = evt.codigo_comando ?? evt.id_comando ?? "?";
      const name = evt.nombre_comando || "";
      const origen = evt.origen || "?";
      ui.setTelemetry({
        wssEvent: `[${time}] ${evento}: ${code} ${name} (${origen}) — eco backend`,
      });
    } else if (evento === "ESTADO_ACTUAL") {
      const cmdName = evt.nombre_comando || evt.comando || "ESTADO";
      ui.setTelemetry({ wssEvent: `[${time}] ESTADO_ACTUAL (${cmdName})` });
    } else {
      ui.setTelemetry({ wssEvent: `[${time}] ${evento}` });
    }
  },
  onLog: (level, message) => {
    ui.appendLog(level, message);
  },
  onAuthRevoked: async (detail) => {
    ui.appendLog("error", `Sesión o soporte revocado (${detail}). Cerrando sesión local.`);
    await controller.handleFault("AUTH_REVOCADA", `Autorización revocada (${detail}).`);
    clearSessionState();
  },
});

const commandAdapter = {
  canSendRemote: () =>
    hasSession &&
    apiClient.hasToken() &&
    wsClient.isConnected() &&
    Number.isInteger(currentVehicleId) &&
    currentVehicleId > 0 &&
    allowedCodes.size > 0,
  canAttemptStop: () =>
    hasSession &&
    apiClient.hasToken() &&
    Number.isInteger(currentVehicleId) &&
    currentVehicleId > 0,
  sendCommand: async (codigo, meta = {}) => {
    const resp = await apiClient.sendMovement(currentVehicleId, codigo, ORIGEN_CLIENTE);
    const ackText = `${codigo} (${meta.reason || "OK"}): ${resp?.mensaje || resp?.status || "Aceptado"}`;
    ui.setTelemetry({ httpAck: ackText });
    ui.appendLog("ok", `POST /movimientos/ aceptado -> cmd=${codigo}, ${resp?.mensaje || "success"}`);
    return resp;
  },
};

const controller = new VoiceCommandController({
  commandAdapter,
  allowedCodes,
  onStateChange: (snapshot) => {
    ui.renderControllerState(snapshot, {
      hasSession,
      canCaptureAudio: micAvailable,
    });
  },
});

const audioManager = new AudioManager({
  onWaveformFrame: (samples) => ui.drawWaveform(samples),
  onTimerTick: (elapsedMs, maxMs) => ui.setRecordTimer(elapsedMs, maxMs),
  onAutoStop: async (reason, stopPromise) => {
    ui.appendLog("warn", `Grabación finalizada automáticamente (${reason}).`);
    await processRecordedCapture(stopPromise);
  },
  onError: async (message) => {
    ui.appendLog("error", message);
    ui.drawFlatWaveform();
    await controller.handleFault("ERROR_AUDIO", message);
  },
});

if (!micAvailable) {
  ui.setMicHint("Sin soporte MediaRecorder/micrófono. Usa la entrada de texto de prueba.", true);
  ui.appendLog("warn", "Navegador sin captura de micrófono; modo de texto de prueba disponible.");
}

async function checkAllHealth() {
  try {
    const health = await apiClient.getHealth();
    const apiOk = health?.api === "DISPONIBLE";
    const rdsOk = health?.rds === "DISPONIBLE";
    ui.setBackendHealth({
      apiText: health?.api || "DESCONOCIDO",
      apiTone: apiOk ? "ok" : "warn",
      rdsText: health?.rds || "Sin verificar",
      rdsTone: rdsOk ? "ok" : "danger",
    });
    ui.appendLog("info", `GET /salud -> api=${health?.api}, rds=${health?.rds}`);
  } catch (err) {
    ui.setBackendHealth({
      apiText: "No disponible",
      apiTone: "danger",
      rdsText: "Sin verificar",
      rdsTone: "warn",
    });
    ui.appendLog("warn", `GET /salud falló (${err.message}). Amazon RDS marcado como Sin verificar.`);
  }

  try {
    const aiHealth = await aiClient.getHealth();
    const gem = aiHealth?.proveedores?.gemini ? "Gemini✓" : "Gemini✗";
    const groq = aiHealth?.proveedores?.groq ? "Groq✓" : "Groq✗";
    ui.setAiHealth({
      text: `${gem} · ${groq}`,
      tone: aiHealth?.proveedores?.gemini || aiHealth?.proveedores?.groq ? "ok" : "warn",
    });
    ui.appendLog("info", `GET /voice/health -> ${gem}, ${groq}`);
  } catch (err) {
    ui.setAiHealth({ text: "Sin conexión", tone: "danger" });
    ui.appendLog("warn", `GET /voice/health no accesible: ${err.message}`);
  }
}

function clearSessionState() {
  sessionStorage.removeItem(SESSION_TOKEN_KEY);
  apiClient.setToken(null);
  wsClient.disconnect({ manual: true, silent: true });
  hasSession = false;
  authorizedVehicles = [];
  allowedCodes = new Set();
  controller.setAllowedCodes([]);
  controller.setHabilitado(false);
  ui.setSessionState({ authenticated: false });
  ui.renderProposal(null, null, null);
  ui.renderControllerState(controller.getSnapshot(), { hasSession, canCaptureAudio: micAvailable });
}

async function loadVehicleContext(vehicleId) {
  currentVehicleId = Number(vehicleId);
  const vehicleRecord = authorizedVehicles.find((v) => Number(v.id_vehiculo) === currentVehicleId) || null;
  const [commands, stateRecord] = await Promise.all([
    apiClient.getVehicleCommands(currentVehicleId),
    apiClient.getVehicleState(currentVehicleId).catch(() => null),
  ]);

  const computed = computeAllowedCodes(vehicleRecord, commands);
  allowedCodes = computed.allowedCodes;
  controller.setAllowedCodes(allowedCodes);
  ui.renderAllowedCatalog(computed.catalogEntries);

  if (stateRecord) {
    const cmdLabel = stateRecord.nombre_comando || stateRecord.comando || stateRecord.id_comando || "—";
    ui.setVehicleStateSummary(`${cmdLabel} (${stateRecord.origen || "N/A"})`);
  } else {
    ui.setVehicleStateSummary("Sin registros previos");
  }

  wsClient.connect(currentVehicleId, apiClient.token);
  ui.appendLog(
    "info",
    `Vehículo #${currentVehicleId} listo. Comandos autorizados: [${Array.from(allowedCodes).join(", ")}]`
  );
}

async function initializeAuthenticatedSession(token, userInfo = null) {
  apiClient.setToken(token);
  const me = userInfo || (await apiClient.getMe());
  const vehicles = await apiClient.getMyVehicles();
  authorizedVehicles = Array.isArray(vehicles) ? vehicles : [];

  hasSession = true;
  const userLabel = me?.nombre || me?.correo || "Operador";
  ui.setSessionState({ authenticated: true, userLabel });

  const defaultExists = authorizedVehicles.some((v) => Number(v.id_vehiculo) === DEFAULT_VEHICLE_ID);
  const chosenId = defaultExists
    ? DEFAULT_VEHICLE_ID
    : Number(authorizedVehicles[0]?.id_vehiculo || DEFAULT_VEHICLE_ID);

  ui.renderVehicles(authorizedVehicles, chosenId);
  if (authorizedVehicles.length > 0) {
    await loadVehicleContext(chosenId);
  } else {
    ui.appendLog("warn", "El usuario no tiene vehículos autorizados en /mis-vehiculos.");
  }

  ui.renderControllerState(controller.getSnapshot(), { hasSession, canCaptureAudio: micAvailable });
}

async function submitInterpretation(requestEpoch, executorFn, fallbackTranscript = "") {
  const step = controller.beginInterpreting(requestEpoch);
  if (!step.ok) {
    return;
  }

  const provider = ui.el.selectProvider.value;
  try {
    const { proposal, clientLatencyMs } = await executorFn(provider);
    const totalLatency = Number.isFinite(proposal?.latencia_ms) ? proposal.latencia_ms : clientLatencyMs;

    const result = controller.receiveProposal(proposal, requestEpoch);
    if (result.stale) {
      ui.appendLog("warn", "Propuesta recibida tarde (epoch invalidado por STOP o falla); descartada.");
      return;
    }

    ui.setTelemetry({
      transcript: proposal.transcripcion || fallbackTranscript || "(vacía)",
      proposal: result.accepted
        ? `${result.proposal.codigo} · ${result.proposal.nombreComando} (${totalLatency} ms)`
        : `Rechazada (${totalLatency} ms)`,
    });

    if (result.accepted) {
      ui.renderProposal(proposal, result.proposal, null);
      ui.appendLog(
        "ok",
        `Propuesta IA [${provider}, ${totalLatency} ms]: "${result.proposal.transcripcion}" -> ${result.proposal.codigo} (${result.proposal.nombreComando}, ${result.proposal.duracionMs} ms). Esperando confirmación.`
      );
    } else {
      ui.renderProposal(proposal, null, result.validation?.motivoRechazo || "Propuesta rechazada.");
      ui.appendLog(
        "warn",
        `Propuesta rechazada: ${result.validation?.motivoRechazo || "Inválida"}`
      );
    }
  } catch (err) {
    if (requestEpoch !== controller.epoch) {
      return;
    }
    if (err instanceof AiClientError) {
      if (err.kind === "AUTH") {
        await controller.handleFault("AUTH_401", err.message);
        ui.renderProposal(null, null, err.message);
        ui.appendLog("error", err.message);
        clearSessionState();
        return;
      }
      if (err.kind === "QUOTA_EXCEEDED") {
        await controller.handleFault("CUOTA_429", err.message);
        ui.renderProposal(null, null, err.message);
        ui.appendLog("error", `${err.message} Cambia al otro proveedor gratuito o espera un momento.`);
        return;
      }
      if (err.kind === "TIMEOUT" || err.kind === "INVALID_JSON" || err.kind === "NETWORK" || err.kind === "SERVICE_UNAVAILABLE") {
        await controller.handleFault(err.kind, err.message);
        ui.renderProposal(null, null, err.message);
        ui.appendLog("error", err.message);
        return;
      }
      ui.renderProposal(null, null, err.message);
      ui.appendLog("warn", err.message);
      controller.cancelCapture();
      return;
    }

    const msg = maskTokenInText(err?.message || "Error inesperado al interpretar.");
    await controller.handleFault("ERROR_IA", msg);
    ui.renderProposal(null, null, msg);
    ui.appendLog("error", msg);
  }
}

async function processRecordedCapture(stopPromise) {
  const captureEpoch = controller.epoch;
  ui.drawFlatWaveform();
  ui.setRecordTimer(0, MAX_AUDIO_SECONDS * 1000);

  let capture;
  try {
    capture = await stopPromise;
  } catch (err) {
    await controller.handleFault("ERROR_CAPTURA", err?.message || "Fallo al cerrar grabación.");
    ui.appendLog("error", err?.message || "Fallo al cerrar grabación.");
    return;
  }

  if (capture.cancelled || !capture.blob || capture.blob.size === 0) {
    if (captureEpoch === controller.epoch) {
      controller.cancelCapture();
    }
    ui.appendLog("info", "Captura de audio cancelada o vacía.");
    return;
  }

  ui.setMicHint(`Audio capturado (${Math.round(capture.blob.size / 1024)} KB, ${capture.durationMs} ms).`);
  await submitInterpretation(captureEpoch, (provider) =>
    aiClient.interpretAudio({
      provider,
      vehicleId: currentVehicleId,
      audioBlob: capture.blob,
      durationMs: capture.durationMs,
      token: apiClient.token,
    })
  );
}

// Eventos de UI
ui.el.btnRefreshHealth.addEventListener("click", () => {
  checkAllHealth();
});

ui.el.loginForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const correo = ui.el.inputEmail.value.trim();
  const password = ui.el.inputPassword.value;
  if (!correo || !password) {
    return;
  }

  ui.el.btnLogin.disabled = true;
  try {
    const loginResp = await apiClient.login(correo, password);
    const token = loginResp?.access_token;
    if (!token) {
      throw new Error("El backend no devolvió access_token.");
    }
    sessionStorage.setItem(SESSION_TOKEN_KEY, token);
    ui.el.inputPassword.value = "";
    await initializeAuthenticatedSession(token, loginResp?.usuario || null);
    ui.appendLog("ok", "Inicio de sesión exitoso.");
  } catch (err) {
    ui.appendLog("error", `Login fallido: ${err.message}`);
    clearSessionState();
  } finally {
    ui.el.btnLogin.disabled = false;
  }
});

ui.el.btnLogout.addEventListener("click", async () => {
  try {
    if (apiClient.hasToken()) {
      await apiClient.logout();
    }
  } catch {
    // Cerrar sesión local aunque el backend no responda.
  }
  clearSessionState();
  ui.appendLog("info", "Sesión cerrada.");
});

ui.el.vehicleSelect.addEventListener("change", async (event) => {
  const nextId = Number(event.target.value);
  if (!nextId || !hasSession) {
    return;
  }
  await controller.emergencyStop("CAMBIO_VEHICULO");
  ui.renderProposal(null, null, null);
  try {
    await loadVehicleContext(nextId);
  } catch (err) {
    ui.appendLog("error", `Error al cambiar de vehículo: ${err.message}`);
  }
});

ui.el.switchEnableVoice.addEventListener("change", (event) => {
  const next = Boolean(event.target.checked);
  if (!next) {
    audioManager.cancelRecording();
    aiClient.abortPending();
    ui.drawFlatWaveform();
    ui.setRecordTimer(0);
    ui.renderProposal(null, null, null);
  }
  controller.setHabilitado(next);
  ui.appendLog("info", next ? "Control por voz habilitado." : "Control por voz desarmado.");
});

async function handleModeChange(isLocal) {
  audioManager.cancelRecording();
  aiClient.abortPending();
  ui.drawFlatWaveform();
  ui.setRecordTimer(0);
  ui.renderProposal(null, null, null);
  const res = await controller.setModoLocal(isLocal);
  if (res.changed) {
    ui.appendLog(
      "warn",
      `Modo cambiado a ${isLocal ? "LOCAL (simulado)" : "REMOTO (API AWS)"}${res.stopRequested ? " con PARAR (5) enviado" : ""}. Control desarmado.`
    );
  }
}

ui.el.modeLocalRadio.addEventListener("change", () => {
  if (ui.el.modeLocalRadio.checked) {
    handleModeChange(true);
  }
});

ui.el.modeRemoteRadio.addEventListener("change", () => {
  if (ui.el.modeRemoteRadio.checked) {
    handleModeChange(false);
  }
});

ui.el.btnRecord.addEventListener("click", async () => {
  if (!hasSession || !controller.habilitado) {
    return;
  }
  const rec = controller.beginRecording();
  if (!rec.ok) {
    ui.appendLog("warn", rec.reason);
    return;
  }

  ui.renderProposal(null, null, null);
  try {
    const info = await audioManager.startRecording();
    ui.setMicHint(`Grabando (${info.mimeType})... habla ahora.`);
    ui.appendLog("info", `Grabación iniciada (${info.mimeType}, límite ${MAX_AUDIO_SECONDS} s).`);
  } catch (err) {
    controller.cancelCapture();
    ui.drawFlatWaveform();
    ui.setRecordTimer(0);
    if (err?.code === "MIC_PERMISSION_DENIED" || err?.code === "MIC_NOT_FOUND" || err?.code === "MIC_UNSUPPORTED") {
      micAvailable = false;
      ui.setMicHint(err.message, true);
      ui.renderControllerState(controller.getSnapshot(), { hasSession, canCaptureAudio: micAvailable });
    } else {
      ui.setMicHint(err?.message || "No se pudo iniciar el micrófono.", true);
    }
    ui.appendLog("warn", err?.message || "Error al acceder al micrófono.");
  }
});

ui.el.btnFinishRecord.addEventListener("click", async () => {
  if (!audioManager.isRecording) {
    return;
  }
  await processRecordedCapture(audioManager.stopRecording());
});

ui.el.btnCancelRecord.addEventListener("click", async () => {
  aiClient.abortPending();
  await audioManager.cancelRecording();
  ui.drawFlatWaveform();
  ui.setRecordTimer(0);
  controller.cancelCapture();
  ui.renderProposal(null, null, null);
  ui.appendLog("info", "Captura o interpretación cancelada por el usuario.");
});

ui.el.textTestForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const phrase = ui.el.inputTextTest.value.trim();
  if (!phrase || !hasSession || !controller.habilitado) {
    return;
  }
  const rec = controller.beginRecording();
  if (!rec.ok) {
    ui.appendLog("warn", rec.reason);
    return;
  }
  ui.renderProposal(null, null, null);
  await submitInterpretation(
    rec.epoch,
    (provider) =>
      aiClient.interpretText({
        provider,
        vehicleId: currentVehicleId,
        textoPrueba: phrase,
        token: apiClient.token,
      }),
    phrase
  );
});

ui.el.btnConfirmProposal.addEventListener("click", async () => {
  const res = await controller.confirmProposal();
  if (!res.executed) {
    ui.appendLog("warn", `Confirmación rechazada: ${res.reason}`);
    return;
  }

  const exec = res.execution;
  ui.setTelemetry({
    confirmation: `Confirmado (${exec.codigo} · ${exec.nombre}) [${exec.modoLocal ? "LOCAL" : "REMOTO"}]`,
    httpAck: exec.modoLocal ? "Modo local simulado (sin POST)" : ui.el.telHttpAck.textContent,
  });

  if (exec.modoLocal) {
    ui.appendLog(
      "ok",
      `[SIMULADO LOCAL] Ejecutado ${exec.codigo} (${exec.nombre}) por ${exec.duracionMs} ms (sin envío a AWS).`
    );
  }
  ui.renderProposal(null, null, null);
});

ui.el.btnDiscardProposal.addEventListener("click", () => {
  controller.discardProposal();
  ui.renderProposal(null, null, null);
  ui.appendLog("info", "Propuesta descartada por el usuario.");
});

async function triggerEmergencyStop(source) {
  aiClient.abortPending();
  await audioManager.cancelRecording();
  ui.drawFlatWaveform();
  ui.setRecordTimer(0);
  const res = await controller.emergencyStop(source);
  ui.renderProposal(null, null, null);
  ui.setTelemetry({
    confirmation: `STOP DIRECTO (${STOP_COMMAND_CODE}) [${source}]`,
    httpAck: res.remoteSent
      ? ui.el.telHttpAck.textContent
      : res.error
        ? `Error STOP: ${res.error}`
        : "Paro local ejecutado",
  });
  ui.appendLog(
    res.error ? "error" : "warn",
    `PARO DE EMERGENCIA (${source}) ejecutado sin pasar por IA. Control desarmado.`
  );
}

ui.el.btnStopGiant.addEventListener("click", () => {
  triggerEmergencyStop("BOTON_GIGANTE_STOP");
});

ui.el.btnClearConsole.addEventListener("click", () => {
  ui.clearConsole();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    triggerEmergencyStop("TECLA_ESCAPE");
    return;
  }
  if (event.code === "Space" || event.key === " ") {
    const tag = (event.target?.tagName || "").toUpperCase();
    const isEditable =
      tag === "INPUT" ||
      tag === "TEXTAREA" ||
      tag === "SELECT" ||
      Boolean(event.target?.isContentEditable);
    if (!isEditable) {
      event.preventDefault();
      triggerEmergencyStop("TECLA_SPACE");
    }
  }
});

document.addEventListener("visibilitychange", async () => {
  if (document.hidden) {
    aiClient.abortPending();
    await audioManager.cancelRecording();
    ui.drawFlatWaveform();
    ui.setRecordTimer(0);
    if (
      controller.habilitado ||
      controller.state !== VOICE_STATES.DESARMADO
    ) {
      await controller.handleFault("TAB_HIDDEN", "Pestaña ocultada: captura detenida y control desarmado.");
      ui.renderProposal(null, null, null);
      ui.appendLog("warn", "Pestaña ocultada: micrófono liberado y control desarmado.");
    }
  }
});

window.addEventListener("beforeunload", () => {
  aiClient.abortPending();
  audioManager.cancelRecording();
  wsClient.disconnect({ manual: true, silent: true });
});

// Arranque inicial
(async function bootstrap() {
  ui.renderControllerState(controller.getSnapshot(), { hasSession, canCaptureAudio: micAvailable });
  await checkAllHealth();

  const savedToken = sessionStorage.getItem(SESSION_TOKEN_KEY);
  if (savedToken) {
    try {
      await initializeAuthenticatedSession(savedToken);
      ui.appendLog("ok", "Sesión restaurada desde sessionStorage.");
    } catch (err) {
      ui.appendLog("warn", `Token previo inválido o expirado: ${maskTokenInText(err.message)}`);
      clearSessionState();
    }
  }
})();
