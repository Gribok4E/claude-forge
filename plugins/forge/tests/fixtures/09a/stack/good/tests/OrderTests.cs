public class OrderTests
{
    public void Order_total_is_the_sum_of_its_lines()
    {
        Assert.Equal(3, new Order(1, 2).Total);
    }
}
