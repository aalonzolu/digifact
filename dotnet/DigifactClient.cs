using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Digifact.Fel;

/// <summary>
/// Main entry point for the Digifact FEL Guatemala C# SDK.
/// </summary>
public sealed class DigifactClient : IDisposable
{
    private readonly string _taxid;
    private readonly string _paddedTaxid;
    private readonly string _username;
    private readonly string _password;
    private readonly string _baseUrl;
    private string _token;
    private string _sellerName;
    private string _sellerAddress;
    private readonly string _afiliacionIva;
    private readonly string _tipoPersoneria;
    private readonly string? _tipoFrase;
    private readonly string? _escenario;
    private readonly IReadOnlyList<FraseItem>? _frases;
    private readonly string _branchCode;
    private readonly string _branchName;
    private readonly IReadOnlyDictionary<string, decimal> _petroleoRates;
    private readonly HttpClient _http;
    private readonly bool _ownsHttpClient;
    private readonly ConcurrentDictionary<string, NitInfo> _nitCache = new();
    private readonly ConcurrentDictionary<string, CuiInfo> _cuiCache = new();

    private static readonly Dictionary<string, string> BaseUrls = new(StringComparer.OrdinalIgnoreCase)
    {
        ["test"]       = "https://testnucgt.digifact.com/api",
        ["production"] = "https://nucgt.digifact.com/gt.com.apinuc/api",
    };

    private const int DuplicateReferenceCode = 9022;
    private const string DuplicateReferenceGlobalCode = "BUS-003";
    private const string DuplicateReferenceMessage = "ENVIADA A CERTIFICAR";

