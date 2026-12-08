import test from "node:test";
import assert from "node:assert/strict";

import {
  VoiceCommandController,
  VOICE_STATES,
  validateProposalClient,
} from "../frontend/js/command-controller.js";
import { computeAllowedCodes } from "../frontend/js/api-client.js";
import {
  STOP_COMMAND_CODE,
  maskTokenInText,
  resolveVoiceServiceUrl,
} from "../frontend/js/config.js";

const DEFAULT_ALLOWED_CODES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14];

function createHarness({ canSendRemote = true, canAttemptStop = true, allowedCodes = DEFAULT_ALLOWED_CODES } = {}) {
  let fakeNow = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const sentCommands = [];

  const adapter = {
    canSendRemote: () => (typeof canSendRemote === "function" ? canSendRemote() : canSendRemote),
    canAttemptStop: () => (typeof canAttemptStop === "function" ? canAttemptStop() : canAttemptStop),
    sendCommand: async (codigo, meta) => {
      sentCommands.push({ codigo, meta });
      return { status: "success", mensaje: "Movimiento registrado y estado actualizado" };
    },
  };

  const controller = new VoiceCommandController({
    commandAdapter: adapter,
    allowedCodes,
    proposalTtlMs: 15_000,
    now: () => fakeNow,
    setTimer: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, runAt: fakeNow + ms });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });

  const advanceTime = async (ms) => {
    fakeNow += ms;
    const due = [];
    for (const [id, entry] of timers.entries()) {
      if (entry.runAt <= fakeNow) {
        due.push({ id, fn: entry.fn });
      }
    }
    for (const item of due) {
      timers.delete(item.id);
      await item.fn();
    }
  };

  return { controller, sentCommands, advanceTime, setNow: (val) => { fakeNow = val; } };
}

test("Arranque seguro obligatorio en DESARMADO y modoLocal: true", () => {
  const { controller } = createHarness();
  const snap = controller.getSnapshot();
  assert.equal(snap.state, VOICE_STATES.DESARMADO);
  assert.equal(snap.modoLocal, true);
  assert.equal(snap.habilitado, false);
  assert.equal(snap.epoch, 0);
});

test("validateProposalClient rechaza JSON sintéticos inválidos (código desconocido, negación, duración, tipos)", () => {
  const cases = [
    null,
    "texto",
    { valido: "true", transcripcion: "avanza", codigo: "1", duracion_ms: 700 },
    { valido: true, transcripcion: "avanza", codigo: 1, duracion_ms: 700 },
    { valido: true, transcripcion: "avanza", codigo: "10", duracion_ms: 700 }, // código 10 NO existe
    { valido: true, transcripcion: "avanza", codigo: "99", duracion_ms: 700 },
    { valido: true, transcripcion: "avanza", codigo: "1", duracion_ms: -200 },
    { valido: true, transcripcion: "avanza", codigo: "1", duracion_ms: 2500 },
    { valido: true, transcripcion: "avanza", codigo: "1", duracion_ms: 0 }, // movimiento temporal exige 500..1000
    { valido: true, transcripcion: "no avances", codigo: "1", duracion_ms: 700 },
    { valido: true, transcripcion: "muévete", codigo: "1", duracion_ms: 700 },
    { valido: true, transcripcion: "avanza y sube el brazo", codigo: "1", duracion_ms: 700 },
    { valido: true, transcripcion: "enciende la luz y avanza", codigo: "14", duracion_ms: 0 },
    { valido: true, transcripcion: "enciende el vehículo y la luz", codigo: "12", duracion_ms: 0 },
    { valido: true, transcripcion: "enciende y apaga la luz", codigo: "14", duracion_ms: 0 },
    { valido: true, transcripcion: "SELECT * FROM comandos;", codigo: "1", duracion_ms: 700 },
    { valido: true, transcripcion: "avanza", codigo: null, duracion_ms: 700 },
  ];

  for (const payload of cases) {
    const res = validateProposalClient(payload, DEFAULT_ALLOWED_CODES);
    assert.equal(res.valido, false, `Debió rechazar payload: ${JSON.stringify(payload)}`);
  }

  // Código válido en catálogo pero no autorizado para el vehículo actual
  const unauthorized = validateProposalClient(
    { valido: true, transcripcion: "enciende la luz", codigo: "14", duracion_ms: 0 },
    [1, 2, 5]
  );
  assert.equal(unauthorized.valido, false);
});

