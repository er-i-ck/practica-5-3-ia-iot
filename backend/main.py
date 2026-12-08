"""Servicio auxiliar FastAPI para interpretación de voz con IA (Práctica 5.3)."""

from __future__ import annotations

import asyncio
import os
import time
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

import httpx
from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware

try:
    from .providers import (
        GeminiProvider,
        GroqProvider,
        ProviderNotConfiguredError,
        ProviderQuotaExceededError,
        ProviderResponseFormatError,
        ProviderTimeoutError,
        VoiceAIProvider,
        VoiceProviderError,
        is_supported_audio_mime,
        normalize_mime_type,
    )
    from .schemas import OFFICIAL_COMMAND_CATALOG, VoiceInterpretResponse, validate_ai_proposal
except ImportError:  # pragma: no cover - ejecución directa desde backend/
    from providers import (
        GeminiProvider,
        GroqProvider,
        ProviderNotConfiguredError,
        ProviderQuotaExceededError,
        ProviderResponseFormatError,
        ProviderTimeoutError,
        VoiceAIProvider,
        VoiceProviderError,
        is_supported_audio_mime,
        normalize_mime_type,
    )
    from schemas import OFFICIAL_COMMAND_CATALOG, VoiceInterpretResponse, validate_ai_proposal


_BACKEND_ENV_PATH = Path(__file__).resolve().parent / ".env"
if _BACKEND_ENV_PATH.exists():
    load_dotenv(_BACKEND_ENV_PATH, override=False)


def _env_int(name: str, default: int) -> int:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
        return value if value > 0 else default
    except ValueError:
        return default


def _parse_origins(raw: str) -> list[str]:
    origins = [item.strip() for item in raw.split(",") if item.strip()]
    return origins or [
        "https://er-i-ck.github.io",
        "http://localhost:5500",
        "http://127.0.0.1:5500",
    ]


@dataclass(slots=True)
class Settings:
    """Configuración del servicio auxiliar leída desde variables de entorno."""

    gemini_api_key: str = field(default_factory=lambda: os.getenv("GEMINI_API_KEY", "").strip())
    gemini_model: str = field(
        default_factory=lambda: os.getenv("GEMINI_MODEL", "gemini-2.5-flash").strip() or "gemini-2.5-flash"
    )
    groq_api_key: str = field(default_factory=lambda: os.getenv("GROQ_API_KEY", "").strip())
    groq_stt_model: str = field(
        default_factory=lambda: os.getenv("GROQ_STT_MODEL", "whisper-large-v3-turbo").strip()
        or "whisper-large-v3-turbo"
    )
    groq_chat_model: str = field(
        default_factory=lambda: os.getenv("GROQ_CHAT_MODEL", "llama-3.3-70b-versatile").strip()
        or "llama-3.3-70b-versatile"
    )
    main_api_base_url: str = field(
        default_factory=lambda: (
            os.getenv("MAIN_API_BASE_URL", "https://api-vehiculo-erick.duckdns.org").strip()
            or "https://api-vehiculo-erick.duckdns.org"
        ).rstrip("/")
    )
    allowed_origins: list[str] = field(
        default_factory=lambda: _parse_origins(
            os.getenv(
                "ALLOWED_ORIGINS",
                "https://er-i-ck.github.io,http://localhost:5500,http://127.0.0.1:5500",
            )
        )
    )
    max_audio_bytes: int = field(default_factory=lambda: _env_int("MAX_AUDIO_BYTES", 2097152))
    max_audio_seconds: int = field(default_factory=lambda: _env_int("MAX_AUDIO_SECONDS", 8))
    provider_timeout_seconds: int = field(
        default_factory=lambda: _env_int("PROVIDER_TIMEOUT_SECONDS", 20)
    )
    rate_limit_max_requests: int = field(
        default_factory=lambda: _env_int("RATE_LIMIT_MAX_REQUESTS", 15)
    )
    rate_limit_window_seconds: int = field(
        default_factory=lambda: _env_int("RATE_LIMIT_WINDOW_SECONDS", 60)
    )


