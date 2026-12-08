# Práctica 5.3 · Inteligencia Artificial para IoT (Control por Voz Multimodal)

Aplicación independiente dividida en un **frontend web móvil/escritorio** (`HTML5 + CSS3 + Bootstrap 5.3.3 CDN con SRI + JavaScript ES6+ nativo`) y un **servicio auxiliar Python/FastAPI** (`127.0.0.1:8001`) que interpreta comandos de voz en español con **Gemini** o **Groq** (tiers gratuitos) y devuelve únicamente **propuestas JSON validadas**.

> **Principio de seguridad:** la IA **nunca** ejecuta movimientos directamente ni accede a MySQL RDS. Todo comando requiere validación estricta por esquema + confirmación explícita del usuario antes de que el frontend invoque `POST /movimientos/` con origen `Voz-IA-Lab-5.3`. El botón **DETENER (`PARAR · 5`)** opera en `0 ms` sin pasar por la IA.

---

## Arquitectura del Sistema

```mermaid
flowchart LR
  U["Operador (Chrome Android / Escritorio / Safari iOS)"] --> FE["Frontend ES6+ (frontend/)"]
  FE -- "1. Audio <= 8s / <= 2MB (o texto_prueba)" --> VS["Servicio Auxiliar FastAPI (:8001 / /voice/*)"]
  VS -- "2. Valida Bearer y catálogo" --> API["Backend Principal AWS (api-vehiculo-erick.duckdns.org)"]
  VS -- "3a. Audio directo" --> GEM["Gemini API (gemini-2.5-flash)"]
  VS -- "3b. Whisper STT + Llama JSON" --> GROQ["Groq API (whisper-large-v3-turbo + llama-3.3-70b-versatile)"]
  VS -- "4. Propuesta JSON validada (sin POST)" --> FE
  FE -- "5. Confirmación explícita -> POST /movimientos/" --> API
  API -- "6. Eco WSS (NUEVO_MOVIMIENTO)" --> FE
```

### Contratos del Backend Principal
- **API REST (HTTPS):** `https://api-vehiculo-erick.duckdns.org` (`GET /salud`, `POST /auth/login`, `GET /auth/me`, `POST /auth/logout`, `GET /mis-vehiculos`, `GET /comandos/vehiculo/{id_vehiculo}`, `POST /movimientos/`, `GET /estado/{id_vehiculo}`).
- **WebSocket (WSS):** `wss://api-vehiculo-erick.duckdns.org/ws/{id_vehiculo}?token=<ACCESS_TOKEN>` (keep-alive `"ping"` cada `25000 ms`, respuesta `PONG`, sin reenvío de comandos al reconectar).
- **Origen de telemetría:** `"Voz-IA-Lab-5.3"`.
- **Clave `sessionStorage` propia:** `"voice_lab_5_3_access_token"`.
- **URL del servicio auxiliar IA:**
  - En `localhost` / `127.0.0.1`: `http://127.0.0.1:8001`
  - En `er-i-ck.github.io`: `https://api-vehiculo-erick.duckdns.org` (rutas `/voice/interpret` y `/voice/health` vía Caddy)

---

## Árbol de Archivos

