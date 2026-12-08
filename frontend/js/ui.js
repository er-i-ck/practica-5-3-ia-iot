/**
 * Capa de interfaz de usuario (DOM seguro exclusivamente con textContent).
 */

import { MAX_AUDIO_SECONDS, MAX_CONSOLE_LINES, maskTokenInText } from "./config.js";
import { VOICE_STATES } from "./command-controller.js";

function setChipTone(chipEl, tone) {
  chipEl.classList.remove("chip-ok", "chip-warn", "chip-danger", "chip-info");
  chipEl.classList.add(`chip-${tone}`);
}

export class UiController {
  constructor() {
    this.el = {
      chipSystem: document.getElementById("chipSystem"),
      chipSystemValue: document.getElementById("chipSystemValue"),
      chipAi: document.getElementById("chipAi"),
      chipAiValue: document.getElementById("chipAiValue"),
      chipWss: document.getElementById("chipWss"),
      chipWssValue: document.getElementById("chipWssValue"),
      chipApi: document.getElementById("chipApi"),
      chipApiValue: document.getElementById("chipApiValue"),
      chipRds: document.getElementById("chipRds"),
      chipRdsValue: document.getElementById("chipRdsValue"),

      loginForm: document.getElementById("loginForm"),
      inputEmail: document.getElementById("inputEmail"),
      inputPassword: document.getElementById("inputPassword"),
      btnLogin: document.getElementById("btnLogin"),
      btnLogout: document.getElementById("btnLogout"),
      btnRefreshHealth: document.getElementById("btnRefreshHealth"),
      sessionBadge: document.getElementById("sessionBadge"),
      vehicleSelect: document.getElementById("vehicleSelect"),
      catalogPills: document.getElementById("catalogPills"),
      vehicleStateSummary: document.getElementById("vehicleStateSummary"),

      btnStopGiant: document.getElementById("btnStopGiant"),

      selectProvider: document.getElementById("selectProvider"),
      modeLocalRadio: document.getElementById("modeLocalRadio"),
      modeRemoteRadio: document.getElementById("modeRemoteRadio"),
      switchEnableVoice: document.getElementById("switchEnableVoice"),
      voiceUrlLabel: document.getElementById("voiceUrlLabel"),

      waveformCanvas: document.getElementById("waveformCanvas"),
      recordTimerLabel: document.getElementById("recordTimerLabel"),
      micStatusHint: document.getElementById("micStatusHint"),
      btnRecord: document.getElementById("btnRecord"),
      btnFinishRecord: document.getElementById("btnFinishRecord"),
      btnCancelRecord: document.getElementById("btnCancelRecord"),

      fallbackPanel: document.getElementById("fallbackPanel"),
      textTestForm: document.getElementById("textTestForm"),
      inputTextTest: document.getElementById("inputTextTest"),
      btnInterpretText: document.getElementById("btnInterpretText"),

      proposalStatusBadge: document.getElementById("proposalStatusBadge"),
      proposalTranscript: document.getElementById("proposalTranscript"),
      proposalCodeBadge: document.getElementById("proposalCodeBadge"),
      proposalName: document.getElementById("proposalName"),
      proposalDuration: document.getElementById("proposalDuration"),
      proposalExpiry: document.getElementById("proposalExpiry"),
      proposalReason: document.getElementById("proposalReason"),
      proposalJsonPre: document.getElementById("proposalJsonPre"),
      btnConfirmProposal: document.getElementById("btnConfirmProposal"),
      btnDiscardProposal: document.getElementById("btnDiscardProposal"),

      telTranscript: document.getElementById("telTranscript"),
      telProposal: document.getElementById("telProposal"),
      telConfirmation: document.getElementById("telConfirmation"),
      telHttpAck: document.getElementById("telHttpAck"),
      telWssEvent: document.getElementById("telWssEvent"),

      consoleLog: document.getElementById("consoleLog"),
      btnClearConsole: document.getElementById("btnClearConsole"),
    };

    this._expiryTick = null;
    this.drawFlatWaveform();
  }

  appendLog(level, rawMessage) {
    const safeMsg = maskTokenInText(rawMessage);
    const ts = new Date().toLocaleTimeString("es-MX", { hour12: false });
    const line = document.createElement("div");
    line.className = `console-line console-line-${level || "info"}`;
    line.textContent = `[${ts}] ${safeMsg}`;
    this.el.consoleLog.appendChild(line);

    while (this.el.consoleLog.childElementCount > MAX_CONSOLE_LINES) {
      this.el.consoleLog.removeChild(this.el.consoleLog.firstElementChild);
    }
    this.el.consoleLog.scrollTop = this.el.consoleLog.scrollHeight;
  }

  clearConsole() {
    this.el.consoleLog.replaceChildren();
  }

  setVoiceServiceUrl(url) {
    this.el.voiceUrlLabel.textContent = `IA: ${url}`;
  }

