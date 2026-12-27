# Digifact FEL Guatemala — SDK para C# / .NET

SDK en C# para la API de facturación electrónica en línea (FEL) de Guatemala de [Digifact](https://www.digifact.com.gt/).

## Requisitos

- .NET 10+
- Sin dependencias externas (usa `System.Net.Http` y `System.Text.Json`)

## Instalación

```bash
dotnet add package Digifact.Fel
```

## Inicio rápido

```csharp
using Digifact.Fel;

using var client = new DigifactClient(new DigifactOptions
{
    Taxid       = "12345678",
    Username    = "FELUSER",
    Password    = "secret",
    Environment = "test",  // o "production"
});

// FACT CF
var result = await client.InvoiceAsync("CF", new[]
{
    new LineItem { Description = "Consultoría", Qty = 1, Price = 100.00m },
});
Console.WriteLine(result.AuthNumber);

// FACT a NIT (el nombre del receptor se consulta automáticamente)
var result2 = await client.InvoiceAsync("12345678", new[]
{
    new LineItem { Description = "Laptop",   Qty = 1, Price = 5000.00m, Type = "Bien" },
    new LineItem { Description = "Soporte",  Qty = 1, Price = 500.00m },
});

// FACT a receptor con CUI (DPI) — el nombre se consulta en SAT automáticamente
var result3 = await client.InvoiceAsync(
    BuyerDetails.FromCui("1234567890123"),
    new[] { new LineItem { Description = "Producto", Qty = 2, Price = 50.00m } }
);

// Equivalente: un string de 13 dígitos se resuelve como CUI
var result3Cui = await client.InvoiceAsync(
    "1234567890123",
    new[] { new LineItem { Description = "Producto", Qty = 2, Price = 50.00m } }
);

// Con nombre explícito no se consulta SAT
var result3Named = await client.InvoiceAsync(
    BuyerDetails.FromCui("3730617490101", "Juan Pérez"),
    new[] { new LineItem { Description = "Producto", Qty = 2, Price = 50.00m } }
);

// FACT a NIT con datos completos del receptor (sin consulta automática)
var result3b = await client.InvoiceAsync(
    BuyerDetails.FromNit(
        nit:     "12345678",
        name:    "EMPRESA EJEMPLO S.A.",
        address: "6 AV 6-48 ZONA 9",
        city:    "01009",
        email:   "facturacion@empresa.com"  // opcional
    ),
    new[] { new LineItem { Description = "Producto", Qty = 1, Price = 100.00m } }
);

// FCAM (Factura Cambiaria)
var result4 = await client.InvoiceAsync("12345678", new[]
{
    new LineItem { Description = "Servicio", Qty = 1, Price = 500.00m },
}, new InvoiceOptions
{
    DocType      = "FCAM",
    PaymentTerms = new[] { new PaymentTerm("2026-04-18", 500.00m) },
});

// Nota de crédito (NCRE)
var result5 = await client.CreditNoteAsync("12345678", new[]
{
    new LineItem { Description = "Devolución", Qty = 1, Price = 100.00m },
}, new OriginDoc(
    AuthNumber: "XXXXXXXX-...",
    Date:       "2026-03-18",
    Series:     "XXXXXXXX",
    Number:     "123456"
), reason: "Producto defectuoso");

// Nota de débito (NDEB)
var result6 = await client.DebitNoteAsync("12345678", items, origin, "Cargo extra");

// Anulación
var cancel = await client.CancelAsync("XXXXXXXX-...", "CF", "2026-03-18 21:40:14", "Error en monto");

// Consulta de NIT
var info = await client.LookupNitAsync("12345678");
Console.WriteLine(info.Name);

// Consulta de CUI (DPI) — SAT devuelve el nombre como "APELLIDOS, NOMBRES"
var cuiInfo = await client.LookupCuiAsync("1234567890123");
Console.WriteLine(cuiInfo.Name);   // "PEREZ LOPEZ, JUAN CARLOS"

// Obtener DTE
var doc = await client.GetDteAsync("XXXXXXXX-...");

// FACT Combustible — tarifas fijadas al inicializar (recomendado para gasolineras)
// PetroleoCode: "1"=SUPER, "2"=REGULAR, "4"=DIESEL
var stationClient = new DigifactClient(new DigifactOptions
{
    Taxid = "12345678", Username = "FELUSER", Password = "secret",
    PetroleoRates = new Dictionary<string, decimal>
    {
        ["1"] = 4.70m,  // SUPER
        ["2"] = 4.60m,  // REGULAR
        ["4"] = 1.30m,  // DIESEL
    },
});
// PetroleoAmount se completa automáticamente a partir de PetroleoRates
var fuel = await stationClient.FuelInvoiceAsync(
    "CF",
    new[]
    {
        new FuelLineItem { Description = "GASOLINA SUPER",    Qty = 30m, Price = 35.00m, PetroleoCode = "1" },
        new FuelLineItem { Description = "GASOLINA REGULAR",  Qty = 20m, Price = 34.00m, PetroleoCode = "2" },
        new FuelLineItem { Description = "GASOLINA DIESEL",   Qty = 50m, Price = 32.00m, PetroleoCode = "4" },
        // Ítems regulares: PetroleoAmount = 0 (sólo IVA)
        new FuelLineItem { Description = "FILTRO DE ACEITE",    Qty = 1m, Price = 45.00m },
        new FuelLineItem { Description = "SET DE CANDELAS NGK", Qty = 1m, Price = 400.00m },
    });
Console.WriteLine(fuel.AuthNumber);

// Alternativa: PetroleoAmount explícito por ítem (no se necesita PetroleoRates)
var fuel2 = await client.FuelInvoiceAsync(
    "CF",
    new[] { new FuelLineItem { Description = "GASOLINA SUPER", Qty = 1m, Price = 35.00m, PetroleoAmount = 4.70m, PetroleoCode = "1" } });
```

