# Guía de Integración Multimodal en `control-excavadora-iot`

Este documento describe cómo integrar el módulo de **Voz IA (Práctica 5.3)** dentro del tablero maestro `control-excavadora-iot` junto con **Joystick Manual**, **Visión por Computadora (Práctica 5.1)** y **Sensores IoT (Práctica 5.2)**, sin modificar aún el proyecto maestro durante esta práctica.

---

## 1. Arquitectura de Arbitraje Exclusivo (`ControlSourceArbitrator`)

Para evitar conflictos entre múltiples fuentes de mando enviando órdenes simultáneas al backend principal, todas las fuentes comparten el mismo `commandAdapter` y pasan por un árbitro central exclusivo (`ControlSourceArbitrator`):

```mermaid
flowchart TD
  J["Fuente: JOYSTICK"] --> ARB["ControlSourceArbitrator (1 fuente activa a la vez)"]
  V["Fuente: VISION_5_1"] --> ARB
  S["Fuente: SENSORES_5_2"] --> ARB
  VO["Fuente: VOZ_IA_5_3 (VoiceCommandController)"] --> ARB
  STOP["PARO GLOBAL (PARAR · 5) — Prioridad Absoluta"] --> AD["commandAdapter"]
  ARB -- "Solo si source === activeSource" --> AD
  AD -- "POST /movimientos/ (origen específico)" --> API["Backend Principal"]
```

### Reglas del Árbitro
1. **Exclusividad estricta:** solo una fuente (`JOYSTICK`, `VISION_5_1`, `SENSORES_5_2`, `VOZ_IA_5_3`, o `NINGUNA`) puede estar activa a la vez.
2. **Paro automático al cambiar de fuente:** cada transición `setActiveSource(nextSource)` ejecuta inmediatamente:
   - `PARAR (5)` hacia `commandAdapter.sendCommand(5, { reason: "CAMBIO_FUENTE" })` si el canal remoto está disponible.
   - Invalidación del controlador saliente (`voiceController.emergencyStop("CAMBIO_FUENTE")`).
   - Desarme de la nueva fuente hasta confirmación del operador.
3. **Paro global prioritario:** el botón gigante `DETENER (PARAR · 5)` y los atajos `Space`/`Escape` invocan el paro fuera del árbitro (latencia `0 ms`) y dejan `activeSource = "NINGUNA"`.

---

## 2. Contrato Compartido `commandAdapter`

`VoiceCommandController` (`frontend/js/command-controller.js`) ya está desacoplado del DOM y de `fetch` mediante la interfaz inyectable `commandAdapter`:

```javascript
const sharedCommandAdapter = {
  canSendRemote: () =>
    arbitrator.getActiveSource() === "VOZ_IA_5_3" &&
    sessionManager.hasValidToken() &&
    wsClient.isConnected() &&
    vehicleStore.hasActiveAllowedCodes(),

  canAttemptStop: () =>
    sessionManager.hasValidToken() && vehicleStore.getSelectedVehicleId() > 0,

  sendCommand: async (codigo, meta = {}) => {
    const origen = meta.directStop ? "Control-Maestro-STOP" : "Voz-IA-Lab-5.3";
    return apiClient.sendMovement(vehicleStore.getSelectedVehicleId(), codigo, origen);
  },
};
```

### Puntos clave de compatibilidad
- **Catálogo único:** todas las prácticas validan contra los mismos 13 códigos reales (`1..9`, `11..14`; sin código `10`) cruzados con `GET /comandos/vehiculo/{id_vehiculo}` (`activo === 1`) y `comandos_permitidos`.
- **Confirmación explícita en Voz IA:** incluso cuando `VOZ_IA_5_3` es la fuente activa, no envía comandos continuos ni autónomos; cada orden requiere confirmación humana sobre una propuesta vigente no expirada.
- **Temporización real en hardware:** el pulso `500..1000 ms` seguido de `PARAR (5)` en el frontend es una simulación de seguridad de red; en despliegue físico real, la temporización de pulso y el *watchdog* de seguridad residen en el microcontrolador (ESP8266/ESP32).
- **Aislamiento de sesión:** al integrar en `control-excavadora-iot`, los módulos unifican la clave de `sessionStorage` del tablero maestro y reutilizan una única instancia de `ApiClient` y `WsClient`.
