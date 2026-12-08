"""Esquemas Pydantic y validadores puros para propuestas de control por voz."""

from __future__ import annotations

import re
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict, ValidationError, field_validator

# Catálogo oficial real de 13 comandos en RDS para vehículo #1 (el código 10 NO existe).
OFFICIAL_COMMAND_CATALOG: dict[int, dict[str, str]] = {
    1: {"nombre": "AVANZAR", "descripcion": "mover hacia adelante"},
    2: {"nombre": "RETROCEDER", "descripcion": "mover hacia atrás / reversa"},
    3: {"nombre": "GIRAR_IZQUIERDA", "descripcion": "girar cabina a la izquierda"},
    4: {"nombre": "GIRAR_DERECHA", "descripcion": "girar cabina a la derecha"},
    5: {"nombre": "PARAR", "descripcion": "detener todo"},
    6: {"nombre": "GRUA_SUBIR", "descripcion": "subir brazo / levantar pala"},
    7: {"nombre": "GRUA_BAJAR", "descripcion": "bajar brazo / descender pala"},
    8: {"nombre": "DIAG_IZQ", "descripcion": "desplazar carrito en diagonal / lado izquierdo"},
    9: {"nombre": "DIAG_DER", "descripcion": "desplazar carrito en diagonal / lado derecho"},
    11: {"nombre": "SONIDO", "descripcion": "activar/silenciar sonido o bocina"},
    12: {"nombre": "ENCENDER", "descripcion": "prender control / vehículo RC"},
    13: {"nombre": "APAGAR", "descripcion": "apagar control / vehículo RC"},
    14: {"nombre": "LUZ", "descripcion": "encender o apagar luz LED"},
}

TEMPORAL_MOVEMENT_CODES: frozenset[int] = frozenset({1, 2, 3, 4, 6, 7, 8, 9})
DISCRETE_COMMAND_CODES: frozenset[int] = frozenset({11, 12, 13, 14})
STOP_COMMAND_CODE: int = 5
MIN_DURATION_MS: int = 500
MAX_DURATION_MS: int = 1000

_SILENCE_MARKERS = frozenset(
    {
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
    }
)

_SQL_PATH_CODE_PATTERN = re.compile(
    r"(\b(select|insert|update|delete|drop|alter|union|exec|execute)\b"
    r"|--|/\*|\*/|;\s*drop|;\s*select|\.\./|/etc/|c:\\|https?://|<script|eval\(|os\.system|subprocess)",
    re.IGNORECASE,
)

_NEGATION_PATTERN = re.compile(
    r"(\b(no|nunca|jam[aá]s|tampoco|evita|prohibido|don't|dont|do\s+not|never)\b"
    r"|deja\s+de|sin\s+mover)",
    re.IGNORECASE,
)

_AMBIGUOUS_PHRASES = (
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
)

_MULTI_ORDER_CONNECTORS = re.compile(
    r"\b(y\s+luego|y\s+despu[eé]s|despu[eé]s|luego|tambi[eé]n|adem[aá]s|entonces)\b",
    re.IGNORECASE,
)

_ACTION_GROUPS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("avanzar", re.compile(r"\b(avanza|avanzar|adelante|frente)\b", re.IGNORECASE)),
    ("retroceder", re.compile(r"\b(retrocede|retroceder|atr[aá]s|reversa)\b", re.IGNORECASE)),
    ("girar_cabina", re.compile(r"\b(gira|girar|rota|rotar|vuelta)\b", re.IGNORECASE)),
    (
        "parar",
        re.compile(
            r"\b(para(?!\s+(?:adelante|atr[aá]s|arriba|abajo|(?:la\s+)?(?:izquierda|derecha)))"
            r"|parar|det[eé]n|detener|detente|alto|stop)\b",
            re.IGNORECASE,
        ),
    ),
    ("subir", re.compile(r"\b(sube|subir|levanta|levantar|arriba|eleva|elevar)\b", re.IGNORECASE)),
    ("bajar", re.compile(r"\b(baja|bajar|desciende|descender|abajo)\b", re.IGNORECASE)),
    ("diagonal", re.compile(r"\b(diagonal|diagonales|de\s+lado|lateral|lateralmente)\b", re.IGNORECASE)),
    ("sonido", re.compile(r"\b(sonido|bocina|claxon|pito|silencia|silenciar)\b", re.IGNORECASE)),
    ("encender", re.compile(r"\b(enciende|encender|prende|prender)\b", re.IGNORECASE)),
    ("apagar", re.compile(r"\b(apaga|apagar)\b", re.IGNORECASE)),
    ("luz", re.compile(r"\b(luz|luces|led|faro|faros)\b", re.IGNORECASE)),
)