test("validateProposalClient acepta comandos discretos válidos (11, 12, 13, 14) y preposición 'para'", () => {
  const validCases = [
    { transcripcion: "enciende la luz", codigo: "14", expectedName: "LUZ", duracion: 0 },
    { transcripcion: "apaga la luz", codigo: "14", expectedName: "LUZ", duracion: 0 },
    { transcripcion: "enciende el sonido", codigo: "11", expectedName: "SONIDO", duracion: 0 },
    { transcripcion: "apaga el sonido", codigo: "11", expectedName: "SONIDO", duracion: 0 },
    { transcripcion: "enciende el vehículo", codigo: "12", expectedName: "ENCENDER", duracion: 0 },
    { transcripcion: "apaga el control", codigo: "13", expectedName: "APAGAR", duracion: 0 },
    { transcripcion: "ve para adelante", codigo: "1", expectedName: "AVANZAR", duracion: 700 },
  ];

  for (const item of validCases) {
    const res = validateProposalClient(
      {
        valido: true,
        transcripcion: item.transcripcion,
        codigo: item.codigo,
        duracion_ms: item.duracion,
      },
      DEFAULT_ALLOWED_CODES
    );
    assert.equal(res.valido, true, `${item.transcripcion}: ${res.motivoRechazo}`);
    assert.equal(res.nombreComando, item.expectedName);
    assert.equal(res.duracionMs, item.duracion);
  }
});

test("Propuesta válida exige confirmación explícita y ejecuta máximo 1 vez (modo remoto + fin de pulso)", async () => {
  const { controller, sentCommands, advanceTime } = createHarness();
  await controller.setModoLocal(false);
  controller.setHabilitado(true);

  const rec = controller.beginRecording();
  assert.equal(rec.ok, true);
  controller.beginInterpreting(rec.epoch);

  const proposalRes = controller.receiveProposal(
    {
      valido: true,
      transcripcion: "avanza un poco",
      codigo: "1",
      duracion_ms: 700,
      proveedor: "gemini",
      latencia_ms: 320,
      modo_entrada: "audio",
    },
    rec.epoch
  );
  assert.equal(proposalRes.accepted, true);
  assert.equal(controller.state, VOICE_STATES.PROPUESTA);
  assert.equal(sentCommands.length, 0); // Nunca dispara sin confirmación

  const confirmRes = await controller.confirmProposal();
  assert.equal(confirmRes.executed, true);
  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].codigo, 1);

  // Segundo intento de confirmar la misma propuesta debe fallar
  const secondConfirm = await controller.confirmProposal();
  assert.equal(secondConfirm.executed, false);
  assert.equal(sentCommands.length, 1);

  // Al terminar los 700 ms simulados envía PARAR (5)
  await advanceTime(700);
  assert.equal(sentCommands.length, 2);
  assert.equal(sentCommands[1].codigo, STOP_COMMAND_CODE);
  assert.equal(controller.state, VOICE_STATES.DESARMADO);
});

test("STOP prioritario directo sin pasar por IA e invalidación por epoch de respuestas tardías", async () => {
  const { controller, sentCommands } = createHarness();
  await controller.setModoLocal(false);
  controller.setHabilitado(true);

  const rec = controller.beginRecording();
  controller.beginInterpreting(rec.epoch);

  const stopRes = await controller.emergencyStop("BOTON_GIGANTE_STOP");
  assert.equal(stopRes.stopped, true);
  assert.equal(stopRes.remoteSent, true);
  assert.equal(sentCommands.length, 1);
  assert.equal(sentCommands[0].codigo, STOP_COMMAND_CODE);
  assert.equal(controller.habilitado, false);
  assert.equal(controller.state, VOICE_STATES.DESARMADO);

  // Respuesta tardía de la IA perteneciente al epoch anterior debe ser ignorada
  const late = controller.receiveProposal(
    { valido: true, transcripcion: "avanza", codigo: "1", duracion_ms: 700 },
    rec.epoch
  );
  assert.equal(late.accepted, false);
  assert.equal(late.stale, true);
  assert.equal(sentCommands.length, 1);
});

