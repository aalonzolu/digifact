/**
 * DigifactClient — main entry point for the Digifact FEL Guatemala JavaScript SDK.
 * Uses native fetch (Node 18+), no runtime dependencies.
 */

import {
  DigifactError,
  DigifactAuthError,
  DigifactApiError,
  DigifactDuplicateReferenceError,
  DigifactValidationError,
  DigifactNitNotFoundError,
  classifyError,
} from './errors.js';

import { gtNow, padTaxid, fmt } from './tax.js';

import {
  buyerCf,
  buyerNit,
  buyerCui,
  buildFact,
  buildFcam,
  buildNdeb,
  buildNcre,
  buildNev,
  TRANSPORT_FIELDS,
  buildFesp,
  buildRdon,
  buildFpeq,
  buildReci,
  buildCca,
  buildFactCombustible,
  defaultFrase,
  resolveFuelFrases,
  isExemptFuelItem,
  applyInternalReference,
} from './builder.js';

const BASE_URLS = {
  test: 'https://testnucgt.digifact.com/api',
  production: 'https://nucgt.digifact.com/gt.com.apinuc/api',
};

/** Digits in a Guatemalan CUI (DPI); a NIT never reaches this length. */
const CUI_LENGTH = 13;

const HTTP_UNAUTHORIZED = 401;
const DUPLICATE_REFERENCE_CODE = 9022;
const DUPLICATE_REFERENCE_GLOBAL_CODE = 'BUS-003';
const DUPLICATE_REFERENCE_MESSAGE = 'ENVIADA A CERTIFICAR';
const GT_UTC_OFFSET_MS = -6 * 60 * 60_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isDuplicateReference(data, code) {
  if (String(code) === String(DUPLICATE_REFERENCE_CODE)) return true;
  const globalCode = String(data.codeError || '').toUpperCase();
  const message = String(data.description || data.message || '').toUpperCase();
  return globalCode.includes(DUPLICATE_REFERENCE_GLOBAL_CODE)
    || message.includes(String(DUPLICATE_REFERENCE_CODE))
    || message.includes(DUPLICATE_REFERENCE_MESSAGE);
}

function raiseForStatus({ ok, status, text, data }) {
  if (ok) return;
  const preview = text.length > 300 ? text.slice(0, 300) + '…' : text;
  throw new DigifactApiError(`HTTP ${status}: ${preview}`, status, data, { retryable: status >= 500 });
}

