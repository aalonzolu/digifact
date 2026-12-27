"""DTE payload builders for all supported Digifact FEL document types.

Key intentional API typos preserved from the SAT/Digifact spec:
  - Seller.AdditionlInfo  (missing 'a' in Additional)
  - AdditionalDocumentInfo → AdditionalInfo[].AditionalData  (missing 'd')
  - AdditionalDocumentInfo → AdditionalInfo[].AditionalInfo  (missing 'd')
"""
from __future__ import annotations

from dataclasses import dataclass
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from .tax import LineCalc, FuelLineCalc, InvoiceTotals, fmt, gt_now

# ── No-IVA document types ─────────────────────────────────────────────────────
NO_IVA_TYPES = {"FPEQ", "NABN", "RDON", "RECI", "NEV"}

TRANSPORT_FIELDS = {
    "carrier_id": "IDTransportista",
    "carrier_id_type": "TipoDocumentoIdentificacion",
    "carrier_name": "NombreTransportista",
    "plate": "Placa",
    "origin_address": "DireccionProcedencia",
    "consignee_id": "NITCUIConsignatario",
    "consignee_name": "NombreConsignatario",
    "destination_address": "DireccionDestino",
    "reason": "Motivo",
}

# ── ADENDA codes ──────────────────────────────────────────────────────────────
ADENDA_CODE_STD = "FRONT-263C-444B-89BA-6F87EC1330C0"
ADENDA_CODE_ALT = "FRONT-67C1-4545-BA1E-AA3C115E18D6"

# Types that use the alt ADENDA code
_ALT_ADENDA_TYPES = {"NABN", "RDON", "RECI"}


def _adenda_code(doc_type: str) -> str:
    return ADENDA_CODE_ALT if doc_type in _ALT_ADENDA_TYPES else ADENDA_CODE_STD


VALIDATE_REFERENCE = "VALIDAR"
SKIP_REFERENCE_VALIDATION = "NO_VALIDAR"
_VALIDATION_FLAG = "VALIDAR_REFERENCIA_INTERNA"


def apply_internal_reference(payload: dict, reference: str, *, validate: bool) -> dict:
    """Set the Digifact internal reference (ADENDA ``Code``) of a built payload.

    With ``validate=True`` Digifact rejects a second DTE with the same
    reference (error 9022), which makes retries safe. DTE types whose builder
    carries no ADENDA (NCRE, NDEB, FCAM, FESP, CCA) get a minimal one.
    """
    flag = {"Name": _VALIDATION_FLAG, "Data": None, "Value": VALIDATE_REFERENCE if validate else SKIP_REFERENCE_VALIDATION}
    document_info = payload.get("AdditionalDocumentInfo") or {}
    entries = document_info.setdefault("AdditionalInfo", [])
    adenda = next((entry for entry in entries if entry.get("Type") == "ADENDA"), None)
    if adenda is None:
        entries.append({"Code": reference, "Type": "ADENDA", "AditionalInfo": [flag]})
    else:
        adenda["Code"] = reference
        others = [info for info in adenda.get("AditionalInfo") or [] if info.get("Name") != _VALIDATION_FLAG]
        adenda["AditionalInfo"] = [flag, *others]
    payload["AdditionalDocumentInfo"] = document_info
    return payload


# ── Exención temporal de combustibles (Decreto 22-2026) ──────────────────────
FUEL_EXEMPT_SUPER = "18"
FUEL_EXEMPT_REGULAR_IMPORTER = "19"
FUEL_EXEMPT_DIESEL = "20"
FUEL_EXEMPT_REGULAR_ETHANOL = "21"

_FUEL_EXEMPT_IDP_RATES = {
    FUEL_EXEMPT_SUPER: Decimal("4.70"),
    FUEL_EXEMPT_REGULAR_IMPORTER: Decimal("4.60"),
    FUEL_EXEMPT_DIESEL: Decimal("1.30"),
    FUEL_EXEMPT_REGULAR_ETHANOL: Decimal("4.14"),
}
_FUEL_EXEMPTION_FRASES = [
    {"tipo_frase": "9", "escenario": "23"},
    {"tipo_frase": "4", "escenario": "38"},
]
_IVA_EXEMPT_CODE = "2"
_IVA_RATE = Decimal("0.12")
_CENTS = Decimal("0.01")


def is_exempt_fuel_item(item: dict) -> bool:
    return str(item.get("petroleo_code", "")) in _FUEL_EXEMPT_IDP_RATES