## Propiedades de FuelLineItem

| Propiedad | Tipo | Por defecto | Descripción |
|----------|------|---------|-------------|
| `Description` | `string` | requerido | Descripción de la línea |
| `Price` | `decimal` | requerido | Precio unitario completo al consumidor (incluye PETROLEO + IVA). Es lo que paga el cliente en la bomba. Si la factura del proveedor muestra un precio unitario *sin* PETROLEO/IDP (p. ej. `37.99m`), suma la tarifa IDP por unidad: `Price = 37.99m + 4.70m = 42.69m`. |
| `Qty` | `decimal` | `1` | Cantidad |
| `Type` | `string` | `"Bien"` | `"Bien"` o `"Servicio"` |
| `UnitOfMeasure` | `string` | `"UNI"` | Código de unidad de SAT |
| `PetroleoAmount` | `decimal` | `0` | Impuesto PETROLEO por unidad; `0` = ítem sólo-IVA |
| `PetroleoCode` | `string` | `""` | `"1"`=SUPER, `"2"`=REGULAR, `"4"`=DIESEL. Dejar vacío para ítems no-combustible. Si no está vacío y `PetroleoAmount` es 0, el código debe estar en `PetroleoRates` o se lanza `DigifactValidationException`. |

## Configuración

Ordenadas de más usadas a menos usadas.

| Opción | Tipo | Por defecto | Descripción |
|--------|------|---------|-------------|
| `Taxid` | `string` | requerido | NIT del emisor |
| `Username` | `string` | requerido | Usuario de Digifact |
| `Password` | `string` | `""` | Contraseña (requerida si no hay `Token`) |
| `Token` | `string` | `""` | Bearer token preobtenido (omite el login) |
| `Environment` | `string` | `"test"` | `"test"` o `"production"` |
| `SellerName` | `string` | `""` | Nombre del emisor. Para NIT individual es el nombre de la persona; para S.A. / S.E. es la razón social de la entidad. Se consulta vía NIT si está vacío. |
| `SellerAddress` | `string` | `""` | Dirección del emisor (se consulta si está vacía) |
| `BranchCode` | `string` | `"1"` | **Código del establecimiento** del RTU. Se escribe en `Seller.BranchInfo.Code`. |
| `BranchName` | `string` | `"ESTABLECIMIENTO PRINCIPAL"` | **Nombre comercial** de la sucursal — el mismo que aparece en la patente de comercio. Se escribe en `Seller.BranchInfo.Name`. |
| `AfiliacionIva` | `string` | `"GEN"` | `"GEN"`, `"PEQ"` o `"EXE"` |
| `TipoFrase` | `string?` | `null` | Sobreescritura global de `TipoFrase` (legacy). **Mutuamente exclusivo con `Frases`**. Ver abajo. |
| `Escenario` | `string?` | `null` | Sobreescritura global de `CodigoEscenario` (legacy). **Mutuamente exclusivo con `Frases`**. Ver abajo. |
| `Frases` | `IReadOnlyList<FraseItem>?` | `null` | Lista de frases `new FraseItem(TipoFrase, Escenario)`. Reemplaza a `TipoFrase`/`Escenario`. **Mutuamente exclusivo** con ellos. Ver abajo. |
| `PetroleoRates` | `IDictionary<string,decimal>?` | `null` | Mapa código PETROLEO→monto para autocompletado en `FuelInvoiceAsync` (sólo gasolineras) |
| `Timeout` | `TimeSpan` | 120s | Timeout de la solicitud HTTP |
| `TipoPersoneria` | `string` | `"1"` | Código de personería del RTU de SAT. **Sólo aplica a RDON** (Recibo por Donación); ignóralo en los demás documentos. |

