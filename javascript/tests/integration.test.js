/**
 * Integration tests for the Digifact FEL JavaScript SDK.
 *
 * TOKEN REUSE: a single DigifactClient is created at module level and shared
 * across ALL integration tests. It logs in once; subsequent requests reuse
 * the cached token. Total auth calls = 1 per test run.
 *
 * Requires environment variables:
 *   DIGIFACT_TAXID, DIGIFACT_USERNAME, DIGIFACT_PASSWORD
 *
 * Run with: node --test tests/integration.test.js
 */

import { test, describe, before, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  DigifactClient, DigifactError, DigifactApiError, DigifactAuthError, DigifactDuplicateReferenceError,
} from '../src/index.js';
import { gtNow, padTaxid, fmt, calcIva, calcFuelLine } from '../src/tax.js';
import { DteResult } from '../src/client.js';
import {
  buildFact, buildFesp, buildNdeb, buildNcre, buyerCf, buyerNit,
  buildFactCombustible, resolveFuelFrases, fuelExemption, ADENDA_CODE_STD,
} from '../src/builder.js';

const TAXID    = process.env.DIGIFACT_TAXID    || '';
const USERNAME = process.env.DIGIFACT_USERNAME || '';
const PASSWORD = process.env.DIGIFACT_PASSWORD || '';
const SKIP     = !TAXID || !USERNAME || !PASSWORD;
const SKIP_MSG = 'Set DIGIFACT_TAXID, DIGIFACT_USERNAME, DIGIFACT_PASSWORD to run integration tests';
const ENV      = (process.env.DIGIFACT_ENVIRONMENT || 'test').toLowerCase();

// ── Shared singleton — ONE login for the whole test session ───────────────────
const CLIENT = SKIP ? null : new DigifactClient({
  taxid: TAXID,
  username: USERNAME,
  password: PASSWORD,
  environment: ENV,
});

// ── Upstream outages ─────────────────────────────────────────────────────────
// One SAT-side failure currently has no SDK-side workaround. The helper matches
// it narrowly so that any *other* failure of the same test still fails the run.

const CANCEL_SAT_SKIP =
  "Upstream: SAT's anulación transmission is failing (Codigo 9019, " +
  "'Error al transmitir anulación a SAT'). Certification is unaffected.";

const isSatCancelOutage = (e) =>
  String(e?.raw?.Codigo ?? '') === '9019' || String(e?.message ?? '').includes('9019');


// ── Unit tests (no credentials required) ─────────────────────────────────────

