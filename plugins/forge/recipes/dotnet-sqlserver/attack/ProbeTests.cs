using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using Xunit;

namespace Attack;

public class ProbeTests
{
    private static readonly JsonNode Probes = JsonNode.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "probes.json")))!;

    private static readonly List<Regex> Internals = Probes["expect"]!["noInternals"]!.AsArray()
        .Select(pattern => new Regex(pattern!.GetValue<string>(), RegexOptions.IgnoreCase, TimeSpan.FromSeconds(2)))
        .ToList();

    public static IEnumerable<object[]> Operations() =>
        Harness.Config.Operations.Where(operation => operation.Body is JsonObject && Sender(operation) is not null)
            .Select(operation => new object[] { $"PROBE-{operation.Name}" });

    [Theory]
    [MemberData(nameof(Operations))]
    public async Task Probe(string name)
    {
        var operation = Harness.Config.Operations.First(item => name == $"PROBE-{item.Name}");
        var role = Sender(operation)!;
        foreach (var field in operation.ProbeFields ?? new List<string>())
        {
            foreach (var probe in Values())
            {
                var body = operation.Body!.DeepClone().AsObject();
                body[field] = probe.Value?.DeepClone();
                Check(await Harness.Call(role, operation.Method, operation.OwnPath, body), $"{name}: {field} = {probe.Id}");
            }
        }

        foreach (var extra in Probes["extraFields"]!.AsArray())
        {
            var field = extra!["name"]!.GetValue<string>();
            var body = operation.Body!.DeepClone().AsObject();
            body[field] = extra["value"]?.DeepClone();
            var answer = await Harness.Call(role, operation.Method, operation.OwnPath, body);
            Check(answer, $"{name}: extra field {field}");
            if (!(operation.ServerSet ?? new List<string>()).Contains(field) || answer.Status >= 400)
            {
                continue;
            }

            var stored = TryParse(answer.Text);
            if (stored is not null && stored.ContainsKey(field))
            {
                Assert.False(JsonNode.DeepEquals(stored[field], extra["value"]), $"{name}: the client set the server field {field}");
            }
        }
    }

    private static string? Sender(Operation operation) =>
        operation.Cells.Where(cell => cell.Value != "deny" && cell.Key != "anonymous").Select(cell => cell.Key).FirstOrDefault();

    private static IEnumerable<(string Id, JsonNode? Value)> Values()
    {
        foreach (var probe in Probes["strings"]!.AsArray())
        {
            var repeat = probe!["repeat"]?.GetValue<string>();
            var text = repeat is null
                ? probe["value"]!.GetValue<string>()
                : string.Concat(Enumerable.Repeat(repeat, probe["times"]?.GetValue<int>() ?? 1));
            yield return (probe["id"]!.GetValue<string>(), JsonValue.Create(text));
        }

        foreach (var probe in Probes["numbers"]!.AsArray())
        {
            yield return (probe!["id"]!.GetValue<string>(), probe["value"]);
        }
    }

    private static void Check(Answer answer, string what)
    {
        Assert.True(answer.Status < 500, $"{what}: status {answer.Status}");
        var body = answer.Text.Length > 20000 ? answer.Text[..20000] : answer.Text;
        foreach (var pattern in Internals)
        {
            Assert.False(pattern.IsMatch(body), $"{what}: the response shows internals ({pattern})");
        }
    }

    private static JsonObject? TryParse(string text)
    {
        try
        {
            return JsonNode.Parse(text) as JsonObject;
        }
        catch (System.Text.Json.JsonException)
        {
            return null;
        }
    }
}
