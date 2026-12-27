namespace Digifact.Fel;

/// <summary>Goods transport data (TRASMER complement) for <see cref="DigifactClient.DeliveryNoteAsync"/>.</summary>
public sealed class TransportDetails
{
    /// <summary>NIT, CUI or foreign ID of the carrier.</summary>
    public required string CarrierId { get; init; }

    /// <summary><c>"NIT"</c>, <c>"CUI"</c> or <c>"Extranjero"</c>.</summary>
    public required string CarrierIdType { get; init; }

    /// <summary>Name of the carrier.</summary>
    public required string CarrierName { get; init; }

    /// <summary>Vehicle plate.</summary>
    public required string Plate { get; init; }

    /// <summary>Address the goods leave from.</summary>
    public required string OriginAddress { get; init; }

    /// <summary>NIT or CUI of the consignee.</summary>
    public required string ConsigneeId { get; init; }

    /// <summary>Name of the consignee.</summary>
    public required string ConsigneeName { get; init; }

    /// <summary>Address the goods go to.</summary>
    public required string DestinationAddress { get; init; }

    /// <summary>Description and reason of the transport.</summary>
    public required string Reason { get; init; }

    internal IReadOnlyList<(string Field, string Name, string Value)> ToFields() => new[]
    {
        (nameof(CarrierId), "IDTransportista", CarrierId),
        (nameof(CarrierIdType), "TipoDocumentoIdentificacion", CarrierIdType),
        (nameof(CarrierName), "NombreTransportista", CarrierName),
        (nameof(Plate), "Placa", Plate),
        (nameof(OriginAddress), "DireccionProcedencia", OriginAddress),
        (nameof(ConsigneeId), "NITCUIConsignatario", ConsigneeId),
        (nameof(ConsigneeName), "NombreConsignatario", ConsigneeName),
        (nameof(DestinationAddress), "DireccionDestino", DestinationAddress),
        (nameof(Reason), "Motivo", Reason),
    };
}