class InMemoryRateLimiter:
    """Limitador de tasa por usuario autenticado para proteger la cuota gratuita."""

    def __init__(self, max_requests: int, window_seconds: int) -> None:
        self.max_requests = max(1, max_requests)
        self.window_seconds = max(1, window_seconds)
        self._buckets: dict[str, deque[float]] = {}

    def check_and_record(self, subject_key: str) -> bool:
        now = time.monotonic()
        cutoff = now - self.window_seconds
        bucket = self._buckets.setdefault(subject_key, deque())
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= self.max_requests:
            return False
        bucket.append(now)
        return True


class MainApiClient:
    """Cliente HTTP de solo lectura contra el backend principal (sin RDS ni POST /movimientos/)."""

    def __init__(self, base_url: str, timeout: float = 10.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    async def verify_token(self, token: str) -> dict[str, Any]:
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                response = await client.get(f"{self.base_url}/auth/me", headers=headers)
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=503,
                detail="No se pudo verificar la sesión con el backend principal.",
            ) from exc

        if response.status_code in (401, 403):
            raise HTTPException(status_code=401, detail="Token Bearer inválido o expirado.")
        if response.status_code >= 400:
            raise HTTPException(
                status_code=503,
                detail="Error del backend principal al validar la sesión.",
            )
        try:
            data = response.json()
        except ValueError as exc:
            raise HTTPException(status_code=503, detail="Respuesta inválida en /auth/me.") from exc
        return data if isinstance(data, dict) else {}

    async def fetch_allowed_catalog(self, token: str, id_vehiculo: int) -> dict[int, dict[str, str]]:
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as client:
                commands_resp, vehicles_resp = await asyncio.gather(
                    client.get(f"{self.base_url}/comandos/vehiculo/{id_vehiculo}", headers=headers),
                    client.get(f"{self.base_url}/mis-vehiculos", headers=headers),
                )
        except httpx.HTTPError as exc:
            raise HTTPException(
                status_code=503,
                detail="No se pudo consultar el catálogo autorizado en el backend principal.",
            ) from exc

        for resp in (commands_resp, vehicles_resp):
            if resp.status_code in (401, 403):
                raise HTTPException(status_code=401, detail="Sesión no autorizada para consultar comandos.")
            if resp.status_code == 404:
                raise HTTPException(status_code=404, detail="Vehículo no encontrado en el backend principal.")
            if resp.status_code >= 400:
                raise HTTPException(
                    status_code=503,
                    detail="Error al consultar catálogo de comandos en el backend principal.",
                )

        try:
            commands_payload = commands_resp.json()
            vehicles_payload = vehicles_resp.json()
        except ValueError as exc:
            raise HTTPException(status_code=503, detail="Respuesta JSON inválida del backend principal.") from exc

        vehicle_list = vehicles_payload if isinstance(vehicles_payload, list) else []
        target_vehicle = next(
            (v for v in vehicle_list if isinstance(v, dict) and v.get("id_vehiculo") == id_vehiculo),
            None,
        )
        if target_vehicle is None:
            raise HTTPException(
                status_code=403,
                detail=f"El usuario no tiene autorización sobre el vehículo {id_vehiculo}.",
            )

        permitted_raw = target_vehicle.get("comandos_permitidos")
        permitted_set: set[int] | None = None
        if isinstance(permitted_raw, list):
            permitted_set = {int(code) for code in permitted_raw if str(code).isdigit()}

        catalog_items = commands_payload if isinstance(commands_payload, list) else []
        allowed_catalog: dict[int, dict[str, str]] = {}
        for item in catalog_items:
            if not isinstance(item, dict):
                continue
            if item.get("activo") not in (1, True):
                continue
            raw_code = item.get("codigo")
            if raw_code is None or not str(raw_code).isdigit():
                continue
            code_int = int(raw_code)
            if code_int not in OFFICIAL_COMMAND_CATALOG:
                continue
            if permitted_set is not None and code_int not in permitted_set:
                continue
            official = OFFICIAL_COMMAND_CATALOG[code_int]
            allowed_catalog[code_int] = {
                "nombre": str(item.get("nombre") or official["nombre"]),
                "descripcion": str(item.get("descripcion") or official["descripcion"]),
            }

        if not allowed_catalog:
            raise HTTPException(
                status_code=403,
                detail="No existen comandos activos autorizados para este vehículo.",
            )
        return allowed_catalog


