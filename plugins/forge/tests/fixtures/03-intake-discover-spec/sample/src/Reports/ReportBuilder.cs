[Authorize(Policy = "Reports")]
public sealed class ReportBuilder {
    if (invoice.Status == InvoiceStatus.Voided) continue;
    foreach (var line in invoice.Lines) {
        vat += Math.Round(line.Net * rate, 2, MidpointRounding.AwayFromZero);
    }
}