```text
practica-5-3-ia-iot/
├── .gitignore
├── index.html                      # Redirección automática hacia ./frontend/ para GitHub Pages
├── README.md
├── docs/
│   └── integracion-control.md      # Integración multimodal futura en control-excavadora-iot
├── frontend/
│   ├── index.html                  # UI responsiva oscura (Bootstrap 5.3.3 SRI + data-bs-theme="dark")
│   ├── assets/
│   │   └── favicon.svg
│   ├── css/
│   │   └── styles.css
│   └── js/
│       ├── config.js               # URLs, catálogo real de 13 comandos y enmascaramiento de tokens
│       ├── audio-manager.js        # getUserMedia, MediaRecorder, onda en canvas, corte 8s / 2MB
│       ├── ai-client.js            # Fetch FormData con AbortController y medición de latencia
│       ├── command-controller.js   # Máquina de estados pura (DESARMADO -> PROPUESTA -> CONFIRMADO)
│       ├── api-client.js           # Cliente REST del backend principal
│       ├── ws-client.js            # Cliente WSS con ping 25s y backoff exponencial
│       ├── ui.js                   # Renderizado seguro (solo textContent)
│       └── app.js                  # Orquestador de la aplicación
├── backend/
│   ├── main.py                     # API FastAPI (/voice/health, /voice/interpret)
│   ├── providers.py                # Adaptadores GeminiProvider y GroqProvider
│   ├── schemas.py                  # Modelos Pydantic v2 estrictos y reglas de seguridad
│   ├── requirements.txt
│   ├── .env.example                # Plantilla sin secretos
│   └── tests/
│       └── test_voice_api.py       # Pruebas unitarias Python (mocks, sin llamadas reales)
└── tests/
    └── voice-controller.test.mjs   # Pruebas unitarias Node ESM puras
```

---

## Cómo Obtener Claves Gratuitas (Sin Facturación)