## Configuración de frases (TipoFrase / CodigoEscenario)

Todo DTE (excepto FESP) debe llevar un par `TipoFrase` + `CodigoEscenario`. El
SDK elige valores por defecto adecuados, por lo que **no** hace falta
configurar nada en el caso común.

**Orden de precedencia:** sobreescritura por llamada → globales de `DigifactOptions` → tabla de valores por defecto.

**Tabla de valores por defecto** (expuesta como `DteBuilder.DefaultFrase`):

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

### Nueva API: `Frases` (múltiples frases)

Usa `Frases` cuando necesitas enviar **más de un par**. Es **mutuamente exclusivo** con `TipoFrase`/`Escenario`.

```csharp
// Lista explícita por llamada (reemplaza los valores por defecto)
await client.FuelInvoiceAsync(buyer, items, frases: new[] {
    new FraseItem("1", "1"),
});

// Globalmente en DigifactOptions
var client = new DigifactClient(new DigifactOptions {
    Taxid = "12345678", Username = "FELUSER", Password = "...",
    Frases = new[] { new FraseItem("1", "2") },  // ISR régimen opcional
});
```

### Exención temporal (Decreto 22-2026)

Del 1 de octubre al 31 de diciembre de 2026, y después hasta agotar el inventario comprado exento, la
gasolina superior, la regular y el diésel se facturan sin IVA ni IDP. Se activa por ítem con el código de
unidad gravable exento: `FuelExemptCodes.Super` superior, `FuelExemptCodes.RegularEthanol` regular con etanol, `FuelExemptCodes.Diesel` diésel y `FuelExemptCodes.RegularImporter` regular sin
etanol (sólo importadores). `Price` es el precio de bomba, ya sin impuestos, y `Qty` va en galones. El SDK
envía ambos impuestos en cero y agrega las frases `9/23` y `4/38`; no hace falta `PetroleoAmount` ni `PetroleoRates`.

```csharp
var items = new[]
{
    new FuelLineItem { Description = "GASOLINA SUPER",   Qty = 10m, Price = 30.00m, PetroleoCode = FuelExemptCodes.Super,          UnitOfMeasure = "GAL" },
    new FuelLineItem { Description = "GASOLINA REGULAR", Qty = 5m,  Price = 28.00m, PetroleoCode = FuelExemptCodes.RegularEthanol, UnitOfMeasure = "GAL" },
    new FuelLineItem { Description = "DIESEL",           Qty = 20m, Price = 27.00m, PetroleoCode = FuelExemptCodes.Diesel,         UnitOfMeasure = "GAL" },
};
var result = await client.FuelInvoiceAsync("CF", items);

// Montos y leyendas obligatorias para un ticket propio (el PDF de Digifact ya las imprime)
var exencion = FuelExemption.From(items);   // Idp = 93.70, Iva = 117.60, Leyendas
```