@dataclass(frozen=True)
class FuelExemption:
    """Taxes a fuel sale would have paid without the Decreto 22-2026 exemption."""

    iva: Decimal
    idp: Decimal

    @property
    def leyendas(self) -> list[str]:
        if not self.iva and not self.idp:
            return []
        return [
            f"Monto de exención temporal de IDP aplicada: Q {fmt(self.idp, 2)}, según Decreto Número 22-2026",
            f"Monto de exención temporal de IVA aplicada: Q {fmt(self.iva, 2)}, según Decreto Número 22-2026",
        ]


def fuel_exemption(items: list[dict]) -> FuelExemption:
    """Return the exempted IVA and IDP for the exempt fuel items in ``items``.

    ``qty`` must be in gallons: the IDP rates are per gallon.
    """
    exempt_total = Decimal("0")
    idp = Decimal("0")
    for item in items:
        if not is_exempt_fuel_item(item):
            continue
        qty = Decimal(str(item.get("qty", 1)))
        exempt_total += qty * Decimal(str(item["price"]))
        idp += qty * _FUEL_EXEMPT_IDP_RATES[str(item["petroleo_code"])]
    return FuelExemption(
        iva=(exempt_total * _IVA_RATE).quantize(_CENTS, rounding=ROUND_HALF_UP),
        idp=idp.quantize(_CENTS, rounding=ROUND_HALF_UP),
    )


# ── Frases ───────────────────────────────────────────────────────────────────


def _uniq_frases(frases: list[dict]) -> list[dict]:
    seen: set[str] = set()
    out: list[dict] = []
    for f in frases:
        key = f"{f['tipo_frase']}:{f['escenario']}"
        if key not in seen:
            seen.add(key)
            out.append(f)
    return out


def _build_additionl_info_from_frases(frases: list[dict]) -> list[dict]:
    """Build Seller.AdditionlInfo entries from a frases list.

    Each frase gets a 1-based Data index so Digifact's NUC XSLT groups them into
    separate <dte:Frase> elements. Confirmed via live API: Digifact counts the frases
    correctly with this format (error becomes a NIT-authorization check, not XSLT failure).
    """
    out: list[dict] = []
    for i, f in enumerate(frases, start=1):
        out.append({"Name": "TipoFrase", "Data": str(i), "Value": str(f["tipo_frase"])})
        out.append({"Name": "Escenario",  "Data": str(i), "Value": str(f["escenario"])})
    return out


def resolve_fuel_frases(
    frases: list[dict] | None,
    tipo_frase: str | None,
    escenario: str | None,
    *,
    exempt: bool = False,
) -> list[dict]:
    """Return the final deduplicated frases list for a fuel invoice.

    Called only after mutual-exclusivity validation (frases vs tipo_frase/escenario).
    ``exempt`` appends the Decreto 22-2026 frases, mandatory with exempt fuel codes.
    """
    if frases is not None:
        if not frases:
            from .exceptions import DigifactValidationError
            raise DigifactValidationError("frases must contain at least one TipoFrase/Escenario pair")
        result = list(frases)
    else:
        result = []
        if tipo_frase is not None and escenario is not None:
            result.append({"tipo_frase": tipo_frase, "escenario": escenario})
    if exempt:
        result.extend(_FUEL_EXEMPTION_FRASES)
    return _uniq_frases(result)


def default_frase(doc_type: str, afiliacion: str = "GEN") -> tuple[str, str] | None:
    """Return default (TipoFrase, CodigoEscenario) for a (doc_type, afiliacion) combo.

    Returns None when the DTE type does not carry frases (e.g. FESP).
    Callers can override any default via explicit parameters.
    """
    afi = (afiliacion or "GEN").upper()
    if doc_type in ("FESP", "NEV"):
        return None
    if doc_type == "FPEQ":
        return ("2", "1")
    if doc_type == "RDON":
        return ("4", "4")
    if doc_type == "RECI":
        return ("4", "5")
    if doc_type == "NABN":
        return ("9", "17")
    # FACT, NCRE, NDEB, FCAM, FACT+CCA, FACT+combustible
    if afi == "PEQ":
        return ("2", "1")
    if afi == "EXE":
        return ("4", "1")
    # GEN (IVA General). Por defecto asumimos ISR régimen sobre utilidades
    # trimestrales (UTI) -> CodigoEscenario "1", que es el régimen ISR por
    # defecto en SAT. Para ISR régimen opcional simplificado sobre ingresos
    # (OPC) se debe sobreescribir escenario a "2".
    return ("1", "1")


# ─────────────────────────────────────────────────────────────────────────────
# Internal helpers
# ─────────────────────────────────────────────────────────────────────────────

