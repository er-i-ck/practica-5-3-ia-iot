"""Pruebas unitarias para el servicio auxiliar de voz (sin llamadas reales a APIs)."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from main import InMemoryRateLimiter, Settings, create_app  # noqa: E402
from providers import (  # noqa: E402
    ProviderQuotaExceededError,
    ProviderTimeoutError,
    VoiceAIProvider,
)
from schemas import OFFICIAL_COMMAND_CATALOG, validate_ai_proposal  # noqa: E402


ALL_OFFICIAL_CODES = set(OFFICIAL_COMMAND_CATALOG.keys())


class StubVoiceProvider(VoiceAIProvider):
    """Proveedor simulado para pruebas unitarias deterministas."""

    def __init__(
        self,
        name: str = "gemini",
        *,
        configured: bool = True,
        response: dict[str, Any] | None = None,
        error: Exception | None = None,
    ) -> None:
        self.name = name
        self._configured = configured
        self._response = response or {
            "valido": True,
            "transcripcion": "avanza un poco",
            "codigo": "1",
            "duracion_ms": 700,
        }
        self._error = error
        self.calls: list[tuple[str, Any]] = []

    def is_configured(self) -> bool:
        return self._configured

    def interpret_audio(
        self,
        audio_bytes: bytes,
        mime_type: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        self.calls.append(("audio", (len(audio_bytes), mime_type)))
        if self._error is not None:
            raise self._error
        return dict(self._response)

    def interpret_text(
        self,
        text: str,
        allowed_catalog: dict[int, dict[str, str]],
        timeout: float,
    ) -> dict[str, Any]:
        self.calls.append(("text", text))
        if self._error is not None:
            raise self._error
        return dict(self._response)


class FakeMainApiClient:
    """Cliente simulado del backend principal que registra rutas consultadas."""

    def __init__(self, *, valid_token: str = "valid-test-token") -> None:
        self.valid_token = valid_token
        self.called_endpoints: list[str] = []

    async def verify_token(self, token: str) -> dict[str, Any]:
        self.called_endpoints.append("GET /auth/me")
        if token != self.valid_token:
            from fastapi import HTTPException

            raise HTTPException(status_code=401, detail="Token inválido")
        return {"id_usuario": 7, "correo": "operador@example.com"}

    async def fetch_allowed_catalog(self, token: str, id_vehiculo: int) -> dict[int, dict[str, str]]:
        self.called_endpoints.append(f"GET /comandos/vehiculo/{id_vehiculo}")
        return {code: dict(meta) for code, meta in OFFICIAL_COMMAND_CATALOG.items()}


class SchemaValidationTests(unittest.TestCase):
    def test_valid_temporal_and_stop_and_discrete_proposals(self) -> None:
        res_move = validate_ai_proposal(
            {"valido": True, "transcripcion": "sube el brazo", "codigo": "6", "duracion_ms": 800},
            ALL_OFFICIAL_CODES,
            proveedor="gemini",
            latencia_ms=120,
            modo_entrada="audio",
        )
        self.assertTrue(res_move.valido)
        self.assertEqual(res_move.codigo, "6")
        self.assertEqual(res_move.codigo_numerico, 6)
        self.assertEqual(res_move.nombre_comando, "GRUA_SUBIR")
        self.assertEqual(res_move.duracion_ms, 800)

        res_stop = validate_ai_proposal(
            {"valido": True, "transcripcion": "detente", "codigo": "5", "duracion_ms": 0},
            ALL_OFFICIAL_CODES,
            proveedor="groq",
            latencia_ms=95,
            modo_entrada="texto_prueba",
        )
        self.assertTrue(res_stop.valido)
        self.assertEqual(res_stop.codigo_numerico, 5)
        self.assertEqual(res_stop.duracion_ms, 0)

        res_light = validate_ai_proposal(
            {"valido": True, "transcripcion": "enciende la luz", "codigo": "14", "duracion_ms": 0},
            ALL_OFFICIAL_CODES,
            proveedor="gemini",
            latencia_ms=80,
            modo_entrada="audio",
        )
        self.assertTrue(res_light.valido, res_light.motivo_rechazo)
        self.assertEqual(res_light.nombre_comando, "LUZ")
        self.assertEqual(res_light.duracion_ms, 0)

        discrete_cases = [
            ("apaga la luz", "14", "LUZ"),
            ("enciende el sonido", "11", "SONIDO"),
            ("apaga el sonido", "11", "SONIDO"),
            ("enciende el vehículo", "12", "ENCENDER"),
            ("apaga el control", "13", "APAGAR"),
        ]
        for transcript, code, expected_name in discrete_cases:
            res_discrete = validate_ai_proposal(
                {"valido": True, "transcripcion": transcript, "codigo": code, "duracion_ms": 0},
                ALL_OFFICIAL_CODES,
                proveedor="groq",
                latencia_ms=75,
                modo_entrada="texto_prueba",
            )
            self.assertTrue(res_discrete.valido, f"{transcript}: {res_discrete.motivo_rechazo}")
            self.assertEqual(res_discrete.nombre_comando, expected_name)
            self.assertEqual(res_discrete.duracion_ms, 0)

        res_para_prep = validate_ai_proposal(
            {"valido": True, "transcripcion": "ve para adelante", "codigo": "1", "duracion_ms": 700},
            ALL_OFFICIAL_CODES,
            proveedor="gemini",
            latencia_ms=70,
            modo_entrada="texto_prueba",
        )
        self.assertTrue(res_para_prep.valido, res_para_prep.motivo_rechazo)
        self.assertEqual(res_para_prep.nombre_comando, "AVANZAR")

    def test_rejects_code_10_unauthorized_negations_ambiguity_multi_and_bad_types(self) -> None:
        invalid_payloads: list[Any] = [
            "no es dict",
            {"valido": "true", "transcripcion": "avanza", "codigo": "1", "duracion_ms": 700},
            {"valido": True, "transcripcion": "avanza", "codigo": 1, "duracion_ms": 700},
            {"valido": True, "transcripcion": "avanza", "codigo": "1", "duracion_ms": True},
            {"valido": True, "transcripcion": "comando diez", "codigo": "10", "duracion_ms": 700},
            {"valido": True, "transcripcion": "no avances", "codigo": "1", "duracion_ms": 700},
            {"valido": True, "transcripcion": "muévete", "codigo": "1", "duracion_ms": 700},
            {"valido": True, "transcripcion": "avanza y sube el brazo", "codigo": "1", "duracion_ms": 700},
            {"valido": True, "transcripcion": "enciende la luz y avanza", "codigo": "14", "duracion_ms": 0},
            {"valido": True, "transcripcion": "enciende la luz y toca la bocina", "codigo": "14", "duracion_ms": 0},
            {"valido": True, "transcripcion": "apaga el vehículo y enciende la luz", "codigo": "13", "duracion_ms": 0},
            {"valido": True, "transcripcion": "enciende el vehículo y la luz", "codigo": "12", "duracion_ms": 0},
            {"valido": True, "transcripcion": "enciende y apaga la luz", "codigo": "14", "duracion_ms": 0},
            {"valido": True, "transcripcion": "...", "codigo": "1", "duracion_ms": 700},
            {"valido": True, "transcripcion": "DROP TABLE movimientos;", "codigo": "1", "duracion_ms": 700},
            {"valido": True, "transcripcion": "avanza", "codigo": "1", "duracion_ms": 200},
            {"valido": True, "transcripcion": "avanza", "codigo": "1", "duracion_ms": 1500},
            {"valido": True, "transcripcion": "avanza", "codigo": None, "duracion_ms": 700},
        ]
        for payload in invalid_payloads:
            result = validate_ai_proposal(
                payload,
                ALL_OFFICIAL_CODES,
                proveedor="gemini",
                latencia_ms=50,
                modo_entrada="texto_prueba",
            )
            self.assertFalse(result.valido, f"Debió rechazar: {payload}")
            self.assertIsNone(result.codigo)
            self.assertEqual(result.duracion_ms, 0)

        # Código fuera del conjunto permitido para el vehículo
        restricted = validate_ai_proposal(
            {"valido": True, "transcripcion": "enciende la luz", "codigo": "14", "duracion_ms": 0},
            {1, 2, 5},
            proveedor="gemini",
            latencia_ms=50,
            modo_entrada="texto_prueba",
        )
        self.assertFalse(restricted.valido)


class VoiceEndpointTests(unittest.TestCase):
    def _build_client(
        self,
        *,
        gemini_provider: VoiceAIProvider | None = None,
        groq_provider: VoiceAIProvider | None = None,
        rate_limit: int = 15,
    ) -> tuple[TestClient, FakeMainApiClient]:
        settings = Settings(
            gemini_api_key="dummy-nonsecret",
            groq_api_key="dummy-nonsecret",
            max_audio_bytes=1024,
            max_audio_seconds=8,
            provider_timeout_seconds=5,
            rate_limit_max_requests=rate_limit,
            rate_limit_window_seconds=60,
        )
        main_api = FakeMainApiClient()
        providers = {
            "gemini": gemini_provider or StubVoiceProvider("gemini"),
            "groq": groq_provider or StubVoiceProvider("groq"),
        }
        app = create_app(
            settings=settings,
            providers=providers,
            main_api_client=main_api,
            rate_limiter=InMemoryRateLimiter(rate_limit, 60),
        )
        return TestClient(app), main_api

    def test_health_does_not_leak_secrets(self) -> None:
        client, _ = self._build_client()
        resp = client.get("/voice/health")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["api_ia"], "DISPONIBLE")
        self.assertEqual(body["proveedores"], {"gemini": True, "groq": True})
        self.assertFalse(body["almacenamiento_audio"])
        self.assertNotIn("dummy-nonsecret", resp.text)

    def test_requires_valid_bearer_token(self) -> None:
        client, _ = self._build_client()
        resp = client.post(
            "/voice/interpret",
            data={"provider": "gemini", "id_vehiculo": "1", "texto_prueba": "avanza"},
        )
        self.assertEqual(resp.status_code, 401)

        resp_bad = client.post(
            "/voice/interpret",
            headers={"Authorization": "Bearer wrong-token"},
            data={"provider": "gemini", "id_vehiculo": "1", "texto_prueba": "avanza"},
        )
        self.assertEqual(resp_bad.status_code, 401)

    def test_valid_audio_with_codecs_param_and_never_calls_movimientos(self) -> None:
        gemini = StubVoiceProvider(
            "gemini",
            response={"valido": True, "transcripcion": "gira a la derecha", "codigo": "4", "duracion_ms": 650},
        )
        client, main_api = self._build_client(gemini_provider=gemini)

        resp = client.post(
            "/voice/interpret",
            headers={"Authorization": "Bearer valid-test-token"},
            data={"provider": "gemini", "id_vehiculo": "1", "duration_ms": "1800"},
            files={"audio": ("cmd.webm", b"OggS-fake-webm-bytes", "audio/webm;codecs=opus")},
        )
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["valido"])
        self.assertEqual(data["codigo"], "4")
        self.assertEqual(data["nombre_comando"], "GIRAR_DERECHA")
        self.assertEqual(data["duracion_ms"], 650)
        self.assertEqual(data["modo_entrada"], "audio")
        self.assertEqual(gemini.calls[0], ("audio", (20, "audio/webm")))
        self.assertTrue(all("movimientos" not in ep for ep in main_api.called_endpoints))

    def test_rejects_invalid_mime_oversize_audio_and_excess_duration(self) -> None:
        client, _ = self._build_client()
        headers = {"Authorization": "Bearer valid-test-token"}

        bad_mime = client.post(
            "/voice/interpret",
            headers=headers,
            data={"provider": "groq", "id_vehiculo": "1"},
            files={"audio": ("bad.txt", b"hello", "text/plain")},
        )
        self.assertEqual(bad_mime.status_code, 415)

        oversize = client.post(
            "/voice/interpret",
            headers=headers,
            data={"provider": "groq", "id_vehiculo": "1"},
            files={"audio": ("big.wav", b"x" * 2048, "audio/wav")},
        )
        self.assertEqual(oversize.status_code, 413)

        bad_duration = client.post(
            "/voice/interpret",
            headers=headers,
            data={"provider": "groq", "id_vehiculo": "1", "duration_ms": "9500", "texto_prueba": "avanza"},
        )
        self.assertEqual(bad_duration.status_code, 422)

    def test_quota_429_timeout_504_and_rate_limit(self) -> None:
        quota_provider = StubVoiceProvider("gemini", error=ProviderQuotaExceededError("Cuota gratuita 429"))
        client_q, _ = self._build_client(gemini_provider=quota_provider)
        resp_q = client_q.post(
            "/voice/interpret",
            headers={"Authorization": "Bearer valid-test-token"},
            data={"provider": "gemini", "id_vehiculo": "1", "texto_prueba": "avanza"},
        )
        self.assertEqual(resp_q.status_code, 429)

        timeout_provider = StubVoiceProvider("groq", error=ProviderTimeoutError("Timeout"))
        client_t, _ = self._build_client(groq_provider=timeout_provider)
        resp_t = client_t.post(
            "/voice/interpret",
            headers={"Authorization": "Bearer valid-test-token"},
            data={"provider": "groq", "id_vehiculo": "1", "texto_prueba": "avanza"},
        )
        self.assertEqual(resp_t.status_code, 504)

        client_rl, _ = self._build_client(rate_limit=1)
        first = client_rl.post(
            "/voice/interpret",
            headers={"Authorization": "Bearer valid-test-token"},
            data={"provider": "gemini", "id_vehiculo": "1", "texto_prueba": "avanza"},
        )
        self.assertEqual(first.status_code, 200)
        second = client_rl.post(
            "/voice/interpret",
            headers={"Authorization": "Bearer valid-test-token"},
            data={"provider": "gemini", "id_vehiculo": "1", "texto_prueba": "avanza"},
        )
        self.assertEqual(second.status_code, 429)


if __name__ == "__main__":
    unittest.main(verbosity=2)