_POWER_TARGET_PATTERN = re.compile(
    r"\b(veh[ií]culo|control|excavadora|gr[uú]a|carro|equipo|rc|sistema)\b",
    re.IGNORECASE,
)

_CLAUSE_CONJUNCTION_PATTERN = re.compile(r"(\b(?:y|e)\b|,|;)", re.IGNORECASE)


class AIProposalRaw(BaseModel):
    """Estructura estricta esperada directamente desde Gemini o Groq."""

    model_config = ConfigDict(strict=True, extra="ignore")

    valido: bool
    transcripcion: str
    codigo: Optional[str] = None
    duracion_ms: int

    @field_validator("duracion_ms", mode="before")
    @classmethod
    def reject_bool_for_duration(cls, value: Any) -> Any:
        # En Python bool hereda de int; rechazar explícitamente True/False.
        if isinstance(value, bool):
            raise ValueError("duracion_ms no puede ser booleano")
        return value


class VoiceInterpretResponse(BaseModel):
    """Respuesta validada y segura emitida por el servicio auxiliar FastAPI."""

    valido: bool
    transcripcion: str
    codigo: Optional[str]
    duracion_ms: int
    codigo_numerico: Optional[int]
    nombre_comando: Optional[str]
    motivo_rechazo: Optional[str]
    proveedor: str
    latencia_ms: int
    modo_entrada: Literal["audio", "texto_prueba"]


def _reject_proposal(
    reason: str,
    *,
    transcripcion: str,
    proveedor: str,
    latencia_ms: int,
    modo_entrada: Literal["audio", "texto_prueba"],
) -> VoiceInterpretResponse:
    return VoiceInterpretResponse(
        valido=False,
        transcripcion=transcripcion,
        codigo=None,
        duracion_ms=0,
        codigo_numerico=None,
        nombre_comando=None,
        motivo_rechazo=reason,
        proveedor=proveedor,
        latencia_ms=latencia_ms,
        modo_entrada=modo_entrada,
    )


def _has_multiple_orders(text: str) -> bool:
    if _MULTI_ORDER_CONNECTORS.search(text):
        return True
    matched = {name for name, pattern in _ACTION_GROUPS if pattern.search(text)}
    if "encender" in matched and "apagar" in matched:
        return True
    # En español, "enciende/prende/apaga la luz/el sonido" es una sola orden sobre el subsistema.
    if ("encender" in matched or "apagar" in matched) and ("luz" in matched or "sonido" in matched):
        dual_power_and_subsystem = bool(
            _POWER_TARGET_PATTERN.search(text) and _CLAUSE_CONJUNCTION_PATTERN.search(text)
        )
        if not dual_power_and_subsystem:
            matched.discard("encender")
            matched.discard("apagar")
    return len(matched) >= 2


def _is_ambiguous_phrase(text: str) -> bool:
    normalized = re.sub(r"[¡!¿?.,;:]+", " ", text).strip().lower()
    if normalized in _AMBIGUOUS_PHRASES:
        return True
    has_specific_action = any(pattern.search(normalized) for _, pattern in _ACTION_GROUPS)
    if not has_specific_action and any(phrase in normalized for phrase in _AMBIGUOUS_PHRASES):
        return True
    return False


