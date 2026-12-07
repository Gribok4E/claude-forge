using System;
using System.IO;
using System.Linq;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace Attack;

public class RouteDumpTests : IClassFixture<WebApplicationFactory<Program>>
{
    private readonly WebApplicationFactory<Program> _factory;

    public RouteDumpTests(WebApplicationFactory<Program> factory)
    {
        _factory = factory;
    }

    [Fact]
    public void RoutesDump()
    {
        var file = Environment.GetEnvironmentVariable("ATTACK_ROUTE_DUMP") ?? Path.Combine(".dev", "routes.txt");
        var routes = _factory.Services.GetServices<EndpointDataSource>()
            .SelectMany(source => source.Endpoints)
            .OfType<RouteEndpoint>()
            .SelectMany(endpoint =>
            {
                var methods = endpoint.Metadata.GetMetadata<HttpMethodMetadata>()?.HttpMethods ?? Array.Empty<string>();
                var path = "/" + (endpoint.RoutePattern.RawText ?? string.Empty).TrimStart('/');
                return methods.Select(method => $"{method.ToUpperInvariant()} {path}");
            })
            .Distinct()
            .OrderBy(route => route, StringComparer.Ordinal)
            .ToList();
        Assert.NotEmpty(routes);
        var folder = Path.GetDirectoryName(Path.GetFullPath(file));
        if (!string.IsNullOrEmpty(folder))
        {
            Directory.CreateDirectory(folder);
        }

        File.WriteAllLines(file, routes);
    }
}
