# Forge lessons
<!-- forge-lessons v1. Written only by forge scripts. A line changed by hand is not loaded. -->

L-b2e631 | [build] when two test projects share one database, do give each its own database name | stack=dotnet,sqlserver | role=main,builder | cause=test.shared-state | origin=retro | date=2026-12-06 | seal=f5f9a37e
L-6b7c67 | [build] when a test waits for a result, do poll with a timeout | stack=all | role=main,builder | cause=test.weak | origin=retro | date=2026-12-06 | state=check | check=forbid | a=Thread.Sleep( | b=**/*Tests*/**/*.cs | level=warn | bad=Thread.Sleep(500); | good=await Task.Delay(500, ct); | seal=5118b2b7
L-b0ddda | [spec] when a status field appears, do write every transition | stack=all | role=main | cause=spec.missing-case | origin=retro | date=2026-12-01 | seal=4e4f4868
L-f48e43 | [plan] when a build is slow, do measure the slow step first | stack=all | role=main | cause=none | origin=retro | date=2026-11-01 | state=retired | seal=032595cd
L-90f14b | [build] when a migration file is touched, do check the snapshot | stack=efcore | role=main,builder | cause=design.drift | origin=retro | date=2026-12-06 | trigger=path:**/Migrations/** | seal=293dc63c
S-13 | muted | origin=user | date=2026-12-06 | state=muted | seal=69b5cd7f