test("Fallas (429, timeout, WSS desconectado, cambio de modo, TAB_HIDDEN) desarman y solo piden PARAR si REST está disponible", async () => {
  let restAvailable = true;
  const { controller, sentCommands } = createHarness({
    canSendRemote: () => restAvailable,
    canAttemptStop: () => restAvailable,
  });

  await controller.setModoLocal(false);
  controller.setHabilitado(true);

  const f1 = await controller.handleFault("CUOTA_429", "Cuota agotada");
  assert.equal(f1.stopRequested, true);
  assert.equal(f1.stopDelivered, true);
  assert.equal(controller.habilitado, false);
  assert.equal(controller.state, VOICE_STATES.ERROR);
  assert.equal(sentCommands[0].codigo, STOP_COMMAND_CODE);

  // Si REST no está disponible, NO intenta enviar PARAR (5)
  restAvailable = false;
  controller.setHabilitado(true);
  const f2 = await controller.handleFault("TAB_HIDDEN", "Pestaña oculta");
  assert.equal(f2.stopRequested, false);
  assert.equal(sentCommands.length, 1);
  assert.equal(controller.habilitado, false);

  // Cambio de modo remoto -> local con REST disponible envía PARAR (5) y desarma
  restAvailable = true;
  controller.setHabilitado(true);
  const modeRes = await controller.setModoLocal(true);
  assert.equal(modeRes.changed, true);
  assert.equal(modeRes.stopRequested, true);
  assert.equal(controller.habilitado, false);
  assert.equal(sentCommands.length, 2);
});

test("Caducidad de propuesta impide confirmación posterior", async () => {
  const { controller, sentCommands, advanceTime } = createHarness();
  controller.setHabilitado(true);
  const rec = controller.beginRecording();
  controller.beginInterpreting(rec.epoch);
  const proposalRes = controller.receiveProposal(
    { valido: true, transcripcion: "enciende la luz", codigo: "14", duracion_ms: 0 },
    rec.epoch
  );
  assert.equal(proposalRes.accepted, true);

  await advanceTime(16_000);
  const confirm = await controller.confirmProposal();
  assert.equal(confirm.executed, false);
  assert.equal(sentCommands.length, 0);
});

test("Enmascaramiento de tokens, resolución de URL IA y cálculo de allowedCodes", () => {
  assert.equal(
    maskTokenInText("wss://api-vehiculo-erick.duckdns.org/ws/1?token=eyJhbGci.abc.123&x=1"),
    "wss://api-vehiculo-erick.duckdns.org/ws/1?token=***&x=1"
  );
  assert.equal(
    maskTokenInText("Authorization: Bearer secret_token_xyz"),
    "Authorization: Bearer ***"
  );

  assert.equal(resolveVoiceServiceUrl("localhost"), "http://127.0.0.1:8001");
  assert.equal(resolveVoiceServiceUrl("127.0.0.1"), "http://127.0.0.1:8001");
  assert.equal(resolveVoiceServiceUrl("er-i-ck.github.io"), "https://api-vehiculo-erick.duckdns.org");

  const { allowedCodes } = computeAllowedCodes(
    { id_vehiculo: 1, comandos_permitidos: [1, 2, 5, 10, 14] },
    [
      { id_comando: 1, codigo: 1, nombre: "AVANZAR", activo: 1 },
      { id_comando: 2, codigo: 2, nombre: "RETROCEDER", activo: 0 }, // inactivo
      { id_comando: 5, codigo: 5, nombre: "PARAR", activo: 1 },
      { id_comando: 10, codigo: 10, nombre: "INEXISTENTE", activo: 1 }, // código 10 no existe
      { id_comando: 14, codigo: 14, nombre: "LUZ", activo: 1 },
    ]
  );
  assert.deepEqual(Array.from(allowedCodes).sort((a, b) => a - b), [1, 5, 14]);
});