/** A `Date` is read as its calendar day in Guatemala (UTC-6). */
function gtIsoDay(day) {
  if (!(day instanceof Date)) return day;
  return new Date(day.getTime() + GT_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Tidy spacing only — SAT's "APELLIDOS, NOMBRES" string is kept verbatim otherwise.
 *
 * The comma is deliberately preserved: it is how SAT delimits surnames from given names,
 * and commas already reach the DTE unharmed via NIT names such as "A3 CLOUD TECHNOLOGIES,
 * SOCIEDAD DE EMPRENDIMIENTO". Reordering is not attempted either — at least one
 * real production record arrives with its two sides swapped at the source, so no
 * rule could straighten every case.
 */
function normalizeCuiName(name) {
  return name.replace(/\s*,\s*/g, ', ').replace(/\s+/g, ' ').trim();
}

// ── DteResult ─────────────────────────────────────────────────────────────────

export class DteResult {
  constructor(authNumber, series, number, issueDateTime, raw = {}, enrolledTimestamp = '', additionalInfo = {}) {
    this.authNumber = authNumber;
    this.series = series;
    this.number = number;
    this.issueDateTime = issueDateTime;
    this.raw = raw;
    this.enrolledTimestamp = enrolledTimestamp;
    this.additionalInfo = additionalInfo;
  }

  static fromResponse(data) {
    const auth = data.authNumber ?? data.Autorizacion ?? '';
    const series = data.batch ?? data.Serie ?? '';
    const number = String(data.serial ?? data.Numero ?? '');
    const tsRaw = data.issuedTimeStamp ?? data.FechaEmision ?? '';
    const issueDateTime = tsRaw.includes('T') ? tsRaw.replace('T', ' ') : tsRaw;
    const additionalInfo = isPlainObject(data.additionalInfo) ? data.additionalInfo : {};
    return new DteResult(auth, series, number, issueDateTime, data, data.enrolledTimeStamp || '', additionalInfo);
  }
}

// ── DigifactClient ────────────────────────────────────────────────────────────

export class DigifactClient {
  /**
   * Create a DigifactClient.
   *
   * Authentication
   * - `taxid` (string, required): Issuer NIT. Digits only or with separators
   *   (e.g. "12345678" or "1234567-8"); non-digits are stripped.
   * - `username` (string, required): Short Digifact username (the part after
   *   the `GT.<NIT>.` prefix, e.g. "FELUSER").
   * - `password` (string): Account password. Required unless `token` is set.
   * - `token` (string): Pre-obtained bearer token. If provided, login is
   *   skipped and `password` is not needed.
   * - `environment` (string): "test" (default) or "production".
   *
   * Seller / RTU information
   * - `seller_name` (string): Overrides issuer display name. When empty, the
   *   SDK resolves it from SAT via `lookupNit(taxid)`.
   * - `seller_address` (string): Overrides issuer address. When empty, the
   *   SDK resolves it from SAT via `lookupNit(taxid)`.
   * - `afiliacion_iva` (string): IVA affiliation recorded in SAT RTU.
   *   One of "GEN" (default), "PEQ" (Pequeño Contribuyente) or "EXE" (Exento).
   * - `tipo_personeria` (string): TipoPersoneria code from RTU (used by RDON).
   *   Default "1".
   * - `branch_code` (string): Código del establecimiento (SAT RTU). Each NIT
   *   may have several establecimientos (1, 2, 3, …); "1" is usually the
   *   principal. Default "1".
   * - `branch_name` (string): Nombre comercial del establecimiento.
   *   Default "ESTABLECIMIENTO PRINCIPAL".
   *
   * Frase / escenario (SAT AdditionlInfo)
   * - `tipo_frase` (string|null): Global override for TipoFrase. When null
   *   (default), the SDK uses `defaultFrase()` based on DocType + afiliacion.
   *   Can be overridden per-call.
   * - `escenario` (string|null): Global override for CodigoEscenario. When
   *   null (default), uses the defaults table. For GEN, common values are
   *   "1" (ISR régimen sobre utilidades, default) or "2" (ISR opcional
   *   simplificado sobre ingresos).
   * - `frases` (Array<{tipo_frase, escenario}>|null): Explicit global frases
   *   list. Mutually exclusive with `tipo_frase`/`escenario`.
   *
   * Misc
   * - `timeout` (number): HTTP request timeout in ms. Default 120000.
   * - `petroleo_rates` (Object<string,number>): Map of PETROLEO code → per-
   *   unit tax amount, e.g. `{ "1": 4.70, "2": 4.60, "4": 1.30 }`
   *   (SUPER/REGULAR/DIESEL). Used by `fuelInvoice()` when items provide
   *   `petroleo_code` but omit `petroleo_amount`.
   *
   * @param {object} config
   * @param {string} config.taxid
   * @param {string} config.username
   * @param {string} [config.password]
   * @param {string} [config.environment]
   * @param {string} [config.token]
   * @param {string} [config.seller_name]
   * @param {string} [config.seller_address]
   * @param {string} [config.afiliacion_iva]
   * @param {string} [config.tipo_personeria]
   * @param {string} [config.tipo_frase]
   * @param {string} [config.escenario]
   * @param {Array<object>} [config.frases]
   * @param {string} [config.branch_code]
   * @param {string} [config.branch_name]
   * @param {number} [config.timeout]
   * @param {Object<string,number>} [config.petroleo_rates]
   */
  constructor({
    taxid,
    username,
    password = '',
    environment = 'test',
    token = '',
    seller_name: sellerName = '',
    seller_address: sellerAddress = '',
    afiliacion_iva: afiliacionIva = 'GEN',
    tipo_personeria: tipoPersoneria = '1',
    tipo_frase: tipoFrase = null,
    escenario = null,
    frases = null,
    branch_code: branchCode = '1',
    branch_name: branchName = 'ESTABLECIMIENTO PRINCIPAL',
    timeout = 120_000,
    petroleo_rates: petroleoRates = {},
  }) {
    this.taxid = taxid.replace(/\D/g, '');
    this.paddedTaxid = padTaxid(taxid);
    this.username = username;
    this.password = password;
    this.afiliacionIva = afiliacionIva;
    this.tipoPersoneria = tipoPersoneria;
    this.tipoFrase = tipoFrase;
    this.escenario = escenario;
    this.frases = frases ?? null;
    this.branchCode = branchCode;
    this.branchName = branchName;
    this.timeout = timeout;
    this.petroleoRates = Object.assign({}, petroleoRates);
    if (!this.taxid) throw new TypeError('taxid must contain at least one digit');
    if (!username) throw new TypeError('username is required');
    if (!token && !password) throw new TypeError('password or token is required');
    if (frases != null && (tipoFrase != null || escenario != null)) {
      throw new TypeError('frases and tipo_frase/escenario are mutually exclusive; use one or the other');
    }

    this._token = token;
    this._sellerName = sellerName;
    this._sellerAddress = sellerAddress;
    this._nitCache = new Map();
    this._cuiCache = new Map();

    const base = BASE_URLS[environment];
    if (!base) throw new Error(`environment must be 'test' or 'production', got '${environment}'`);
    this.baseUrl = base.replace(/\/$/, '');
  }

  toString() {
    return `DigifactClient(taxid=${this.taxid}, username=${this.username}, environment=${this.baseUrl.includes('test') ? 'test' : 'production'})`;
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return this.toString();
  }

  /** Current bearer token ("" before the first login), to cache it across processes. */
  get token() {
    return this._token;
  }

  // ── Authentication ──────────────────────────────────────────────────────────

  async _login() {
    if (this._token) return this._token;
    if (!this.password) throw new DigifactAuthError('password or token is required');

    const fullUsername = `GT.${this.paddedTaxid}.${this.username}`;
    const resp = await this._request('POST', '/login/get_token', {
      headers: { 'Content-Type': 'application/json' },
      body: { Username: fullUsername, Password: this.password },
    });
    raiseForStatus(resp);
    const data = resp.data;

    const tok = data.Token ?? data.token;
    if (!tok) throw new DigifactAuthError('Login succeeded but response contained no token', 0, data);
    this._token = tok;
    return this._token;
  }

  async _authHeaders() {
    const token = await this._login();
    return { Authorization: token, 'Content-Type': 'application/json' };
  }

  // ── HTTP helpers ─────────────────────────────────────────────────────────────

  async _request(method, path, { headers, body, queryParams = {} } = {}) {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(queryParams)) url.searchParams.set(k, v);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);

    let resp;
    try {
      resp = await fetch(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await resp.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { _text: text }; }
    return { status: resp.status, ok: resp.ok, text, data };
  }

  /** Send an authenticated request, logging in again once if the token expired (401). */
  async _send(method, path, { body, queryParams } = {}) {
    let resp = await this._request(method, path, { headers: await this._authHeaders(), body, queryParams });
    if (resp.status === HTTP_UNAUTHORIZED && this.password) {
      this._token = '';
      resp = await this._request(method, path, { headers: await this._authHeaders(), body, queryParams });
    }
    if (resp.status === HTTP_UNAUTHORIZED) {
      throw new DigifactAuthError('Digifact rejected the token (401)', HTTP_UNAUTHORIZED, resp.data);
    }
    raiseForStatus(resp);
    return resp.data;
  }

  // ── Seller info ─────────────────────────────────────────────────────────────

  async _getSellerInfo() {
    if (this._sellerName && this._sellerAddress) {
      return [this._sellerName, this._sellerAddress];
    }
    try {
      const info = await this.lookupNit(this.taxid);
      if (!this._sellerName) this._sellerName = info.name || `EMISOR ${this.taxid}`;
      if (!this._sellerAddress) this._sellerAddress = info.address || 'CIUDAD';
    } catch {
      if (!this._sellerName) this._sellerName = `EMISOR ${this.taxid}`;
      if (!this._sellerAddress) this._sellerAddress = 'CIUDAD';
    }
    return [this._sellerName, this._sellerAddress];
  }

  // ── Buyer resolution ────────────────────────────────────────────────────────

  async _resolveBuyer(buyer) {
    if (typeof buyer === 'string') {
      if (buyer.toUpperCase() === 'CF') return buyerCf();
      const digits = buyer.replace(/\D/g, '');
      if (digits) {
        // A CUI is always 13 digits; a NIT never reaches that length.
        if (digits.length === CUI_LENGTH) {
          const info = await this.lookupCui(digits);
          return buyerCui(digits, info.name || digits);
        }
        const info = await this.lookupNit(digits);
        return buyerNit(digits, info.name || digits, info.address || 'CIUDAD',
          info.city || '01010', info.district || 'GUATEMALA', info.state || 'GUATEMALA');
      }
      throw new DigifactError(`Cannot resolve buyer: ${buyer}`);
    }
    if (buyer !== null && typeof buyer === 'object') {
      const type = (buyer.type || '').toUpperCase();
      if (type === 'CUI') {
        const cui = String(buyer.taxid);
        let name = buyer.name || '';
        if (!name) {
          const digits = cui.replace(/\D/g, '');
          name = (await this.lookupCui(digits)).name || digits;
        }
        return buyerCui(cui, name);
      }
      return buyerNit(
        String(buyer.taxid), buyer.name,
        buyer.address || 'CIUDAD', buyer.city || '01010',
        buyer.district || 'GUATEMALA', buyer.state || 'GUATEMALA',
        buyer.country || 'GT', buyer.email || null
      );
    }
    throw new DigifactError(`buyer must be a string or object, got ${typeof buyer}`);
  }

  // ── Certify ─────────────────────────────────────────────────────────────────

  /**
   * Overlay configured branch_code / branch_name onto Seller.BranchInfo so
   * callers don't have to plumb branch info through every builder.
   */
  _applyBranchInfo(payload) {
    const branch = payload?.Seller?.BranchInfo;
    if (branch && typeof branch === 'object') {
      branch.Code = this.branchCode;
      branch.Name = this.branchName;
    }
    return payload;
  }

  async _certify(payload, {
    internal_reference: internalReference = null,
    validate_internal_reference: validateInternalReference = false,
  } = {}) {
    payload = this._applyBranchInfo(payload);
    if (internalReference) {
      payload = applyInternalReference(payload, internalReference, { validate: validateInternalReference });
    } else if (validateInternalReference) {
      throw new TypeError('validate_internal_reference requires internal_reference');
    }
    const data = await this._send('POST', '/v2/transform/nuc_json', {
      body: payload,
      queryParams: {
        TAXID: this.paddedTaxid,
        FORMAT: 'XML|HTML|PDF',
        USERNAME: this.username,
      },
    });
    return this._checkResponse(data);
  }

  _checkResponse(data) {
    const code = data.code;
    if (code == null) {
      const auth = data.authNumber ?? data.Autorizacion;
      if (auth) return data;
      return data;
    }
    if (isDuplicateReference(data, code)) {
      const msg = data.description || data.message || JSON.stringify(data);
      throw new DigifactDuplicateReferenceError(
        `Internal reference already sent to certify: ${msg}`, DUPLICATE_REFERENCE_CODE, data
      );
    }
    const codeInt = parseInt(code, 10);
    if (Number.isNaN(codeInt)) {
      throw new DigifactApiError(`API returned an unexpected code ${JSON.stringify(code)}: ${JSON.stringify(data)}`, null, data);
    }
    if (codeInt === 1) return data;

    const msg = data.description ?? data.message ?? JSON.stringify(data);
    const hint = classifyError(msg);
    let fullMsg = `DTE rejected (code=${codeInt}): ${msg}`;
    if (hint) fullMsg += `\n\nHint: ${hint}`;

    if (codeInt === 0) throw new DigifactValidationError(fullMsg, codeInt, data);
    throw new DigifactApiError(fullMsg, codeInt, data);
  }

  // ── Public DTE methods ──────────────────────────────────────────────────────

  /**
   * Resolve effective (TipoFrase, CodigoEscenario) for a DTE.
   * Precedence: opts (per-call) → constructor globals → defaults table.
   * @private
   */
  _resolveFrase(docType, opts = {}) {
    const def = defaultFrase(docType, this.afiliacionIva) || [null, null];
    const tf = opts.tipo_frase ?? this.tipoFrase ?? def[0];
    const es = opts.escenario ?? this.escenario ?? def[1];
    return [tf, es];
  }

  /**
   * Emit a DTE invoice.
   *
   * @param {string|object} buyer  "CF", NIT string, CUI object, or buyer object
   * @param {Array<object>} items  [{description, qty, price, type, unit_of_measure}]
   * @param {object} [opts]
   * @param {string} [opts.doc_type]        Default "FACT"
   * @param {Array}  [opts.payment_terms]   Required for FCAM: [{date, amount}]
   * @param {string} [opts.amount_str]      Human-readable total for ADENDA
   * @param {string} [opts.observaciones]
   * @param {string} [opts.tipo_personeria] Required for RDON
   * @param {string} [opts.tipo_frase]      Override TipoFrase for this call
   * @param {string} [opts.escenario]       Override CodigoEscenario for this call
   * @param {string} [opts.internal_reference]  Digifact internal reference (ADENDA `Code`).
   *   Digifact suggests a GUID, but shorter references are accepted. Can be queried with `findByInternalReference()`.
   * @param {boolean} [opts.validate_internal_reference]  When true, Digifact rejects a second DTE
   *   with the same `internal_reference` (`DigifactDuplicateReferenceError`), so a timed-out
   *   request can be retried without issuing twice.
   * @returns {Promise<DteResult>}
   */
  async invoice(buyer, items, opts = {}) {
    const [sellerName, sellerAddress] = await this._getSellerInfo();
    const buyerObj = await this._resolveBuyer(buyer);
    const docType = opts.doc_type || 'FACT';
    const amountStr = opts.amount_str || '';
    const observaciones = opts.observaciones || '-';

    let effFrases, tipoFrase, escenario;
    if (this.frases != null && opts.tipo_frase == null && opts.escenario == null) {
      effFrases = this.frases; tipoFrase = null; escenario = null;
    } else {
      effFrases = null;
      [tipoFrase, escenario] = this._resolveFrase(docType, opts);
    }

    let payload;

    switch (docType) {
      case 'FCAM': {
        const pt = opts.payment_terms;
        if (!pt || !pt.length) throw new DigifactValidationError('payment_terms is required for FCAM');
        payload = buildFcam(this.taxid, sellerName, sellerAddress, buyerObj, items, pt, { afiliacion: this.afiliacionIva, tipoFrase, escenario, frases: effFrases });
        break;
      }
      case 'FESP':
        payload = buildFesp(this.taxid, sellerName, sellerAddress, buyerObj, items, { afiliacion: this.afiliacionIva });
        break;
      case 'RDON': {
        const tp = opts.tipo_personeria || this.tipoPersoneria;
        payload = buildRdon(this.taxid, sellerName, sellerAddress, buyerObj, items, tp, { afiliacion: this.afiliacionIva, amountStr, observaciones, frases: effFrases });
        break;
      }
      case 'FPEQ':
        payload = buildFpeq(this.taxid, sellerName, sellerAddress, buyerObj, items, { amountStr, observaciones, tipoFrase, escenario, frases: effFrases });
        break;
      case 'RECI':
        payload = buildReci(this.taxid, sellerName, sellerAddress, buyerObj, items, { afiliacion: this.afiliacionIva, amountStr, observaciones, frases: effFrases });
        break;
      default:
        // FACT (default), NABN, or any standard type
        payload = buildFact(this.taxid, sellerName, sellerAddress, buyerObj, items, {
          docType, afiliacion: this.afiliacionIva, amountStr, observaciones, tipoFrase, escenario, frases: effFrases,
        });
        break;
    }

    const data = await this._certify(payload, opts);
    return DteResult.fromResponse(data);
  }

  /**
   * Emit a CCA (Cobro por Cuenta Ajena) FACT+CCA complemento.
   * `opts.internal_reference` and `opts.validate_internal_reference` work as in `invoice()`.
   * @returns {Promise<DteResult>}
   */
  async ccaInvoice(buyer, items, cobros, opts = {}) {
    const [sellerName, sellerAddress] = await this._getSellerInfo();
    const buyerObj = await this._resolveBuyer(buyer);
    let effFrases, tipoFrase, escenario;
    if (this.frases != null && opts.tipo_frase == null && opts.escenario == null) {
      effFrases = this.frases; tipoFrase = null; escenario = null;
    } else {
      effFrases = null;
      [tipoFrase, escenario] = this._resolveFrase('FACT', opts);
    }
    const payload = buildCca(this.taxid, sellerName, sellerAddress, buyerObj, items, cobros, { afiliacion: this.afiliacionIva, tipoFrase, escenario, frases: effFrases });
    const data = await this._certify(payload, opts);
    return DteResult.fromResponse(data);
  }

  /**
   * Emit a combustible (fuel) FACT invoice.
   *
   * Fuel items must include `petroleo_amount` (per-unit PETROLEO tax) and optionally
   * `petroleo_code` ("1"=SUPER, "2"=REGULAR, "4"=DIESEL; default "1").
   * Items without `petroleo_amount` are treated as regular IVA-only items.
   *
   * Fuel sold under the Decreto 22-2026 exemption uses the exempt codes instead:
   * "18"=SUPER, "21"=REGULAR with ethanol, "20"=DIESEL, "19"=REGULAR for importers.
   * `price` is the pump price without IVA or IDP, `petroleo_amount` is not needed,
   * and frases 9/23 and 4/38 are added automatically.
   *
   * @param {string|object} buyer  "CF", NIT string, CUI object, or full buyer object.
   * @param {Array<object>} items
   * @param {object} [opts]
   * @param {string} [opts.tipo_frase]
   * @param {string} [opts.escenario]
   * @param {Array<object>} [opts.frases]  Explicit `{tipo_frase, escenario}` list.
   *   Mutually exclusive with `tipo_frase`/`escenario`.
   *
   *   The SAT fuel subsidy has ended, so nothing subsidy-related is ever sent on
   *   its own. If you are still dispatching inventory bought under the subsidy
   *   scheme, pass the frases yourself:
   *
   *       frases: [{ tipo_frase: '1', escenario: '1' },
   *                { tipo_frase: '9', escenario: '18' },
   *                { tipo_frase: '9', escenario: '19' }]
   * @param {string} [opts.internal_reference]  As in `invoice()`.
   * @param {boolean} [opts.validate_internal_reference]  As in `invoice()`.
   * @returns {Promise<DteResult>}
   *
   * @example
   * await client.fuelInvoice('CF', [
   *   { description: 'GASOLINA SUPER', qty: 1, price: 30.30, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
   *   { description: 'FILTRO DE ACEITE', qty: 1, price: 45.00, type: 'Bien' },
   * ]);
   */
  async fuelInvoice(buyer, items, opts = {}) {
    const callFrases = opts.frases ?? null;
    const callTipoFrase = opts.tipo_frase ?? null;
    const callEscenario = opts.escenario ?? null;

    if (callFrases != null && (callTipoFrase != null || callEscenario != null)) {
      throw new DigifactValidationError('frases and tipo_frase/escenario are mutually exclusive; use one or the other');
    }

    // Resolve effective frases: per-call → constructor → legacy tipo_frase/escenario
    let effFrases, effTipoFrase, effEscenario;
    if (callFrases != null) {
      effFrases = callFrases; effTipoFrase = null; effEscenario = null;
    } else if (this.frases != null) {
      effFrases = this.frases; effTipoFrase = null; effEscenario = null;
    } else {
      effFrases = null;
      [effTipoFrase, effEscenario] = this._resolveFrase('FACT', opts);
    }

    const [sellerName, sellerAddress] = await this._getSellerInfo();
    const buyerObj = await this._resolveBuyer(buyer);
    const resolved = this._applyPetroleoRates(items);
    const payload = buildFactCombustible(this.taxid, sellerName, sellerAddress, buyerObj, resolved, {
      afiliacion: this.afiliacionIva,
      tipoFrase: effTipoFrase,
      escenario: effEscenario,
      frases: effFrases,
    });
    const data = await this._certify(payload, opts);
    return DteResult.fromResponse(data);
  }

  /** @private */
  _applyPetroleoRates(items) {
    return items.map(item => {
      const code = item.petroleo_code;
      if (code != null && item.petroleo_amount == null && !isExemptFuelItem(item)) {
        const rate = this.petroleoRates[String(code)];
        if (rate == null) {
          throw new DigifactValidationError(
            `Item '${item.description ?? ''}' has petroleo_code='${code}' ` +
            'but no petroleo_amount and no matching rate in petroleo_rates.'
          );
        }
        return { ...item, petroleo_amount: rate };
      }
      return item;
    });
  }

  /**
   * Emit a NCRE (Nota de Crédito).
   * `opts.internal_reference` and `opts.validate_internal_reference` work as in `invoice()`.
   * @param {object} origin  {auth_number, date, series, number}
   * @returns {Promise<DteResult>}
   */
  async creditNote(buyer, items, origin, reason, opts = {}) {
    const [sellerName, sellerAddress] = await this._getSellerInfo();
    const buyerObj = await this._resolveBuyer(buyer);
    let effFrases, tipoFrase, escenario;
    if (this.frases != null && opts.tipo_frase == null && opts.escenario == null) {
      effFrases = this.frases; tipoFrase = null; escenario = null;
    } else {
      effFrases = null;
      [tipoFrase, escenario] = this._resolveFrase('NCRE', opts);
    }
    const payload = buildNcre(this.taxid, sellerName, sellerAddress, buyerObj, items, origin, reason, { afiliacion: this.afiliacionIva, tipoFrase, escenario, frases: effFrases });
    const data = await this._certify(payload, opts);
    return DteResult.fromResponse(data);
  }

  /**
   * Emit a NDEB (Nota de Débito).
   * `opts.internal_reference` and `opts.validate_internal_reference` work as in `invoice()`.
   * @param {object} origin  {auth_number, date, series, number}
   * @returns {Promise<DteResult>}
   */
  async debitNote(buyer, items, origin, reason, opts = {}) {
    const [sellerName, sellerAddress] = await this._getSellerInfo();
    const buyerObj = await this._resolveBuyer(buyer);
    let effFrases, tipoFrase, escenario;
    if (this.frases != null && opts.tipo_frase == null && opts.escenario == null) {
      effFrases = this.frases; tipoFrase = null; escenario = null;
    } else {
      effFrases = null;
      [tipoFrase, escenario] = this._resolveFrase('NDEB', opts);
    }
    const payload = buildNdeb(this.taxid, sellerName, sellerAddress, buyerObj, items, origin, reason, { afiliacion: this.afiliacionIva, tipoFrase, escenario, frases: effFrases });
    const data = await this._certify(payload, opts);
    return DteResult.fromResponse(data);
  }

  /**
   * Emit a NEV (Nota de Envío) with the goods transport complement (TRASMER).
   * @param {string|object} buyer  NIT, CUI or explicit buyer; Digifact rejects "CF" for NEV.
   * @param {Array<object>} items
   * @param {object} transport  All required.
   * @param {string} transport.carrier_id
   * @param {'NIT'|'CUI'|'Extranjero'} transport.carrier_id_type
   * @param {string} transport.carrier_name
   * @param {string} transport.plate
   * @param {string} transport.origin_address
   * @param {string} transport.consignee_id
   * @param {string} transport.consignee_name
   * @param {string} transport.destination_address
   * @param {string} transport.reason
   * @param {object} [opts]  amount_str, observaciones, internal_reference, validate_internal_reference
   * @returns {Promise<DteResult>}
   */
  async deliveryNote(buyer, items, transport, opts = {}) {
    const missing = Object.keys(TRANSPORT_FIELDS).filter(field => !transport[field]);
    if (missing.length) throw new DigifactValidationError(`transport is missing: ${missing.join(', ')}`);
    const [sellerName, sellerAddress] = await this._getSellerInfo();
    const buyerObj = await this._resolveBuyer(buyer);
    const payload = buildNev(this.taxid, sellerName, sellerAddress, buyerObj, items, transport, {
      afiliacion: this.afiliacionIva,
      amountStr: opts.amount_str,
      observaciones: opts.observaciones,
    });
    return DteResult.fromResponse(await this._certify(payload, opts));
  }

  // ── Endoso Electrónico ──────────────────────────────────────────────────────

  /**
   * Endorse (cede) a certified FCAM to an assignee.
   *
   * Keep `documentGuid` and `enrolledTimeStamp` from the response: the other endorsement
   * methods need them. Digifact only offers it in the test environment so far.
   * @param {string} authNumber
   * @param {string} assigneeId
   * @param {string} assigneeName
   * @param {{contract_number?: string, contract_type?: string}} [opts]
   * @returns {Promise<object>}
   */
  async endorse(authNumber, assigneeId, assigneeName, opts = {}) {
    const [sellerName] = await this._getSellerInfo();
    return this._endorsement('EMIT', {
      NitCedente: this.taxid,
      NombreCedente: sellerName,
      IdCesionario: assigneeId,
      NombreCesionario: assigneeName,
      NumeroAutorizacionDTE: authNumber,
      ...(opts.contract_number && { NumeroContrato: opts.contract_number }),
      ...(opts.contract_type && { TipoContrato: opts.contract_type }),
    });
  }

  /** Confirm the payment of an endorsement; `enrolledAt` is its `enrolledTimeStamp`. */
  async confirmEndorsementPayment(documentGuid, enrolledAt) {
    return this._endorsement('VALIDATE', this._endorsementRef(documentGuid, enrolledAt));
  }

  /** Cancel an endorsement; `enrolledAt` is its `enrolledTimeStamp`. */
  async cancelEndorsement(documentGuid, enrolledAt, reason) {
    return this._endorsement('CANCEL', { ...this._endorsementRef(documentGuid, enrolledAt), MotivoAnulacion: reason });
  }

  /** Get an endorsement and its signed XML; the date part of `enrolledTimeStamp` is enough. */
  async getEndorsement(documentGuid, enrolledAt) {
    const data = await this._send('GET', '/Endoso/', {
      queryParams: { documentGuid, fecha: enrolledAt.slice(0, 10) },
    });
    return this._checkResponse(data);
  }

  _endorsementRef(documentGuid, enrolledAt) {
    return { DocumentGUID: documentGuid, TaxIdCedente: this.taxid, FechaHora: enrolledAt };
  }

  async _endorsement(operation, endosoData) {
    const data = await this._send('POST', '/Endoso', { body: { Operacion: operation, EndosoData: endosoData } });
    return this._checkResponse(data);
  }

  /**
   * Cancel a DTE.
   * @param {string} issueDateTime  "YYYY-MM-DD HH:MM:SS"
   * @returns {Promise<object>}
   */
  async cancel(authNumber, receiverId, issueDateTime, reason = 'Anulación') {
    return this._send('POST', '/CancelFelGT', {
      body: {
        Taxid: this.taxid,
        Autorizacion: authNumber,
        IdReceptor: receiverId,
        FechaEmisionDocumentoAnular: issueDateTime,
        MotivoAnulacion: reason,
        Username: this.username,
      },
    });
  }

  /**
   * Create a total credit note via /cert/ncredtotal.
   * @param {string} issueDateTime  "YYYY-MM-DD HH:MM:SS"
   * @returns {Promise<object>}
   */
  async creditNoteTotal(authNumber, issueDateTime, reason = 'Nota de crédito total', reference = '') {
    const data = await this._send('POST', '/cert/ncredtotal', {
      body: {
        Staxid: this.taxid,
        Authnumber: authNumber,
        FechaEmision: issueDateTime,
        MotivoAjuste: reason,
        ReferenciaInterna: reference,
        Formatos: 'xml|html|pdf',
        Username: this.username,
      },
    });
    return this._checkResponse(data);
  }

  /**
   * Look up a NIT via SHARED_GETINFONITcom.
   * @param {string} nit
   * @returns {Promise<{nit:string, name:string, address:string, city:string, district:string, state:string}>}
   */
  async lookupNit(nit) {
    const digits = nit.replace(/\D/g, '');
    if (this._nitCache.has(digits)) return this._nitCache.get(digits);

    const data = await this._send('GET', '/Shared', {
      queryParams: {
        COUNTRY: 'GT',
        TAXID: this.paddedTaxid,
        DATA1: 'SHARED_GETINFONITcom',
        DATA2: `NIT|${digits}`,
        USERNAME: this.username,
      },
    });

    const normalized = this._parseNitResponse(digits, data);
    if (!normalized.name) throw new DigifactNitNotFoundError(`NIT '${nit}' not found or returned empty name`);
    this._nitCache.set(digits, normalized);
    return normalized;
  }

  _parseNitResponse(nit, data) {
    const empty = { nit, name: '', address: 'CIUDAD', city: '01010', district: 'GUATEMALA', state: 'GUATEMALA' };
    if (!data || typeof data !== 'object') return empty;
    // Unwrap envelope: {"REQUEST_DATA": [...], "RESPONSE": [...]}
    if ('RESPONSE' in data) {
      const list = data.RESPONSE;
      if (Array.isArray(list) && list.length > 0) return this._parseNitResponse(nit, list[0]);
      return empty;
    }
    if (Array.isArray(data) && data.length > 0) return this._parseNitResponse(nit, data[0]);
    // Row dict — MUNICIPIO and DEPARTAMENTO are uppercase in the real API response
    return {
      nit,
      name: (data.NOMBRE ?? data.nombre ?? data.Name ?? data.name ?? '').trim(),
      address: (data.Direccion ?? data.direccion ?? data.Address ?? data.address ?? 'CIUDAD').trim(),
      city: '01010',
      district: (data.MUNICIPIO ?? data.Municipio ?? data.municipio ?? data.district ?? 'GUATEMALA').toString().trim(),
      state: (data.DEPARTAMENTO ?? data.Departamento ?? data.departamento ?? data.state ?? 'GUATEMALA').toString().trim(),
    };
  }

  /**
   * Look up a CUI (DPI) via SHARED_GETINFOCUI.
   * @param {string} cui
   * @returns {Promise<{cui:string, name:string, status:string}>}
   */
  async lookupCui(cui) {
    const digits = cui.replace(/\D/g, '');
    if (this._cuiCache.has(digits)) return this._cuiCache.get(digits);

    const data = await this._send('GET', '/Shared', {
      queryParams: {
        COUNTRY: 'GT',
        TAXID: this.paddedTaxid,
        DATA1: 'SHARED_GETINFOCUI',
        DATA2: `CUI|${digits}`,
        USERNAME: this.username,
      },
    });

    const normalized = this._parseCuiResponse(digits, data);
    if (!normalized.name) throw new DigifactNitNotFoundError(`CUI '${cui}' not found or returned empty name`);
    this._cuiCache.set(digits, normalized);
    return normalized;
  }

  _parseCuiResponse(cui, data) {
    const empty = { cui, name: '', status: '' };
    if (!data || typeof data !== 'object') return empty;
    // Unwrap envelope: {"REQUEST_DATA": [...], "RESPONSE": [...]}
    if ('RESPONSE' in data) {
      const list = data.RESPONSE;
      if (Array.isArray(list) && list.length > 0) return this._parseCuiResponse(cui, list[0]);
      return empty;
    }
    if (Array.isArray(data) && data.length > 0) return this._parseCuiResponse(cui, data[0]);
    // Row dict — NOMBRE arrives as "NOMBRES , APELLIDOS" (RENAP format)
    const rawName = data.NOMBRE ?? data.nombre ?? data.Name ?? data.name ?? '';
    return {
      cui,
      name: normalizeCuiName(String(rawName)),
      status: (data.STATUS ?? data.status ?? '').toString().trim(),
    };
  }

  /**
   * Get DTE info via SHARED_GETDTEINFO.
   * @returns {Promise<object>}
   */
  async getDteInfo(authNumber) {
    return this._send('GET', '/Shared', {
      queryParams: {
        COUNTRY: 'GT',
        TAXID: this.paddedTaxid,
        DATA1: 'SHARED_GETDTEINFO',
        DATA2: `AUTHNUMBER|${authNumber}`,
        USERNAME: this.username,
      },
    });
  }

  /**
   * Find the DTEs certified with an internal reference on a given day.
   *
   * Uses `SHARED_GETDTEINFO_BY_INTERNALID`. Returns the `RESPONSE` rows
   * (`GUID`, `SERIE`, `NUMERO`, `ESTATUS`…), or an empty array when Digifact
   * has no DTE with that reference on that day. A reply that is not JSON throws a
   * retryable `DigifactApiError` instead of looking empty.
   *
   * @param {string} reference
   * @param {Date|string} issuedOn  Issue date, as a `Date` (read in Guatemala time) or "YYYY-MM-DD".
   * @returns {Promise<Array<object>>}
   */
  async findByInternalReference(reference, issuedOn) {
    const data = await this._send('GET', '/Shared', {
      queryParams: {
        COUNTRY: 'GT',
        TAXID: this.paddedTaxid,
        DATA1: 'SHARED_GETDTEINFO_BY_INTERNALID',
        DATA2: `REFERENCIA_INTERNA|${reference}|ISSUEDDATE|${gtIsoDay(issuedOn)}`,
        USERNAME: this.username,
      },
    });
    if (data && Object.hasOwn(data, '_text')) {
      throw new DigifactApiError('GetDteInfoByInternalId returned a response that is not JSON', null, data, { retryable: true });
    }
    const rows = data?.RESPONSE;
    return Array.isArray(rows) ? rows.filter(isPlainObject) : [];
  }

  /**
   * Retrieve a DTE document via GET /GetDocument.
   * @returns {Promise<object>}
   */
  async getDte(authNumber, format = 'JSON') {
    return this._send('GET', '/GetDocument', {
      queryParams: {
        AUTHNUMBER: authNumber,
        TAXID: this.paddedTaxid,
        FORMAT: format,
        USERNAME: this.username,
      },
    });
  }
}