  setBackendHealth({ apiText, apiTone, rdsText, rdsTone }) {
    this.el.chipApiValue.textContent = apiText;
    setChipTone(this.el.chipApi, apiTone);
    this.el.chipRdsValue.textContent = rdsText;
    setChipTone(this.el.chipRds, rdsTone);
  }

  setAiHealth({ text, tone }) {
    this.el.chipAiValue.textContent = text;
    setChipTone(this.el.chipAi, tone);
  }

  setWssStatus(status) {
    this.el.chipWssValue.textContent = status;
    if (status === "CONECTADO") {
      setChipTone(this.el.chipWss, "ok");
    } else if (status === "CONECTANDO") {
      setChipTone(this.el.chipWss, "info");
    } else if (status === "REVOCADO" || status === "FALLA") {
      setChipTone(this.el.chipWss, "danger");
    } else {
      setChipTone(this.el.chipWss, "warn");
    }
  }

  setSessionState({ authenticated, userLabel = "" }) {
    if (authenticated) {
      this.el.sessionBadge.textContent = userLabel || "Autenticado";
      this.el.sessionBadge.className = "badge text-bg-success";
      this.el.inputEmail.disabled = true;
      this.el.inputPassword.disabled = true;
      this.el.btnLogin.hidden = true;
      this.el.btnLogout.hidden = false;
      this.el.vehicleSelect.disabled = false;
    } else {
      this.el.sessionBadge.textContent = "Sin sesión";
      this.el.sessionBadge.className = "badge text-bg-secondary";
      this.el.inputEmail.disabled = false;
      this.el.inputPassword.disabled = false;
      this.el.btnLogin.hidden = false;
      this.el.btnLogout.hidden = true;
      this.el.vehicleSelect.disabled = true;
      this.el.vehicleSelect.replaceChildren();
      const opt = document.createElement("option");
      opt.value = "1";
      opt.textContent = "1 · EXC-RC-01 (Inicia sesión)";
      this.el.vehicleSelect.appendChild(opt);
      this.renderAllowedCatalog([]);
      this.setVehicleStateSummary("Sin consultar");
    }
  }

  renderVehicles(vehicles, selectedId) {
    this.el.vehicleSelect.replaceChildren();
    if (!Array.isArray(vehicles) || vehicles.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Sin vehículos autorizados";
      this.el.vehicleSelect.appendChild(opt);
      this.el.vehicleSelect.disabled = true;
      return;
    }

    for (const v of vehicles) {
      const opt = document.createElement("option");
      opt.value = String(v.id_vehiculo);
      const label = v.nombre || v.codigo || v.identificador || `Vehículo #${v.id_vehiculo}`;
      opt.textContent = `${v.id_vehiculo} · ${label}`;
      if (Number(v.id_vehiculo) === Number(selectedId)) {
        opt.selected = true;
      }
      this.el.vehicleSelect.appendChild(opt);
    }
    this.el.vehicleSelect.disabled = false;
  }

  renderAllowedCatalog(catalogEntries) {
    this.el.catalogPills.replaceChildren();
    if (!Array.isArray(catalogEntries) || catalogEntries.length === 0) {
      const pill = document.createElement("span");
      pill.className = "catalog-pill";
      pill.textContent = "Sin comandos activos cargados";
      this.el.catalogPills.appendChild(pill);
      return;
    }
    for (const entry of catalogEntries) {
      const pill = document.createElement("span");
      pill.className = "catalog-pill";
      pill.textContent = `${entry.codigo}: ${entry.nombre}`;
      pill.title = entry.descripcion || entry.nombre;
      this.el.catalogPills.appendChild(pill);
    }
  }

  setVehicleStateSummary(text) {
    this.el.vehicleStateSummary.textContent = text;
  }

  setRecordTimer(elapsedMs, maxMs = MAX_AUDIO_SECONDS * 1000) {
    const elapsedSec = (Math.max(0, elapsedMs) / 1000).toFixed(1);
    const maxSec = (maxMs / 1000).toFixed(1);
    this.el.recordTimerLabel.textContent = `${elapsedSec}s / ${maxSec}s`;
  }

  setMicHint(text, highlightFallback = false) {
    this.el.micStatusHint.textContent = text;
    this.el.fallbackPanel.classList.toggle("fallback-panel-highlight", Boolean(highlightFallback));
  }

  drawWaveform(samples) {
    const canvas = this.el.waveformCanvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }
    const { width, height } = canvas;
    ctx.fillStyle = "#050912";
    ctx.fillRect(0, 0, width, height);

    ctx.strokeStyle = "#22d3ee";
    ctx.lineWidth = 2;
    ctx.beginPath();

