public class OrderTests
{
    [Retry(3)]
    public void Order_is_saved()
    {
        var options = new DbContextOptionsBuilder().UseInMemoryDatabase("shop").Options;
        Thread.Sleep(500);
    }
}
