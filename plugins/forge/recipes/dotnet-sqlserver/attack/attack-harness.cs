using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace Attack;

public sealed record Role(Dictionary<string, string> Headers);

public sealed record Operation(
    string Name,
    string Method,
    string OwnPath,
    string? OtherPath,
    string? OtherTenantPath,
    JsonNode? Body,
    Dictionary<string, string> Cells,
    List<string>? ProbeFields,
    List<string>? ServerSet);

public sealed record AttackConfig(Dictionary<string, Role> Roles, List<Operation> Operations);

public sealed record Answer(int Status, string Text);

public static class Harness
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };
    private static readonly HttpClient Client = new(new HttpClientHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(15) };
    private static readonly Lazy<AttackConfig> Loaded = new(Load);

    public static AttackConfig Config => Loaded.Value;

    public static async Task<Answer> Call(string role, string method, string path, JsonNode? body)
    {
        using var request = new HttpRequestMessage(new HttpMethod(method), new Uri(Guard.BaseUrl(), path));
        foreach (var header in Config.Roles[role].Headers)
        {
            request.Headers.TryAddWithoutValidation(header.Key, header.Value);
        }

        if (body is not null)
        {
            request.Content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
        }

        using var response = await Client.SendAsync(request);
        return new Answer((int)response.StatusCode, await response.Content.ReadAsStringAsync());
    }

    public static bool IsDenied(Answer answer) =>
        answer.Status is (int)HttpStatusCode.Unauthorized or (int)HttpStatusCode.Forbidden or (int)HttpStatusCode.NotFound;

    public static bool IsAllowed(Answer answer) => answer.Status is >= 200 and < 400;

    public static string? AllowRole(Operation operation) =>
        operation.Cells.Where(cell => cell.Value == "allow").Select(cell => cell.Key).FirstOrDefault();

    private static AttackConfig Load()
    {
        Guard.AssertLocalTarget();
        var text = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "attack.json"));
        return JsonSerializer.Deserialize<AttackConfig>(text, Json) ?? throw new InvalidOperationException("attack.json is empty");
    }
}
