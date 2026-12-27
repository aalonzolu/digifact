"""Exceptions for the Digifact FEL SDK."""
from __future__ import annotations

# INT-003 is left out although Digifact's catalogue calls it retryable: it also answers "document not found".
RETRYABLE_CODE_ERRORS = frozenset({"INT-001", "INT-002", "INT-004", "GOV-001", "GOV-002"})


def _global_field(raw: dict, name: str) -> str | None:
    """Certification answers ``codeError``; cancellation answers ``CodeError``."""
    if not isinstance(raw, dict):
        return None
    return raw.get(name) or raw.get(name[0].upper() + name[1:]) or None


class DigifactError(Exception):
    """Base exception for all Digifact SDK errors.

    ``code_error`` (e.g. ``"FEC-001"``), ``message_global`` and ``description_global``
    come from Digifact's global error catalogue; they are ``None`` when the API omits them.
    """

    def __init__(
        self,
        message: str,
        code: int | None = None,
        raw: dict | None = None,
        *,
        retryable: bool = False,
    ) -> None:
        self.code = code
        self.raw = raw or {}
        self.code_error = _global_field(self.raw, "codeError")
        self.message_global = _global_field(self.raw, "messageGlobal")
        self.description_global = _global_field(self.raw, "descriptionGlobal")
        self.retryable = retryable or self.code_error in RETRYABLE_CODE_ERRORS
        if self.code_error:
            message = f"{message}\n\n[{self.code_error}] {self.message_global or ''}".rstrip()
        super().__init__(message)

    def __repr__(self) -> str:
        return f"DigifactError(message={str(self)!r}, code={self.code!r})"


class DigifactAuthError(DigifactError):
    """Authentication / token error."""


class DigifactApiError(DigifactError):
    """API returned a non-success response."""


class DigifactDuplicateReferenceError(DigifactApiError):
    """The internal reference was already sent to certify (Digifact 9022 / BUS-003).

    Raised only when the DTE was sent with ``validate_internal_reference=True``.
    The original DTE may already be certified: look it up with
    :meth:`DigifactClient.find_by_internal_reference` instead of issuing again.
    """


class DigifactValidationError(DigifactError):
    """Payload validation error (SAT or Digifact rejection)."""


class DigifactNitNotFoundError(DigifactError):
    """NIT lookup returned no result."""


# ── SAT hint classifier ──────────────────────────────────────────────────────

_HINTS: list[tuple[list[str], str]] = [
    (
        ["AfiliacionIVA", "MINIRTU", "RTU"],
        "El NIT del emisor no tiene la afiliación de IVA indicada en su RTU (AfiliacionIVA). "
        "Verifica que AfiliacionIVA sea GEN, PEQ o EXE según el RTU del emisor.",
    ),
    (
        ["TipoPersoneria"],
        "El valor de TipoPersoneria debe coincidir exactamente con el código registrado en el "
        "RTU del emisor. Consulta el RTU en portal.sat.gob.gt.",
    ),
    (
        ["SECCION 3.5", "9015", "ID Receptor"],
        "NCRE/NDEB: el receptor del documento origen debe coincidir con el receptor del "
        "documento de nota. Asegúrate de referenciar una factura cuyo comprador sea el mismo "
        "que el de la nota.",
    ),
    (
        ["NAMESPACE_UNKNOWN", "5035"],
        "El complemento CCA requiere que el emisor tenga habilitado el namespace CCA en "
        "Digifact. Contacta a soporte@digifact.com.gt.",
    ),
    (
        ["FRASES"],
        "Este tipo de DTE no permite las frases indicadas. Para FESP no incluyas "
        "TipoFrase/Escenario en la sección Seller.",
    ),
    (
        ["FechaEmision", "formato de fecha"],
        "Verifica el formato de fecha: debe ser 'YYYY-MM-DD HH:MM:SS' para cancelaciones y "
        "ncredtotal, o 'YYYY-MM-DDTHH:MM:SS-06:00' para IssuedDateTime.",
    ),
]


def classify_error(message: str) -> str | None:
    """Return a developer hint for a known SAT/Digifact error pattern, or None."""
    upper = message.upper()
    for keywords, hint in _HINTS:
        if any(kw.upper() in upper for kw in keywords):
            return hint
    return None
