"""Adaptadores de proveedores de IA gratuitos (Gemini y Groq) bajo interfaz común."""

from __future__ import annotations

import json
import re
from abc import ABC, abstractmethod
from typing import Any

try:
    from .schemas import DISCRETE_COMMAND_CODES, STOP_COMMAND_CODE, TEMPORAL_MOVEMENT_CODES
except ImportError:  # pragma: no cover - ejecución directa desde backend/
    from schemas import DISCRETE_COMMAND_CODES, STOP_COMMAND_CODE, TEMPORAL_MOVEMENT_CODES


ALLOWED_AUDIO_MIME_EXTENSIONS: dict[str, str] = {
    "audio/webm": "audio.webm",
    "audio/ogg": "audio.ogg",
    "audio/mp4": "audio.m4a",
    "audio/mpeg": "audio.mp3",
    "audio/wav": "audio.wav",
}

_MIME_ALIASES: dict[str, str] = {
    "audio/x-wav": "audio/wav",
    "audio/wave": "audio/wav",
    "audio/mp3": "audio/mpeg",
    "audio/m4a": "audio/mp4",
    "audio/x-m4a": "audio/mp4",
    "video/webm": "audio/webm",
}


class VoiceProviderError(Exception):
    """Error base del adaptador de IA."""


class ProviderNotConfiguredError(VoiceProviderError):
    """El proveedor solicitado no tiene clave API configurada."""


class ProviderQuotaExceededError(VoiceProviderError):
    """La cuota gratuita del proveedor ha sido alcanzada (HTTP 429)."""


class ProviderTimeoutError(VoiceProviderError):
    """El proveedor excedió el tiempo límite configurado."""


class ProviderResponseFormatError(VoiceProviderError):
    """El proveedor devolvió una respuesta no parseable como objeto JSON."""


def normalize_mime_type(mime_type: str | None) -> str:
    """Normaliza MIME eliminando parámetros como `;codecs=opus`."""
    if not mime_type:
        return ""
    base = mime_type.split(";", 1)[0].strip().lower()
    return _MIME_ALIASES.get(base, base)


def is_supported_audio_mime(mime_type: str | None) -> bool:
    """Verifica si el MIME normalizado pertenece a los formatos permitidos."""
    return normalize_mime_type(mime_type) in ALLOWED_AUDIO_MIME_EXTENSIONS


def extract_json_dict(raw_text: str) -> dict[str, Any]:
    """Extrae y parsea un objeto JSON estricto desde texto devuelto por un LLM."""
    if not isinstance(raw_text, str) or not raw_text.strip():
        raise ProviderResponseFormatError("Respuesta vacía del proveedor de IA.")

    cleaned = raw_text.strip()
    fence_match = re.match(r"^```(?:json)?\s*(.*?)\s*```$", cleaned, flags=re.DOTALL | re.IGNORECASE)
    if fence_match:
        cleaned = fence_match.group(1).strip()

    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError as exc:
        raise ProviderResponseFormatError(f"JSON inválido recibido del proveedor: {exc.msg}") from exc

    if not isinstance(parsed, dict):
        raise ProviderResponseFormatError("El JSON devuelto por el proveedor no es un objeto.")
    return parsed


def build_system_instruction(allowed_catalog: dict[int, dict[str, str]]) -> str:
    """Construye la instrucción del sistema con los códigos reales autorizados."""
    lines: list[str] = []
    for code in sorted(allowed_catalog):
        meta = allowed_catalog[code]
        extra = ""
        if code == 3:
            extra = " [cabina a la izquierda]"
        elif code == 4:
            extra = " [cabina a la derecha]"
        elif code in (8, 9):
            extra = " [movimiento diagonal del carrito]"
        elif code in TEMPORAL_MOVEMENT_CODES:
            extra = " [movimiento temporal]"
        elif code == STOP_COMMAND_CODE:
            extra = " [detención inmediata, duracion_ms=0]"
        elif code in DISCRETE_COMMAND_CODES:
            extra = " [acción discreta, duracion_ms=0]"
        lines.append(f"- \"{code}\": {meta['nombre']} ({meta['descripcion']}){extra}")

    catalog_block = "\n".join(lines)
    return (
        "Eres un intérprete estricto de comandos por voz en español para una excavadora IoT.\n"
        "Debes devolver EXCLUSIVAMENTE un objeto JSON válido con estas 4 claves exactas:\n"
        '{\n'
        '  "valido": boolean,\n'
        '  "transcripcion": string,\n'
        '  "codigo": string | null,\n'
        '  "duracion_ms": integer\n'
        '}\n\n'
        "Catálogo real autorizado para este vehículo (el código 10 NO existe):\n"
        f"{catalog_block}\n\n"
        "Reglas obligatorias:\n"
        "1. Interpreta ÚNICAMENTE una orden clara y unívoca perteneciente al catálogo autorizado.\n"
        "2. Para movimientos temporales (1, 2, 3, 4, 6, 7, 8, 9), asigna duracion_ms entero entre 500 y 1000 (por defecto 700 si el usuario no especifica intensidad).\n"
        "3. Para PARAR (5) o acciones discretas (11, 12, 13, 14), asigna duracion_ms = 0.\n"
        "4. Responde con valido=false, codigo=null y duracion_ms=0 ante: negaciones ('no avances', 'no muevas'), "
        "frases ambiguas ('muévete', 'haz algo'), órdenes múltiples ('avanza y sube el brazo'), silencio, ruido, "
        "conversación ajena, rutas de archivos, código o SQL.\n"
        "5. Nunca inventes códigos ni devuelvas texto fuera del JSON."
    )


