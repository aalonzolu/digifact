# Digifact FEL Guatemala — SDK para JavaScript

SDK en JavaScript (Node 18+) para la API de facturación electrónica en línea (FEL) de Guatemala de [Digifact](https://www.digifact.com.gt/).

Sin dependencias en tiempo de ejecución — usa `fetch` nativo (Node 18+).

## Configuración del cliente (`new DigifactClient({...})`)

Ordenados de más usados a menos usados.

| Propiedad | Tipo | Por defecto | Descripción |
|-----------|------|-------------|-------------|
| `taxid` | `string` | **requerido** | NIT del emisor. Acepta dígitos o con separadores (`"12345678"`, `"1234567-8"`). |
| `username` | `string` | **requerido** | Usuario corto de Digifact (p. ej. `"FELUSER"`). |
| `password` | `string` | `""` | Contraseña de la cuenta. **Requerido** si no se provee `token`. |
| `token` | `string` | `""` | Bearer token preobtenido. Si se provee, se omite el login. |
| `environment` | `string` | `"test"` | `"test"` o `"production"`. |
| `seller_name` | `string` | `""` | Nombre del emisor. Para NIT individual es el nombre de la persona; para S.A. / S.E. es la razón social de la entidad. Si está vacío, se consulta en SAT vía `lookupNit()`. |
| `seller_address` | `string` | `""` | Dirección del emisor. Si está vacía, se consulta en SAT. |
| `branch_code` | `string` | `"1"` | **Código del establecimiento** del RTU. Se escribe en `Seller.BranchInfo.Code`. |
| `branch_name` | `string` | `"ESTABLECIMIENTO PRINCIPAL"` | **Nombre comercial** de la sucursal — el mismo que aparece en la patente de comercio. Se escribe en `Seller.BranchInfo.Name`. |
| `afiliacion_iva` | `string` | `"GEN"` | Afiliación IVA del RTU: `"GEN"`, `"PEQ"` o `"EXE"`. |
| `tipo_frase` | `string \| null` | `null` | Sobreescritura global de `TipoFrase` (legacy). **Mutuamente exclusivo con `frases`**. Ver [frases](#configuración-de-frases-tipofrase--codigoescenario). |
| `escenario` | `string \| null` | `null` | Sobreescritura global de `CodigoEscenario` (legacy). **Mutuamente exclusivo con `frases`**. |
| `frases` | `Array<{tipo_frase, escenario}> \| null` | `null` | Lista de frases. Reemplaza a `tipo_frase`/`escenario`. **Mutuamente exclusivo** con ellos. Ver [frases](#configuración-de-frases-tipofrase--codigoescenario). |
| `petroleo_rates` | `Object<string,number>` | `{}` | Mapa código PETROLEO → tarifa por unidad. Usado sólo por `fuelInvoice()` (gasolineras). |
| `timeout` | `number` | `120000` | Timeout HTTP en **ms**. |
| `tipo_personeria` | `string` | `"1"` | Código de `TipoPersoneria` del RTU. **Sólo aplica a RDON** (Recibo por Donación); ignóralo en los demás documentos. |

## Inicio rápido

```javascript
import { DigifactClient } from './src/index.js';

const client = new DigifactClient({
  taxid: '12345678',
  username: 'FELUSER',
  password: 'secret',
  environment: 'test',  // o 'production'
});

// FACT CF
const result = await client.invoice('CF', [
  { description: 'Consultoría', qty: 1, price: 100.00 }
]);
console.log(result.authNumber);

// FACT a NIT (el nombre del receptor se consulta automáticamente en SAT)
const result2 = await client.invoice('12345678', [
  { description: 'Laptop', qty: 1, price: 5000.00, type: 'Bien' },
  { description: 'Soporte', qty: 1, price: 500.00 },
]);

// FACT a receptor con CUI (DPI) — el nombre se consulta en SAT automáticamente
const result3 = await client.invoice(
  { taxid: '1234567890123', type: 'CUI' },
  [{ description: 'Producto', qty: 2, price: 50.00 }]
);

// Equivalente: un string de 13 dígitos se resuelve como CUI
const result3Cui = await client.invoice('1234567890123', [
  { description: 'Producto', qty: 2, price: 50.00 },
]);

// Con nombre explícito no se consulta SAT
const result3Named = await client.invoice(
  { taxid: '3730617490101', type: 'CUI', name: 'Juan Pérez' },
  [{ description: 'Producto', qty: 2, price: 50.00 }]
);

// Receptor NIT con datos explícitos (sin consulta automática)
const result3b = await client.invoice(
  {
    taxid:    '12345678',
    name:     'EMPRESA EJEMPLO S.A.',
    address:  '6 AV 6-48 ZONA 9',
    city:     '01009',
    district: 'GUATEMALA',
    state:    'GUATEMALA',
    country:  'GT',
    email:    'facturacion@empresa.com',  // opcional
  },
  [{ description: 'Producto', qty: 1, price: 100.00 }]
);

// FCAM (Factura Cambiaria)
const result4 = await client.invoice('12345678', [
  { description: 'Servicio', qty: 1, price: 500.00 }
], {
  doc_type: 'FCAM',
  payment_terms: [{ date: '2026-04-18', amount: 500.00 }],
});

// Nota de crédito (NCRE)
const ncre = await client.creditNote('12345678', [
  { description: 'Devolución', qty: 1, price: 100.00 }
], {
  auth_number: 'XXXXXXXX-...',
  date: '2026-03-18',
  series: 'XXXXXXXX',
  number: '123456',
}, 'Producto defectuoso');

// Nota de débito (NDEB)
const ndeb = await client.debitNote('12345678', [...], origin, 'Cargo extra');

// Anulación
const cancel = await client.cancel('XXXXXXXX-...', 'CF', '2026-03-18 21:40:14', 'Error en monto');

// Consulta de NIT
const info = await client.lookupNit('12345678');
console.log(info.name);

// Consulta de CUI (DPI) — SAT devuelve el nombre como "APELLIDOS, NOMBRES"
const cuiInfo = await client.lookupCui('1234567890123');
console.log(cuiInfo.name);   // "PEREZ LOPEZ, JUAN CARLOS"

// Obtener DTE
const doc = await client.getDte('XXXXXXXX-...');

// FACT Combustible — tarifas fijadas al inicializar (recomendado para gasolineras)
const stationClient = new DigifactClient({
  taxid: '12345678', username: 'FELUSER', password: 'secret',
  petroleo_rates: { '1': 4.70, '2': 4.60, '4': 1.30 }, // SUPER / REGULAR / DIESEL
});
// Sólo hace falta petroleo_code — petroleo_amount se completa automáticamente
const fuel = await stationClient.fuelInvoice('CF', [
  { description: 'GASOLINA SUPER',    qty: 30, price: 35.00, petroleo_code: '1', type: 'Bien' },
  { description: 'GASOLINA REGULAR',  qty: 20, price: 34.00, petroleo_code: '2', type: 'Bien' },
  { description: 'GASOLINA DIESEL',   qty: 50, price: 32.00, petroleo_code: '4', type: 'Bien' },
  // Ítems regulares (sin petroleo_code): sólo IVA, pueden coexistir
  { description: 'FILTRO DE ACEITE',    qty: 1, price: 45.00, type: 'Bien' },
  { description: 'SET DE CANDELAS NGK', qty: 1, price: 400.00, type: 'Bien' },
]);
console.log(fuel.authNumber);

// Alternativa: petroleo_amount explícito por ítem (no se necesita petroleo_rates)
const fuel2 = await client.fuelInvoice('CF', [
  { description: 'GASOLINA SUPER', qty: 1, price: 35.00, petroleo_amount: 4.70, petroleo_code: '1', type: 'Bien' },
]);
```

## Campos del ítem de combustible

| Campo | Tipo | Por defecto | Descripción |
|-----|------|---------|-------------|
| `description` | `string` | requerido | Descripción de la línea |
| `price` | `number` | requerido | Precio unitario completo al consumidor (incluye PETROLEO + IVA). Es lo que paga el cliente en la bomba. Si la factura del proveedor muestra un precio unitario *sin* PETROLEO/IDP (p. ej. `37.99`), suma la tarifa IDP por unidad: `price = 37.99 + 4.70 = 42.69`. |
| `qty` | `number` | `1` | Cantidad |
| `type` | `string` | `'Servicio'` | `'Bien'` o `'Servicio'` |
| `unitOfMeasure` | `string` | `'UNI'` | Código de unidad de SAT |
| `petroleo_amount` | `number` | — | Impuesto PETROLEO por unidad (omitir para ítems sólo-IVA) |
| `petroleo_code` | `string` | `'1'` | `'1'`=SUPER, `'2'`=REGULAR, `'4'`=DIESEL. Si se usa sin `petroleo_amount`, el código debe estar en `petroleo_rates` o se lanza `DigifactValidationError`. |

### Exención temporal (Decreto 22-2026)

Del 1 de octubre al 31 de diciembre de 2026, y después hasta agotar el inventario comprado exento, la
gasolina superior, la regular y el diésel se facturan sin IVA ni IDP. Se activa por ítem con el código de
unidad gravable exento: `'18'` superior, `'21'` regular con etanol, `'20'` diésel y `'19'` regular sin
etanol (sólo importadores). `price` es el precio de bomba, ya sin impuestos, y `qty` va en galones. El SDK
envía ambos impuestos en cero y agrega las frases `9/23` y `4/38`; no hace falta `petroleo_amount` ni `petroleo_rates`.

```js
import { fuelExemption } from 'digifact-sdk';

const items = [
  { description: 'GASOLINA SUPER',   qty: 10, price: 30.00, petroleo_code: '18', unit_of_measure: 'GAL' },
  { description: 'GASOLINA REGULAR', qty: 5,  price: 28.00, petroleo_code: '21', unit_of_measure: 'GAL' },
  { description: 'DIESEL',           qty: 20, price: 27.00, petroleo_code: '20', unit_of_measure: 'GAL' },
];
const result = await client.fuelInvoice('CF', items);

// Montos y leyendas obligatorias para un ticket propio (el PDF de Digifact ya las imprime)
const { idp, iva, leyendas } = fuelExemption(items);   // '93.70', '117.60'
```

Los detalles y las advertencias están en el [README principal](../README.md#exención-temporal-de-combustibles-decreto-22-2026).

### Subsidio combustible — frases explícitas

El subsidio a la gasolina y al diésel **finalizó el jueves 2 de julio de 2026 a las 24:00**, antes de lo
previsto: el presupuesto de Q2 mil millones (Decreto 11-2026, reglamentado por el Acuerdo Gubernativo
64-2026) se agotó por la demanda. Por eso el SDK **nunca envía** las frases `TipoFrase=9, Escenario=18` ni
`TipoFrase=9, Escenario=19` por su cuenta — no hay fecha de corte que valga para todos.

Las estaciones con inventario adquirido bajo el subsidio deben mantener el precio rebajado hasta agotar ese
producto, sujeto a verificación. En ese caso las frases se pasan **explícitamente** con `frases` mientras
quede ese inventario:

```js
// Por defecto — sólo la frase base, sin frases de subsidio
const result = await client.fuelInvoice('CF', items);

// Emisor con inventario subsidiado — frases pasadas explícitamente
await client.fuelInvoice('CF', items, {
  frases: [
    { tipo_frase: '1', escenario: '1' },
    { tipo_frase: '9', escenario: '18' },
    { tipo_frase: '9', escenario: '19' },
  ],
});
```

> **Nota:** `frases` y `tipo_frase`/`escenario` son **mutuamente exclusivos** — pasarlos juntos lanza un error.

## Configuración de frases (TipoFrase / CodigoEscenario)

Todo DTE (excepto FESP) debe llevar un par `TipoFrase` + `CodigoEscenario`. El
SDK elige valores por defecto adecuados, por lo que **no** hace falta
configurar nada en el caso común.

**Orden de precedencia:** `opts` por llamada → globales del constructor → tabla de valores por defecto.

**Tabla de valores por defecto:**

| DTE         | Afiliación | TipoFrase | CodigoEscenario | Notas |
|-------------|-----------:|:---------:|:---------------:|-------|
| FESP        | —          | —         | —               | Sin bloque `AdditionlInfo` |
| FPEQ        | PEQ        | `2`       | `1`             | Pequeño contribuyente |
| RDON        | cualquiera | `4`       | `4`             | Donaciones |
| RECI        | cualquiera | `4`       | `5`             | Recibos (universidades) |
| NABN        | cualquiera | `9`       | `17`            | Abonos |
| FACT / FCAM / NCRE / NDEB | **GEN** | `1` | `1` | Por defecto: ISR **régimen sobre utilidades trimestrales** |
| FACT / FCAM / NCRE / NDEB | PEQ | `2` | `1` | |
| FACT / FCAM / NCRE / NDEB | EXE | `4` | `1` | Exento |

### Nueva API: `frases[]` (múltiples frases)

Usa `frases` cuando necesitas enviar **más de un par** TipoFrase/Escenario. Es **mutuamente exclusivo** con `tipo_frase`/`escenario`.

```js
// Lista explícita de frases (reemplaza a tipo_frase/escenario)
await client.fuelInvoice('CF', items, {
  frases: [{ tipo_frase: '1', escenario: '1' }],
});

// Globalmente en el constructor
const client = new DigifactClient({
  taxid: '12345678', username: 'FELUSER', password: '...',
  frases: [{ tipo_frase: '1', escenario: '2' }],  // ISR régimen opcional simplificado
});
```

### API legacy: `tipo_frase` / `escenario`

Siguen funcionando exactamente como antes para integraciones existentes.

```js
// Sobreescritura por llamada (uno o ambos)
await client.invoice('CF', items, { escenario: '1' });
await client.invoice('CF', items, { tipo_frase: '2', escenario: '1' });

// Funciona igual en los demás métodos de DTE
await client.creditNote('12345678', items, origin, '...', { tipo_frase: '2', escenario: '1' });
await client.fuelInvoice('CF', items, { tipo_frase: '2', escenario: '1' });

// O globalmente al construir el cliente (p. ej. GEN + ISR régimen opcional simplificado)
const client = new DigifactClient({
  taxid: '12345678', username: 'FELUSER', password: '...',
  afiliacion_iva: 'GEN',
  tipo_frase: '1',  // opcional — la tabla ya devuelve '1' para GEN
  escenario: '2',   // ISR régimen opcional simplificado (sobreescribe el '1' por defecto)
});
```

## Referencia de métodos

Todos los métodos son **asíncronos**. Los de emisión devuelven `DteResult` con `result.authNumber`, `series`, `number`, `issueDateTime`, `enrolledTimestamp`, `additionalInfo` (acuse de la SAT) y `raw`.

`invoice()`, `ccaInvoice()`, `fuelInvoice()`, `creditNote()` y `debitNote()` aceptan además `opts.internal_reference` y `opts.validate_internal_reference` (ver [Emisión sin duplicados](#emisión-sin-duplicados-referencia-interna)).

| Método | Firma | Descripción |
|--------|-------|-------------|
| `invoice()` | `invoice(buyer, items, opts = {})` | Emite FACT, FCAM, FESP, FPEQ, NABN, RDON o RECI según `opts.doc_type`. |
| `ccaInvoice()` | `ccaInvoice(buyer, items, cobros, opts = {})` | FACT con complemento CCA. |
| `fuelInvoice()` | `fuelInvoice(buyer, items, opts = {})` | FACT con complemento combustible (IVA + PETROLEO). `opts.frases`. Las frases de subsidio 9/18 y 9/19 nunca se envían solas; pásalas en `opts.frases`. Ver [subsidio combustible](#subsidio-combustible--frases-explícitas). |
| `creditNote()` | `creditNote(buyer, items, origin, reason, opts = {})` | Nota de crédito (NCRE). |
| `debitNote()` | `debitNote(buyer, items, origin, reason, opts = {})` | Nota de débito (NDEB). |
| `creditNoteTotal()` | `creditNoteTotal(authNumber, issueDateTime, reason = '...', reference = '')` | Nota de crédito total. No admite facturas a `CF`. Devuelve `object`. |
| `cancel()` | `cancel(authNumber, receiverId, issueDateTime, reason = 'Anulación')` | Anula un DTE. Devuelve `object`. |
| `lookupNit()` | `lookupNit(nit)` | Consulta SAT. Devuelve `{ nit, name, address, city, district, state }`. |
| `lookupCui()` | `lookupCui(cui)` | Consulta SAT por CUI (DPI). Devuelve `{ cui, name, status }`. El nombre viene como `"APELLIDOS, NOMBRES"`, tal como lo registra SAT. |
| `getDte()` | `getDte(authNumber, format = 'JSON')` | Recupera el DTE (`'JSON'`, `'XML'`, `'HTML'`, `'PDF'`). |
| `getDteInfo()` | `getDteInfo(authNumber)` | Metadatos del DTE. |
| `findByInternalReference()` | `findByInternalReference(reference, issuedOn)` | DTE certificados con esa referencia interna ese día (`SHARED_GETDTEINFO_BY_INTERNALID`). Devuelve `Array<object>`, vacío si no hay. |

### Parámetros comunes

- **`buyer`**: `'CF'` (consumidor final), un NIT string (`'12345678'` — se consulta el nombre), un CUI string de 13 dígitos (`'1234567890123'` — se consulta el nombre), un objeto CUI (`{ type: 'CUI', taxid }` — se consulta el nombre; con `name` explícito no se consulta) o un objeto NIT explícito (`{ taxid, name, address, city, district, state, country, email }`).
- **`items`**: array de objetos con `description` (req), `price` (req), `qty` (1), `type` (`'Servicio'`/`'Bien'`), `unit_of_measure` (`'UNI'`), `discount` (opcional).
- **`opts`**: `doc_type`, `payment_terms` (req. para FCAM), `amount_str`, `observaciones`, `tipo_personeria`, `tipo_frase`, `escenario`, `internal_reference`, `validate_internal_reference`.
- **`origin`** (NCRE/NDEB): `{ auth_number, date: 'YYYY-MM-DD', series, number }`.

## Nota de envío (NEV)

Lleva el complemento Traslado de Mercancías, que SAT exige. Todos los datos de transporte son obligatorios.

```js
const nev = await client.deliveryNote('77454820', [{ description: 'Caja', qty: 2, price: 100 }], {
  carrier_id: '77454820',
  carrier_id_type: 'NIT',
  carrier_name: 'TRANSPORTES DEMO',
  plate: 'C123BCD',
  origin_address: 'BODEGA ZONA 12, GUATEMALA',
  consignee_id: '77454820',
  consignee_name: 'CONSIGNATARIO DEMO',
  destination_address: 'ZONA 10, GUATEMALA',
  reason: 'Traslado entre bodegas',
});
```

- `carrier_id_type` es `NIT`, `CUI` o `Extranjero`.
- No admite receptor `CF`. El SDK la envía sin IVA ni frases y con los ítems como `Bien`.

## Endoso Electrónico

Cede una factura cambiaria (FCAM) ya certificada. Digifact **sólo lo tiene en el ambiente de pruebas** por ahora.

```js
const { documentGuid, enrolledTimeStamp } = await client.endorse(fcam.authNumber, '14940981', 'CESIONARIO, S.A.');

await client.getEndorsement(documentGuid, enrolledTimeStamp);                 // signedXml en base64
await client.confirmEndorsementPayment(documentGuid, enrolledTimeStamp);      // confirma el pago
await client.cancelEndorsement(documentGuid, enrolledTimeStamp, 'Error en datos'); // o lo anula
```

Guarda `documentGuid` y `enrolledTimeStamp` de la respuesta: son del endoso, no del DTE, y las demás operaciones los piden.
Los rechazos llegan como error de API con el código `9033` y el motivo en el mensaje.

## Emisión sin duplicados (referencia interna)

Digifact guarda una referencia interna por DTE (el `Code` de la ADENDA). Con `validate_internal_reference: true`
rechaza un segundo DTE con la misma referencia, así que un envío que se quedó sin respuesta se puede repetir sin
emitir dos veces:

```js
import { randomUUID } from 'node:crypto';
import { DigifactDuplicateReferenceError } from 'digifact-sdk';

const referencia = randomUUID();  // un GUID; Digifact también acepta referencias más cortas
try {
  const result = await client.invoice('CF', items, { internal_reference: referencia, validate_internal_reference: true });
} catch (e) {
  if (!(e instanceof DigifactDuplicateReferenceError)) throw e;
  // ya se había enviado: el DTE pudo quedar certificado
  const filas = await client.findByInternalReference(referencia, '2026-11-03');
}
```

- Sin `internal_reference` el payload no cambia: se envía la referencia fija de siempre con `NO_VALIDAR`.
- NCRE, NDEB, FCAM, FESP y CCA reciben una ADENDA mínima con la referencia, junto a su complemento.
- `issuedOn` acepta `'YYYY-MM-DD'` o un `Date`; el `Date` se lee como día en hora de Guatemala (UTC-6).
- `SHARED_GETDTEINFO_BY_INTERNALID` no está en la documentación de Digifact para
  Guatemala, pero se verificó en el ambiente de pruebas el 3 de noviembre de 2026: el duplicado llega con
  `code` 3000 y `[9022]` en la descripción, y la consulta encuentra el DTE sin prefijo en `DATA2`.

## Token y reintentos

- Si Digifact responde `401` (token vencido) y el cliente tiene `password`, el SDK inicia sesión otra vez y repite la
  petición una sola vez. Con solo `token`, lanza `DigifactAuthError`.
- `client.token` devuelve el token vigente, para guardarlo en un caché compartido y pasarlo como `token` a otros
  procesos.
- Los errores HTTP traen `e.code` (el estado HTTP) y `e.retryable`: `true` para 5xx, `false` para 4xx (`400`,
  `406` documento inválido, `415` tipo de contenido).

## Establecimiento (sucursal)

Cada NIT puede tener varios establecimientos registrados en el RTU. Configúralos al crear el cliente:

```js
const client = new DigifactClient({
  taxid: '12345678',
  username: 'FELUSER',
  password: 'secret',
  branch_code: '2',
  branch_name: 'SUCURSAL ZONA 10',
});
```

Aplican a todos los DTE emitidos por ese cliente. Si se omiten, se usan los defaults `'1'` / `'ESTABLECIMIENTO PRINCIPAL'`.

## Manejo de errores

```js
import {
  DigifactError,            // base
  DigifactAuthError,        // fallo de autenticación
  DigifactApiError,         // error HTTP / de API (.retryable)
  DigifactDuplicateReferenceError, // referencia interna ya enviada (9022)
  DigifactValidationError,  // rechazo de SAT
  DigifactNitNotFoundError, // NIT no encontrado
} from 'digifact-sdk';

try {
  const r = await client.invoice('CF', items);
} catch (e) {
  if (e instanceof DigifactValidationError) {
    console.error('SAT rechazó:', e.message, e.raw);
  } else if (e instanceof DigifactError) {
    console.error('Error del SDK:', e.message);
  }
}
```

### Código de error global

Digifact clasifica sus errores en un [catálogo global](https://documentacion.digifact.com/gt/guias/catalogo-errores-globales). Usa `e.codeError` para decidir qué hacer: en certificación,
`e.code` suele ser `3000` sin importar la causa.

| | Contenido |
|---|---|
| `e.codeError` | Código del catálogo, p. ej. `FEC-001`. |
| `e.messageGlobal` | Mensaje legible. El SDK también lo agrega al final del mensaje de la excepción. |
| `e.descriptionGlobal` | Detalle con el código original de SAT o Digifact, p. ej. `[FEC-001][FEL_INF300] …`. |

Son nulos cuando la API no los envía (p. ej. si el NUC no cumple el esquema). `e.retryable` también es verdadero para los
códigos transitorios `INT-001`, `INT-002`, `INT-004`, `GOV-001` y `GOV-002`. `INT-003` queda fuera, aunque el catálogo lo
marca como reintentable, porque Digifact también lo usa cuando el DTE no existe. Con `DIS-001` el DTE **sí** se certificó y
sólo falló su envío: no lo emitas de nuevo.

## Asistentes de IA

- [llms.txt](https://raw.githubusercontent.com/aalonzolu/digifact/main/llms.txt): resumen de los SDKs para darle como contexto a
  un asistente.
- Servidor MCP de Digifact con la documentación de la API:
  [cómo conectarlo](https://github.com/aalonzolu/digifact#asistentes-de-ia).

## Ejecutar las pruebas

```bash
# Pruebas unitarias (sin credenciales)
node --test --test-name-pattern='Unit' tests/integration.test.js

# Todas las pruebas incluyendo integración
export DIGIFACT_TAXID=12345678
export DIGIFACT_USERNAME=FELUSER
export DIGIFACT_PASSWORD=tu_contraseña
npm test
```

## Requisitos

- Node.js 18+ (usa `fetch` y `BigInt` nativos)
- No requiere dependencias npm
