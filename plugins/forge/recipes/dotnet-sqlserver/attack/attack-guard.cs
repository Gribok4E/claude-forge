using System;
using System.Net;
using System.Text.RegularExpressions;

namespace Attack;

public static class Guard
{
    private const string LocalMode = "local-production";

    public static Uri BaseUrl()
    {
        var url = new Uri(Need("ATTACK_BASE_URL"));
        if (!IsLocalHost(url.Host))
        {
            throw new InvalidOperationException($"attack guard: the host \"{url.Host}\" is not local. The run is stopped.");
        }

        return new Uri(url.GetLeftPart(UriPartial.Authority));
    }

    public static void AssertLocalTarget()
    {
        BaseUrl();
        var database = Need("ATTACK_DB_NAME");
        var disposable = Need("ATTACK_DISPOSABLE_DB");
        if (!string.Equals(database, disposable, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"attack guard: the database \"{database}\" is not the disposable database \"{disposable}\". The run is stopped.");
        }

        var mode = Need("ATTACK_LOCAL_MODE");
        if (!string.Equals(mode, LocalMode, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"attack guard: the mode \"{mode}\" is not \"{LocalMode}\". The run is stopped.");
        }
    }

    public static bool IsLocalHost(string host)
    {
        var name = host.Trim('[', ']').ToLowerInvariant();
        if (name == "localhost")
        {
            return true;
        }

        if (IPAddress.TryParse(name, out var address))
        {
            return IPAddress.IsLoopback(address);
        }

        return Regex.IsMatch(name, "^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$") && !Regex.IsMatch(name, "^[0-9.]+$") && !name.StartsWith("0x", StringComparison.Ordinal);
    }

    private static string Need(string name)
    {
        var value = Environment.GetEnvironmentVariable(name);
        if (string.IsNullOrEmpty(value))
        {
            throw new InvalidOperationException($"attack guard: the environment has no {name}. The run is stopped.");
        }

        return value;
    }
}