def _build_seller(
    taxid: str,
    name: str,
    address: str,
    *,
    afiliacion: str = "GEN",
    tipo_frase: str | None = "1",
    escenario: str | None = "1",
    frases: list[dict] | None = None,
    branch_code: str = "1",
    branch_name: str = "ESTABLECIMIENTO PRINCIPAL",
    city: str = "01010",
    district: str = "Guatemala",
    state: str = "Guatemala",
    country: str = "GT",
    email: str | None = None,
) -> dict:
    seller: dict[str, Any] = {
        "TaxID": taxid,
        "TaxIDAdditionalInfo": [
            {"Name": "AfiliacionIVA", "Data": None, "Value": afiliacion}
        ],
        "Name": name,
        "BranchInfo": {
            "Code": branch_code,
            "Name": branch_name,
            "AddressInfo": {
                "Address": address,
                "City": city,
                "District": district,
                "State": state,
                "Country": country,
            },
        },
    }
    if email:
        seller["Contact"] = {"EmailList": {"Email": [email]}}
    # AdditionlInfo — intentional typo in API spec.
    # Digifact's XSLT groups entries by 1-based Data index into separate <dte:Frase> elements.
    if frases is not None:
        if frases:
            seller["AdditionlInfo"] = _build_additionl_info_from_frases(frases)
    elif tipo_frase is not None and escenario is not None:
        seller["AdditionlInfo"] = [
            {"Name": "TipoFrase", "Data": "1", "Value": tipo_frase},
            {"Name": "Escenario", "Data": "1", "Value": escenario},
        ]
    return seller


def _build_buyer_cf() -> dict:
    return {
        "TaxID": "CF",
        "Name": "CONSUMIDOR FINAL",
        "AddressInfo": {
            "Address": "CIUDAD",
            "City": "01010",
            "District": "GUATEMALA",
            "State": "GUATEMALA",
            "Country": "GT",
        },
    }


def _build_buyer_nit(
    nit: str,
    name: str,
    address: str = "CIUDAD",
    city: str = "01010",
    district: str = "GUATEMALA",
    state: str = "GUATEMALA",
    country: str = "GT",
    email: str | None = None,
) -> dict:
    buyer: dict[str, Any] = {
        "TaxID": nit,
        "Name": name,
        "AddressInfo": {
            "Address": address,
            "City": city,
            "District": district,
            "State": state,
            "Country": country,
        },
    }
    if email:
        buyer["Contact"] = {"EmailList": {"Email": [email]}}
    return buyer


def _build_buyer_cui(taxid: str, name: str) -> dict:
    return {
        "TaxID": taxid,
        "TaxIDType": "CUI",
        "Name": name,
        "AddressInfo": {
            "Address": "CIUDAD",
            "City": "01010",
            "District": "GUATEMALA",
            "State": "GUATEMALA",
            "Country": "GT",
        },
    }


def _build_items(
    items: list[dict],
    taxable: bool = True,
) -> tuple[list[dict], InvoiceTotals]:
    """Build Items list and InvoiceTotals from a list of item dicts.

    Each item dict supports:
        description: str
        qty: float | Decimal   (default 1)
        price: float | Decimal  (unit price, IVA-inclusive)
        type: str               (default "Servicio")
        unit_of_measure: str    (default "UNI")
        discount: float | None  (line-level discount amount)
    """
    line_items = []
    lines: list[LineCalc] = []

    for i, item in enumerate(items, start=1):
        qty = Decimal(str(item.get("qty", 1)))
        price = Decimal(str(item["price"]))
        item_type = item.get("type", "Servicio")
        uom = item.get("unit_of_measure", "UNI")
        desc = item["description"]
        discount_val = item.get("discount")
        discount = Decimal(str(discount_val)) if discount_val is not None else None

        lc = LineCalc(qty, price, taxable=taxable, discount=discount)
        lines.append(lc)

        built: dict[str, Any] = {
            "Number": str(i),
            "Codes": None,
            "Type": item_type,
            "Description": desc,
            "Qty": lc.f_qty(),
            "UnitOfMeasure": uom,
            "Price": lc.f_price(),
        }

        if discount is not None and discount > 0:
            built["Discounts"] = {"Discount": [{"Amount": lc.f_discount()}]}
        else:
            built["Discounts"] = None

        if taxable:
            built["Taxes"] = {
                "Tax": [
                    {
                        "Code": "1",
                        "Description": "IVA",
                        "TaxableAmount": lc.f_taxable(),
                        "Amount": lc.f_iva(),
                    }
                ]
            }
        else:
            built["Taxes"] = None

        built["Totals"] = {"TotalItem": lc.f_line_total()}
        line_items.append(built)

    totals = InvoiceTotals(lines)
    return line_items, totals


def _build_totals(totals: InvoiceTotals, taxable: bool = True) -> dict:
    result: dict[str, Any] = {}
    if taxable:
        result["TotalTaxes"] = {
            "TotalTax": [{"Description": "IVA", "Amount": totals.f_total_iva()}]
        }
    result["GrandTotal"] = {"InvoiceTotal": totals.f_grand_total()}
    return result