    const step = width / samples.length;
    for (let i = 0; i < samples.length; i += 1) {
      const normalized = samples[i] / 128.0;
      const y = (normalized * height) / 2;
      const x = i * step;
      if (i === 0) {
        ctx.moveTo(x, y);
      } else {
        ctx.lineTo(x, y);
      }
    }
    ctx.stroke();
  }

  drawFlatWaveform() {
    const canvas = this.el.waveformCanvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return;
    }
    const { width, height } = canvas;
    ctx.fillStyle = "#050912";
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = "#243247";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.stroke();
  }

  renderProposal(rawProposal, activeProposal, errorMessage = null) {
    if (this._expiryTick !== null) {
      clearInterval(this._expiryTick);
      this._expiryTick = null;
    }

    if (rawProposal) {
      this.el.proposalJsonPre.textContent = JSON.stringify(rawProposal, null, 2);
    } else if (!activeProposal) {
      this.el.proposalJsonPre.textContent = "{}";
    }

    if (activeProposal) {
      this.el.proposalStatusBadge.textContent = "Propuesta lista";
      this.el.proposalStatusBadge.className = "badge text-bg-info";
      this.el.proposalTranscript.textContent = activeProposal.transcripcion || "—";
      this.el.proposalCodeBadge.textContent = activeProposal.codigo || "—";
      this.el.proposalName.textContent = activeProposal.nombreComando || "—";
      this.el.proposalDuration.textContent =
        activeProposal.duracionMs > 0 ? `${activeProposal.duracionMs} ms` : "0 ms (directo)";
      this.el.proposalReason.hidden = true;
      this.el.proposalReason.textContent = "";

      const updateCountdown = () => {
        const remainingMs = Math.max(0, activeProposal.expiresAt - Date.now());
        this.el.proposalExpiry.textContent = `${Math.ceil(remainingMs / 1000)}s`;
      };
      updateCountdown();
      this._expiryTick = setInterval(updateCountdown, 300);
      return;
    }

    this.el.proposalExpiry.textContent = "—";
    if (errorMessage) {
      this.el.proposalStatusBadge.textContent = "Rechazada / Error";
      this.el.proposalStatusBadge.className = "badge text-bg-danger";
      this.el.proposalTranscript.textContent = rawProposal?.transcripcion || "—";
      this.el.proposalCodeBadge.textContent = "—";
      this.el.proposalName.textContent = "—";
      this.el.proposalDuration.textContent = "0 ms";
      this.el.proposalReason.hidden = false;
      this.el.proposalReason.textContent = errorMessage;
    } else {
      this.el.proposalStatusBadge.textContent = "Sin propuesta";
      this.el.proposalStatusBadge.className = "badge text-bg-secondary";
      this.el.proposalTranscript.textContent = "—";
      this.el.proposalCodeBadge.textContent = "—";
      this.el.proposalName.textContent = "—";
      this.el.proposalDuration.textContent = "—";
      this.el.proposalReason.hidden = true;
      this.el.proposalReason.textContent = "";
    }
  }

  renderControllerState(snapshot, { hasSession, canCaptureAudio }) {
    this.el.chipSystemValue.textContent = snapshot.state;
    if (snapshot.state === VOICE_STATES.ERROR) {
      setChipTone(this.el.chipSystem, "danger");
    } else if (snapshot.state === VOICE_STATES.GRABANDO || snapshot.state === VOICE_STATES.PROPUESTA) {
      setChipTone(this.el.chipSystem, "ok");
    } else if (snapshot.state === VOICE_STATES.INTERPRETANDO || snapshot.state === VOICE_STATES.CONFIRMADO) {
      setChipTone(this.el.chipSystem, "warn");
    } else {
      setChipTone(this.el.chipSystem, "info");
    }

    this.el.switchEnableVoice.checked = snapshot.habilitado;
    this.el.modeLocalRadio.checked = snapshot.modoLocal;
    this.el.modeRemoteRadio.checked = !snapshot.modoLocal;

    const isRecording = snapshot.state === VOICE_STATES.GRABANDO;
    const isInterpreting = snapshot.state === VOICE_STATES.INTERPRETANDO;
    const hasProposal = snapshot.state === VOICE_STATES.PROPUESTA && Boolean(snapshot.activeProposal);

    this.el.btnRecord.disabled =
      !hasSession || !snapshot.habilitado || !canCaptureAudio || isRecording || isInterpreting;
    this.el.btnFinishRecord.disabled = !isRecording;
    this.el.btnCancelRecord.disabled = !isRecording && !isInterpreting;

    this.el.btnInterpretText.disabled =
      !hasSession || !snapshot.habilitado || isRecording || isInterpreting;

    this.el.btnConfirmProposal.disabled = !snapshot.habilitado || !hasProposal;
    this.el.btnDiscardProposal.disabled = !hasProposal;
  }

  setTelemetry({ transcript, proposal, confirmation, httpAck, wssEvent }) {
    if (transcript !== undefined) {
      this.el.telTranscript.textContent = transcript;
    }
    if (proposal !== undefined) {
      this.el.telProposal.textContent = proposal;
    }
    if (confirmation !== undefined) {
      this.el.telConfirmation.textContent = confirmation;
    }
    if (httpAck !== undefined) {
      this.el.telHttpAck.textContent = httpAck;
    }
    if (wssEvent !== undefined) {
      this.el.telWssEvent.textContent = wssEvent;
    }
  }
}
