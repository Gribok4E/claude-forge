using System;
using System.Linq;
using System.Threading.Tasks;
using Xunit;

namespace Attack;

public static class Race
{
    public static async Task Run(
        string operation,
        Func<int, int, Task<Answer>> request,
        Func<int, Answer[], Task<string?>> invariant,
        Func<int, Task>? prepare = null,
        int parallel = 10,
        int rounds = 5)
    {
        for (var round = 0; round < rounds; round++)
        {
            if (prepare is not null)
            {
                await prepare(round);
            }

            var current = round;
            var answers = await Task.WhenAll(Enumerable.Range(0, parallel).Select(index => request(current, index)));
            Assert.True(answers.All(answer => answer.Status < 500), $"RACE-{operation} round {round}: a request ended with a server error");
            var broken = await invariant(round, answers);
            Assert.True(broken is null, $"RACE-{operation} round {round}: {broken}");
        }
    }
}
