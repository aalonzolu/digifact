using System.Text.Json;

namespace Digifact.Fel;

/// <summary>Base exception for all Digifact SDK errors.</summary>
public class DigifactException : Exception
{
    // INT-003 is left out although Digifact's catalogue calls it retryable: it also answers "document not found".
    private static readonly HashSet<string> RetryableCodeErrors =
        new() { "INT-001", "INT-002", "INT-004", "GOV-001", "GOV-002" };

    /// <summary>API error code returned by Digifact, if available.</summary>
    public int? ApiCode { get; }

    /// <summary>Raw response body that triggered the exception, if available.</summary>
    public string? Raw { get; }

    /// <summary>
    /// Whether repeating the same request may succeed: <c>true</c> for HTTP 5xx and transient
    /// global codes, <c>false</c> for rejected documents and other 4xx errors.
    /// </summary>
    public bool Retryable { get; }

    /// <summary>Code from Digifact's global error catalogue (e.g. <c>FEC-001</c>), if the API sent it.</summary>
    public string? CodeError { get; }

    /// <summary>Readable message for <see cref="CodeError"/>, stable across countries.</summary>
    public string? MessageGlobal { get; }

    /// <summary>Detail with the original SAT or Digifact code, e.g. <c>[FEC-001][FEL_INF300] …</c>.</summary>
    public string? DescriptionGlobal { get; }

    /// <summary>Create a new <see cref="DigifactException"/>.</summary>
    /// <param name="message">Human-readable error message.</param>
    /// <param name="apiCode">Optional Digifact API error code.</param>
    /// <param name="raw">Optional raw response body for debugging.</param>
    public DigifactException(string message, int? apiCode = null, string? raw = null)
        : this(message, apiCode, raw, retryable: false) { }

    /// <summary>Create a new <see cref="DigifactException"/>.</summary>
    /// <param name="message">Human-readable error message.</param>
    /// <param name="apiCode">Digifact API error code, if available.</param>
    /// <param name="raw">Raw response body for debugging, if available.</param>
    /// <param name="retryable">Whether repeating the same request may succeed.</param>
    public DigifactException(string message, int? apiCode, string? raw, bool retryable)
        : this(message, apiCode, raw, retryable, GlobalError.Parse(raw)) { }

    private DigifactException(string message, int? apiCode, string? raw, bool retryable, GlobalError global)
        : base(global.AppendTo(message))
    {
        ApiCode = apiCode;
        Raw = raw;
        CodeError = global.Code;
        MessageGlobal = global.Message;
        DescriptionGlobal = global.Description;
        Retryable = retryable || (global.Code is { } code && RetryableCodeErrors.Contains(code));
    }

    private readonly record struct GlobalError(string? Code, string? Message, string? Description)
    {
        public static GlobalError Parse(string? raw)
        {
            if (string.IsNullOrWhiteSpace(raw))
                return default;
            try
            {
                using var document = JsonDocument.Parse(raw);
                var root = document.RootElement;
                return root.ValueKind == JsonValueKind.Object
                    ? new GlobalError(Field(root, "codeError"), Field(root, "messageGlobal"), Field(root, "descriptionGlobal"))
                    : default;
            }
            catch (JsonException)
            {
                return default;
            }
        }

        public string AppendTo(string message) =>
            Code is null ? message : $"{message}\n\n[{Code}] {Message}".TrimEnd();

        private static string? Field(JsonElement root, string name)
        {
            foreach (var property in root.EnumerateObject())
                if (property.Name.Equals(name, StringComparison.OrdinalIgnoreCase)
                    && property.Value.ValueKind == JsonValueKind.String
                    && property.Value.GetString() is { Length: > 0 } text)
                    return text;
            return null;
        }
    }
}