def _extract_bearer_token(authorization: Optional[str]) -> str:
    if not authorization:
        raise HTTPException(status_code=401, detail="Falta encabezado Authorization Bearer.")
    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or parts[0].lower() != "bearer" or not parts[1].strip():
        raise HTTPException(status_code=401, detail="Formato de Authorization Bearer inválido.")
    return parts[1].strip()


async def _read_upload_with_limit(upload: UploadFile, max_bytes: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    chunk_size = 65536
    while True:
        chunk = await upload.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(
                status_code=413,
                detail=f"El audio excede el tamaño máximo permitido de {max_bytes} bytes.",
            )
        chunks.append(chunk)
    return b"".join(chunks)


def create_app(
    settings: Optional[Settings] = None,
    providers: Optional[dict[str, VoiceAIProvider]] = None,
    main_api_client: Optional[MainApiClient] = None,
    rate_limiter: Optional[InMemoryRateLimiter] = None,
) -> FastAPI:
    """Fábrica de la aplicación FastAPI (permite inyección limpia en pruebas)."""
    cfg = settings or Settings()
    provider_map: dict[str, VoiceAIProvider] = providers or {
        "gemini": GeminiProvider(api_key=cfg.gemini_api_key, model=cfg.gemini_model),
        "groq": GroqProvider(
            api_key=cfg.groq_api_key,
            stt_model=cfg.groq_stt_model,
            chat_model=cfg.groq_chat_model,
        ),
    }
    api_client = main_api_client or MainApiClient(base_url=cfg.main_api_base_url)
    limiter = rate_limiter or InMemoryRateLimiter(
        max_requests=cfg.rate_limit_max_requests,
        window_seconds=cfg.rate_limit_window_seconds,
    )

    app = FastAPI(
        title="Servicio Auxiliar de Voz IA · Práctica 5.3",
        version="1.0.0",
        description="Intérprete multimodal de voz a propuestas JSON validadas (sin acceso a RDS ni ejecución física).",
    )

    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.allowed_origins,
        allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Authorization", "Content-Type"],
    )

    @app.get("/voice/health")
    async def voice_health() -> dict[str, Any]:
        return {
            "api_ia": "DISPONIBLE",
            "proveedores": {
                name: provider.is_configured() for name, provider in provider_map.items()
            },
            "modelos": {
                "gemini": cfg.gemini_model,
                "groq_stt": cfg.groq_stt_model,
                "groq_chat": cfg.groq_chat_model,
            },
            "limites": {
                "max_audio_bytes": cfg.max_audio_bytes,
                "max_audio_seconds": cfg.max_audio_seconds,
                "provider_timeout_seconds": cfg.provider_timeout_seconds,
                "rate_limit_max_requests": cfg.rate_limit_max_requests,
                "rate_limit_window_seconds": cfg.rate_limit_window_seconds,
            },
            "almacenamiento_audio": False,
        }

    @app.post("/voice/interpret", response_model=VoiceInterpretResponse)
    async def voice_interpret(
        provider: str = Form(...),
        id_vehiculo: int = Form(...),
        duration_ms: Optional[float] = Form(default=None),
        audio: Optional[UploadFile] = File(default=None),
        texto_prueba: Optional[str] = Form(default=None),
        authorization: Optional[str] = Header(default=None),
    ) -> VoiceInterpretResponse:
        token = _extract_bearer_token(authorization)
        user_info = await api_client.verify_token(token)

        user_key = str(
            user_info.get("id_usuario")
            or user_info.get("correo")
            or hash(token)
        )
        if not limiter.check_and_record(user_key):
            raise HTTPException(
                status_code=429,
                detail="Límite temporal de solicitudes por usuario alcanzado para proteger la cuota gratuita.",
            )

        provider_key = provider.strip().lower()
        selected_provider = provider_map.get(provider_key)
        if selected_provider is None:
            raise HTTPException(
                status_code=422,
                detail="Proveedor inválido. Usa 'gemini' o 'groq'.",
            )
        if not selected_provider.is_configured():
            raise HTTPException(
                status_code=503,
                detail=f"El proveedor '{provider_key}' no está configurado en el servidor.",
            )

        if id_vehiculo <= 0:
            raise HTTPException(status_code=422, detail="id_vehiculo debe ser un entero positivo.")

        if duration_ms is not None:
            if duration_ms < 0 or duration_ms > cfg.max_audio_seconds * 1000:
                raise HTTPException(
                    status_code=422,
                    detail=f"duration_ms debe estar entre 0 y {cfg.max_audio_seconds * 1000} ms.",
                )

        has_audio = audio is not None and bool(audio.filename or audio.content_type)
        trimmed_text = (texto_prueba or "").strip()
        has_text = bool(trimmed_text)

        if has_audio == has_text:
            raise HTTPException(
                status_code=422,
                detail="Envía exactamente una entrada: 'audio' o 'texto_prueba'.",
            )

        audio_bytes = b""
        clean_mime = ""
        if has_audio and audio is not None:
            raw_mime = audio.content_type
            clean_mime = normalize_mime_type(raw_mime)
            if not is_supported_audio_mime(raw_mime):
                await audio.close()
                raise HTTPException(
                    status_code=415,
                    detail=f"Tipo MIME de audio no permitido ({raw_mime or 'desconocido'}).",
                )
            try:
                audio_bytes = await _read_upload_with_limit(audio, cfg.max_audio_bytes)
            finally:
                await audio.close()

            if not audio_bytes:
                raise HTTPException(status_code=422, detail="El archivo de audio está vacío.")
            modo_entrada = "audio"
        else:
            if len(trimmed_text) > 300:
                raise HTTPException(
                    status_code=422,
                    detail="texto_prueba no puede superar los 300 caracteres.",
                )
            modo_entrada = "texto_prueba"

        allowed_catalog = await api_client.fetch_allowed_catalog(token, id_vehiculo)
        allowed_codes = set(allowed_catalog.keys())

        started = time.perf_counter()
        try:
            if modo_entrada == "audio":
                raw_proposal = await asyncio.wait_for(
                    asyncio.to_thread(
                        selected_provider.interpret_audio,
                        audio_bytes,
                        clean_mime,
                        allowed_catalog,
                        float(cfg.provider_timeout_seconds),
                    ),
                    timeout=float(cfg.provider_timeout_seconds),
                )
            else:
                raw_proposal = await asyncio.wait_for(
                    asyncio.to_thread(
                        selected_provider.interpret_text,
                        trimmed_text,
                        allowed_catalog,
                        float(cfg.provider_timeout_seconds),
                    ),
                    timeout=float(cfg.provider_timeout_seconds),
                )
        except ProviderNotConfiguredError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        except ProviderQuotaExceededError as exc:
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        except (ProviderTimeoutError, asyncio.TimeoutError) as exc:
            raise HTTPException(
                status_code=504,
                detail=f"Tiempo de espera agotado al consultar '{provider_key}'.",
            ) from exc
        except ProviderResponseFormatError as exc:
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            return VoiceInterpretResponse(
                valido=False,
                transcripcion=trimmed_text if modo_entrada == "texto_prueba" else "",
                codigo=None,
                duracion_ms=0,
                codigo_numerico=None,
                nombre_comando=None,
                motivo_rechazo=str(exc),
                proveedor=provider_key,
                latencia_ms=elapsed_ms,
                modo_entrada=modo_entrada,
            )
        except VoiceProviderError as exc:
            raise HTTPException(status_code=502, detail=str(exc)) from exc

        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return validate_ai_proposal(
            raw_proposal,
            allowed_codes,
            proveedor=provider_key,
            latencia_ms=elapsed_ms,
            modo_entrada=modo_entrada,
        )

    return app


app = create_app()