Los detalles y las advertencias están en el [README principal](../README.md#exención-temporal-de-combustibles-decreto-22-2026).

### Subsidio combustible

El subsidio a la gasolina y al diésel **finalizó el jueves 2 de julio de 2026 a las 24:00**, antes de lo previsto: el presupuesto de Q2 mil millones (Decreto 11-2026, reglamentado por el Acuerdo Gubernativo 64-2026) se agotó por la demanda. El SDK **nunca** envía frases de subsidio por su cuenta — no hay fecha de corte que valga para todos.

Las estaciones con inventario adquirido bajo el subsidio deben mantener el precio rebajado hasta agotar ese producto, sujeto a verificación. En ese caso las frases se envían **explícitamente** vía `Frases` mientras quede ese inventario:

```csharp
var result = await client.FuelInvoiceAsync(buyer, items, frases: new[] {
    new FraseItem("1", "1"),
    new FraseItem("9", "18"),
    new FraseItem("9", "19"),
});
```

> **Nota:** `Frases` y `TipoFrase`/`Escenario` son **mutuamente exclusivos** — combinarlos lanza `DigifactValidationException`.

### API legacy: `TipoFrase` / `Escenario`

Siguen funcionando exactamente como antes para integraciones existentes.

```csharp
// Sobreescritura por llamada (uno o ambos)
await client.InvoiceAsync(buyer, items, new InvoiceOptions { Escenario = "1" });
await client.InvoiceAsync(buyer, items, new InvoiceOptions {
    TipoFrase = "2", Escenario = "1",
});

// Funciona igual en los demás métodos de DTE
await client.CreditNoteAsync(buyer, items, origin, "...", tipoFrase: "2", escenario: "1");
await client.FuelInvoiceAsync(buyer, items, tipoFrase: "2", escenario: "1");

// O globalmente al construir el cliente (p. ej. GEN + ISR régimen opcional simplificado)
var client = new DigifactClient(new DigifactOptions {
    Taxid = "12345678", Username = "FELUSER", Password = "...",
    AfiliacionIva = "GEN",
    TipoFrase = "1", // opcional — la tabla ya devuelve "1" para GEN
    Escenario = "2", // ISR régimen opcional simplificado (sobreescribe el "1" por defecto)
});
```

## Referencia de métodos

Todos los métodos de emisión son `async`. Devuelven `DteResult` con `.AuthNumber`, `.Series`, `.Number`, `.IssueDateTime`, `.EnrolledTimestamp`, `.AdditionalInfo` (acuse de la SAT, `JsonElement`) y `.Raw`.

`InvoiceAsync()` acepta además `InternalReference` y `ValidateInternalReference` en `InvoiceOptions`; `CcaInvoiceAsync()`, `FuelInvoiceAsync()`, `CreditNoteAsync()` y `DebitNoteAsync()` tienen una sobrecarga que los recibe en un `InternalReferenceOptions` (ver [Emisión sin duplicados](#emisión-sin-duplicados-referencia-interna)).

| Método | Firma | Descripción |
|--------|-------|-------------|
| `InvoiceAsync()` | `InvoiceAsync(BuyerDetails buyer, IEnumerable<LineItem> items, InvoiceOptions? opts = null, CancellationToken ct = default)` | Emite FACT, FCAM, FESP, FPEQ, NABN, RDON o RECI según `opts.DocType`. |
| `CcaInvoiceAsync()` | `CcaInvoiceAsync(BuyerDetails buyer, IEnumerable<LineItem> items, IEnumerable<CcaCobro> cobros, string? tipoFrase = null, string? escenario = null, ...)` | FACT con complemento CCA. |
| `FuelInvoiceAsync()` | `FuelInvoiceAsync(BuyerDetails buyer, IEnumerable<FuelLineItem> items, string? tipoFrase = null, string? escenario = null, IReadOnlyList<FraseItem>? frases = null, ...)` | FACT con complemento combustible. El subsidio ya terminó: para enviar 9/18 y 9/19 pásalas explícitamente en `frases`. |
| `CreditNoteAsync()` | `CreditNoteAsync(BuyerDetails buyer, IEnumerable<LineItem> items, OriginDoc origin, string reason, string? tipoFrase = null, string? escenario = null, ...)` | Nota de crédito (NCRE). |
| `DebitNoteAsync()` | `DebitNoteAsync(BuyerDetails buyer, IEnumerable<LineItem> items, OriginDoc origin, string reason, string? tipoFrase = null, string? escenario = null, ...)` | Nota de débito (NDEB). |
| `CreditNoteTotalAsync()` | `CreditNoteTotalAsync(string authNumber, string issueDateTime, string reason = "...", string reference = "", ...)` | Nota de crédito total. No admite facturas a `CF`. Devuelve `JsonElement`. |
| `CancelAsync()` | `CancelAsync(string authNumber, string receiverId, string issueDateTime, string reason = "Anulación", ...)` | Anula un DTE. Devuelve `JsonElement`. |
| `LookupNitAsync()` | `LookupNitAsync(string nit, CancellationToken ct = default)` | Consulta SAT. Devuelve `NitInfo`. |
| `LookupCuiAsync()` | `LookupCuiAsync(string cui, CancellationToken ct = default)` | Consulta SAT por CUI (DPI). Devuelve `CuiInfo`. El nombre viene como `"APELLIDOS, NOMBRES"`, tal como lo registra SAT. |
| `GetDteAsync()` | `GetDteAsync(string authNumber, string format = "JSON", ...)` | Recupera el DTE. |
| `GetDteInfoAsync()` | `GetDteInfoAsync(string authNumber, ...)` | Metadatos del DTE. |
| `FindByInternalReferenceAsync()` | `FindByInternalReferenceAsync(string reference, DateOnly issuedOn, ...)` (o `string issuedOn` `"YYYY-MM-DD"`) | DTE certificados con esa referencia interna ese día (`SHARED_GETDTEINFO_BY_INTERNALID`). Devuelve `IReadOnlyList<JsonElement>`, vacía si no hay. |

### Parámetros comunes

- **`BuyerDetails`**: construye con `BuyerDetails.Cf()`, `BuyerDetails.FromNit(nit, name, address, city, ...)`, o `BuyerDetails.FromCui(cui, name)`. Si pasas sólo `"CF"` o un string de NIT a `InvoiceAsync`, hay sobrecargas para evitar construir el objeto manualmente.
- **`LineItem`**: `Description` (req), `Price` (req), `Qty` (1), `Type` (`"Servicio"`/`"Bien"`), `UnitOfMeasure` (`"UNI"`), `Discount` (opcional).
- **`InvoiceOptions`**: `DocType`, `PaymentTerms` (req. para FCAM), `AmountStr`, `Observaciones`, `TipoPersoneria`, `TipoFrase`, `Escenario`, `InternalReference`, `ValidateInternalReference`.
- **`InternalReferenceOptions`** (CCA, combustible, NCRE, NDEB): `InternalReference`, `ValidateInternalReference`.
- **`OriginDoc`** (NCRE/NDEB): `record (string AuthNumber, string Date, string Series, string Number)`.

## Nota de envío (NEV)

Lleva el complemento Traslado de Mercancías, que SAT exige. Todos los datos de transporte son obligatorios.

```csharp
var nev = await client.DeliveryNoteAsync("77454820", items, new TransportDetails
{
    CarrierId = "77454820",
    CarrierIdType = "NIT",
    CarrierName = "TRANSPORTES DEMO",
    Plate = "C123BCD",
    OriginAddress = "BODEGA ZONA 12, GUATEMALA",
    ConsigneeId = "77454820",
    ConsigneeName = "CONSIGNATARIO DEMO",
    DestinationAddress = "ZONA 10, GUATEMALA",
    Reason = "Traslado entre bodegas",
});
```

- `CarrierIdType` es `NIT`, `CUI` o `Extranjero`.
- No admite receptor `CF`. El SDK la envía sin IVA ni frases y con los ítems como `Bien`.

## Endoso Electrónico

Cede una factura cambiaria (FCAM) ya certificada. Digifact **sólo lo tiene en el ambiente de pruebas** por ahora.

```csharp
var endoso = await client.EndorseAsync(fcam.AuthNumber, "14940981", "CESIONARIO, S.A.");
var guid  = endoso.GetProperty("documentGuid").GetString()!;
var fecha = endoso.GetProperty("enrolledTimeStamp").GetString()!;

await client.GetEndorsementAsync(guid, fecha);                      // signedXml en base64
await client.ConfirmEndorsementPaymentAsync(guid, fecha);           // confirma el pago
await client.CancelEndorsementAsync(guid, fecha, "Error en datos"); // o lo anula
```

Guarda `documentGuid` y `enrolledTimeStamp` de la respuesta: son del endoso, no del DTE, y las demás operaciones los piden.
Los rechazos llegan como error de API con el código `9033` y el motivo en el mensaje.

## Emisión sin duplicados (referencia interna)

Digifact guarda una referencia interna por DTE (el `Code` de la ADENDA). Con `ValidateInternalReference = true`
rechaza un segundo DTE con la misma referencia, así que un envío que se quedó sin respuesta se puede repetir sin
emitir dos veces:

```csharp
var referencia = Guid.NewGuid().ToString();  // un GUID; Digifact también acepta referencias más cortas
try
{
    var result = await client.InvoiceAsync("CF", items, new InvoiceOptions
    {
        InternalReference         = referencia,
        ValidateInternalReference = true,
    });
}
catch (DigifactDuplicateReferenceException)
{
    // ya se había enviado: el DTE pudo quedar certificado
    var filas = await client.FindByInternalReferenceAsync(referencia, new DateOnly(2026, 11, 3));
}

// Los demás métodos de emisión tienen una sobrecarga con InternalReferenceOptions
await client.CreditNoteAsync(buyer, items, origin, "Devolución", new InternalReferenceOptions
{
    InternalReference         = referencia,
    ValidateInternalReference = true,
});
```

- Sin `InternalReference` el payload no cambia: se envía la referencia fija de siempre con `NO_VALIDAR`.
- `ValidateInternalReference = true` sin `InternalReference` lanza `ArgumentException`.
- NCRE, NDEB, FCAM, FESP y CCA reciben una ADENDA mínima con la referencia, junto a su complemento.
- `SHARED_GETDTEINFO_BY_INTERNALID` no está en la documentación de Digifact para
  Guatemala, pero se verificó en el ambiente de pruebas el 3 de noviembre de 2026: el duplicado llega con
  `code` 3000 y `[9022]` en la descripción, y la consulta encuentra el DTE sin prefijo en `DATA2`.

## Token y reintentos

- Si Digifact responde `401` (token vencido) y el cliente tiene `Password`, el SDK inicia sesión otra vez y repite la
  petición una sola vez. Con solo `Token`, lanza `DigifactAuthException`.
- `client.Token` devuelve el token vigente, para guardarlo en un caché compartido y pasarlo como `Token` en
  `DigifactOptions` a otros procesos.
- Los errores HTTP traen `ex.ApiCode` (el estado HTTP) y `ex.Retryable`: `true` para 5xx, `false` para 4xx (`400`,
  `406` documento inválido, `415` tipo de contenido).

## Establecimiento (sucursal)

Cada NIT puede tener varios establecimientos registrados en el RTU. Configúralos en `DigifactOptions`:

```csharp
using var client = new DigifactClient(new DigifactOptions
{
    Taxid      = "12345678",
    Username   = "FELUSER",
    Password   = "secret",
    BranchCode = "2",
    BranchName = "SUCURSAL ZONA 10",
});
```

Aplican a todos los DTE emitidos por ese cliente. Si se omiten, se usan los defaults `"1"` / `"ESTABLECIMIENTO PRINCIPAL"`.

## Manejo de errores

```csharp
using Digifact.Fel;

try
{
    var result = await client.InvoiceAsync("CF", items);
}
catch (DigifactValidationException ex)   // rechazo de SAT
{
    Console.WriteLine($"SAT rechazó (code={ex.ApiCode}): {ex.Message}");
    Console.WriteLine(ex.Raw);
}
catch (DigifactAuthException ex)          // fallo de autenticación
{
    Console.WriteLine($"Auth: {ex.Message}");
}
catch (DigifactNitNotFoundException)      // NIT no encontrado
{
    // ...
}
catch (DigifactDuplicateReferenceException ex) // referencia interna ya enviada (9022)
{
    Console.WriteLine($"Ya enviado: {ex.Message}");
}
catch (DigifactApiException ex)           // error HTTP / de API (.Retryable)
{
    Console.WriteLine($"API ({ex.ApiCode}, reintentable={ex.Retryable}): {ex.Message}");
}
catch (DigifactException ex)              // base
{
    Console.WriteLine($"Error del SDK: {ex.Message}");
}
```

### Código de error global

Digifact clasifica sus errores en un [catálogo global](https://documentacion.digifact.com/gt/guias/catalogo-errores-globales). Usa `ex.CodeError` para decidir qué hacer: en certificación,
`ex.ApiCode` suele ser `3000` sin importar la causa.

| | Contenido |
|---|---|
| `ex.CodeError` | Código del catálogo, p. ej. `FEC-001`. |
| `ex.MessageGlobal` | Mensaje legible. El SDK también lo agrega al final del mensaje de la excepción. |
| `ex.DescriptionGlobal` | Detalle con el código original de SAT o Digifact, p. ej. `[FEC-001][FEL_INF300] …`. |

Son nulos cuando la API no los envía (p. ej. si el NUC no cumple el esquema). `ex.Retryable` también es verdadero para los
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
dotnet test tests/

# Pruebas de integración (ejemplo)
export DIGIFACT_TAXID=12345678
export DIGIFACT_USERNAME=FELUSER
export DIGIFACT_PASSWORD=tu_contraseña
dotnet run --project examples/Basic
```
