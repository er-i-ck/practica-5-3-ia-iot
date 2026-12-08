/**
 * Gestor de captura de audio en memoria (getUserMedia + MediaRecorder + AnalyserNode).
 * Libera inmediatamente las pistas del micrófono al finalizar, cancelar u ocultar la pestaña.
 */

import { MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS } from "./config.js";

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/ogg;codecs=opus",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
];

export function selectSupportedAudioMime() {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "";
  }
  for (const candidate of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return candidate;
    }
  }
  return "";
}

export function classifyMicrophoneError(err) {
  const name = err?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return {
      code: "MIC_PERMISSION_DENIED",
      message: "Permiso de micrófono denegado o bloqueado por el navegador. Usa el panel de texto de prueba.",
    };
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return {
      code: "MIC_NOT_FOUND",
      message: "No se detectó ningún micrófono disponible. Usa el panel de texto de prueba.",
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return {
      code: "MIC_BUSY",
      message: "El micrófono está ocupado o no es legible. Usa el panel de texto de prueba.",
    };
  }
  return {
    code: "MIC_UNAVAILABLE",
    message: err?.message || "No fue posible iniciar la captura de audio. Usa el panel de texto de prueba.",
  };
}

export class AudioManager {
  constructor({
    maxBytes = MAX_AUDIO_BYTES,
    maxSeconds = MAX_AUDIO_SECONDS,
    onWaveformFrame = () => {},
    onTimerTick = () => {},
    onAutoStop = () => {},
    onError = () => {},
  } = {}) {
    this.maxBytes = maxBytes;
    this.maxSeconds = maxSeconds;
    this.onWaveformFrame = onWaveformFrame;
    this.onTimerTick = onTimerTick;
    this.onAutoStop = onAutoStop;
    this.onError = onError;

    this.stream = null;
    this.mediaRecorder = null;
    this.audioContext = null;
    this.analyser = null;
    this.chunks = [];
    this.recordedBytes = 0;
    this.startedAt = 0;
    this.mimeType = "";
    this.isRecording = false;
    this._cancelled = false;
    this._rafId = null;
    this._tickTimer = null;
    this._autoStopTimer = null;
    this._stopPromiseResolve = null;
    this._stopPromiseReject = null;
  }

  static isCaptureSupported() {
    return Boolean(
      typeof navigator !== "undefined" &&
        navigator.mediaDevices &&
        typeof navigator.mediaDevices.getUserMedia === "function" &&
        typeof MediaRecorder !== "undefined"
    );
  }

  async startRecording() {
    if (this.isRecording) {
      throw new Error("Ya hay una grabación en curso.");
    }
    if (!AudioManager.isCaptureSupported()) {
      const error = new Error("Tu navegador no soporta MediaRecorder o getUserMedia.");
      error.code = "MIC_UNSUPPORTED";
      throw error;
    }

    this._cleanupResources();
    this.chunks = [];
    this.recordedBytes = 0;
    this._cancelled = false;

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      const classified = classifyMicrophoneError(err);
      const wrapped = new Error(classified.message);
      wrapped.code = classified.code;
      throw wrapped;
    }

    this.stream = stream;
    const chosenMime = selectSupportedAudioMime();
    try {
      this.mediaRecorder = chosenMime
        ? new MediaRecorder(stream, { mimeType: chosenMime })
        : new MediaRecorder(stream);
    } catch (err) {
      this._cleanupResources();
      const wrapped = new Error(`No se pudo inicializar MediaRecorder: ${err?.message || err}`);
      wrapped.code = "RECORDER_INIT_ERROR";
      throw wrapped;
    }

    this.mimeType = this.mediaRecorder.mimeType || chosenMime || "audio/webm";
    this.startedAt = performance.now();
    this.isRecording = true;

    this._setupAnalyser(stream);
    this._startTimers();

    this.mediaRecorder.addEventListener("dataavailable", (event) => {
      if (!event.data || event.data.size === 0 || this._cancelled) {
        return;
      }
      this.recordedBytes += event.data.size;
      if (this.recordedBytes > this.maxBytes) {
        this.onError("El audio superó el límite de 2 MB y fue detenido.");
        this._triggerAutoStop("SIZE_LIMIT");
        return;
      }
      this.chunks.push(event.data);
    });