describe('Unit: tax helpers', () => {
  test('padTaxid pads to 12 digits', () => {
    assert.equal(padTaxid('12345678'), '000012345678');
    assert.equal(padTaxid('000012345678'), '000012345678');
    assert.equal(padTaxid('GT.000012345678'), '000012345678');
  });

  test('calcIva on 112 gives 100 taxable and 12 IVA', () => {
    const [taxable, iva] = calcIva('112');
    assert.equal(taxable, '100.000000');
    assert.equal(iva, '12.000000');
  });

  test('calcIva on 100: taxable + iva = 100', () => {
    const [taxable, iva] = calcIva('100');
    const sum = (parseFloat(taxable) + parseFloat(iva)).toFixed(6);
    assert.equal(sum, '100.000000');
  });

  test('fmt formats to 6 decimal places', () => {
    assert.equal(fmt(1), '1.000000');
    assert.equal(fmt('31'), '31.000000');
  });

  test('gtNow returns valid strings', () => {
    const [iso, space, date] = gtNow();
    assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}-06:00$/);
    assert.match(space, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('Unit: DteResult', () => {
  test('fromResponse parses standard fields', () => {
    const result = DteResult.fromResponse({
      authNumber: 'AAA-BBB',
      batch: 'SERIE1',
      serial: 12345,
      issuedTimeStamp: '2026-03-18T21:40:14',
    });
    assert.equal(result.authNumber, 'AAA-BBB');
    assert.equal(result.series, 'SERIE1');
    assert.equal(result.number, '12345');
    assert.equal(result.issueDateTime, '2026-03-18 21:40:14');
  });
});

describe('Unit: builder', () => {
  test('NABN carries only frase 9/17', () => {
    const payload = buildFact('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'X', qty: 1, price: 100 },
    ], { docType: 'NABN' });
    assert.deepEqual(payload.Seller.AdditionlInfo, [
      { Name: 'TipoFrase', Data: '1', Value: '9' },
      { Name: 'Escenario', Data: '1', Value: '17' },
    ]);
  });

  test('buildFact CF has correct structure', () => {
    const payload = buildFact('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'Servicio', qty: 1, price: 100 },
    ]);
    assert.equal(payload.Header.DocType, 'FACT');
    assert.equal(payload.Buyer.TaxID, 'CF');
    assert.equal(payload.Items.length, 1);
    assert.ok(payload.Items[0].Taxes !== null);
    assert.ok('AdditionlInfo' in payload.Seller);
  });

  test('buildFesp has no AdditionlInfo in seller', () => {
    const buyer = buyerNit('10001794', 'BUYER');
    const payload = buildFesp('12345678', 'SELLER', 'ADDR', buyer, [
      { description: 'Alquiler', qty: 1, price: 1000 },
    ]);
    assert.ok(!('AdditionlInfo' in payload.Seller));
    const comp = payload.AdditionalDocumentInfo.AdditionalInfo[0];
    assert.equal(comp.Code, 'FESP');
    assert.ok('AditionalInfo' in comp);
  });

  test('buildNdeb uses AditionalInfo not AditionalData', () => {
    const buyer = buyerNit('12345678', 'DIGIFACT');
    const origin = { auth_number: 'AAAA-BBBB', date: '2026-01-01', series: 'AAAA', number: '123' };
    const payload = buildNdeb('12345678', 'SELLER', 'ADDR', buyer, [
      { description: 'Item', qty: 1, price: 50, type: 'Bien' },
    ], origin, 'Reason');
    const comp = payload.AdditionalDocumentInfo.AdditionalInfo[0];
    assert.equal(comp.Code, 'NDEB');
    assert.ok('AditionalInfo' in comp);
    assert.ok(!('AditionalData' in comp));
  });

  test('buildNcre uses AditionalInfo not AditionalData', () => {
    const buyer = buyerNit('12345678', 'DIGIFACT');
    const origin = { auth_number: 'CCCC-DDDD', date: '2026-01-01', series: 'CCCC', number: '456' };
    const payload = buildNcre('12345678', 'SELLER', 'ADDR', buyer, [
      { description: 'Dev', qty: 1, price: 20 },
    ], origin, 'Defectuoso');
    const comp = payload.AdditionalDocumentInfo.AdditionalInfo[0];
    assert.equal(comp.Code, 'NCRE');
    assert.ok('AditionalInfo' in comp);
  });

  test('buyerNit with full address fields', () => {
    const buyer = buyerNit('12345678', 'EMPRESA EJEMPLO S.A.', '6 AV 6-48 ZONA 9', '01009',
      'GUATEMALA', 'GUATEMALA', 'GT', 'test@example.com');
    assert.equal(buyer.TaxID, '12345678');
    assert.equal(buyer.Name, 'EMPRESA EJEMPLO S.A.');
    assert.equal(buyer.AddressInfo.Address, '6 AV 6-48 ZONA 9');
    assert.equal(buyer.AddressInfo.City, '01009');
    assert.equal(buyer.Contact.EmailList.Email[0], 'test@example.com');
  });
});

describe('Unit: calcFuelLine', () => {
  test('fuel line math correct', () => {
    const r = calcFuelLine(1, 35.00, 4.70);
    assert.equal(r.qty,       '1.000000');
    assert.equal(r.price,     '35.000000');
    assert.equal(r.lineTotal, '35.000000');
    assert.equal(r.taxable,   '27.053571');
    assert.equal(r.iva,       '3.246429');
    assert.equal(r.petrol,    '4.700000');
  });

  test('taxable + iva equals gross', () => {
    const r = calcFuelLine(2, 53, 3);
    const sum = (parseFloat(r.taxable) + parseFloat(r.iva)).toFixed(6);
    assert.equal(sum, '100.000000');
    assert.equal(r.lineTotal, '106.000000');
  });
});

describe('Unit: buildFactCombustible', () => {
  test('has DocType FACT and adenda code 00000013', () => {
    const payload = buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
    ]);
    assert.equal(payload.Header.DocType, 'FACT');
    assert.equal(payload.AdditionalDocumentInfo.AdditionalInfo[0].Code, '00000013');
  });

  test('fuel item has IVA and PETROLEO taxes', () => {
    const payload = buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
    ]);
    const taxes = payload.Items[0].Taxes.Tax;
    assert.equal(taxes.length, 2);
    assert.equal(taxes[0].Description, 'IVA');
    assert.equal(taxes[1].Description, 'PETROLEO');
    assert.equal(taxes[1].Code, '1');
  });

  test('regular item in fuel invoice has only IVA', () => {
    const payload = buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'FILTRO', qty: 1, price: 45.00, type: 'Bien' },
    ]);
    const taxes = payload.Items[0].Taxes.Tax;
    assert.equal(taxes.length, 1);
    assert.equal(taxes[0].Description, 'IVA');
  });

  test('PETROLEO total appears in TotalTaxes when present', () => {
    const payload = buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
      { description: 'FILTRO', qty: 1, price: 45.00, type: 'Bien' },
    ]);
    const totals = payload.Totals.TotalTaxes.TotalTax;
    assert.equal(totals.length, 2);
    assert.equal(totals[1].Description, 'PETROLEO');
  });
});

describe('Unit: petroleo_rates auto-fill', () => {
  test('fills petroleo_amount from rates when petroleo_code set but no amount', () => {
    const client = new DigifactClient({
      taxid: '12345678', username: 'U', password: 'P',
      petroleo_rates: { '1': 4.70, '2': 4.60, '4': 1.30 },
    });
    const resolved = client._applyPetroleoRates([
      { description: 'SUPER',  price: 30.30, petroleo_code: '1' },
      { description: 'DIESEL', price: 30.70, petroleo_code: '4' },
      { description: 'FILTRO', price: 45.00 },  // no code → untouched
    ]);
    assert.equal(resolved[0].petroleo_amount, 4.70);
    assert.equal(resolved[1].petroleo_amount, 1.30);
    assert.equal(resolved[2].petroleo_amount, undefined);
  });

  test('explicit petroleo_amount is never overwritten', () => {
    const client = new DigifactClient({
      taxid: '12345678', username: 'U', password: 'P',
      petroleo_rates: { '1': 4.70 },
    });
    const resolved = client._applyPetroleoRates([
      { description: 'SUPER', price: 30.30, petroleo_code: '1', petroleo_amount: 9.99 },
    ]);
    assert.equal(resolved[0].petroleo_amount, 9.99);
  });

  test('no petroleo_rates + petroleo_code → throws DigifactValidationError', () => {
    const client = new DigifactClient({
      taxid: '12345678', username: 'U', password: 'P',
    });
    assert.throws(
      () => client._applyPetroleoRates([{ description: 'SUPER', price: 30.30, petroleo_code: '1' }]),
      /petroleo_amount.*petroleo_rates|petroleo_rates.*petroleo_amount/i
    );
  });

  test('code not in rates → throws DigifactValidationError', () => {
    const client = new DigifactClient({
      taxid: '12345678', username: 'U', password: 'P',
      petroleo_rates: { '1': 4.70 },  // DIESEL not configured
    });
    assert.throws(
      () => client._applyPetroleoRates([{ description: 'DIESEL', price: 30.70, petroleo_code: '4' }]),
      /petroleo_amount.*petroleo_rates|petroleo_rates.*petroleo_amount/i
    );
  });

  test('exempt code needs no rate', () => {
    const client = new DigifactClient({ taxid: '12345678', username: 'U', password: 'P' });
    const resolved = client._applyPetroleoRates([{ description: 'DIESEL', price: 27.00, petroleo_code: '20' }]);
    assert.equal(resolved[0].petroleo_amount, undefined);
  });
});