    private static readonly InternalReferenceOptions NoInternalReference = new();

    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNameCaseInsensitive = true,
    };

    /// <summary>
    /// Create a new <see cref="DigifactClient"/>.
    /// </summary>
    /// <param name="options">Configuration options.</param>
    /// <param name="httpClient">
    /// Optional <see cref="HttpClient"/> to use. When omitted, one is created internally.
    /// The internal client is disposed when this instance is disposed.
    /// </param>
    public DigifactClient(DigifactOptions options, HttpClient? httpClient = null)
    {
        if (string.IsNullOrWhiteSpace(options.Taxid))
            throw new ArgumentException("Taxid must contain at least one digit.", nameof(options));
        if (string.IsNullOrWhiteSpace(options.Username))
            throw new ArgumentException("Username is required.", nameof(options));
        if (string.IsNullOrWhiteSpace(options.Token) && string.IsNullOrWhiteSpace(options.Password))
            throw new ArgumentException("Either Password or Token is required.", nameof(options));
        if (!BaseUrls.TryGetValue(options.Environment, out var baseUrl))
            throw new ArgumentException($"Environment must be 'test' or 'production', got '{options.Environment}'.", nameof(options));

        _taxid = TaxHelper.StripTaxid(options.Taxid);
        _paddedTaxid = TaxHelper.PadTaxid(options.Taxid);
        _username = options.Username;
        _password = options.Password;
        _token = options.Token;
        _sellerName = options.SellerName;
        _sellerAddress = options.SellerAddress;
        _afiliacionIva = options.AfiliacionIva;
        _tipoPersoneria = options.TipoPersoneria;
        _tipoFrase = options.TipoFrase;
        _escenario = options.Escenario;
        if (options.Frases is not null && (options.TipoFrase is not null || options.Escenario is not null))
            throw new DigifactValidationException(
                "Frases and TipoFrase/Escenario are mutually exclusive; use one or the other.");
        _frases = options.Frases;
        _branchCode = string.IsNullOrEmpty(options.BranchCode) ? "1" : options.BranchCode;
        _branchName = string.IsNullOrEmpty(options.BranchName) ? "ESTABLECIMIENTO PRINCIPAL" : options.BranchName;
        _petroleoRates = options.PetroleoRates
            ?? (IReadOnlyDictionary<string, decimal>)new Dictionary<string, decimal>();
        _baseUrl = baseUrl.TrimEnd('/');

        _ownsHttpClient = httpClient is null;
        _http = httpClient ?? new HttpClient();
        _http.Timeout = options.Timeout;
    }

    /// <summary>
    /// Current bearer token (<c>""</c> before the first login), to keep it in a shared cache
    /// and pass it as <see cref="DigifactOptions.Token"/> to other processes.
    /// </summary>
    public string Token => _token;

    // ── Authentication ─────────────────────────────────────────────────────────

    private async Task<string> LoginAsync(CancellationToken ct)
    {
        if (!string.IsNullOrEmpty(_token))
            return _token;

        if (string.IsNullOrEmpty(_password))
            throw new DigifactAuthException("Password or Token is required.");

        string fullUsername = $"GT.{_paddedTaxid}.{_username}";
        var data = await PostAsync("/login/get_token", new JsonObject
        {
            ["Username"] = fullUsername,
            ["Password"] = _password,
        }, withAuth: false, ct: ct);

        string? tok = null;
        if (data.TryGetProperty("Token", out var t1) && t1.ValueKind == JsonValueKind.String)
            tok = t1.GetString();
        else if (data.TryGetProperty("token", out var t2) && t2.ValueKind == JsonValueKind.String)
            tok = t2.GetString();

        if (string.IsNullOrEmpty(tok))
            throw new DigifactAuthException("Login succeeded but response contained no token.", raw: data.GetRawText());

        _token = tok;
        return _token;
    }

    // ── HTTP helpers ───────────────────────────────────────────────────────────

    private Task<JsonElement> PostAsync(
        string path, JsonObject body,
        bool withAuth = true, Dictionary<string, string>? queryParams = null,
        CancellationToken ct = default)
    {
        var url = BuildUrl(path, queryParams);
        var json = body.ToJsonString();
        return SendAsync(() => new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        }, withAuth, ct);
    }

    private Task<JsonElement> GetAsync(
        string path, Dictionary<string, string>? queryParams = null,
        CancellationToken ct = default)
    {
        var url = BuildUrl(path, queryParams);
        return SendAsync(() => new HttpRequestMessage(HttpMethod.Get, url), withAuth: true, ct);
    }

    private async Task<JsonElement> SendAsync(Func<HttpRequestMessage> newRequest, bool withAuth, CancellationToken ct)
    {
        var (status, responseText) = await SendOnceAsync(newRequest, withAuth, ct);

        if (withAuth && status == HttpStatusCode.Unauthorized)
        {
            if (!string.IsNullOrEmpty(_password))
            {
                _token = "";
                (status, responseText) = await SendOnceAsync(newRequest, withAuth, ct);
            }
            if (status == HttpStatusCode.Unauthorized)
                throw new DigifactAuthException("Digifact rejected the token (401).", (int)status, responseText);
        }

        int code = (int)status;
        if (code is < 200 or > 299)
        {
            var preview = responseText.Length > 300 ? responseText[..300] + "…" : responseText;
            throw new DigifactApiException($"HTTP {code}: {preview}", code, responseText, retryable: code >= 500);
        }

        return JsonDocument.Parse(responseText).RootElement.Clone();
    }

    private async Task<(HttpStatusCode Status, string Body)> SendOnceAsync(
        Func<HttpRequestMessage> newRequest, bool withAuth, CancellationToken ct)
    {
        using var request = newRequest();
        if (withAuth)
            request.Headers.Authorization = new AuthenticationHeaderValue(await LoginAsync(ct));

        using var response = await _http.SendAsync(request, ct);
        return (response.StatusCode, await response.Content.ReadAsStringAsync(ct));
    }

    private string BuildUrl(string path, Dictionary<string, string>? queryParams)
    {
        var url = _baseUrl + path;
        if (queryParams is { Count: > 0 })
        {
            var qs = string.Join("&", queryParams.Select(kv =>
                Uri.EscapeDataString(kv.Key) + "=" + Uri.EscapeDataString(kv.Value)));
            url += "?" + qs;
        }
        return url;
    }

    // ── Seller info ────────────────────────────────────────────────────────────

    private async Task<(string Name, string Address)> GetSellerInfoAsync(CancellationToken ct)
    {
        if (!string.IsNullOrEmpty(_sellerName) && !string.IsNullOrEmpty(_sellerAddress))
            return (_sellerName, _sellerAddress);

        try
        {
            var info = await LookupNitAsync(_taxid, ct);
            if (string.IsNullOrEmpty(_sellerName))
                _sellerName = !string.IsNullOrEmpty(info.Name) ? info.Name : $"EMISOR {_taxid}";
            if (string.IsNullOrEmpty(_sellerAddress))
                _sellerAddress = !string.IsNullOrEmpty(info.Address) ? info.Address : "CIUDAD";
        }
        catch (DigifactException)
        {
            if (string.IsNullOrEmpty(_sellerName))
                _sellerName = $"EMISOR {_taxid}";
            if (string.IsNullOrEmpty(_sellerAddress))
                _sellerAddress = "CIUDAD";
        }

        return (_sellerName, _sellerAddress);
    }

    // ── Buyer resolution ───────────────────────────────────────────────────────

    private async Task<JsonObject> ResolveBuyerAsync(BuyerDetails buyer, CancellationToken ct)
    {
        if (buyer.IsConsumidorFinal)
            return DteBuilder.BuyerCf();

        if (buyer.IsCui)
        {
            if (!buyer.NeedsLookup)
                return DteBuilder.BuyerCui(buyer.Nit!, buyer.Name!);

            // CUI auto-lookup
            var cuiDigits = TaxHelper.StripTaxid(buyer.Nit!);
            var cuiInfo = await LookupCuiAsync(cuiDigits, ct);
            return DteBuilder.BuyerCui(
                buyer.Nit!,
                !string.IsNullOrEmpty(cuiInfo.Name) ? cuiInfo.Name : cuiDigits);
        }

        // NIT with explicit details
        if (!buyer.NeedsLookup)
            return DteBuilder.BuyerNit(
                buyer.Nit!, buyer.Name!,
                buyer.Address ?? "CIUDAD",
                buyer.City ?? "01010",
                buyer.District ?? "GUATEMALA",
                buyer.State ?? "GUATEMALA",
                buyer.Country, buyer.Email);

        // NIT auto-lookup
        var digits = TaxHelper.StripTaxid(buyer.Nit!);
        var info = await LookupNitAsync(digits, ct);
        return DteBuilder.BuyerNit(
            digits,
            !string.IsNullOrEmpty(info.Name) ? info.Name : digits,
            !string.IsNullOrEmpty(info.Address) ? info.Address : "CIUDAD",
            !string.IsNullOrEmpty(info.City) ? info.City : "01010",
            !string.IsNullOrEmpty(info.District) ? info.District : "GUATEMALA",
            !string.IsNullOrEmpty(info.State) ? info.State : "GUATEMALA");
    }

    // ── Certify ────────────────────────────────────────────────────────────────

    /// <summary>
    /// Overlay configured <see cref="DigifactOptions.BranchCode"/> /
    /// <see cref="DigifactOptions.BranchName"/> onto <c>Seller.BranchInfo</c> so
    /// callers don't have to plumb branch info through every builder.
    /// </summary>
    private void ApplyBranchInfo(JsonObject payload)
    {
        if (payload["Seller"] is JsonObject seller &&
            seller["BranchInfo"] is JsonObject branch)
        {
            branch["Code"] = _branchCode;
            branch["Name"] = _branchName;
        }
    }

    private async Task<JsonElement> CertifyAsync(
        JsonObject payload, string? internalReference, bool validateInternalReference, CancellationToken ct)
    {
        ApplyBranchInfo(payload);
        if (!string.IsNullOrEmpty(internalReference))
            DteBuilder.ApplyInternalReference(payload, internalReference, validateInternalReference);
        else if (validateInternalReference)
            throw new ArgumentException(
                "ValidateInternalReference requires InternalReference.", nameof(validateInternalReference));

        var data = await PostAsync("/v2/transform/nuc_json", payload, withAuth: true,
            queryParams: new Dictionary<string, string>
            {
                ["TAXID"]    = _paddedTaxid,
                ["FORMAT"]   = "XML|HTML|PDF",
                ["USERNAME"] = _username,
            }, ct: ct);
        return CheckResponse(data);
    }

    private static JsonElement CheckResponse(JsonElement data)
    {
        if (!data.TryGetProperty("code", out var codeProp) || codeProp.ValueKind == JsonValueKind.Null)
            return data;

        string raw = data.GetRawText();
        string apiMessage = ApiMessage(data);
        string msg = apiMessage.Length > 0 ? apiMessage : raw;

        if (IsDuplicateReference(data, codeProp, apiMessage))
            throw new DigifactDuplicateReferenceException(
                $"Internal reference already sent to certify: {msg}", DuplicateReferenceCode, raw);

        if (!TryParseCode(codeProp, out int code))
            throw new DigifactApiException($"API returned an unexpected code {codeProp.GetRawText()}: {raw}", raw: raw);

        if (code == 1)
            return data;

        string fullMsg = $"DTE rejected (code={code}): {msg}";
        if (ClassifyError(msg) is string hint)
            fullMsg += $"\n\nHint: {hint}";

        if (code == 0)
            throw new DigifactValidationException(fullMsg, code, raw);
        throw new DigifactApiException(fullMsg, code, raw);
    }

    private static string ApiMessage(JsonElement data)
    {
        foreach (var key in new[] { "description", "message" })
            if (data.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.String
                && value.GetString() is { Length: > 0 } text)
                return text;
        return "";
    }

    private static bool TryParseCode(JsonElement codeProp, out int code)
    {
        code = 0;
        return codeProp.ValueKind switch
        {
            JsonValueKind.Number => codeProp.TryGetInt32(out code),
            JsonValueKind.String => int.TryParse(codeProp.GetString(), NumberStyles.Integer, CultureInfo.InvariantCulture, out code),
            _ => false,
        };
    }

    private static bool IsDuplicateReference(JsonElement data, JsonElement codeProp, string apiMessage)
    {
        string duplicateCode = DuplicateReferenceCode.ToString(CultureInfo.InvariantCulture);
        if (TextOf(codeProp) == duplicateCode)
            return true;

        string globalCode = data.TryGetProperty("codeError", out var codeError) ? TextOf(codeError) : "";
        string message = apiMessage.ToUpperInvariant();
        return globalCode.ToUpperInvariant().Contains(DuplicateReferenceGlobalCode)
            || message.Contains(duplicateCode)
            || message.Contains(DuplicateReferenceMessage);
    }

    private static string TextOf(JsonElement value) =>
        value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : value.GetRawText();

    private static string? ClassifyError(string message)
    {
        string upper = message.ToUpperInvariant();
        var hints = new[]
        {
            (new[] { "AFILIACIONIVA", "MINIRTU", "RTU" },
             "El NIT del emisor no tiene la afiliación de IVA indicada en su RTU (AfiliacionIVA). " +
             "Verifica que AfiliacionIVA sea GEN, PEQ o EXE según el RTU del emisor."),
            (new[] { "TIPOPERSONERIA" },
             "El valor de TipoPersoneria debe coincidir exactamente con el código registrado en el " +
             "RTU del emisor. Consulta el RTU en portal.sat.gob.gt."),
            (new[] { "SECCION 3.5", "9015", "ID RECEPTOR" },
             "NCRE/NDEB: el receptor del documento origen debe coincidir con el receptor del documento de nota."),
            (new[] { "NAMESPACE_UNKNOWN", "5035" },
             "El complemento CCA requiere que el emisor tenga habilitado el namespace CCA en Digifact. " +
             "Contacta a soporte@digifact.com.gt."),
            (new[] { "FRASES" },
             "Este tipo de DTE no permite las frases indicadas. Para FESP no incluyas TipoFrase/Escenario."),
            (new[] { "FECHAEMISION", "FORMATO DE FECHA" },
             "Verifica el formato de fecha: 'YYYY-MM-DD HH:MM:SS' para cancelaciones, " +
             "o 'YYYY-MM-DDTHH:MM:SS-06:00' para IssuedDateTime."),
        };

        foreach (var (keywords, hint) in hints)
            foreach (var kw in keywords)
                if (upper.Contains(kw))
                    return hint;

        return null;
    }

    // ── Public DTE methods ─────────────────────────────────────────────────────

    /// <summary>
    /// Resolve effective (TipoFrase, CodigoEscenario) for a DTE.
    /// Precedence: per-call override → client global → defaults table.
    /// </summary>
    private (string? Tf, string? Es) ResolveFrase(string docType, string? callTf = null, string? callEs = null)
    {
        var def = DteBuilder.DefaultFrase(docType, _afiliacionIva);
        string? defTf = def?.TipoFrase;
        string? defEs = def?.Escenario;
        return (callTf ?? _tipoFrase ?? defTf, callEs ?? _escenario ?? defEs);
    }

    /// <summary>Emit a DTE invoice (FACT, FCAM, NABN, FESP, RDON, FPEQ, RECI).</summary>
    /// <param name="buyer">
    /// Buyer identifier. Use <c>"CF"</c>, a NIT string (auto-lookup), or a
    /// <see cref="BuyerDetails"/> instance for explicit buyer data.
    /// </param>
    /// <param name="items">Line items.</param>
    /// <param name="opts">Optional document type and other parameters.</param>
    /// <param name="ct">Cancellation token.</param>
    public async Task<DteResult> InvoiceAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items,
        InvoiceOptions? opts = null, CancellationToken ct = default)
    {
        opts ??= new InvoiceOptions();
        var (sellerName, sellerAddress) = await GetSellerInfoAsync(ct);
        var buyerNode = await ResolveBuyerAsync(buyer, ct);
        string docType = opts.DocType.ToUpperInvariant();

        IReadOnlyList<FraseItem>? effFrases;
        string? tf, es;
        if (_frases is not null && opts.TipoFrase is null && opts.Escenario is null)
        {
            effFrases = _frases; tf = null; es = null;
        }
        else
        {
            effFrases = null;
            (tf, es) = ResolveFrase(docType, opts.TipoFrase, opts.Escenario);
        }

        JsonObject payload = docType switch
        {
            "FCAM" => BuildFcam(sellerName, sellerAddress, buyerNode, items, opts, tf, es, effFrases),
            "FESP" => DteBuilder.BuildFesp(_taxid, sellerName, sellerAddress, buyerNode, items, _afiliacionIva),
            "FPEQ" => DteBuilder.BuildFpeq(_taxid, sellerName, sellerAddress, buyerNode, items,
                opts.AmountStr, opts.Observaciones, tipoFrase: tf, escenario: es, frases: effFrases),
            _ => DteBuilder.BuildFact(_taxid, sellerName, sellerAddress, buyerNode, items,
                docType, _afiliacionIva, tipoFrase: tf, escenario: es,
                amountStr: opts.AmountStr, observaciones: opts.Observaciones, frases: effFrases),
        };

        // RDON needs tipoPersoneria
        if (docType == "RDON")
        {
            payload = DteBuilder.BuildRdon(_taxid, sellerName, sellerAddress, buyerNode, items,
                opts.TipoPersoneria ?? _tipoPersoneria, _afiliacionIva,
                opts.AmountStr, opts.Observaciones, frases: effFrases);
        }

        var data = await CertifyAsync(payload, opts.InternalReference, opts.ValidateInternalReference, ct);
        return DteResult.FromJson(data);
    }

    private JsonObject BuildFcam(
        string sellerName, string sellerAddress, JsonObject buyerNode,
        IReadOnlyList<LineItem> items, InvoiceOptions opts, string? tf, string? es,
        IReadOnlyList<FraseItem>? frases = null)
    {
        if (opts.PaymentTerms is null or { Count: 0 })
            throw new DigifactValidationException("PaymentTerms is required for FCAM.");
        return DteBuilder.BuildFcam(_taxid, sellerName, sellerAddress, buyerNode, items,
            opts.PaymentTerms, _afiliacionIva, tipoFrase: tf, escenario: es, frases: frases);
    }

    /// <summary>Emit a CCA (Cobro por Cuenta Ajena) FACT + CCA complemento.</summary>
    public Task<DteResult> CcaInvoiceAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, IReadOnlyList<CcaCobro> cobros,
        string? tipoFrase = null, string? escenario = null,
        CancellationToken ct = default) =>
        CcaInvoiceAsync(buyer, items, cobros, NoInternalReference, tipoFrase, escenario, ct);

    /// <summary>
    /// Emit a CCA (Cobro por Cuenta Ajena) FACT + CCA complemento with a Digifact internal
    /// reference (<see cref="InternalReferenceOptions"/>).
    /// </summary>
    public async Task<DteResult> CcaInvoiceAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, IReadOnlyList<CcaCobro> cobros,
        InternalReferenceOptions reference,
        string? tipoFrase = null, string? escenario = null,
        CancellationToken ct = default)
    {
        var (sellerName, sellerAddress) = await GetSellerInfoAsync(ct);
        var buyerNode = await ResolveBuyerAsync(buyer, ct);
        IReadOnlyList<FraseItem>? effFrases;
        string? tf, es;
        if (_frases is not null && tipoFrase is null && escenario is null)
        {
            effFrases = _frases; tf = null; es = null;
        }
        else
        {
            effFrases = null;
            (tf, es) = ResolveFrase("FACT", tipoFrase, escenario);
        }
        var payload = DteBuilder.BuildCca(_taxid, sellerName, sellerAddress, buyerNode, items, cobros,
            _afiliacionIva, tipoFrase: tf, escenario: es, frases: effFrases);
        var data = await CertifyAsync(payload, reference.InternalReference, reference.ValidateInternalReference, ct);
        return DteResult.FromJson(data);
    }

    /// <summary>
    /// Emit a combustible (fuel) FACT invoice.
    /// <para>
    /// <see cref="FuelLineItem"/>s with <c>PetroleoAmount &gt; 0</c> receive two Tax entries
    /// (IVA + PETROLEO). Items with <c>PetroleoAmount == 0</c> are regular IVA-only items.
    /// Common <c>PetroleoCode</c> values: "1" = SUPER, "2" = REGULAR, "4" = DIESEL.
    /// </para>
    /// <para>
    /// Fuel sold under the Decreto 22-2026 exemption uses <see cref="FuelExemptCodes"/> instead:
    /// <c>Price</c> is the pump price without IVA or IDP, <c>PetroleoAmount</c> is not needed,
    /// and frases 9/23 and 4/38 are added automatically.
    /// </para>
    /// <para>
    /// <paramref name="frases"/> is an explicit list of TipoFrase/Escenario pairs and is
    /// mutually exclusive with <paramref name="tipoFrase"/>/<paramref name="escenario"/>.
    /// The SAT fuel subsidy has ended, so nothing subsidy-related is ever sent on its own.
    /// If you are still dispatching inventory bought under the subsidy scheme, pass the
    /// frases yourself:
    /// <code>
    /// frases: new[] { new FraseItem("1", "1"), new FraseItem("9", "18"), new FraseItem("9", "19") }
    /// </code>
    /// </para>
    /// </summary>
    public Task<DteResult> FuelInvoiceAsync(
        BuyerDetails buyer, IReadOnlyList<FuelLineItem> items,
        string? tipoFrase = null, string? escenario = null,
        IReadOnlyList<FraseItem>? frases = null,
        CancellationToken ct = default) =>
        FuelInvoiceAsync(buyer, items, NoInternalReference, tipoFrase, escenario, frases, ct);

    /// <summary>
    /// Emit a combustible (fuel) FACT invoice with a Digifact internal reference
    /// (<see cref="InternalReferenceOptions"/>). Items and frases work as in the overload without it.
    /// </summary>
    public async Task<DteResult> FuelInvoiceAsync(
        BuyerDetails buyer, IReadOnlyList<FuelLineItem> items,
        InternalReferenceOptions reference,
        string? tipoFrase = null, string? escenario = null,
        IReadOnlyList<FraseItem>? frases = null,
        CancellationToken ct = default)
    {
        if (frases is not null && (tipoFrase is not null || escenario is not null))
            throw new DigifactValidationException(
                "Frases and TipoFrase/Escenario are mutually exclusive; use one or the other.");

        // Resolve effective frases: per-call → constructor → legacy TipoFrase/Escenario
        IReadOnlyList<FraseItem>? effFrases;
        string? effTf, effEs;
        if (frases is not null) { effFrases = frases; effTf = null; effEs = null; }
        else if (_frases is not null) { effFrases = _frases; effTf = null; effEs = null; }
        else { effFrases = null; (effTf, effEs) = ResolveFrase("FACT", tipoFrase, escenario); }

        var (sellerName, sellerAddress) = await GetSellerInfoAsync(ct);
        var buyerNode = await ResolveBuyerAsync(buyer, ct);
        var resolved = ApplyPetroleoRates(items);
        var payload = DteBuilder.BuildFactCombustible(_taxid, sellerName, sellerAddress, buyerNode, resolved,
            _afiliacionIva, tipoFrase: effTf, escenario: effEs,
            frases: effFrases);
        var data = await CertifyAsync(payload, reference.InternalReference, reference.ValidateInternalReference, ct);
        return DteResult.FromJson(data);
    }

    private IReadOnlyList<FuelLineItem> ApplyPetroleoRates(IReadOnlyList<FuelLineItem> items)
    {
        var result = new List<FuelLineItem>(items.Count);
        foreach (var item in items)
        {
            if (!string.IsNullOrEmpty(item.PetroleoCode) && item.PetroleoAmount == 0m && !item.IsExempt)
            {
                if (!_petroleoRates.TryGetValue(item.PetroleoCode, out var rate))
                    throw new DigifactValidationException(
                        $"Item '{item.Description}' has PetroleoCode='{item.PetroleoCode}' "
                        + "but no PetroleoAmount and no matching rate in PetroleoRates.");
                result.Add(item with { PetroleoAmount = rate });
            }
            else
            {
                result.Add(item);
            }
        }
        return result;
    }

    /// <summary>Emit a NCRE (Nota de Crédito).</summary>
    public Task<DteResult> CreditNoteAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, OriginDoc origin, string reason,
        string? tipoFrase = null, string? escenario = null,
        CancellationToken ct = default) =>
        CreditNoteAsync(buyer, items, origin, reason, NoInternalReference, tipoFrase, escenario, ct);

    /// <summary>
    /// Emit a NCRE (Nota de Crédito) with a Digifact internal reference (<see cref="InternalReferenceOptions"/>).
    /// </summary>
    public async Task<DteResult> CreditNoteAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, OriginDoc origin, string reason,
        InternalReferenceOptions reference,
        string? tipoFrase = null, string? escenario = null,
        CancellationToken ct = default)
    {
        var (sellerName, sellerAddress) = await GetSellerInfoAsync(ct);
        var buyerNode = await ResolveBuyerAsync(buyer, ct);
        IReadOnlyList<FraseItem>? effFrases;
        string? tf, es;
        if (_frases is not null && tipoFrase is null && escenario is null)
        {
            effFrases = _frases; tf = null; es = null;
        }
        else
        {
            effFrases = null;
            (tf, es) = ResolveFrase("NCRE", tipoFrase, escenario);
        }
        var payload = DteBuilder.BuildNcre(_taxid, sellerName, sellerAddress, buyerNode, items,
            origin, reason, _afiliacionIva, tipoFrase: tf, escenario: es, frases: effFrases);
        var data = await CertifyAsync(payload, reference.InternalReference, reference.ValidateInternalReference, ct);
        return DteResult.FromJson(data);
    }

    /// <summary>Emit a NDEB (Nota de Débito).</summary>
    public Task<DteResult> DebitNoteAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, OriginDoc origin, string reason,
        string? tipoFrase = null, string? escenario = null,
        CancellationToken ct = default) =>
        DebitNoteAsync(buyer, items, origin, reason, NoInternalReference, tipoFrase, escenario, ct);

    /// <summary>
    /// Emit a NDEB (Nota de Débito) with a Digifact internal reference (<see cref="InternalReferenceOptions"/>).
    /// </summary>
    public async Task<DteResult> DebitNoteAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, OriginDoc origin, string reason,
        InternalReferenceOptions reference,
        string? tipoFrase = null, string? escenario = null,
        CancellationToken ct = default)
    {
        var (sellerName, sellerAddress) = await GetSellerInfoAsync(ct);
        var buyerNode = await ResolveBuyerAsync(buyer, ct);
        IReadOnlyList<FraseItem>? effFrases;
        string? tf, es;
        if (_frases is not null && tipoFrase is null && escenario is null)
        {
            effFrases = _frases; tf = null; es = null;
        }
        else
        {
            effFrases = null;
            (tf, es) = ResolveFrase("NDEB", tipoFrase, escenario);
        }
        var payload = DteBuilder.BuildNdeb(_taxid, sellerName, sellerAddress, buyerNode, items,
            origin, reason, _afiliacionIva, tipoFrase: tf, escenario: es, frases: effFrases);
        var data = await CertifyAsync(payload, reference.InternalReference, reference.ValidateInternalReference, ct);
        return DteResult.FromJson(data);
    }

    /// <summary>
    /// Emit a NEV (Nota de Envío) with the goods transport complement (TRASMER).
    /// </summary>
    /// <param name="buyer">NIT, CUI or explicit buyer; Digifact rejects <c>"CF"</c> for NEV.</param>
    /// <param name="items">Goods being transported.</param>
    /// <param name="transport">Transport data; every field is required.</param>
    /// <param name="reference">Optional Digifact internal reference.</param>
    /// <param name="ct">Cancellation token.</param>
    public async Task<DteResult> DeliveryNoteAsync(
        BuyerDetails buyer, IReadOnlyList<LineItem> items, TransportDetails transport,
        InternalReferenceOptions? reference = null, CancellationToken ct = default)
    {
        var missing = transport.ToFields().Where(f => string.IsNullOrEmpty(f.Value)).Select(f => f.Field).ToList();
        if (missing.Count > 0)
            throw new DigifactValidationException($"transport is missing: {string.Join(", ", missing)}");

        reference ??= NoInternalReference;
        var (sellerName, sellerAddress) = await GetSellerInfoAsync(ct);
        var buyerNode = await ResolveBuyerAsync(buyer, ct);
        var payload = DteBuilder.BuildNev(
            _taxid, sellerName, sellerAddress, buyerNode, items, transport, _afiliacionIva);
        var data = await CertifyAsync(payload, reference.InternalReference, reference.ValidateInternalReference, ct);
        return DteResult.FromJson(data);
    }

    // ── Endoso Electrónico ─────────────────────────────────────────────────────

    /// <summary>
    /// Endorse (cede) a certified FCAM to an assignee. Keep <c>documentGuid</c> and <c>enrolledTimeStamp</c>
    /// from the response: the other endorsement methods need them.
    /// Digifact only offers it in the test environment so far.
    /// </summary>
    /// <param name="authNumber">Authorization UUID of the FCAM.</param>
    /// <param name="assigneeId">NIT or CUI of the assignee (cesionario).</param>
    /// <param name="assigneeName">Name of the assignee.</param>
    /// <param name="contractNumber">Optional contract number.</param>
    /// <param name="contractType">Optional contract type.</param>
    /// <param name="ct">Cancellation token.</param>
    public async Task<JsonElement> EndorseAsync(
        string authNumber, string assigneeId, string assigneeName,
        string? contractNumber = null, string? contractType = null, CancellationToken ct = default)
    {
        var (sellerName, _) = await GetSellerInfoAsync(ct);
        var data = new JsonObject
        {
            ["NitCedente"]            = _taxid,
            ["NombreCedente"]         = sellerName,
            ["IdCesionario"]          = assigneeId,
            ["NombreCesionario"]      = assigneeName,
            ["NumeroAutorizacionDTE"] = authNumber,
        };
        if (!string.IsNullOrEmpty(contractNumber))
            data["NumeroContrato"] = contractNumber;
        if (!string.IsNullOrEmpty(contractType))
            data["TipoContrato"] = contractType;
        return await EndorsementAsync("EMIT", data, ct);
    }

    /// <summary>Confirm the payment of an endorsement.</summary>
    /// <param name="documentGuid">GUID of the endorsement, not of the DTE.</param>
    /// <param name="enrolledAt"><c>enrolledTimeStamp</c> of the endorsement.</param>
    /// <param name="ct">Cancellation token.</param>
    public Task<JsonElement> ConfirmEndorsementPaymentAsync(
        string documentGuid, string enrolledAt, CancellationToken ct = default) =>
        EndorsementAsync("VALIDATE", EndorsementRef(documentGuid, enrolledAt), ct);

    /// <summary>Cancel an endorsement.</summary>
    /// <param name="documentGuid">GUID of the endorsement, not of the DTE.</param>
    /// <param name="enrolledAt"><c>enrolledTimeStamp</c> of the endorsement.</param>
    /// <param name="reason">Reason for the cancellation.</param>
    /// <param name="ct">Cancellation token.</param>
    public Task<JsonElement> CancelEndorsementAsync(
        string documentGuid, string enrolledAt, string reason, CancellationToken ct = default)
    {
        var data = EndorsementRef(documentGuid, enrolledAt);
        data["MotivoAnulacion"] = reason;
        return EndorsementAsync("CANCEL", data, ct);
    }

    /// <summary>Get an endorsement and its signed XML.</summary>
    /// <param name="documentGuid">GUID of the endorsement, not of the DTE.</param>
    /// <param name="enrolledAt"><c>enrolledTimeStamp</c> of the endorsement; its date part is enough.</param>
    /// <param name="ct">Cancellation token.</param>
    public async Task<JsonElement> GetEndorsementAsync(
        string documentGuid, string enrolledAt, CancellationToken ct = default) =>
        CheckResponse(await GetAsync("/Endoso/", new Dictionary<string, string>
        {
            ["documentGuid"] = documentGuid,
            ["fecha"]        = enrolledAt.Split('T', ' ')[0],
        }, ct));

    private JsonObject EndorsementRef(string documentGuid, string enrolledAt) => new()
    {
        ["DocumentGUID"] = documentGuid,
        ["TaxIdCedente"] = _taxid,
        ["FechaHora"]    = enrolledAt,
    };

    private async Task<JsonElement> EndorsementAsync(string operation, JsonObject data, CancellationToken ct) =>
        CheckResponse(await PostAsync(
            "/Endoso", new JsonObject { ["Operacion"] = operation, ["EndosoData"] = data }, ct: ct));

    /// <summary>
    /// Cancel a DTE.
    /// </summary>
    /// <param name="authNumber">Authorization UUID of the DTE to cancel.</param>
    /// <param name="receiverId">Receiver ID (NIT/CUI or <c>"CF"</c>) of the original DTE.</param>
    /// <param name="issueDateTime">Format "YYYY-MM-DD HH:MM:SS".</param>
    /// <param name="reason">Reason for the cancellation.</param>
    /// <param name="ct">Cancellation token.</param>
    public async Task<JsonElement> CancelAsync(
        string authNumber, string receiverId, string issueDateTime,
        string reason = "Anulación", CancellationToken ct = default) =>
        await PostAsync("/CancelFelGT", new JsonObject
        {
            ["Taxid"]                       = _taxid,
            ["Autorizacion"]                = authNumber,
            ["IdReceptor"]                  = receiverId,
            ["FechaEmisionDocumentoAnular"] = issueDateTime,
            ["MotivoAnulacion"]             = reason,
            ["Username"]                    = _username,
        }, ct: ct);

    /// <summary>
    /// Create a total credit note (anulación by NCRE total).
    /// </summary>
    /// <param name="authNumber">Authorization UUID of the original DTE.</param>
    /// <param name="issueDateTime">Format "YYYY-MM-DD HH:MM:SS".</param>
    /// <param name="reason">Reason for the credit note.</param>
    /// <param name="reference">Optional internal reference.</param>
    /// <param name="ct">Cancellation token.</param>
    public async Task<JsonElement> CreditNoteTotalAsync(
        string authNumber, string issueDateTime,
        string reason = "Nota de crédito total", string reference = "",
        CancellationToken ct = default) =>
        CheckResponse(await PostAsync("/cert/ncredtotal", new JsonObject
        {
            ["Staxid"]            = _taxid,
            ["Authnumber"]        = authNumber,
            ["FechaEmision"]      = issueDateTime,
            ["MotivoAjuste"]      = reason,
            ["ReferenciaInterna"] = reference,
            ["Formatos"]          = "xml|html|pdf",
            ["Username"]          = _username,
        }, ct: ct));

    // ── Query methods ──────────────────────────────────────────────────────────

    /// <summary>Look up a NIT via SAT's SHARED_GETINFONITcom service.</summary>
    public async Task<NitInfo> LookupNitAsync(string nit, CancellationToken ct = default)
    {
        var digits = TaxHelper.StripTaxid(nit);
        if (_nitCache.TryGetValue(digits, out var cached))
            return cached;

        var data = await GetAsync("/Shared", new Dictionary<string, string>
        {
            ["COUNTRY"]  = "GT",
            ["TAXID"]    = _paddedTaxid,
            ["DATA1"]    = "SHARED_GETINFONITcom",
            ["DATA2"]    = $"NIT|{digits}",
            ["USERNAME"] = _username,
        }, ct);

        var info = ParseNitResponse(digits, data);
        if (string.IsNullOrEmpty(info.Name))
            throw new DigifactNitNotFoundException($"NIT '{nit}' not found or returned empty name.");

        _nitCache[digits] = info;
        return info;
    }

    private static NitInfo ParseNitResponse(string nit, JsonElement data)
    {
        var empty = new NitInfo(nit, "", "CIUDAD", "01010", "GUATEMALA", "GUATEMALA");

        if (data.ValueKind == JsonValueKind.Null || data.ValueKind == JsonValueKind.Undefined)
            return empty;

        // Unwrap envelope: {"RESPONSE": [...]}
        if (data.TryGetProperty("RESPONSE", out var responseList))
        {
            if (responseList.ValueKind == JsonValueKind.Array && responseList.GetArrayLength() > 0)
                return ParseNitResponse(nit, responseList[0]);
            return empty;
        }

        // Array → recurse into first element
        if (data.ValueKind == JsonValueKind.Array)
        {
            if (data.GetArrayLength() > 0)
                return ParseNitResponse(nit, data[0]);
            return empty;
        }

        // Object row — try various casing conventions
        return new NitInfo(
            Nit: nit,
            Name: GetStr(data, "", "NOMBRE", "nombre", "Name", "name"),
            Address: GetStr(data, "CIUDAD", "Direccion", "direccion", "Address", "address"),
            City: "01010",
            District: GetStr(data, "GUATEMALA", "MUNICIPIO", "Municipio", "municipio", "district"),
            State: GetStr(data, "GUATEMALA", "DEPARTAMENTO", "Departamento", "departamento", "state")
        );
    }

    private static string GetStr(JsonElement el, params string[] keys)
        => GetStr(el, "", keys);

    private static string GetStr(JsonElement el, string fallback, params string[] keys)
    {
        foreach (var key in keys)
            if (el.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String)
            {
                var s = v.GetString()?.Trim() ?? "";
                if (!string.IsNullOrEmpty(s))
                    return s;
            }
        return fallback;
    }

    /// <summary>Look up a CUI (DPI) via SAT's SHARED_GETINFOCUI service.</summary>
    public async Task<CuiInfo> LookupCuiAsync(string cui, CancellationToken ct = default)
    {
        var digits = TaxHelper.StripTaxid(cui);
        if (_cuiCache.TryGetValue(digits, out var cached))
            return cached;

        var data = await GetAsync("/Shared", new Dictionary<string, string>
        {
            ["COUNTRY"]  = "GT",
            ["TAXID"]    = _paddedTaxid,
            ["DATA1"]    = "SHARED_GETINFOCUI",
            ["DATA2"]    = $"CUI|{digits}",
            ["USERNAME"] = _username,
        }, ct);

        var info = ParseCuiResponse(digits, data);
        if (string.IsNullOrEmpty(info.Name))
            throw new DigifactNitNotFoundException($"CUI '{cui}' not found or returned empty name.");

        _cuiCache[digits] = info;
        return info;
    }

    private static CuiInfo ParseCuiResponse(string cui, JsonElement data)
    {
        var empty = new CuiInfo(cui, "", "");

        if (data.ValueKind == JsonValueKind.Null || data.ValueKind == JsonValueKind.Undefined)
            return empty;

        // Unwrap envelope: {"RESPONSE": [...]}
        if (data.TryGetProperty("RESPONSE", out var responseList))
        {
            if (responseList.ValueKind == JsonValueKind.Array && responseList.GetArrayLength() > 0)
                return ParseCuiResponse(cui, responseList[0]);
            return empty;
        }

        // Array → recurse into first element
        if (data.ValueKind == JsonValueKind.Array)
        {
            if (data.GetArrayLength() > 0)
                return ParseCuiResponse(cui, data[0]);
            return empty;
        }

        // Object row — NOMBRE arrives as "NOMBRES , APELLIDOS" (RENAP format)
        return new CuiInfo(
            Cui: cui,
            Name: NormalizeCuiName(GetStr(data, "", "NOMBRE", "nombre", "Name", "name")),
            Status: GetStr(data, "", "STATUS", "status")
        );
    }

    /// <summary>
    /// Tidy spacing only — SAT's "APELLIDOS, NOMBRES" string is kept verbatim otherwise.
    /// <para>
    /// The comma is deliberately preserved: it is how SAT delimits surnames from given
    /// names, and commas already reach the DTE unharmed via NIT names such as "A3 CLOUD
    /// TECHNOLOGIES, SOCIEDAD DE EMPRENDIMIENTO". Reordering is not attempted either — at
    /// least one real production record arrives with its two sides swapped at
    /// the source, so no rule could straighten every case.
    /// </para>
    /// </summary>
    private static string NormalizeCuiName(string name) =>
        string.Join(", ", name.Split(',')
                              .Select(part => string.Join(' ',
                                  part.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)))
                              .Where(part => part.Length > 0));

    /// <summary>Get DTE info via SHARED_GETDTEINFO.</summary>
    public Task<JsonElement> GetDteInfoAsync(string authNumber, CancellationToken ct = default) =>
        GetAsync("/Shared", new Dictionary<string, string>
        {
            ["COUNTRY"]  = "GT",
            ["TAXID"]    = _paddedTaxid,
            ["DATA1"]    = "SHARED_GETDTEINFO",
            ["DATA2"]    = $"AUTHNUMBER|{authNumber}",
            ["USERNAME"] = _username,
        }, ct);

    /// <summary>
    /// Find the DTEs certified with an internal reference on a given day (SHARED_GETDTEINFO_BY_INTERNALID).
    /// </summary>
    /// <param name="reference">Internal reference sent as <see cref="InvoiceOptions.InternalReference"/>.</param>
    /// <param name="issuedOn">Issue date in <c>"YYYY-MM-DD"</c> format.</param>
    /// <param name="ct">Cancellation token.</param>
    /// <returns>
    /// The <c>RESPONSE</c> rows (<c>GUID</c>, <c>SERIE</c>, <c>NUMERO</c>, <c>ESTATUS</c>…), or an empty
    /// list when Digifact has no DTE with that reference on that day.
    /// </returns>
    public async Task<IReadOnlyList<JsonElement>> FindByInternalReferenceAsync(
        string reference, string issuedOn, CancellationToken ct = default)
    {
        var data = await GetAsync("/Shared", new Dictionary<string, string>
        {
            ["COUNTRY"]  = "GT",
            ["TAXID"]    = _paddedTaxid,
            ["DATA1"]    = "SHARED_GETDTEINFO_BY_INTERNALID",
            ["DATA2"]    = $"REFERENCIA_INTERNA|{reference}|ISSUEDDATE|{issuedOn}",
            ["USERNAME"] = _username,
        }, ct);

        if (data.ValueKind != JsonValueKind.Object
            || !data.TryGetProperty("RESPONSE", out var rows)
            || rows.ValueKind != JsonValueKind.Array)
            return Array.Empty<JsonElement>();
        return rows.EnumerateArray().Where(row => row.ValueKind == JsonValueKind.Object).ToList();
    }

    /// <inheritdoc cref="FindByInternalReferenceAsync(string, string, CancellationToken)"/>
    /// <param name="reference">Internal reference sent as <see cref="InvoiceOptions.InternalReference"/>.</param>
    /// <param name="issuedOn">Issue date.</param>
    /// <param name="ct">Cancellation token.</param>
    public Task<IReadOnlyList<JsonElement>> FindByInternalReferenceAsync(
        string reference, DateOnly issuedOn, CancellationToken ct = default) =>
        FindByInternalReferenceAsync(reference, issuedOn.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), ct);

    /// <summary>Retrieve a DTE document.</summary>
    public Task<JsonElement> GetDteAsync(string authNumber, string format = "JSON", CancellationToken ct = default) =>
        GetAsync("/GetDocument", new Dictionary<string, string>
        {
            ["AUTHNUMBER"] = authNumber,
            ["TAXID"]      = _paddedTaxid,
            ["FORMAT"]     = format,
            ["USERNAME"]   = _username,
        }, ct);

    // ── IDisposable ────────────────────────────────────────────────────────────

    /// <inheritdoc/>
    public void Dispose()
    {
        if (_ownsHttpClient)
            _http.Dispose();
    }
}