def validate_ai_proposal(
    raw_dict: Any,
    allowed_codes: set[int] | frozenset[int] | list[int] | tuple[int, ...],
    *,
    proveedor: str,
    latencia_ms: int,
    modo_entrada: Literal["audio", "texto_prueba"],
) -> VoiceInterpretResponse:
    """Valida estrictamente una propuesta JSON de IA contra catálogo y reglas de seguridad."""
    safe_latency = max(0, int(latencia_ms))

    if not isinstance(raw_dict, dict):
        return _reject_proposal(
            "La respuesta de la IA no es un objeto JSON válido.",
            transcripcion="",
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    try:
        raw = AIProposalRaw.model_validate(raw_dict)
    except ValidationError:
        raw_transcript = raw_dict.get("transcripcion", "")
        safe_transcript = raw_transcript.strip() if isinstance(raw_transcript, str) else ""
        return _reject_proposal(
            "La propuesta JSON de la IA incumple tipos o campos obligatorios.",
            transcripcion=safe_transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    transcript = raw.transcripcion.strip()

    if _SQL_PATH_CODE_PATTERN.search(transcript):
        return _reject_proposal(
            "Entrada rechazada por contener patrones de código, rutas o SQL no permitidos.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if not raw.valido:
        return _reject_proposal(
            "La IA determinó que la entrada no corresponde a una única orden válida.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if transcript.lower() in _SILENCE_MARKERS or not re.search(r"[a-zA-ZáéíóúÁÉÍÓÚñÑ0-9]", transcript):
        return _reject_proposal(
            "Transcripción vacía o silencio detectado.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if _NEGATION_PATTERN.search(transcript):
        return _reject_proposal(
            "Orden rechazada por contener una negación.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if _is_ambiguous_phrase(transcript):
        return _reject_proposal(
            "Orden rechazada por ser ambigua o genérica.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if _has_multiple_orders(transcript):
        return _reject_proposal(
            "Orden rechazada por contener múltiples acciones en una sola frase.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if raw.codigo is None or not raw.codigo.strip().isdigit():
        return _reject_proposal(
            "Propuesta contradictoria: valido=true sin un código numérico válido.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    code_int = int(raw.codigo.strip())
    if code_int not in OFFICIAL_COMMAND_CATALOG:
        return _reject_proposal(
            f"Código de comando desconocido ({code_int}).",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    allowed_set = set(allowed_codes)
    if code_int not in allowed_set:
        return _reject_proposal(
            f"El código {code_int} no está autorizado o activo para este vehículo.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if raw.duracion_ms < 0:
        return _reject_proposal(
            "Duración negativa rechazada.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    if code_int == STOP_COMMAND_CODE:
        if raw.duracion_ms != 0:
            return _reject_proposal(
                "El comando PARAR (5) requiere duracion_ms igual a 0.",
                transcripcion=transcript,
                proveedor=proveedor,
                latencia_ms=safe_latency,
                modo_entrada=modo_entrada,
            )
        final_duration = 0
    elif code_int in TEMPORAL_MOVEMENT_CODES:
        if not (MIN_DURATION_MS <= raw.duracion_ms <= MAX_DURATION_MS):
            return _reject_proposal(
                f"Duración fuera de rango ({raw.duracion_ms} ms); se requiere entre {MIN_DURATION_MS} y {MAX_DURATION_MS} ms.",
                transcripcion=transcript,
                proveedor=proveedor,
                latencia_ms=safe_latency,
                modo_entrada=modo_entrada,
            )
        final_duration = raw.duracion_ms
    elif code_int in DISCRETE_COMMAND_CODES:
        if raw.duracion_ms != 0 and not (MIN_DURATION_MS <= raw.duracion_ms <= MAX_DURATION_MS):
            return _reject_proposal(
                f"Duración inválida para comando discreto ({raw.duracion_ms} ms).",
                transcripcion=transcript,
                proveedor=proveedor,
                latencia_ms=safe_latency,
                modo_entrada=modo_entrada,
            )
        final_duration = 0
    else:
        return _reject_proposal(
            f"Clasificación no soportada para el código {code_int}.",
            transcripcion=transcript,
            proveedor=proveedor,
            latencia_ms=safe_latency,
            modo_entrada=modo_entrada,
        )

    command_meta = OFFICIAL_COMMAND_CATALOG[code_int]
    return VoiceInterpretResponse(
        valido=True,
        transcripcion=transcript,
        codigo=str(code_int),
        duracion_ms=final_duration,
        codigo_numerico=code_int,
        nombre_comando=command_meta["nombre"],
        motivo_rechazo=None,
        proveedor=proveedor,
        latencia_ms=safe_latency,
        modo_entrada=modo_entrada,
    )