// ── Unit tests: Decreto 22-2026 fuel exemption ────────────────────────────────

describe('Unit: fuel exemption', () => {
  const exemptItems = () => [
    { description: 'SUPER',   qty: 2.5, price: 30.00, petroleo_code: '18' },
    { description: 'REGULAR', qty: 1,   price: 28.00, petroleo_code: '21' },
    { description: 'DIESEL',  qty: 1,   price: 27.00, petroleo_code: '20' },
  ];
  const filtro = { description: 'FILTRO', qty: 1, price: 56.00 };
  const build = (items, opts) => buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), items, opts);
  const frasesOf = (payload) => {
    const ai = payload.Seller.AdditionlInfo;
    const pairs = [];
    for (let i = 0; i < ai.length; i += 2) pairs.push([ai[i].Value, ai[i + 1].Value]);
    return pairs;
  };

  test('exempt item carries both taxes at zero', () => {
    const [iva, petroleo] = build(exemptItems()).Items[0].Taxes.Tax;
    assert.deepEqual(iva, { Code: '2', Description: 'IVA', TaxableAmount: '75.000000', Amount: '0.000000' });
    assert.deepEqual(petroleo, { Code: '18', Description: 'PETROLEO', TaxableAmount: '2.500000', Amount: '0.000000' });
  });

  test('exempt totals include PETROLEO at zero', () => {
    const totals = build(exemptItems()).Totals;
    assert.deepEqual(totals.TotalTaxes.TotalTax, [
      { Description: 'IVA', Amount: '0.000000' },
      { Description: 'PETROLEO', Amount: '0.000000' },
    ]);
    assert.equal(totals.GrandTotal.InvoiceTotal, '130.000000');
  });

  test('exemption frases follow the base frase', () => {
    assert.deepEqual(frasesOf(build(exemptItems())), [['1', '1'], ['9', '23'], ['4', '38']]);
  });

  test('exemption frases are added to explicit frases once', () => {
    const payload = build(exemptItems(), { frases: [
      { tipo_frase: '1', escenario: '2' },
      { tipo_frase: '4', escenario: '38' },
    ] });
    assert.deepEqual(frasesOf(payload), [['1', '2'], ['4', '38'], ['9', '23']]);
  });

  test('taxed fuel gets no exemption frases', () => {
    const payload = build([{ description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1' }]);
    assert.deepEqual(frasesOf(payload), [['1', '1']]);
  });

  test('exempt fuel mixed with a taxed item', () => {
    const payload = build([...exemptItems(), filtro]);
    assert.deepEqual(payload.Items[3].Taxes.Tax, [
      { Code: '1', Description: 'IVA', TaxableAmount: '50.000000', Amount: '6.000000' },
    ]);
    assert.deepEqual(payload.Totals.TotalTaxes.TotalTax, [
      { Description: 'IVA', Amount: '6.000000' },
      { Description: 'PETROLEO', Amount: '0.000000' },
    ]);
    assert.equal(payload.Totals.GrandTotal.InvoiceTotal, '186.000000');
  });

  test('exempt code ignores petroleo_amount', () => {
    const payload = build([{ description: 'SUPER', qty: 1, price: 30.00, petroleo_code: '18', petroleo_amount: 4.70 }]);
    assert.equal(payload.Items[0].Taxes.Tax[1].Amount, '0.000000');
    assert.equal(payload.Items[0].Totals.TotalItem, '30.000000');
  });

  test('fuelExemption amounts and leyendas', () => {
    assert.deepEqual(fuelExemption([...exemptItems(), filtro]), {
      iva: '15.60',
      idp: '17.19',
      leyendas: [
        'Monto de exención temporal de IDP aplicada: Q 17.19, según Decreto Número 22-2026',
        'Monto de exención temporal de IVA aplicada: Q 15.60, según Decreto Número 22-2026',
      ],
    });
  });

  test('fuelExemption without exempt items', () => {
    const taxed = [{ description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1' }];
    assert.deepEqual(fuelExemption(taxed), { iva: '0.00', idp: '0.00', leyendas: [] });
  });
});


// ── Unit tests: fuel frases ───────────────────────────────────────────────────

describe('Unit: fuel frases', () => {
  const buyer = buyerCf();
  const items = [{ description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' }];

  function getFrases(payload) {
    const ai = payload.Seller.AdditionlInfo ?? [];
    const frases = [];
    for (let i = 0; i + 1 < ai.length; i += 2) frases.push([ai[i].Value, ai[i + 1].Value]);
    return frases;
  }

  test('non-fuel invoice has only base frase, no 9/18 or 9/19', () => {
    const payload = buildFact('12345678', 'TEST', 'CALLE', buyerNit('12345678', 'X'), [{ description: 'X', qty: 1, price: 100 }]);
    const frases = getFrases(payload);
    assert.equal(frases.length, 1);
    assert.ok(!frases.some(([tf, es]) => tf === '9' && es === '18'));
    assert.ok(!frases.some(([tf, es]) => tf === '9' && es === '19'));
  });

  test('resolveFuelFrases: explicit frases replace the base pair', () => {
    const result = resolveFuelFrases([{ tipo_frase: '2', escenario: '1' }], null, null);
    const pairs = result.map(f => [f.tipo_frase, f.escenario]);
    assert.deepStrictEqual(pairs, [['2', '1']]);
  });

  test('resolveFuelFrases: deduplication', () => {
    const dupes = [{ tipo_frase: '9', escenario: '18' }, { tipo_frase: '9', escenario: '18' }, { tipo_frase: '9', escenario: '19' }];
    const result = resolveFuelFrases(dupes, null, null);
    assert.equal(result.length, 2);
  });

  test('resolveFuelFrases: empty explicit frases list throws', () => {
    assert.throws(() => resolveFuelFrases([], null, null), /at least one/);
  });

  test('buildFactCombustible seller has base frase in AdditionlInfo', () => {
    const payload = buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
    ]);
    const ai = payload.Seller.AdditionlInfo ?? [];
    assert.ok(ai.length >= 2, 'Seller.AdditionlInfo must have TipoFrase/Escenario pair');
    assert.equal(ai[0].Name, 'TipoFrase');
    assert.equal(ai[0].Value, '1');
    assert.equal(ai[0].Data, '1');
    assert.equal(ai[1].Name, 'Escenario');
    assert.equal(ai[1].Data, '1');
  });

  test('buildFactCombustible: explicit frases carry 9/18 and 9/19 through to AdditionlInfo', () => {
    // The SAT fuel subsidy ended: the SDK never injects 9/18 or 9/19 on its own.
    // Emitters still dispatching subsidised inventory pass them explicitly.
    const payload = buildFactCombustible('12345678', 'SELLER', 'ADDR', buyerCf(), [
      { description: 'SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
    ], {
      frases: [
        { tipo_frase: '1', escenario: '1' },
        { tipo_frase: '9', escenario: '18' },
        { tipo_frase: '9', escenario: '19' },
      ],
    });
    const ai = payload.Seller.AdditionlInfo ?? [];
    // Parse pairs from flat array
    const pairs = [];
    for (let i = 0; i + 1 < ai.length; i += 2) pairs.push([ai[i].Value, ai[i + 1].Value]);
    assert.deepStrictEqual(pairs, [['1', '1'], ['9', '18'], ['9', '19']]);
    // Data must be the 1-based frase group index so the API creates separate <dte:Frase> elements
    for (let idx = 0; idx < ai.length; idx++) {
      assert.equal(ai[idx].Data, String(Math.floor(idx / 2) + 1), `ai[${idx}].Data must equal frase group index`);
    }
  });

  test('buildFactCombustible: mutual exclusivity throws', () => {
    assert.throws(
      () => buildFactCombustible('12345678', 'TEST', 'CALLE', buyer, items, {
        frases: [{ tipo_frase: '1', escenario: '1' }],
        tipoFrase: '1',
      }),
      /mutually exclusive/
    );
  });
});

// ── Unit tests: internal reference, token renewal, error classification ──────

const REFERENCE = '0F8FAD5B-D9CB-469F-A165-70867728950E';
const ITEMS = [{ description: 'Servicio', qty: 1, price: 100 }];
const ORIGIN = { auth_number: 'AAAABBBB-1111-2222-3333-444455556666', date: '2026-10-01', series: 'AAAABBBB', number: '1' };
const CERTIFIED = {
  code: 1,
  authNumber: 'CCCCDDDD-1111-2222-3333-444455556666',
  batch: 'CCCCDDDD',
  serial: 123,
  issuedTimeStamp: '2026-11-03T10:00:00',
  enrolledTimeStamp: '2026-11-03T10:00:02',
  additionalInfo: { acuseReciboSAT: 'ACEPTADO' },
};
const CERTIFY_PATH = '/v2/transform/nuc_json';
const LOGIN_PATH = '/login/get_token';

const realFetch = globalThis.fetch;

function fakeDigifact() {
  const routes = [];
  const calls = [];
  const digifact = {
    on(method, path, ...responses) {
      routes.push({ method, path, queue: responses });
      return digifact;
    },
    callsTo(method, path) {
      return calls.filter(call => call.method === method && call.path.endsWith(path));
    },
    async fetch(url, init = {}) {
      const { pathname, searchParams } = new URL(url);
      const method = init.method ?? 'GET';
      calls.push({
        method,
        path: pathname,
        params: Object.fromEntries(searchParams),
        headers: init.headers ?? {},
        body: init.body === undefined ? undefined : JSON.parse(init.body),
      });
      const route = routes.find(r => r.method === method && pathname.endsWith(r.path));
      if (!route) throw new Error(`Unexpected ${method} ${url}`);
      const [status, body] = route.queue.length > 1 ? route.queue.shift() : route.queue[0];
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    },
  };
  globalThis.fetch = digifact.fetch;
  return digifact;
}

function aClient({ password = 'secreto', token = 'token-vigente' } = {}) {
  return new DigifactClient({
    taxid: '12345678',
    username: 'FELUSER',
    password,
    token,
    seller_name: 'EMPRESA DEMO, SOCIEDAD ANONIMA',
    seller_address: 'CIUDAD',
  });
}

function adendaOf(payload) {
  return payload.AdditionalDocumentInfo.AdditionalInfo.filter(entry => entry.Type === 'ADENDA');
}

function referenceFlags(adenda) {
  return adenda.AditionalInfo.filter(info => info.Name === 'VALIDAR_REFERENCIA_INTERNA').map(info => info.Value);
}

describe('Unit: internal reference', () => {
  let digifact;
  const sentPayload = () => digifact.callsTo('POST', CERTIFY_PATH).at(-1).body;

  afterEach(() => { globalThis.fetch = realFetch; });

  test('invoice carries the reference with validation', async () => {
    digifact = fakeDigifact().on('POST', CERTIFY_PATH, [200, CERTIFIED]);

    await aClient().invoice('CF', ITEMS, { internal_reference: REFERENCE, validate_internal_reference: true });

    const [adenda] = adendaOf(sentPayload());
    assert.equal(adenda.Code, REFERENCE);
    assert.deepEqual(referenceFlags(adenda), ['VALIDAR']);
    assert.equal(adenda.AditionalInfo[0].Name, 'VALIDAR_REFERENCIA_INTERNA');
    assert.ok('AditionalData' in adenda);
  });

  test('reference without validation is only stored', async () => {
    digifact = fakeDigifact().on('POST', CERTIFY_PATH, [200, CERTIFIED]);

    await aClient().invoice('CF', ITEMS, { internal_reference: REFERENCE });

    const [adenda] = adendaOf(sentPayload());
    assert.equal(adenda.Code, REFERENCE);
    assert.deepEqual(referenceFlags(adenda), ['NO_VALIDAR']);
  });

  test('without reference the payload is unchanged', async () => {
    digifact = fakeDigifact().on('POST', CERTIFY_PATH, [200, CERTIFIED]);

    await aClient().invoice('CF', ITEMS);

    const [adenda] = adendaOf(sentPayload());
    assert.equal(adenda.Code, ADENDA_CODE_STD);
    assert.deepEqual(referenceFlags(adenda), ['NO_VALIDAR']);
  });

  test('credit note gets an ADENDA next to its complement', async () => {
    digifact = fakeDigifact().on('POST', CERTIFY_PATH, [200, CERTIFIED]);

    await aClient().creditNote('CF', ITEMS, ORIGIN, 'Devolución', {
      internal_reference: REFERENCE, validate_internal_reference: true,
    });

    const entries = sentPayload().AdditionalDocumentInfo.AdditionalInfo;
    assert.deepEqual(entries.map(entry => entry.Type), ['COMPLEMENTO', 'ADENDA']);
    assert.equal(entries[1].Code, REFERENCE);
    assert.deepEqual(referenceFlags(entries[1]), ['VALIDAR']);
  });

  test('validation needs a reference', async () => {
    digifact = fakeDigifact().on('POST', CERTIFY_PATH, [200, CERTIFIED]);

    await assert.rejects(aClient().invoice('CF', ITEMS, { validate_internal_reference: true }), TypeError);
    assert.equal(digifact.callsTo('POST', CERTIFY_PATH).length, 0);
  });

  test('result exposes enrollment and additional info', async () => {
    digifact = fakeDigifact().on('POST', CERTIFY_PATH, [200, CERTIFIED]);

    const result = await aClient().invoice('CF', ITEMS);

    assert.equal(result.enrolledTimestamp, '2026-11-03T10:00:02');
    assert.deepEqual(result.additionalInfo, { acuseReciboSAT: 'ACEPTADO' });
  });
});

describe('Unit: duplicate reference', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  const certifyAnswering = (body) => {
    fakeDigifact().on('POST', CERTIFY_PATH, [200, body]);
    return aClient().invoice('CF', ITEMS, { internal_reference: REFERENCE, validate_internal_reference: true });
  };

  test('code 9022 is a duplicate reference', async () => {
    for (const code of [9022, '9022']) {
      await assert.rejects(
        certifyAnswering({ code, description: 'Referencia interna duplicada' }),
        (error) => error instanceof DigifactDuplicateReferenceError && error instanceof DigifactApiError && !error.retryable,
      );
    }
  });

  test('rejection message about an already sent reference is a duplicate', async () => {
    await assert.rejects(
      certifyAnswering({ code: 0, description: 'La referencia interna ya ha sido enviada a certificar' }),
      DigifactDuplicateReferenceError,
    );
  });

  test('global error code BUS-003 is a duplicate', async () => {
    await assert.rejects(
      certifyAnswering({ code: 0, codeError: 'BUS-003', description: 'Rechazado' }),
      DigifactDuplicateReferenceError,
    );
  });

  test('the response Digifact actually sends is a duplicate', async () => {
    await assert.rejects(
      certifyAnswering({
        code: 3000,
        message: 'La referencia INTERNA, ya ha sido enviada a certificar',
        description: '[9022] - El documento bajo la referencia 0F8FAD5B-D9CB-469F-A165-70867728950E ya ha sido registrado bajo el UUID CCCCDDDD-1111-2222-3333-444455556666',
      }),
      DigifactDuplicateReferenceError,
    );
  });

  test('non-numeric code is an API error', async () => {
    await assert.rejects(certifyAnswering({ code: 'Otro', description: '?' }), DigifactApiError);
  });
});

describe('Unit: token renewal', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  test('expired token logs in again and retries once', async () => {
    const digifact = fakeDigifact()
      .on('POST', CERTIFY_PATH, [401, {}], [200, CERTIFIED])
      .on('POST', LOGIN_PATH, [200, { Token: 'token-nuevo' }]);
    const client = aClient({ token: 'token-vencido' });

    const result = await client.invoice('CF', ITEMS);

    const certifyCalls = digifact.callsTo('POST', CERTIFY_PATH);
    assert.equal(result.authNumber, CERTIFIED.authNumber);
    assert.deepEqual(certifyCalls.map(call => call.headers.Authorization), ['token-vencido', 'token-nuevo']);
    assert.equal(client.token, 'token-nuevo');
  });

  test('token-only client reports the expired token', async () => {
    const digifact = fakeDigifact().on('GET', '/Shared', [401, {}]);
    const client = aClient({ password: '', token: 'token-vencido' });

    await assert.rejects(
      client.getDteInfo('CCCCDDDD-1111-2222-3333-444455556666'),
      (error) => error instanceof DigifactAuthError && error.code === 401,
    );
    assert.deepEqual(digifact.callsTo('POST', LOGIN_PATH), []);
  });

  test('still unauthorized after login is an auth error', async () => {
    const digifact = fakeDigifact()
      .on('POST', CERTIFY_PATH, [401, {}])
      .on('POST', LOGIN_PATH, [200, { Token: 'token-nuevo' }]);

    await assert.rejects(aClient().invoice('CF', ITEMS), DigifactAuthError);
    assert.equal(digifact.callsTo('POST', CERTIFY_PATH).length, 2);
  });

  test('token is empty before the first login', () => {
    assert.equal(aClient({ token: '' }).token, '');
  });
});

const TRANSPORT = {
  carrier_id: '77454820',
  carrier_id_type: 'NIT',
  carrier_name: 'TRANSPORTES DEMO',
  plate: 'C123BCD',
  origin_address: 'BODEGA ZONA 12, GUATEMALA',
  consignee_id: '77454820',
  consignee_name: 'CONSIGNATARIO DEMO',
  destination_address: 'ZONA 10, GUATEMALA',
  reason: 'Traslado entre bodegas',
};

describe('Unit: delivery note', () => {
  const BUYER = { taxid: '77454820', name: 'CLIENTE DEMO' };
  const ITEMS = [{ description: 'Caja', qty: 1, price: 100 }];

  test('NEV carries the transport complement without taxes or frases', async () => {
    let sent;
    const client = aClient();
    client._certify = async (payload) => { sent = payload; return { code: 1, authNumber: 'X' }; };

    await client.deliveryNote(BUYER, ITEMS, TRANSPORT);

    const [complement] = sent.AdditionalDocumentInfo.AdditionalInfo;
    assert.equal(sent.Header.DocType, 'NEV');
    assert.equal(complement.Code, 'TRASMER');
    assert.deepEqual(complement.AditionalInfo.map(info => [info.Name, info.Value]), [
      ['IDTransportista', '77454820'],
      ['TipoDocumentoIdentificacion', 'NIT'],
      ['NombreTransportista', 'TRANSPORTES DEMO'],
      ['Placa', 'C123BCD'],
      ['DireccionProcedencia', 'BODEGA ZONA 12, GUATEMALA'],
      ['NITCUIConsignatario', '77454820'],
      ['NombreConsignatario', 'CONSIGNATARIO DEMO'],
      ['DireccionDestino', 'ZONA 10, GUATEMALA'],
      ['Motivo', 'Traslado entre bodegas'],
    ]);
    assert.equal(sent.Items[0].Type, 'Bien');
    assert.equal(sent.Items[0].Taxes, null);
    assert.ok(!JSON.stringify(sent.Seller).includes('TipoFrase'));
  });

  test('incomplete transport is rejected before sending', async () => {
    await assert.rejects(
      aClient().deliveryNote(BUYER, ITEMS, { ...TRANSPORT, plate: '', reason: '' }),
      /transport is missing: plate, reason/,
    );
  });
});

describe('Unit: endorsement', () => {
  const GUID = '80733B97-53BD-4470-A7B5-48086B6EA317';
  const ENROLLED_AT = '2026-11-18T18:09:38';
  const REFERENCE_DATA = { DocumentGUID: GUID, TaxIdCedente: '12345678', FechaHora: ENROLLED_AT };

  const sentBy = async (call) => {
    let sent;
    const client = aClient();
    client._send = async (method, path, options) => { sent = { method, path, ...options }; return { code: 1 }; };
    await call(client);
    return sent;
  };

  test('endorse sends the DTE and the assignee', async () => {
    const { path, body } = await sentBy(c => c.endorse('AAAA', '14940981', 'CESIONARIO', { contract_number: 'C-1' }));

    assert.equal(path, '/Endoso');
    assert.deepEqual(body, {
      Operacion: 'EMIT',
      EndosoData: {
        NitCedente: '12345678',
        NombreCedente: 'EMPRESA DEMO, SOCIEDAD ANONIMA',
        IdCesionario: '14940981',
        NombreCesionario: 'CESIONARIO',
        NumeroAutorizacionDTE: 'AAAA',
        NumeroContrato: 'C-1',
      },
    });
  });

  test('confirm and cancel reference the endorsement', async () => {
    assert.deepEqual((await sentBy(c => c.confirmEndorsementPayment(GUID, ENROLLED_AT))).body,
      { Operacion: 'VALIDATE', EndosoData: REFERENCE_DATA });
    assert.deepEqual((await sentBy(c => c.cancelEndorsement(GUID, ENROLLED_AT, 'Error'))).body,
      { Operacion: 'CANCEL', EndosoData: { ...REFERENCE_DATA, MotivoAnulacion: 'Error' } });
  });

  test('getEndorsement queries by day', async () => {
    const { method, path, queryParams } = await sentBy(c => c.getEndorsement(GUID, ENROLLED_AT));

    assert.deepEqual([method, path], ['GET', '/Endoso/']);
    assert.deepEqual(queryParams, { documentGuid: GUID, fecha: '2026-11-18' });
  });
});

describe('Unit: global error catalogue', () => {
  const ITEMS = [{ description: 'Servicio', qty: 1, price: 100 }];
  const TOO_OLD = {
    code: 3000,
    description: '[3022] - FEL_INF300',
    codeError: 'FEC-001',
    messageGlobal: 'La fecha de emisión supera el plazo permitido para certificar.',
    descriptionGlobal: '[FEC-001][FEL_INF300] FEL_INF300',
  };

  const errorOf = async (path, reply, call) => {
    fakeDigifact().on('POST', path, reply);
    try {
      await call(aClient());
    } catch (error) {
      assert.ok(error instanceof DigifactApiError);
      return error;
    }
    return assert.fail('expected a DigifactApiError');
  };
  const certifyError = (body) =>
    errorOf('/v2/transform/nuc_json', [200, body], (client) => client.invoice('CF', ITEMS));

  test('certification error exposes the global fields', async () => {
    const error = await certifyError(TOO_OLD);

    assert.equal(error.codeError, 'FEC-001');
    assert.equal(error.messageGlobal, TOO_OLD.messageGlobal);
    assert.equal(error.descriptionGlobal, TOO_OLD.descriptionGlobal);
    assert.ok(error.message.includes(`[FEC-001] ${TOO_OLD.messageGlobal}`));
    assert.equal(error.retryable, false);
  });

  test('transient global code is retryable', async () => {
    assert.equal((await certifyError({ code: 3000, codeError: 'GOV-001' })).retryable, true);
  });

  test('error without global fields', async () => {
    const error = await certifyError({ code: 400, description: 'No coincide con el esquema' });

    assert.equal(error.codeError, null);
    assert.equal(error.messageGlobal, null);
  });

  test('cancellation answers the global fields capitalized', async () => {
    const body = { Codigo: 3085, CodeError: 'INT-003', MessageGlobal: 'Recurso no disponible.' };

    const error = await errorOf('/CancelFelGT', [400, body], (client) => client.cancel('X', 'CF', '2026-12-20 10:00:00'));

    assert.equal(error.codeError, 'INT-003');
    assert.ok(error.message.includes('Recurso no disponible.'));
    assert.equal(error.retryable, false);
  });

  test('rejected total credit note is an error', async () => {
    const body = { code: 9015, description: 'SECCION 3.5', codeError: 'REF-003' };

    const error = await errorOf('/cert/ncredtotal', [200, body], (client) => client.creditNoteTotal('X', '2026-12-20 10:00:00'));

    assert.equal(error.codeError, 'REF-003');
  });
});

describe('Unit: error classification', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  const certifyWithStatus = async (status) => {
    fakeDigifact().on('POST', CERTIFY_PATH, [status, { message: 'error' }]);
    try {
      await aClient().invoice('CF', ITEMS);
    } catch (error) {
      assert.ok(error instanceof DigifactApiError);
      return error;
    }
    assert.fail(`HTTP ${status} did not throw`);
  };

  test('server errors are retryable', async () => {
    const error = await certifyWithStatus(503);

    assert.equal(error.retryable, true);
    assert.equal(error.code, 503);
  });

  test('invalid documents are not retryable', async () => {
    for (const status of [400, 406, 415]) {
      assert.equal((await certifyWithStatus(status)).retryable, false, `HTTP ${status}`);
    }
  });
});

describe('Unit: findByInternalReference', () => {
  afterEach(() => { globalThis.fetch = realFetch; });

  test('queries Shared by internal reference and day', async () => {
    const rows = [{ GUID: 'CCCCDDDD-1111-2222-3333-444455556666', SERIE: 'CCCCDDDD', NUMERO: '123' }];
    const digifact = fakeDigifact().on('GET', '/Shared', [200, { RESPONSE: rows }]);

    const found = await aClient().findByInternalReference(REFERENCE, '2026-11-03');

    const { params } = digifact.callsTo('GET', '/Shared').at(-1);
    assert.deepEqual(found, rows);
    assert.equal(params.DATA1, 'SHARED_GETDTEINFO_BY_INTERNALID');
    assert.equal(params.DATA2, `REFERENCIA_INTERNA|${REFERENCE}|ISSUEDDATE|2026-11-03`);
    assert.equal(params.TAXID, '000012345678');
  });

  test('a Date is read as its day in Guatemala', async () => {
    const digifact = fakeDigifact().on('GET', '/Shared', [200, { RESPONSE: [] }]);

    await aClient().findByInternalReference(REFERENCE, new Date('2026-11-03T23:30:00-06:00'));

    const { params } = digifact.callsTo('GET', '/Shared').at(-1);
    assert.equal(params.DATA2, `REFERENCIA_INTERNA|${REFERENCE}|ISSUEDDATE|2026-11-03`);
  });

  test('no DTE with that reference is an empty list', async () => {
    fakeDigifact().on('GET', '/Shared', [200, { Respuesta: 0, RESPONSE: [] }]);

    assert.deepEqual(await aClient().findByInternalReference(REFERENCE, '2026-11-03'), []);
  });

  test('a reply that is not JSON never looks like an absent DTE', async () => {
    fakeDigifact().on('GET', '/Shared', [200, '<html>Mantenimiento</html>']);

    await assert.rejects(
      aClient().findByInternalReference(REFERENCE, '2026-11-03'),
      (error) => error instanceof DigifactApiError && error.retryable === true,
    );
  });
});

// ── Integration tests (shared CLIENT singleton) ───────────────────────────────

if (SKIP) {
  test('integration tests skipped (missing env vars)', { skip: SKIP_MSG }, () => {});
} else {

  describe('Integration: login', () => {
    test('login returns token', async () => {
      const token = await CLIENT._login();
      assert.ok(token);
      console.log(`  token: ${token.slice(0, 20)}...`);
    });
  });

  describe('Integration: NIT lookup', () => {
    test('lookupNit 77454820 returns name', async () => {
      const info = await CLIENT.lookupNit('77454820');
      assert.ok(info.name);
      console.log(`  NIT name: ${info.name}`);
    });

    test('lookupNit caches result (no extra HTTP call)', async () => {
      const i1 = await CLIENT.lookupNit('77454820');
      const i2 = await CLIENT.lookupNit('77454820');
      assert.deepEqual(i1, i2);
    });
  });

  describe('Integration: FACT CF', () => {
    test('emit FACT to CF', async () => {
      const result = await CLIENT.invoice('CF', [
        { description: 'Consultoría JS SDK', qty: 1, price: 100 },
      ]);
      assert.ok(result.authNumber);
      console.log(`  FACT CF auth: ${result.authNumber}`);
    });
  });

  describe('Integration: FACT NIT', () => {
    test('emit FACT to NIT', async () => {
      const result = await CLIENT.invoice('77454820', [
        { description: 'Laptop', qty: 1, price: 5000, type: 'Bien' },
        { description: 'Soporte', qty: 1, price: 500 },
      ]);
      assert.ok(result.authNumber);
      console.log(`  FACT NIT auth: ${result.authNumber}`);
    });
  });

  describe('Integration: FACT CUI', () => {
    test('emit FACT to CUI buyer', async () => {
      const result = await CLIENT.invoice(
        { taxid: '3730617490101', type: 'CUI', name: 'Julio Cifuentes' },
        [{ description: 'Producto', qty: 2, price: 50, type: 'Bien' }]
      );
      assert.ok(result.authNumber);
      console.log(`  FACT CUI auth: ${result.authNumber}`);
    });
  });

  // FCAM is emitted once in `before`; NDEB and NCRE reuse that result.
  describe('Integration: FCAM + NDEB + NCRE', () => {
    let fcamResult;
    let originDate;

    before(async () => {
      const [, , dateOnly] = gtNow();
      originDate = dateOnly;
      try {
        fcamResult = await CLIENT.invoice('77454820', [
          { description: 'Servicio origen', qty: 1, price: 50 },
        ], { doc_type: 'FCAM', payment_terms: [{ date: dateOnly, amount: 50 }] });
      } catch (e) {
        console.log(`  FCAM setup failed: ${e.message}`);
      }
    });

    test('emit FCAM', async () => {
      if (!fcamResult) return;
      assert.ok(fcamResult.authNumber);
      console.log(`  FCAM auth: ${fcamResult.authNumber}`);
    });

    test('emit NDEB against FCAM', async () => {
      if (!fcamResult?.authNumber) return;
      const origin = {
        auth_number: fcamResult.authNumber,
        date: originDate,
        series: fcamResult.series,
        number: fcamResult.number,
      };
      const result = await CLIENT.debitNote('77454820', [
        { description: 'Cargo NDEB', qty: 1, price: 19, type: 'Bien' },
      ], origin, 'Cargo de prueba');
      assert.ok(result.authNumber);
      console.log(`  NDEB auth: ${result.authNumber}`);
    });

    test('emit NCRE against FCAM', async () => {
      if (!fcamResult?.authNumber) return;
      const origin = {
        auth_number: fcamResult.authNumber,
        date: originDate,
        series: fcamResult.series,
        number: fcamResult.number,
      };
      const result = await CLIENT.creditNote('77454820', [
        { description: 'Devolución NCRE', qty: 1, price: 10 },
      ], origin, 'Producto defectuoso');
      assert.ok(result.authNumber);
      console.log(`  NCRE auth: ${result.authNumber}`);
    });
  });

  describe('Integration: NABN', () => {
    test('emit NABN', async () => {
      const result = await CLIENT.invoice('77454820', [
        { description: 'RETENEDOR BLANCO', qty: 1, price: 100, type: 'Bien' },
      ], { doc_type: 'NABN' });
      assert.ok(result.authNumber);
      console.log(`  NABN auth: ${result.authNumber}`);
    });
  });

  describe('Integration: NEV', () => {
    test('emit NEV', async () => {
      const result = await CLIENT.deliveryNote('77454820', [
        { description: 'Caja de producto', qty: 2, price: 100 },
      ], TRANSPORT);
      assert.ok(result.authNumber);
      console.log(`  NEV auth: ${result.authNumber}`);
    });
  });

  describe('Integration: FESP', () => {
    test('emit FESP', async () => {
      const result = await CLIENT.invoice('10001794', [
        { description: 'Alquiler equipo', qty: 1, price: 2500, type: 'Bien' },
      ], { doc_type: 'FESP' });
      assert.ok(result.authNumber);
      console.log(`  FESP auth: ${result.authNumber}`);
    });
  });

  describe('Integration: RDON', () => {
    test('emit RDON', async () => {
      const result = await CLIENT.invoice('77454820', [
        { description: 'Donación', qty: 1, price: 50, type: 'Bien' },
      ], { doc_type: 'RDON', tipo_personeria: '719' });
      assert.ok(result.authNumber);
      console.log(`  RDON auth: ${result.authNumber}`);
    });
  });

  describe('Integration: RECI', () => {
    test('emit RECI', async () => {
      const result = await CLIENT.invoice('77454820', [
        { description: 'Pago universitario', qty: 1, price: 250, type: 'Bien' },
      ], { doc_type: 'RECI' });
      assert.ok(result.authNumber);
      console.log(`  RECI auth: ${result.authNumber}`);
    });
  });

  // Single FACT CF emitted once; reused for both ncredtotal and cancel.
  describe('Integration: cancel + ncredtotal', () => {
    let factForCancel;

    before(async () => {
      try {
        factForCancel = await CLIENT.invoice('CF', [
          { description: 'Factura para anular', qty: 1, price: 50 },
        ]);
      } catch (e) {
        console.log(`  FACT CF for cancel failed: ${e.message}`);
      }
    });

    test('cancel and ncredtotal a FACT CF', async (t) => {
      if (!factForCancel) return;

      const factToCredit = await CLIENT.invoice('77454820', [
        { description: 'Factura para acreditar', qty: 1, price: 50 },
      ]);
      const ncred = await CLIENT.creditNoteTotal(
        factToCredit.authNumber,
        factToCredit.issueDateTime,
        'Nota de crédito total de prueba'
      );
      assert.ok(ncred.authNumber);

      let cancel;
      try {
        cancel = await CLIENT.cancel(
          factForCancel.authNumber, 'CF',
          factForCancel.issueDateTime,
          'Anulación de prueba automática'
        );
      } catch (e) {
        if (!isSatCancelOutage(e)) throw e;
        return t.skip(CANCEL_SAT_SKIP);
      }
      assert.ok(typeof cancel === 'object');
      console.log(`  cancel Codigo: ${cancel.Codigo ?? cancel.code ?? 'n/a'}`);
    });
  });

  // Single FACT CF emitted once; reused for getDte and getDteInfo.
  describe('Integration: getDte', () => {
    let factForQuery;

    before(async () => {
      try {
        factForQuery = await CLIENT.invoice('CF', [
          { description: 'Consulta DTE', qty: 1, price: 10 },
        ]);
      } catch (e) {
        console.log(`  FACT CF for getDte failed: ${e.message}`);
      }
    });

    test('getDte returns object', async () => {
      if (!factForQuery) return;
      const doc = await CLIENT.getDte(factForQuery.authNumber);
      assert.ok(typeof doc === 'object');
    });

    test('getDteInfo returns object', async () => {
      if (!factForQuery) return;
      const info = await CLIENT.getDteInfo(factForQuery.authNumber);
      assert.ok(typeof info === 'object');
    });
  });

  describe('Integration: FACT Combustible', () => {
    test('emit FACT Combustible with mixed items', async () => {
      const result = await CLIENT.fuelInvoice('CF', [
        { description: 'GASOLINA SUPER',    qty: 1, price: 30.00, petroleo_code: '18', type: 'Bien' },
        { description: 'GASOLINA REGULAR',  qty: 1, price: 28.00, petroleo_code: '21', type: 'Bien' },
        { description: 'FILTRO DE ACEITE',  qty: 1, price: 45.00, type: 'Bien' },
      ]);
      assert.ok(result.authNumber);
      console.log(`  FACT Combustible auth: ${result.authNumber}`);
    });
  });
}