### 1. Google AI Studio (Gemini)
1. Ingresa a [Google AI Studio](https://aistudio.google.com/) con tu cuenta de Google.
2. En el menú lateral izquierdo selecciona **API keys** → **Create API key**.
3. Elige un proyecto de Google Cloud en modalidad gratuita (**Free tier**, sin asociar tarjeta ni activar facturación).
4. Copia la clave generada y colócala en `backend/.env` como `GEMINI_API_KEY=...`.
5. Modelo configurado por defecto: `gemini-2.5-flash` (editable vía `GEMINI_MODEL`).

### 2. Groq Console (Whisper + Llama)
1. Ingresa a [Groq Console](https://console.groq.com/) e inicia sesión.
2. Abre la sección **API Keys** → **Create API Key**.
3. Asigna un nombre descriptivo (por ejemplo `practica-5-3-iot`) — no requiere tarjeta de crédito para el tier gratuito.
4. Copia la clave y colócala en `backend/.env` como `GROQ_API_KEY=...`.
5. Modelos configurados por defecto: `whisper-large-v3-turbo` (`GROQ_STT_MODEL`) y `llama-3.3-70b-versatile` (`GROQ_CHAT_MODEL`).

> **Importante:** nunca subas `backend/.env` al repositorio. El archivo `.gitignore` lo excluye automáticamente; en el repositorio solo debe existir `backend/.env.example` con placeholders vacíos.

---

## Configuración y Ejecución Local

### 1. Configurar `backend/.env`
```powershell
Copy-Item backend\.env.example backend\.env
# Edita backend\.env y agrega GEMINI_API_KEY y/o GROQ_API_KEY
```

### 2. Instalar dependencias e iniciar el servicio auxiliar (`127.0.0.1:8001`)
```powershell
python -m venv backend\.venv
backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
backend\.venv\Scripts\python.exe -m uvicorn main:app --app-dir backend --host 127.0.0.1 --port 8001 --reload
```
Verifica `http://127.0.0.1:8001/voice/health`.

### 3. Servir el frontend en local
```powershell
python -m http.server 5500
```
Abre `http://127.0.0.1:5500/frontend/` (o `http://localhost:5500/frontend/`). En la consola del navegador verás registrada la URL activa `http://127.0.0.1:8001`.

---

## Despliegue del Servicio Auxiliar en EC2 con Caddyfile

En el servidor EC2 donde ya corre el backend principal en `127.0.0.1:8000`, el servicio auxiliar de voz corre en `127.0.0.1:8001` y **Caddy** expone ambos bajo `https://api-vehiculo-erick.duckdns.org` sin romper los endpoints existentes:

```caddyfile
api-vehiculo-erick.duckdns.org {
    @voice_api path /voice/*
    handle @voice_api {
        reverse_proxy 127.0.0.1:8001
    }

    handle {
        reverse_proxy 127.0.0.1:8000
    }
}
```

> Nota: no modifiques el backend principal (`api-vehiculo-iot`) ni su conexión a RDS; el servicio auxiliar consulta `/auth/me` y `/comandos/vehiculo/{id_vehiculo}` sobre HTTP local (`MAIN_API_BASE_URL=http://127.0.0.1:8000` en el `.env` de producción).

---

## Catálogo Real de Comandos (Vehículo #1) y Frases en Español

El código `10` **no existe** en RDS; tanto el backend como el frontend lo rechazan explícitamente.

| Código | Nombre real | Movimiento / Acción | Ejemplos de frases naturales en español | Duración propuesta |
| :---: | :--- | :--- | :--- | :---: |
| `1` | `AVANZAR` | Mover hacia adelante | *"avanza un poco"*, *"ve hacia adelante"* | `500–1000 ms` |
| `2` | `RETROCEDER` | Mover hacia atrás / reversa | *"retrocede"*, *"da reversa"* | `500–1000 ms` |
| `3` | `GIRAR_IZQUIERDA` | Girar cabina a la izquierda | *"gira la cabina a la izquierda"* | `500–1000 ms` |
| `4` | `GIRAR_DERECHA` | Girar cabina a la derecha | *"gira la cabina a la derecha"* | `500–1000 ms` |
| `5` | `PARAR` | Detener todo (también botón directo sin IA) | *"alto"*, *"detente"*, *"para todo"* | `0 ms` |
| `6` | `GRUA_SUBIR` | Subir brazo / levantar pala | *"sube el brazo"*, *"levanta la pala"* | `500–1000 ms` |
| `7` | `GRUA_BAJAR` | Bajar brazo / descender pala | *"baja el brazo"*, *"descender pala"* | `500–1000 ms` |
| `8` | `DIAG_IZQ` | Carrito en diagonal izquierda | *"mueve el carrito en diagonal izquierda"* | `500–1000 ms` |
| `9` | `DIAG_DER` | Carrito en diagonal derecha | *"desplaza en diagonal derecha"* | `500–1000 ms` |
| `11` | `SONIDO` | Activar / silenciar bocina | *"toca la bocina"*, *"activa sonido"* | `0 ms` |
| `12` | `ENCENDER` | Prender control / vehículo RC | *"enciende el vehículo"* | `0 ms` |
| `13` | `APAGAR` | Apagar control / vehículo RC | *"apaga el control"* | `0 ms` |
| `14` | `LUZ` | Encender o apagar luz LED | *"enciende la luz"*, *"prende el led"* | `0 ms` |

**Frases rechazadas obligatoriamente (`valido: false`):**
- Negaciones: *"no avances"*, *"nunca gires"*, *"sin mover el brazo"*.
- Ambigüedad: *"muévete"*, *"haz algo"*, *"trabaja"*.
- Órdenes múltiples: *"avanza y sube el brazo"*, *"retrocede y luego gira"*.
- Silencio, ruido, conversación ajena, SQL (`SELECT ...`), rutas (`../`) o código.

---

## Protocolo de Pruebas Funcionales (A–E) con Postman WSS

1. **Preparación en Postman:** conecta un WebSocket en Postman hacia `wss://api-vehiculo-erick.duckdns.org/ws/1?token=<ACCESS_TOKEN>` para observar en paralelo los eventos `ESTADO_ACTUAL` y `NUEVO_MOVIMIENTO`.
2. **Prueba A (Modo Local Simulado):** inicia sesión en la app web, mantén **Local (Simulado)**, habilita el switch, graba (o usa *Entrada de texto de prueba*) *"avanza un poco"*, verifica la propuesta (`codigo: "1"`, `500..1000 ms`) y pulsa **Confirmar ejecución**. Verifica en la consola diagnóstica que **no** se envió `POST /movimientos/` ni apareció evento nuevo en Postman.
3. **Prueba B (Modo Remoto + Confirmación Explícita):** cambia a **Remoto (API AWS)**, habilita el switch, interpreta *"sube el brazo"* (`6`), confirma explícitamente y verifica en Postman el evento `NUEVO_MOVIMIENTO` con `origen: "Voz-IA-Lab-5.3"`, seguido del pulso `PARAR (5)` al concluir `duracion_ms`. *(Nota: el evento WSS es eco del backend y no implica confirmación física del hardware ESP8266).*
4. **Prueba C (Paro de Emergencia Directo `STOP`):** mientras se interpreta o hay propuesta pendiente, presiona **DETENER (`PARAR · 5`)** (o `Space` / `Esc`). Verifica latencia `0 ms` hacia `POST /movimientos/` (`id_comando: 5`), incremento de `epoch`, descarte de respuestas tardías de la IA y desarmado del control.
5. **Prueba D (Rechazo de Entradas Inválidas):** envía *"no avances"*, *"muévete"* y *"avanza y sube el brazo"*. Verifica que todas son rechazadas (`valido: false`) y el botón **Confirmar ejecución** permanece deshabilitado.
6. **Prueba E (Falla Segura / Cuota `429` / Pérdida WSS):** simula desconexión de red o cambio de pestaña (`visibilitychange`); verifica liberación inmediata del micrófono, cancelación de solicitudes pendientes y desarmado automático.

---

## Compatibilidad Móvil y Navegadores

- **Android (Samsung Galaxy A50 · Google Chrome):** soporta `audio/webm;codecs=opus` mediante `MediaRecorder` bajo HTTPS (`er-i-ck.github.io`) o `localhost`. Si se accede por HTTP no seguro en LAN, Chrome bloquea `getUserMedia` y la app activa visualmente el panel **Entrada de texto de prueba (sin micrófono)**.
- **Escritorio (Chrome / Edge / Firefox):** soporte completo de `getUserMedia`, `AnalyserNode` (canvas en vivo) y atajos `Space` / `Escape`.
- **Safari iOS:** `audio-manager.js` selecciona `audio/mp4` automáticamente vía `MediaRecorder.isTypeSupported(...)` cuando WebM no está disponible, y el backend normaliza parámetros MIME.

---

## Checklist de Seguridad

- [x] Sin API keys, tokens Bearer, contraseñas ni credenciales RDS en el repositorio.
- [x] Validación doble de JSON de IA: Pydantic estricto en backend + `validateProposalClient` en frontend.
- [x] Ningún `POST /movimientos/` se ejecuta sin confirmación explícita del usuario.
- [x] `PARAR (5)` directo sin IA ni cola de reenvío al reconectar WSS.
- [x] El audio se procesa en memoria y nunca se escribe a disco.
- [x] Pistas de micrófono (`track.stop()`) y `AudioContext` liberados inmediatamente al terminar, cancelar u ocultar pestaña.
- [x] Logs con enmascaramiento de tokens (`?token=***`, `Bearer ***`) y renderizado exclusivo con `textContent`.

---

## Pruebas Unitarias Automatizadas Locales

```powershell
# 1. Pruebas unitarias JavaScript ES6+ (Node.js)
node tests/voice-controller.test.mjs

# 2. Pruebas unitarias Python (con proveedores simulados, sin red)
backend\.venv\Scripts\python.exe -m unittest discover -s backend\tests -v
```

---

## Despliegue del Frontend en GitHub Pages

1. Sube la rama `main` a `https://github.com/er-i-ck/practica-5-3-ia-iot`.
2. En GitHub: **Settings → Pages → Build and deployment → Source: Deploy from a branch → Branch: `main` / `/ (root)`**.
3. El archivo raíz `index.html` redirige automáticamente hacia `./frontend/`, quedando disponible en `https://er-i-ck.github.io/practica-5-3-ia-iot/`.
4. Desde GitHub Pages, el frontend resuelve automáticamente `VOICE_SERVICE_URL` a `https://api-vehiculo-erick.duckdns.org` (`/voice/health` y `/voice/interpret`).
