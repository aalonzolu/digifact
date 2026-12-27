/**
 * Exceptions for the Digifact FEL JavaScript SDK.
 */

// INT-003 is left out although Digifact's catalogue calls it retryable: it also answers "document not found".
const RETRYABLE_CODE_ERRORS = new Set(['INT-001', 'INT-002', 'INT-004', 'GOV-001', 'GOV-002']);

/** Certification answers `codeError`; cancellation answers `CodeError`. */
function globalField(raw, name) {
  return raw?.[name] || raw?.[name[0].toUpperCase() + name.slice(1)] || null;
}

function withGlobalMessage(message, raw) {
  const codeError = globalField(raw, 'codeError');
  return codeError ? `${message}\n\n[${codeError}] ${globalField(raw, 'messageGlobal') ?? ''}`.trimEnd() : message;
}

/**
 * `codeError` (e.g. `"FEC-001"`), `messageGlobal` and `descriptionGlobal` come from Digifact's
 * global error catalogue; they are `null` when the API omits them.
 */
export class DigifactError extends Error {
  constructor(message, code = null, raw = {}, { retryable = false } = {}) {
    super(withGlobalMessage(message, raw));
    this.name = 'DigifactError';
    this.code = code;
    this.raw = raw;
    this.codeError = globalField(raw, 'codeError');
    this.messageGlobal = globalField(raw, 'messageGlobal');
    this.descriptionGlobal = globalField(raw, 'descriptionGlobal');
    this.retryable = retryable || RETRYABLE_CODE_ERRORS.has(this.codeError);
  }
}

export class DigifactAuthError extends DigifactError {
  constructor(message, code = null, raw = {}, options = {}) {
    super(message, code, raw, options);
    this.name = 'DigifactAuthError';
  }
}

export class DigifactApiError extends DigifactError {
  constructor(message, code = null, raw = {}, options = {}) {
    super(message, code, raw, options);
    this.name = 'DigifactApiError';
  }
}

/** Internal reference already sent to certify (9022 / BUS-003): look it up with `findByInternalReference()`. */
export class DigifactDuplicateReferenceError extends DigifactApiError {
  constructor(message, code = null, raw = {}, options = {}) {
    super(message, code, raw, options);
    this.name = 'DigifactDuplicateReferenceError';
  }
}

export class DigifactValidationError extends DigifactError {
  constructor(message, code = null, raw = {}, options = {}) {
    super(message, code, raw, options);
    this.name = 'DigifactValidationError';
  }
}

export class DigifactNitNotFoundError extends DigifactError {
  constructor(message) {
    super(message);
    this.name = 'DigifactNitNotFoundError';
  }
}

// ── SAT hint classifier ───────────────────────────────────────────────────────

const HINTS = [
  {
    keywords: ['AfiliacionIVA', 'MINIRTU', 'RTU'],
    hint: 'El NIT del emisor no tiene la afiliación de IVA indicada en su RTU (AfiliacionIVA). ' +
          'Verifica que AfiliacionIVA sea GEN, PEQ o EXE según el RTU del emisor.',
  },
  {
    keywords: ['TipoPersoneria'],
    hint: 'El valor de TipoPersoneria debe coincidir exactamente con el código registrado en el ' +
          'RTU del emisor. Consulta el RTU en portal.sat.gob.gt.',
  },
  {
    keywords: ['SECCION 3.5', '9015', 'ID Receptor'],
    hint: 'NCRE/NDEB: el receptor del documento origen debe coincidir con el receptor del ' +
          'documento de nota. Asegúrate de referenciar una factura cuyo comprador sea el mismo que el de la nota.',
  },
  {
    keywords: ['NAMESPACE_UNKNOWN', '5035'],
    hint: 'El complemento CCA requiere que el emisor tenga habilitado el namespace CCA en Digifact. ' +
          'Contacta a soporte@digifact.com.gt.',
  },
  {
    keywords: ['FRASES'],
    hint: 'Este tipo de DTE no permite las frases indicadas. Para FESP no incluyas TipoFrase/Escenario en la sección Seller.',
  },
  {
    keywords: ['FechaEmision', 'formato de fecha'],
    hint: "Verifica el formato de fecha: debe ser 'YYYY-MM-DD HH:MM:SS' para cancelaciones y ncredtotal, " +
          "o 'YYYY-MM-DDTHH:MM:SS-06:00' para IssuedDateTime.",
  },
];

/**
 * Return a developer hint for a known SAT/Digifact error pattern, or null.
 * @param {string} message
 * @returns {string|null}
 */
export function classifyError(message) {
  const upper = message.toUpperCase();
  for (const { keywords, hint } of HINTS) {
    if (keywords.some(kw => upper.includes(kw.toUpperCase()))) {
      return hint;
    }
  }
  return null;
}