def _looks_like_quota_error(exc: Exception) -> bool:
    status_code = getattr(exc, "code", None) or getattr(exc, "status_code", None)
    if status_code == 429:
        return True
    message = str(exc).upper()
    return "429" in message or "RESOURCE_EXHAUSTED" in message or "RATE_LIMIT" in message or "QUOTA" in message


def _looks_like_timeout_error(exc: Exception) -> bool:
    if isinstance(exc, TimeoutError):
        return True
    name = type(exc).__name__.lower()
    message = str(exc).lower()
    return "timeout" in name or "timed out" in message or "deadline" in message


class VoiceAIProvider(ABC):
    """Contrato común para proveedores de interpretación de voz/texto."""

    name: str

    @abstractmethod
    def is_configured(self) -> bool:
        """Indica si el proveedor cuenta con clave API configurada."""

    @abstractmethod
    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        """Interpreta bytes de audio en memoria y devuelve dict JSON crudo."""

    @abstractmethod
    def interpret_text(
        self,
        text: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        """Interpreta texto de prueba (sin micrófono) y devuelve dict JSON crudo."""


class GeminiProvider(VoiceAIProvider):
    """Adaptador multimodal para Google Gemini (google-genai)."""

    name = "gemini"

    def __init__(self, api_key: str, model: str = "gemini-2.5-flash") -> None:
        self.api_key = (api_key or "").strip()
        self.model = (model or "gemini-2.5-flash").strip()

    def is_configured(self) -> bool:
        return bool(self.api_key)

    def _get_sdk(self) -> tuple[Any, Any, type[Exception]]:
        try:
            from google import genai
            from google.genai import types
            from google.genai.errors import APIError
        except ImportError as exc:  # pragma: no cover - depende de instalación de paquetes
            raise VoiceProviderError("El SDK google-genai no está instalado.") from exc
        return genai, types, APIError

    def _call_generate(self, contents: list[Any], timeout: float) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderNotConfiguredError("Gemini no tiene clave API configurada en el servidor.")

        genai, types, api_error_cls = self._get_sdk()
        client = genai.Client(api_key=self.api_key)
        config = types.GenerateContentConfig(
            response_mime_type="application/json",
            temperature=0.0,
            http_options=types.HttpOptions(timeout=max(1000, int(timeout * 1000))),
        )
        try:
            response = client.models.generate_content(
                model=self.model,
                contents=contents,
                config=config,
            )
        except api_error_cls as exc:
            if _looks_like_quota_error(exc):
                raise ProviderQuotaExceededError(
                    "Cuota gratuita de Gemini alcanzada (HTTP 429). Intenta más tarde o cambia a Groq."
                ) from exc
            if _looks_like_timeout_error(exc):
                raise ProviderTimeoutError("Tiempo de espera agotado al consultar Gemini.") from exc
            raise VoiceProviderError(f"Error de Gemini: {exc}") from exc
        except Exception as exc:
            if _looks_like_quota_error(exc):
                raise ProviderQuotaExceededError(
                    "Cuota gratuita de Gemini alcanzada (HTTP 429). Intenta más tarde o cambia a Groq."
                ) from exc
            if _looks_like_timeout_error(exc):
                raise ProviderTimeoutError("Tiempo de espera agotado al consultar Gemini.") from exc
            raise VoiceProviderError(f"Fallo inesperado en Gemini: {exc}") from exc

        return extract_json_dict(getattr(response, "text", "") or "")

    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        clean_mime = normalize_mime_type(mime_type)
        if clean_mime not in ALLOWED_AUDIO_MIME_EXTENSIONS:
            raise VoiceProviderError(f"MIME de audio no soportado: {mime_type}")
        _, types, _ = self._get_sdk()
        instruction = build_system_instruction(allowed_catalog)
        audio_part = types.Part.from_bytes(data=audio_bytes, mime_type=clean_mime)
        return self._call_generate([instruction, audio_part], timeout)

    def interpret_text(
        self,
        text: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        instruction = build_system_instruction(allowed_catalog)
        return self._call_generate([instruction, f"Orden de prueba del operador: {text}"], timeout)


class GroqProvider(VoiceAIProvider):
    """Adaptador en dos pasos para Groq (Whisper STT + Llama JSON)."""

    name = "groq"

    def __init__(
        self,
        api_key: str,
        stt_model: str = "whisper-large-v3-turbo",
        chat_model: str = "llama-3.3-70b-versatile",
    ) -> None:
        self.api_key = (api_key or "").strip()
        self.stt_model = (stt_model or "whisper-large-v3-turbo").strip()
        self.chat_model = (chat_model or "llama-3.3-70b-versatile").strip()

    def is_configured(self) -> bool:
        return bool(self.api_key)

    def _get_sdk(self) -> tuple[Any, type[Exception], type[Exception]]:
        try:
            from groq import APITimeoutError, Groq, RateLimitError
        except ImportError as exc:  # pragma: no cover - depende de instalación de paquetes
            raise VoiceProviderError("El SDK groq no está instalado.") from exc
        return Groq, RateLimitError, APITimeoutError

    def _create_client(self, timeout: float) -> tuple[Any, type[Exception], type[Exception]]:
        groq_cls, rate_limit_cls, timeout_cls = self._get_sdk()
        client = groq_cls(api_key=self.api_key, timeout=float(timeout), max_retries=0)
        return client, rate_limit_cls, timeout_cls

    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderNotConfiguredError("Groq no tiene clave API configurada en el servidor.")

        clean_mime = normalize_mime_type(mime_type)
        safe_name = ALLOWED_AUDIO_MIME_EXTENSIONS.get(clean_mime)
        if not safe_name:
            raise VoiceProviderError(f"MIME de audio no soportado: {mime_type}")

        client, rate_limit_cls, timeout_cls = self._create_client(timeout)
        try:
            transcription = client.audio.transcriptions.create(
                file=(safe_name, audio_bytes),
                model=self.stt_model,
                language="es",
                response_format="json",
                temperature=0.0,
            )
        except rate_limit_cls as exc:
            raise ProviderQuotaExceededError(
                "Cuota gratuita de Groq STT alcanzada (HTTP 429). Intenta más tarde o cambia a Gemini."
            ) from exc
        except timeout_cls as exc:
            raise ProviderTimeoutError("Tiempo de espera agotado en Groq Whisper STT.") from exc
        except Exception as exc:
            if _looks_like_quota_error(exc):
                raise ProviderQuotaExceededError(
                    "Cuota gratuita de Groq alcanzada (HTTP 429). Intenta más tarde o cambia a Gemini."
                ) from exc
            if _looks_like_timeout_error(exc):
                raise ProviderTimeoutError("Tiempo de espera agotado en Groq Whisper STT.") from exc
            raise VoiceProviderError(f"Error en transcripción Groq: {exc}") from exc

        transcript_text = (getattr(transcription, "text", None) or "").strip()
        if not transcript_text:
            return {
                "valido": False,
                "transcripcion": "",
                "codigo": None,
                "duracion_ms": 0,
            }

        proposal = self.interpret_text(transcript_text, allowed_catalog, timeout)
        if not isinstance(proposal.get("transcripcion"), str) or not proposal["transcripcion"].strip():
            proposal["transcripcion"] = transcript_text
        return proposal

    def interpret_text(
        self,
        text: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        if not self.is_configured():
            raise ProviderNotConfiguredError("Groq no tiene clave API configurada en el servidor.")

        client, rate_limit_cls, timeout_cls = self._create_client(timeout)
        instruction = build_system_instruction(allowed_catalog)
        try:
            completion = client.chat.completions.create(
                model=self.chat_model,
                messages=[
                    {"role": "system", "content": instruction},
                    {"role": "user", "content": text},
                ],
                response_format={"type": "json_object"},
                temperature=0.0,
            )
        except rate_limit_cls as exc:
            raise ProviderQuotaExceededError(
                "Cuota gratuita de Groq Chat alcanzada (HTTP 429). Intenta más tarde o cambia a Gemini."
            ) from exc
        except timeout_cls as exc:
            raise ProviderTimeoutError("Tiempo de espera agotado en Groq LLM.") from exc
        except Exception as exc:
            if _looks_like_quota_error(exc):
                raise ProviderQuotaExceededError(
                    "Cuota gratuita de Groq alcanzada (HTTP 429). Intenta más tarde o cambia a Gemini."
                ) from exc
            if _looks_like_timeout_error(exc):
                raise ProviderTimeoutError("Tiempo de espera agotado en Groq LLM.") from exc
            raise VoiceProviderError(f"Error en interpretación Groq: {exc}") from exc

        choices = getattr(completion, "choices", None) or []
        content = ""
        if choices:
            message = getattr(choices[0], "message", None)
            content = getattr(message, "content", "") or ""
        return extract_json_dict(content)