def _adenda_entry(
    index: int,
    ean_code: str = "00001",
) -> dict:
    """Build a DetallesAux_Detalle ADENDA entry for a single line item."""
    return {
        "Name": "DetallesAux_Detalle",
        "Info": [
            {"Name": "NumeroLinea", "Data": None, "Value": str(index)},
            {"Name": "Descripcion_Adicional", "Data": None, "Value": "-"},
            {"Name": "CodigoEAN", "Data": None, "Value": ean_code},
            {"Name": "CategoriaAdicional", "Data": None, "Value": "-"},
        ],
    }


def _build_adenda(
    doc_type: str,
    amount_str: str,
    num_items: int,
    observaciones: str = "-",
    extra_aditional_info: list[dict] | None = None,
) -> dict:
    """Build the standard ADENDA AdditionalDocumentInfo block."""
    code = _adenda_code(doc_type)

    data = [
        {
            "Name": "INFORMACION_ADICIONAL",
            "Info": [
                {"Name": "OBSERVACIONES", "Data": None, "Value": observaciones},
                {"Name": "CANTIDAD_LETRAS", "Data": None, "Value": amount_str},
            ],
        }
    ]
    for i in range(1, num_items + 1):
        data.append(_adenda_entry(i))

    aditional_info = [
        {"Name": "VALIDAR_REFERENCIA_INTERNA", "Data": None, "Value": "NO_VALIDAR"}
    ]
    if extra_aditional_info:
        aditional_info.extend(extra_aditional_info)

    return {
        "AdditionalInfo": [
            {
                "Code": code,
                "Type": "ADENDA",
                "AditionalData": {"Data": data},
                "AditionalInfo": aditional_info,
            }
        ]
    }


# ─────────────────────────────────────────────────────────────────────────────
# Public builder functions
# ─────────────────────────────────────────────────────────────────────────────

def build_fact(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    *,
    doc_type: str = "FACT",
    afiliacion: str = "GEN",
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
    amount_str: str = "",
    observaciones: str = "-",
    extra_header: dict | None = None,
    seller_email: str | None = None,
) -> dict:
    """Build a FACT (or FACT-like) DTE payload."""
    issue_dt, _, _ = gt_now()

    taxable = doc_type not in NO_IVA_TYPES
    line_items, totals = _build_items(items, taxable=taxable)

    def_pair = default_frase(doc_type, afiliacion)
    def_tf, def_es = def_pair if def_pair else (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=tf,
        escenario=es,
        frases=frases,
        email=seller_email,
    )

    header: dict[str, Any] = {
        "DocType": doc_type,
        "IssuedDateTime": issue_dt,
        "Currency": "GTQ",
    }
    if extra_header:
        header.update(extra_header)

    amt = amount_str or totals.f_grand_total()
    adenda = _build_adenda(doc_type, amt, len(items), observaciones=observaciones)

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": header,
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=taxable),
        "AdditionalDocumentInfo": adenda,
    }
    return payload


def build_nev(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    transport: dict,
    *,
    afiliacion: str = "GEN",
    amount_str: str = "",
    observaciones: str = "-",
) -> dict:
    """Build a NEV (Nota de Envío) with its TRASMER complement — goods only, no IVA, no frases."""
    goods = [{**item, "type": "Bien"} for item in items]
    payload = build_fact(
        taxid,
        seller_name,
        seller_address,
        buyer,
        goods,
        doc_type="NEV",
        afiliacion=afiliacion,
        amount_str=amount_str,
        observaciones=observaciones,
    )
    complement = {
        "Code": "TRASMER",
        "Type": "COMPLEMENTO",
        "AditionalInfo": [
            {"Name": name, "Data": None, "Value": str(transport[field])} for field, name in TRANSPORT_FIELDS.items()
        ],
    }
    payload["AdditionalDocumentInfo"]["AdditionalInfo"].insert(0, complement)
    return payload


