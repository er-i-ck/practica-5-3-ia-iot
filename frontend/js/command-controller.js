/**
 * Controlador determinista puro de comandos por voz (sin DOM ni red).
 * Compatible con el patrón commandAdapter de control-excavadora-iot.
 */

import {
  DISCRETE_COMMAND_CODES,
  MAX_PULSE_DURATION_MS,
  MIN_PULSE_DURATION_MS,
  OFFICIAL_COMMAND_CATALOG,
  PROPOSAL_TTL_MS,
  STOP_COMMAND_CODE,
  TEMPORAL_MOVEMENT_CODES,
} from "./config.js";

export const VOICE_STATES = Object.freeze({
  DESARMADO: "DESARMADO",
  GRABANDO: "GRABANDO",
  INTERPRETANDO: "INTERPRETANDO",
  PROPUESTA: "PROPUESTA",
  CONFIRMADO: "CONFIRMADO",
  ERROR: "ERROR",
});

const SILENCE_MARKERS = new Set([
  "",
  "...",
  "..",
  ".",
  "-",
  "[silencio]",
  "(silencio)",
  "silencio",
  "[ruido]",
  "(ruido)",
  "ruido",
  "[inaudible]",
  "(inaudible)",
]);

const SQL_PATH_CODE_REGEX =
  /(\b(select|insert|update|delete|drop|alter|union|exec|execute)\b|--|\/\*|\*\/|;\s*drop|;\s*select|\.\.\/|\/etc\/|c:\\|https?:\/\/|<script|eval\(|os\.system)/i;

const NEGATION_REGEX =
  /(\b(no|nunca|jam[aá]s|tampoco|evita|prohibido|don't|dont|do\s+not|never)\b|deja\s+de|sin\s+mover)/i;

const AMBIGUOUS_PHRASES = [
  "muévete",
  "muevete",
  "moverse",
  "haz algo",
  "has algo",
  "hacer algo",
  "trabaja",
  "actúa",
  "actua",
  "comienza",
  "opera",
];

const MULTI_ORDER_CONNECTOR_REGEX =
  /\b(y\s+luego|y\s+despu[eé]s|despu[eé]s|luego|tambi[eé]n|adem[aá]s|entonces)\b/i;

const ACTION_GROUPS = [
  ["avanzar", /\b(avanza|avanzar|adelante|frente)\b/i],
  ["retroceder", /\b(retrocede|retroceder|atr[aá]s|reversa)\b/i],
  ["girar_cabina", /\b(gira|girar|rota|rotar|vuelta)\b/i],
  [
    "parar",
    /\b(para(?!\s+(?:adelante|atr[aá]s|arriba|abajo|(?:la\s+)?(?:izquierda|derecha)))|parar|det[eé]n|detener|detente|alto|stop)\b/i,
  ],
  ["subir", /\b(sube|subir|levanta|levantar|arriba|eleva|elevar)\b/i],
  ["bajar", /\b(baja|bajar|desciende|descender|abajo)\b/i],
  ["diagonal", /\b(diagonal|diagonales|de\s+lado|lateral|lateralmente)\b/i],
  ["sonido", /\b(sonido|bocina|claxon|pito|silencia|silenciar)\b/i],
  ["encender", /\b(enciende|encender|prende|prender)\b/i],
  ["apagar", /\b(apaga|apagar)\b/i],
  ["luz", /\b(luz|luces|led|faro|faros)\b/i],
];

const POWER_TARGET_REGEX = /\b(veh[ií]culo|control|excavadora|gr[uú]a|carro|equipo|rc|sistema)\b/i;
const CLAUSE_CONJUNCTION_REGEX = /(\b(?:y|e)\b|,|;)/i;

function hasMultipleOrders(text) {
  if (MULTI_ORDER_CONNECTOR_REGEX.test(text)) {
    return true;
  }
  const matched = new Set();
  for (const [name, regex] of ACTION_GROUPS) {
    if (regex.test(text)) {
      matched.add(name);
    }
  }
  if (matched.has("encender") && matched.has("apagar")) {
    return true;
  }
  if (
    (matched.has("encender") || matched.has("apagar")) &&
    (matched.has("luz") || matched.has("sonido"))
  ) {
    const dualPowerAndSubsystem =
      POWER_TARGET_REGEX.test(text) && CLAUSE_CONJUNCTION_REGEX.test(text);
    if (!dualPowerAndSubsystem) {
      matched.delete("encender");
      matched.delete("apagar");
    }
  }
  return matched.size >= 2;
}

/**
 * Valida en cliente una propuesta JSON de IA contra tipos, catálogo y allowedCodes.
 * @param {unknown} rawProposal
 * @param {Iterable<number>} allowedCodes
 */
export function validateProposalClient(rawProposal, allowedCodes) {
  const reject = (motivoRechazo, transcripcion = "") => ({
    valido: false,
    transcripcion,
    codigo: null,
    codigoNumerico: null,
    nombreComando: null,
    duracionMs: 0,
    motivoRechazo,
  });

  if (!rawProposal || typeof rawProposal !== "object" || Array.isArray(rawProposal)) {
    return reject("La propuesta recibida no es un objeto JSON.");
  }

  const { valido, transcripcion, codigo, duracion_ms: duracionRaw } = rawProposal;

  if (typeof valido !== "boolean") {
    return reject("Campo 'valido' inválido en propuesta JSON.");
  }
  if (typeof transcripcion !== "string") {
    return reject("Campo 'transcripcion' inválido en propuesta JSON.");
  }
  const cleanTranscript = transcripcion.trim();

  if (typeof duracionRaw !== "number" || !Number.isInteger(duracionRaw)) {
    return reject("Campo 'duracion_ms' debe ser un entero.", cleanTranscript);
  }

  if (SQL_PATH_CODE_REGEX.test(cleanTranscript)) {
    return reject("Entrada rechazada por contener patrones de SQL, rutas o código.", cleanTranscript);
  }

  if (!valido) {
    const serverReason =
      typeof rawProposal.motivo_rechazo === "string" && rawProposal.motivo_rechazo.trim()
        ? rawProposal.motivo_rechazo.trim()
        : "La IA determinó que la frase no representa una única orden válida.";
    return reject(serverReason, cleanTranscript);
  }

  if (
    SILENCE_MARKERS.has(cleanTranscript.toLowerCase()) ||
    !/[a-zA-ZáéíóúÁÉÍÓÚñÑ0-9]/.test(cleanTranscript)
  ) {
    return reject("Transcripción vacía o silencio detectado.", cleanTranscript);
  }

  if (NEGATION_REGEX.test(cleanTranscript)) {
    return reject("Orden rechazada por contener una negación.", cleanTranscript);
  }

  const normalizedPhrase = cleanTranscript.replace(/[¡!¿?.,;:]+/g, " ").trim().toLowerCase();
  const actionMatches = ACTION_GROUPS.reduce(
    (acc, [, regex]) => acc + (regex.test(normalizedPhrase) ? 1 : 0),
    0
  );
  if (
    AMBIGUOUS_PHRASES.includes(normalizedPhrase) ||
    (actionMatches === 0 && AMBIGUOUS_PHRASES.some((phrase) => normalizedPhrase.includes(phrase)))
  ) {
    return reject("Orden rechazada por ambigüedad.", cleanTranscript);
  }

  if (hasMultipleOrders(cleanTranscript)) {
    return reject("Orden rechazada por contener múltiples acciones.", cleanTranscript);
  }

  if (typeof codigo !== "string" || !/^\d+$/.test(codigo.trim())) {
    return reject("Propuesta contradictoria: 'valido=true' sin código válido.", cleanTranscript);
  }

  const codeInt = Number.parseInt(codigo.trim(), 10);
  const catalogEntry = OFFICIAL_COMMAND_CATALOG[codeInt];
  if (!catalogEntry) {
    return reject(`Código desconocido (${codeInt}).`, cleanTranscript);
  }

  const allowedSet = new Set(Array.from(allowedCodes || [], (c) => Number(c)));
  if (!allowedSet.has(codeInt)) {
    return reject(`El código ${codeInt} no está autorizado para este vehículo.`, cleanTranscript);
  }

  if (duracionRaw < 0) {
    return reject("Duración negativa rechazada.", cleanTranscript);
  }

  let finalDuration = 0;
  if (codeInt === STOP_COMMAND_CODE) {
    if (duracionRaw !== 0) {
      return reject("PARAR (5) requiere duracion_ms igual a 0.", cleanTranscript);
    }
    finalDuration = 0;
  } else if (TEMPORAL_MOVEMENT_CODES.has(codeInt)) {
    if (duracionRaw < MIN_PULSE_DURATION_MS || duracionRaw > MAX_PULSE_DURATION_MS) {
      return reject(
        `Duración fuera de rango (${duracionRaw} ms); permitido ${MIN_PULSE_DURATION_MS}-${MAX_PULSE_DURATION_MS} ms.`,
        cleanTranscript
      );
    }
    finalDuration = duracionRaw;
  } else if (DISCRETE_COMMAND_CODES.has(codeInt)) {
    if (duracionRaw !== 0 && (duracionRaw < MIN_PULSE_DURATION_MS || duracionRaw > MAX_PULSE_DURATION_MS)) {
      return reject(`Duración inválida para comando discreto (${duracionRaw} ms).`, cleanTranscript);
    }
    finalDuration = 0;
  } else {
    return reject(`Tipo de comando no soportado (${codeInt}).`, cleanTranscript);
  }

  return {
    valido: true,
    transcripcion: cleanTranscript,
    codigo: String(codeInt),
    codigoNumerico: codeInt,
    nombreComando: catalogEntry.nombre,
    duracionMs: finalDuration,
    motivoRechazo: null,
  };
}

export class VoiceCommandController {
  /**
   * @param {object} options
   * @param {{ canSendRemote: () => boolean, canAttemptStop: () => boolean, sendCommand: (codigo: number, meta: object) => Promise<any> }} options.commandAdapter
   * @param {Iterable<number>} [options.allowedCodes]
   * @param {number} [options.proposalTtlMs]
   * @param {() => number} [options.now]
   * @param {(fn: Function, ms: number) => any} [options.setTimer]
   * @param {(id: any) => void} [options.clearTimer]
   * @param {(snapshot: object) => void} [options.onStateChange]
   */
  constructor({
    commandAdapter,
    allowedCodes = [],
    proposalTtlMs = PROPOSAL_TTL_MS,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    onStateChange = () => {},
  }) {
    if (!commandAdapter || typeof commandAdapter.sendCommand !== "function") {
      throw new Error("commandAdapter.sendCommand es obligatorio.");
    }
    this.commandAdapter = commandAdapter;
    this.allowedCodes = new Set(Array.from(allowedCodes, (c) => Number(c)));
    this.proposalTtlMs = proposalTtlMs;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onStateChange = onStateChange;

    this.state = VOICE_STATES.DESARMADO;
    this.modoLocal = true;
    this.habilitado = false;
    this.epoch = 0;
    this.activeProposal = null;
    this.lastError = null;
    this.lastConfirmedExecution = null;
    this._pulseTimerId = null;
    this._expiryTimerId = null;
  }

  getSnapshot() {
    return {
      state: this.state,
      modoLocal: this.modoLocal,
      habilitado: this.habilitado,
      epoch: this.epoch,
      activeProposal: this.activeProposal ? { ...this.activeProposal } : null,
      lastError: this.lastError,
      lastConfirmedExecution: this.lastConfirmedExecution ? { ...this.lastConfirmedExecution } : null,
    };
  }

  _emitChange() {
    this.onStateChange(this.getSnapshot());
  }

  _clearTimers() {
    if (this._pulseTimerId !== null) {
      this.clearTimer(this._pulseTimerId);
      this._pulseTimerId = null;
    }
    if (this._expiryTimerId !== null) {
      this.clearTimer(this._expiryTimerId);
      this._expiryTimerId = null;
    }
  }

  _invalidateEpoch() {
    this.epoch += 1;
    this._clearTimers();
    this.activeProposal = null;
    return this.epoch;
  }

  setAllowedCodes(codes) {
    this.allowedCodes = new Set(Array.from(codes || [], (c) => Number(c)));
    if (this.activeProposal && !this.allowedCodes.has(this.activeProposal.codigoNumerico)) {
      this._invalidateEpoch();
      this.state = VOICE_STATES.DESARMADO;
      this.lastError = "Propuesta descartada tras actualizar comandos autorizados.";
      this._emitChange();
    }
  }

  setHabilitado(enabled) {
    const next = Boolean(enabled);
    if (next === this.habilitado) {
      return this.getSnapshot();
    }
    this.habilitado = next;
    if (!next) {
      this._invalidateEpoch();
      this.state = VOICE_STATES.DESARMADO;
      this.lastError = null;
    } else if (this.state === VOICE_STATES.ERROR) {
      this.state = VOICE_STATES.DESARMADO;
      this.lastError = null;
    }
    this._emitChange();
    return this.getSnapshot();
  }

  async setModoLocal(isLocal) {
    const nextLocal = Boolean(isLocal);
    if (nextLocal === this.modoLocal) {
      return { changed: false, stopRequested: false };
    }
    const wasRemote = !this.modoLocal;
    this._invalidateEpoch();
    this.modoLocal = nextLocal;
    this.habilitado = false;
    this.state = VOICE_STATES.DESARMADO;
    this.lastError = null;

    let stopRequested = false;
    if (wasRemote && this.commandAdapter.canAttemptStop()) {
      stopRequested = true;
      try {
        await this.commandAdapter.sendCommand(STOP_COMMAND_CODE, {
          reason: "CAMBIO_MODO",
          directStop: true,
          epoch: this.epoch,
        });
      } catch {
        // El fallo de red en paro al cambiar de modo no bloquea la transición segura.
      }
    }
    this._emitChange();
    return { changed: true, stopRequested };
  }

  beginRecording() {
    if (!this.habilitado) {
      this.lastError = "Habilita el control por voz antes de grabar o probar.";
      this._emitChange();
      return { ok: false, reason: this.lastError };
    }
    this._invalidateEpoch();
    this.lastError = null;
    this.state = VOICE_STATES.GRABANDO;
    this._emitChange();
    return { ok: true, epoch: this.epoch };
  }

  beginInterpreting(expectedEpoch = this.epoch) {
    if (!this.habilitado) {
      return { ok: false, stale: true, reason: "Control deshabilitado." };
    }
    if (expectedEpoch !== this.epoch) {
      return { ok: false, stale: true, reason: "Captura invalidada por cambio de epoch." };
    }
    this.lastError = null;
    this.state = VOICE_STATES.INTERPRETANDO;
    this._emitChange();
    return { ok: true, epoch: this.epoch };
  }

  cancelCapture() {
    this._invalidateEpoch();
    this.state = VOICE_STATES.DESARMADO;
    this.lastError = null;
    this._emitChange();
    return this.getSnapshot();
  }

  receiveProposal(rawProposal, requestEpoch) {
    if (requestEpoch !== this.epoch) {
      return { accepted: false, stale: true, reason: "Respuesta descartada por epoch obsoleto." };
    }
    if (!this.habilitado) {
      return { accepted: false, stale: true, reason: "Control deshabilitado durante interpretación." };
    }

    const validated = validateProposalClient(rawProposal, this.allowedCodes);
    if (!validated.valido) {
      this.activeProposal = null;
      this.state = VOICE_STATES.ERROR;
      this.lastError = validated.motivoRechazo;
      this._emitChange();
      return { accepted: false, stale: false, validation: validated };
    }

    const createdAt = this.now();
    const proposal = {
      ...validated,
      proveedor: typeof rawProposal.proveedor === "string" ? rawProposal.proveedor : "desconocido",
      latenciaMs: Number.isFinite(rawProposal.latencia_ms) ? Number(rawProposal.latencia_ms) : 0,
      modoEntrada: rawProposal.modo_entrada === "texto_prueba" ? "texto_prueba" : "audio",
      epoch: this.epoch,
      createdAt,
      expiresAt: createdAt + this.proposalTtlMs,
      confirmed: false,
    };

    this._clearTimers();
    this.activeProposal = proposal;
    this.lastError = null;
    this.state = VOICE_STATES.PROPUESTA;
    this._expiryTimerId = this.setTimer(() => {
      if (this.activeProposal && this.activeProposal.epoch === proposal.epoch && !this.activeProposal.confirmed) {
        this._invalidateEpoch();
        this.state = VOICE_STATES.DESARMADO;
        this.lastError = "Propuesta expirada por falta de confirmación.";
        this._emitChange();
      }
    }, this.proposalTtlMs);

    this._emitChange();
    return { accepted: true, stale: false, proposal: { ...proposal } };
  }

  discardProposal() {
    this._invalidateEpoch();
    this.state = VOICE_STATES.DESARMADO;
    this.lastError = null;
    this._emitChange();
    return this.getSnapshot();
  }

  async confirmProposal() {
    if (!this.habilitado) {
      return { executed: false, reason: "Control por voz deshabilitado." };
    }
    if (this.state !== VOICE_STATES.PROPUESTA || !this.activeProposal) {
      return { executed: false, reason: "No existe ninguna propuesta vigente para confirmar." };
    }
    const proposal = this.activeProposal;
    if (proposal.confirmed) {
      return { executed: false, reason: "La propuesta ya fue ejecutada." };
    }
    if (proposal.epoch !== this.epoch) {
      return { executed: false, reason: "La propuesta pertenece a un epoch obsoleto." };
    }
    if (this.now() > proposal.expiresAt) {
      this._invalidateEpoch();
      this.state = VOICE_STATES.DESARMADO;
      this.lastError = "La propuesta caducó antes de ser confirmada.";
      this._emitChange();
      return { executed: false, reason: this.lastError };
    }

    if (!this.modoLocal && !this.commandAdapter.canSendRemote()) {
      this._invalidateEpoch();
      this.habilitado = false;
      this.state = VOICE_STATES.ERROR;
      this.lastError = "Envío remoto bloqueado: sesión, WSS o vehículo no disponibles.";
      this._emitChange();
      return { executed: false, reason: this.lastError };
    }

    // Marcar como confirmada inmediatamente para impedir doble ejecución.
    proposal.confirmed = true;
    const confirmedEpoch = this.epoch;
    this._clearTimers();
    this.state = VOICE_STATES.CONFIRMADO;
    this.lastError = null;
    this._emitChange();

    let adapterResult;
    if (this.modoLocal) {
      adapterResult = {
        simulated: true,
        codigo: proposal.codigoNumerico,
        nombre: proposal.nombreComando,
        duracionMs: proposal.duracionMs,
      };
    } else {
      try {
        adapterResult = await this.commandAdapter.sendCommand(proposal.codigoNumerico, {
          reason: "CONFIRMACION_USUARIO",
          proposal: { ...proposal },
          epoch: confirmedEpoch,
        });
      } catch (err) {
        if (confirmedEpoch === this.epoch) {
          this._invalidateEpoch();
          this.habilitado = false;
          this.state = VOICE_STATES.ERROR;
          this.lastError = err?.message || "Error al enviar comando remoto.";
          this._emitChange();
        }
        return { executed: false, reason: this.lastError };
      }
    }

    if (confirmedEpoch !== this.epoch) {
      return { executed: false, stale: true, reason: "Ejecución interrumpida por STOP o falla posterior." };
    }

    this.lastConfirmedExecution = {
      codigo: proposal.codigoNumerico,
      nombre: proposal.nombreComando,
      duracionMs: proposal.duracionMs,
      modoLocal: this.modoLocal,
      timestamp: this.now(),
      adapterResult,
    };

    const shouldSchedulePulseStop =
      TEMPORAL_MOVEMENT_CODES.has(proposal.codigoNumerico) && proposal.duracionMs > 0;

    if (shouldSchedulePulseStop) {
      this._pulseTimerId = this.setTimer(async () => {
        if (confirmedEpoch !== this.epoch) {
          return;
        }
        if (!this.modoLocal && this.commandAdapter.canAttemptStop()) {
          try {
            await this.commandAdapter.sendCommand(STOP_COMMAND_CODE, {
              reason: "FIN_PULSO_SIMULADO",
              epoch: confirmedEpoch,
            });
          } catch {
            // Registrar estado desarmado igualmente si falló el paro automático.
          }
        }
        if (confirmedEpoch === this.epoch) {
          this.activeProposal = null;
          this.state = VOICE_STATES.DESARMADO;
          this._pulseTimerId = null;
          this._emitChange();
        }
      }, proposal.duracionMs);
    } else {
      this.activeProposal = null;
      this.state = VOICE_STATES.DESARMADO;
      this._emitChange();
    }

    return {
      executed: true,
      modoLocal: this.modoLocal,
      execution: { ...this.lastConfirmedExecution },
      pulseScheduledMs: shouldSchedulePulseStop ? proposal.duracionMs : 0,
    };
  }

  /**
   * Paro prioritario directo (0 ms de retardo, nunca pasa por IA, nunca reanuda).
   */
  async emergencyStop(reason = "BOTON_STOP_DIRECTO") {
    const stopEpoch = this._invalidateEpoch();
    this.habilitado = false;
    this.state = VOICE_STATES.DESARMADO;
    this.lastError = null;

    let remoteSent = false;
    let error = null;
    if (!this.modoLocal && this.commandAdapter.canAttemptStop()) {
      try {
        await this.commandAdapter.sendCommand(STOP_COMMAND_CODE, {
          reason,
          directStop: true,
          epoch: stopEpoch,
        });
        remoteSent = true;
      } catch (err) {
        error = err?.message || "No se pudo entregar PARAR (5) al backend.";
      }
    }

    this._emitChange();
    return {
      stopped: true,
      epoch: stopEpoch,
      remoteSent,
      error,
    };
  }

  /**
   * Manejo seguro de fallas: invalida propuestas, desarma y solicita PARAR (5) si REST está disponible.
   */
  async handleFault(faultType, detail = "") {
    const faultEpoch = this._invalidateEpoch();
    const shouldAttemptStop = !this.modoLocal && this.commandAdapter.canAttemptStop();

    this.habilitado = false;
    this.state = VOICE_STATES.ERROR;
    this.lastError = detail || `Falla segura activada (${faultType}).`;

    let stopRequested = false;
    let stopDelivered = false;
    if (shouldAttemptStop) {
      stopRequested = true;
      try {
        await this.commandAdapter.sendCommand(STOP_COMMAND_CODE, {
          reason: `FALLA_${faultType}`,
          directStop: true,
          epoch: faultEpoch,
        });
        stopDelivered = true;
      } catch {
        stopDelivered = false;
      }
    }

    this._emitChange();
    return {
      faultType,
      epoch: faultEpoch,
      stopRequested,
      stopDelivered,
    };
  }
}