    this.mediaRecorder.addEventListener("stop", () => {
      const elapsedMs = Math.round(performance.now() - this.startedAt);
      const wasCancelled = this._cancelled;
      const finalMime = this.mediaRecorder?.mimeType || this.mimeType || "audio/webm";
      const blob = wasCancelled ? null : new Blob(this.chunks, { type: finalMime });

      this._cleanupResources();

      if (this._stopPromiseResolve) {
        const resolve = this._stopPromiseResolve;
        this._stopPromiseResolve = null;
        this._stopPromiseReject = null;
        resolve(
          wasCancelled
            ? { cancelled: true, blob: null, durationMs: elapsedMs, mimeType: finalMime }
            : { cancelled: false, blob, durationMs: elapsedMs, mimeType: finalMime }
        );
      }
    });

    this.mediaRecorder.addEventListener("error", (event) => {
      const message = event?.error?.message || "Error durante la grabación de audio.";
      this._cleanupResources();
      if (this._stopPromiseReject) {
        const reject = this._stopPromiseReject;
        this._stopPromiseResolve = null;
        this._stopPromiseReject = null;
        reject(new Error(message));
      } else {
        this.onError(message);
      }
    });

    // Timeslice de 250 ms para controlar tamaño máximo de 2 MB en tiempo real.
    this.mediaRecorder.start(250);
    return { mimeType: this.mimeType };
  }

  stopRecording() {
    if (!this.isRecording || !this.mediaRecorder) {
      return Promise.resolve({ cancelled: true, blob: null, durationMs: 0, mimeType: "" });
    }
    return new Promise((resolve, reject) => {
      this._stopPromiseResolve = resolve;
      this._stopPromiseReject = reject;
      if (this.mediaRecorder.state !== "inactive") {
        this.mediaRecorder.stop();
      } else {
        this._cleanupResources();
        resolve({ cancelled: true, blob: null, durationMs: 0, mimeType: this.mimeType });
      }
    });
  }

  cancelRecording() {
    this._cancelled = true;
    if (!this.isRecording || !this.mediaRecorder) {
      this._cleanupResources();
      return Promise.resolve({ cancelled: true, blob: null, durationMs: 0, mimeType: "" });
    }
    return this.stopRecording();
  }

  _triggerAutoStop(reason) {
    if (!this.isRecording) {
      return;
    }
    const stopPromise = this.stopRecording();
    this.onAutoStop(reason, stopPromise);
  }

  _setupAnalyser(stream) {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      return;
    }
    try {
      this.audioContext = new AudioCtx();
      const source = this.audioContext.createMediaStreamSource(stream);
      this.analyser = this.audioContext.createAnalyser();
      this.analyser.fftSize = 1024;
      source.connect(this.analyser);

      const buffer = new Uint8Array(this.analyser.fftSize);
      const drawLoop = () => {
        if (!this.isRecording || !this.analyser) {
          return;
        }
        this.analyser.getByteTimeDomainData(buffer);
        this.onWaveformFrame(buffer);
        this._rafId = requestAnimationFrame(drawLoop);
      };
      this._rafId = requestAnimationFrame(drawLoop);
    } catch {
      // Si AudioContext falla en algún dispositivo, la grabación continúa sin visualizador.
    }
  }

  _startTimers() {
    this.onTimerTick(0, this.maxSeconds * 1000);
    this._tickTimer = setInterval(() => {
      if (!this.isRecording) {
        return;
      }
      const elapsedMs = Math.min(this.maxSeconds * 1000, performance.now() - this.startedAt);
      this.onTimerTick(elapsedMs, this.maxSeconds * 1000);
    }, 100);

    this._autoStopTimer = setTimeout(() => {
      this._triggerAutoStop("MAX_SECONDS");
    }, this.maxSeconds * 1000);
  }

  _cleanupResources() {
    this.isRecording = false;
    if (this._rafId !== null) {
      cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    if (this._tickTimer !== null) {
      clearInterval(this._tickTimer);
      this._tickTimer = null;
    }
    if (this._autoStopTimer !== null) {
      clearTimeout(this._autoStopTimer);
      this._autoStopTimer = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignorar errores al liberar pistas.
        }
      }
      this.stream = null;
    }
    if (this.audioContext) {
      const ctx = this.audioContext;
      this.audioContext = null;
      this.analyser = null;
      if (typeof ctx.close === "function" && ctx.state !== "closed") {
        ctx.close().catch(() => {});
      }
    }
    this.mediaRecorder = null;
  }
}