def build_fcam(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    payment_terms: list[dict],
    *,
    afiliacion: str = "GEN",
    amount_str: str = "",
    observaciones: str = "-",
    seller_email: str | None = None,
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a FCAM (Factura Cambiaria) DTE payload.

    payment_terms: list of {"date": "YYYY-MM-DD", "amount": float}
    """
    issue_dt, _, _ = gt_now()

    line_items, totals = _build_items(items, taxable=True)

    def_tf, def_es = default_frase("FCAM", afiliacion) or (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=tf,
        escenario=es,
        frases=frases,
        email=seller_email,
    )

    # FCAM complemento
    fcam_data = []
    for idx, pt in enumerate(payment_terms, start=1):
        amount_val = Decimal(str(pt["amount"]))
        fcam_data.append(
            {
                "Info": [
                    {"Name": "NumeroAbono", "Data": None, "Value": str(idx)},
                    {"Name": "FechaVencimiento", "Data": None, "Value": pt["date"]},
                    {"Name": "MontoAbono", "Data": None, "Value": fmt(amount_val, decimals=2)},
                ]
            }
        )

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "FCAM", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=True),
        "AdditionalDocumentInfo": {
            "AdditionalInfo": [
                {
                    "Code": "FCAMB",
                    "Type": "COMPLEMENTO",
                    "AditionalData": {"Data": fcam_data},
                }
            ]
        },
    }
    return payload


def build_ndeb(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    origin: dict,
    reason: str,
    *,
    afiliacion: str = "GEN",
    seller_email: str | None = None,
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a NDEB (Nota de Débito) DTE payload.

    origin: {"auth_number": str, "date": "YYYY-MM-DD", "series": str, "number": str}
    """
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=True)

    def_tf, def_es = default_frase("NDEB", afiliacion) or (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=tf,
        escenario=es,
        frases=frases,
        email=seller_email,
    )

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "NDEB", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=True),
        "AdditionalDocumentInfo": {
            "AdditionalInfo": [
                {
                    "Code": "NDEB",
                    "Type": "COMPLEMENTO",
                    # NDEB uses AditionalInfo (not AditionalData) — intentional API naming
                    "AditionalInfo": [
                        {
                            "Name": "NumeroAutorizacionDocumentoOrigen",
                            "Data": None,
                            "Value": origin["auth_number"],
                        },
                        {
                            "Name": "FechaEmisionDocumentoOrigen",
                            "Data": None,
                            "Value": origin["date"],
                        },
                        {
                            "Name": "MotivoAjuste",
                            "Data": None,
                            "Value": reason,
                        },
                        {
                            "Name": "SerieDocumentoOrigen",
                            "Data": None,
                            "Value": origin["series"],
                        },
                        {
                            "Name": "NumeroDocumentoOrigen",
                            "Data": None,
                            "Value": str(origin["number"]),
                        },
                    ],
                }
            ]
        },
    }
    return payload


def build_ncre(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    origin: dict,
    reason: str,
    *,
    afiliacion: str = "GEN",
    seller_email: str | None = None,
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a NCRE (Nota de Crédito) DTE payload.

    origin: {"auth_number": str, "date": "YYYY-MM-DD", "series": str, "number": str}
    """
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=True)

    def_tf, def_es = default_frase("NCRE", afiliacion) or (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=tf,
        escenario=es,
        frases=frases,
        email=seller_email,
    )

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "NCRE", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=True),
        "AdditionalDocumentInfo": {
            "AdditionalInfo": [
                {
                    "Code": "NCRE",
                    "Type": "COMPLEMENTO",
                    # NCRE uses AditionalInfo (not AditionalData) — intentional API naming
                    "AditionalInfo": [
                        {
                            "Name": "NumeroAutorizacionDocumentoOrigen",
                            "Data": None,
                            "Value": origin["auth_number"],
                        },
                        {
                            "Name": "FechaEmisionDocumentoOrigen",
                            "Data": None,
                            "Value": origin["date"],
                        },
                        {
                            "Name": "MotivoAjuste",
                            "Data": None,
                            "Value": reason,
                        },
                        {
                            "Name": "NumeroDocumentoOrigen",
                            "Data": None,
                            "Value": str(origin["number"]),
                        },
                        {
                            "Name": "SerieDocumentoOrigen",
                            "Data": None,
                            "Value": origin["series"],
                        },
                    ],
                }
            ]
        },
    }
    return payload


def build_nabn(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    *,
    afiliacion: str = "GEN",
    tipo_frase: str | None = "9",
    escenario: str | None = "17",
    amount_str: str = "",
    observaciones: str = "-",
    seller_email: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a NABN (Nota de Abono) DTE payload — no IVA."""
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=False)

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=tipo_frase,
        escenario=escenario,
        frases=frases,
        email=seller_email,
    )

    amt = amount_str or totals.f_grand_total()
    adenda = _build_adenda("NABN", amt, len(items), observaciones=observaciones)

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "NABN", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=False),
        "AdditionalDocumentInfo": adenda,
    }
    return payload


