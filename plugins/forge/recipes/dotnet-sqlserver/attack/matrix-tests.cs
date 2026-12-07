using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Xunit;

namespace Attack;

public class MatrixTests
{
    public static IEnumerable<object[]> Cells() =>
        Harness.Config.Operations.SelectMany(operation => operation.Cells.Keys.Select(role => new object[] { $"MATRIX {operation.Name} x {role}" }));

    [Theory]
    [MemberData(nameof(Cells))]
    public async Task Matrix(string name)
    {
        var operation = Harness.Config.Operations.First(item => name.StartsWith($"MATRIX {item.Name} x ", System.StringComparison.Ordinal));
        var role = name[$"MATRIX {operation.Name} x ".Length..];
        var cell = operation.Cells[role];
        var own = await Harness.Call(role, operation.Method, operation.OwnPath, operation.Body);
        if (cell == "deny")
        {
            Assert.True(Harness.IsDenied(own), $"{name}: must be denied, got {own.Status}");
            var control = Harness.AllowRole(operation);
            Assert.True(control is not null, $"{name}: a deny cell needs one role with allow as a control");
            var answer = await Harness.Call(control!, operation.Method, operation.OwnPath, operation.Body);
            Assert.True(Harness.IsAllowed(answer), $"{name}: control {control} must be allowed, got {answer.Status}");
            return;
        }

        Assert.True(Harness.IsAllowed(own), $"{name}: must be allowed, got {own.Status}");
        if (cell == "allow")
        {
            return;
        }

        var otherPath = cell == "own" ? operation.OtherPath : operation.OtherTenantPath;
        Assert.True(otherPath is not null, $"{name}: a cell \"{cell}\" needs {(cell == "own" ? "otherPath" : "otherTenantPath")} in attack.json");
        var other = await Harness.Call(role, operation.Method, otherPath!, operation.Body);
        Assert.True(Harness.IsDenied(other), $"{name}: must not reach the record of another {(cell == "own" ? "user" : "tenant")}, got {other.Status}");
    }
}