def build_fesp(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    *,
    afiliacion: str = "GEN",
    seller_email: str | None = None,
) -> dict:
    """Build a FESP (Factura Especial) DTE payload.

    FESP has no AdditionlInfo in Seller (no TipoFrase/Escenario),
    and includes FESP complemento with retenciones.
    """
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=True)

    # FESP: explicitly no AdditionlInfo
    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=None,
        escenario=None,
        email=seller_email,
    )

    # FESP retenciones: RetencionISR = net_price * 0.05, RetencionIVA = total_iva
    retencion_isr = (totals.total_taxable * Decimal("0.05")).quantize(
        Decimal("0.000001"), rounding=__import__("decimal").ROUND_HALF_UP
    )
    retencion_iva = totals.total_iva
    total_menos = (totals.grand_total - retencion_isr - retencion_iva).quantize(
        Decimal("0.000001"), rounding=__import__("decimal").ROUND_HALF_UP
    )

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "FESP", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=True),
        "AdditionalDocumentInfo": {
            "AdditionalInfo": [
                {
                    "Code": "FESP",
                    "Type": "COMPLEMENTO",
                    "AditionalInfo": [
                        {"Name": "RetencionISR", "Data": None, "Value": fmt(retencion_isr)},
                        {"Name": "RetencionIVA", "Data": None, "Value": fmt(retencion_iva)},
                        {"Name": "TotalMenosRetenciones", "Data": None, "Value": fmt(total_menos)},
                    ],
                }
            ]
        },
    }
    return payload


def build_rdon(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    tipo_personeria: str,
    *,
    afiliacion: str = "GEN",
    amount_str: str = "",
    observaciones: str = "-",
    seller_email: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a RDON (Recibo por Donación) DTE payload — no IVA."""
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=False)

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase="4",
        escenario="4",
        frases=frases,
        email=seller_email,
    )

    amt = amount_str or totals.f_grand_total()
    adenda = _build_adenda("RDON", amt, len(items), observaciones=observaciones)

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {
            "DocType": "RDON",
            "IssuedDateTime": issue_dt,
            "Currency": "GTQ",
            "AdditionalIssueDocInfo": [
                {"Name": "TipoPersoneria", "Data": None, "Value": tipo_personeria}
            ],
        },
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=False),
        "AdditionalDocumentInfo": adenda,
    }
    return payload


def build_fpeq(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    *,
    amount_str: str = "",
    observaciones: str = "-",
    seller_email: str | None = None,
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a FPEQ (Factura Pequeño Contribuyente) DTE payload — no IVA, AfiliacionIVA=PEQ."""
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=False)

    def_tf, def_es = default_frase("FPEQ", "PEQ") or (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion="PEQ",
        tipo_frase=tf,
        escenario=es,
        frases=frases,
        email=seller_email,
    )

    amt = amount_str or totals.f_grand_total()
    adenda = _build_adenda("FPEQ", amt, len(items), observaciones=observaciones)

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "FPEQ", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=False),
        "AdditionalDocumentInfo": adenda,
    }
    return payload


def build_reci(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    *,
    afiliacion: str = "GEN",
    amount_str: str = "",
    observaciones: str = "-",
    student_name: str = "Estudiante",
    student_id: str = "000000000",
    academic_unit: str = "01",
    seller_email: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a RECI (Recibo) DTE payload — no IVA, universidad ADENDA."""
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=False)

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase="4",
        escenario="5",
        frases=frases,
        email=seller_email,
    )

    amt = amount_str or totals.f_grand_total()

    # RECI: extra AditionalInfo entries for university data
    extra_info = [
        {"Name": "Tipo", "Data": None, "Value": "Universidad"},
        {"Name": "NombreAlumno", "Data": None, "Value": student_name},
        {"Name": "Carne", "Data": None, "Value": student_id},
        {"Name": "UnidadAcademica", "Data": None, "Value": academic_unit},
    ]
    adenda = _build_adenda(
        "RECI", amt, len(items), observaciones=observaciones, extra_aditional_info=extra_info
    )

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "RECI", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=False),
        "AdditionalDocumentInfo": adenda,
    }
    return payload


def build_cca(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    cobros: list[dict],
    *,
    afiliacion: str = "GEN",
    seller_email: str | None = None,
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
) -> dict:
    """Build a CCA (Cobro por Cuenta Ajena) FACT+CCA complemento payload.

    cobros: list of {
        "nit_tercero": str,
        "numero_documento": str | int,
        "fecha_documento": "YYYY-MM-DD",
        "descripcion": str,
        "base_imponible": float,
        "monto_cobro_dai": float = 0,
        "monto_cobro_iva": float,
        "monto_cobro_otros": float = 0,
        "monto_cobro_total": float,
    }
    """
    issue_dt, _, _ = gt_now()
    line_items, totals = _build_items(items, taxable=True)

    def_tf, def_es = default_frase("FACT", afiliacion) or (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        tipo_frase=tf,
        escenario=es,
        frases=frases,
        email=seller_email,
    )

    cca_data = []
    for cobro in cobros:
        cca_data.append(
            {
                "Info": [
                    {"Name": "NITtercero", "Data": None, "Value": str(cobro["nit_tercero"])},
                    {
                        "Name": "NumeroDocumento",
                        "Data": None,
                        "Value": str(cobro["numero_documento"]),
                    },
                    {
                        "Name": "FechaDocumento",
                        "Data": None,
                        "Value": cobro["fecha_documento"],
                    },
                    {"Name": "Descripcion", "Data": None, "Value": cobro["descripcion"]},
                    {
                        "Name": "BaseImponible",
                        "Data": None,
                        "Value": fmt(Decimal(str(cobro["base_imponible"])), decimals=2),
                    },
                    {
                        "Name": "MontoCobroDAI",
                        "Data": None,
                        "Value": fmt(Decimal(str(cobro.get("monto_cobro_dai", 0))), decimals=2),
                    },
                    {
                        "Name": "MontoCobroIVA",
                        "Data": None,
                        "Value": fmt(Decimal(str(cobro["monto_cobro_iva"])), decimals=2),
                    },
                    {
                        "Name": "MontoCobroOtros",
                        "Data": None,
                        "Value": fmt(
                            Decimal(str(cobro.get("monto_cobro_otros", 0))), decimals=2
                        ),
                    },
                    {
                        "Name": "MontoCobroTotal",
                        "Data": None,
                        "Value": fmt(Decimal(str(cobro["monto_cobro_total"])), decimals=2),
                    },
                ]
            }
        )

    payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "FACT", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
        "ThirdParties": None,
        "Items": line_items,
        "Totals": _build_totals(totals, taxable=True),
        "AdditionalDocumentInfo": {
            "AdditionalInfo": [
                {
                    "Code": "CCA",
                    "Type": "COMPLEMENTO",
                    "AditionalData": {"Data": cca_data},
                }
            ]
        },
    }
    return payload


# ───────────────────────────────────────────────────────────────────────────────
# Combustible (fuel) builder
# ───────────────────────────────────────────────────────────────────────────────


def _build_fuel_items(
    items: list[dict],
) -> tuple[list[dict], str, str, str]:
    """Build Items list for a combustible (fuel) invoice.

    Items with 'petroleo_amount' are treated as fuel items and receive two
    Tax entries (IVA + PETROLEO). Items whose 'petroleo_code' is an exempt
    code (18-21) carry both taxes at zero. Items without 'petroleo_amount' are
    treated as regular IVA-only items. All types may coexist in the same invoice.

    Returns (line_items, grand_total_str, total_iva_str, total_petroleo_str).
    """
    line_items: list[dict] = []
    grand_total    = Decimal("0")
    total_iva      = Decimal("0")
    total_petroleo = Decimal("0")

    for i, item in enumerate(items, start=1):
        qty   = Decimal(str(item.get("qty", 1)))
        price = Decimal(str(item["price"]))
        item_type = item.get("type", "Bien")
        uom       = item.get("unit_of_measure", "UNI")
        desc      = item["description"]

        built: dict[str, Any] = {
            "Number":        str(i),
            "Codes":         None,
            "Type":          item_type,
            "Description":   desc,
            "UnitOfMeasure": uom,
            "Discounts":     None,
        }

        if is_exempt_fuel_item(item):
            lc = LineCalc(qty, price, taxable=False)

            built["Qty"]   = lc.f_qty()
            built["Price"] = lc.f_price()
            built["Taxes"] = {
                "Tax": [
                    {
                        "Code":          _IVA_EXEMPT_CODE,
                        "Description":   "IVA",
                        "TaxableAmount": lc.f_line_total(),
                        "Amount":        lc.f_iva(),
                    },
                    {
                        "Code":          str(item["petroleo_code"]),
                        "Description":   "PETROLEO",
                        "TaxableAmount": lc.f_qty(),
                        "Amount":        fmt(0),
                    },
                ]
            }
            built["Totals"] = {"TotalItem": lc.f_line_total()}

            grand_total += lc.line_total
        elif "petroleo_amount" in item:
            petrol_per_unit = Decimal(str(item["petroleo_amount"]))
            petrol_code     = str(item.get("petroleo_code", "1"))

            fc = FuelLineCalc(qty, price, petrol_per_unit)

            built["Qty"]   = fc.f_qty()
            built["Price"] = fc.f_price()
            built["Taxes"] = {
                "Tax": [
                    {
                        "Code":          "1",
                        "Description":   "IVA",
                        "TaxableAmount": fc.f_taxable(),
                        "Amount":        fc.f_iva(),
                    },
                    {
                        "Code":          petrol_code,
                        "Description":   "PETROLEO",
                        "TaxableAmount": fc.f_qty(),
                        "Amount":        fc.f_petrol(),
                    },
                ]
            }
            built["Totals"] = {"TotalItem": fc.f_line_total()}

            grand_total    += fc.line_total
            total_iva      += fc.iva_amount
            total_petroleo += fc.petrol_total
        else:
            lc = LineCalc(qty, price, taxable=True)

            built["Qty"]   = lc.f_qty()
            built["Price"] = lc.f_price()
            built["Taxes"] = {
                "Tax": [
                    {
                        "Code":          "1",
                        "Description":   "IVA",
                        "TaxableAmount": lc.f_taxable(),
                        "Amount":        lc.f_iva(),
                    }
                ]
            }
            built["Totals"] = {"TotalItem": lc.f_line_total()}

            grand_total += lc.line_total
            total_iva   += lc.iva_amount

        line_items.append(built)

    return (
        line_items,
        fmt(grand_total),
        fmt(total_iva),
        fmt(total_petroleo),
    )


def _build_fuel_adenda() -> dict:
    return {
        "AdditionalInfo": [
            {
                "Code":  "00000013",
                "Type":  "ADENDA",
                "AditionalInfo": [
                    {"Name": "VALIDAR_REFERENCIA_INTERNA", "Data": None, "Value": "NO_VALIDAR"},
                ],
            }
        ]
    }


def build_fact_combustible(
    taxid: str,
    seller_name: str,
    seller_address: str,
    buyer: dict,
    items: list[dict],
    *,
    afiliacion: str = "GEN",
    tipo_frase: str | None = None,
    escenario: str | None = None,
    frases: list[dict] | None = None,
    seller_email: str | None = None,
) -> dict:
    """Build a FACT payload for combustible (fuel) invoices.

    Fuel items must include ``petroleo_amount`` (per-unit PETROLEO tax amount)
    and optionally ``petroleo_code`` (SAT code: "1"=SUPER, "2"=REGULAR,
    "4"=DIESEL; default "1"). Items without ``petroleo_amount`` are treated as
    regular IVA-only items and may coexist in the same invoice.

    Fuel sold under the Decreto 22-2026 exemption uses the exempt codes instead
    ("18"=SUPER, "21"=REGULAR with ethanol, "20"=DIESEL, "19"=REGULAR for
    importers): ``price`` is the pump price without IVA or IDP, no
    ``petroleo_amount`` is needed, and frases 9/23 and 4/38 are added.

    ``frases`` and ``tipo_frase``/``escenario`` are mutually exclusive.

    Example fuel item::

        {"description": "GASOLINA SUPER", "qty": 1, "price": 30.30,
         "petroleo_amount": 4.70, "petroleo_code": "1", "type": "Bien"}

    Example regular item in the same invoice::

        {"description": "FILTRO DE ACEITE", "qty": 1, "price": 45.00, "type": "Bien"}
    """
    from .exceptions import DigifactValidationError
    if frases is not None and (tipo_frase is not None or escenario is not None):
        raise DigifactValidationError(
            "frases and tipo_frase/escenario are mutually exclusive; use one or the other"
        )

    issue_dt, _, _ = gt_now()

    line_items, grand_total, total_iva, total_petroleo = _build_fuel_items(items)

    def_tf, def_es = default_frase("FACT", afiliacion) or (None, None)
    tf = tipo_frase if tipo_frase is not None else def_tf
    es = escenario if escenario is not None else def_es

    has_exempt_fuel = any(is_exempt_fuel_item(item) for item in items)
    resolved_frases = resolve_fuel_frases(frases, tf, es, exempt=has_exempt_fuel)

    # All frases go into Seller.AdditionlInfo as repeated pairs —
    # that is the field the API reads to generate <dte:Frases> in the certified XML.
    seller = _build_seller(
        taxid,
        seller_name,
        seller_address,
        afiliacion=afiliacion,
        frases=resolved_frases,
        email=seller_email,
    )

    total_tax: list[dict] = [{"Description": "IVA", "Amount": total_iva}]
    if float(total_petroleo) > 0.0 or has_exempt_fuel:
        total_tax.append({"Description": "PETROLEO", "Amount": total_petroleo})

    combustible_payload: dict[str, Any] = {
        "Version": "1.00",
        "CountryCode": "GT",
        "Header": {"DocType": "FACT", "IssuedDateTime": issue_dt, "Currency": "GTQ"},
        "Seller": seller,
        "Buyer": buyer,
    }
    combustible_payload.update({
        "ThirdParties": None,
        "Items": line_items,
        "Totals": {
            "TotalTaxes": {"TotalTax": total_tax},
            "GrandTotal": {"InvoiceTotal": grand_total},
        },
        "AdditionalDocumentInfo": _build_fuel_adenda(),
    })
    return combustible_payload
