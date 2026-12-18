module tb;
  logic clk = 0, rst_n = 0, go = 0, tx_rdy = 0;
  logic [7:0] data = 0, tx_data, held;
  logic tx_vld, done;
  typed_tx dut (.*);
  always #5 clk = ~clk;

  task automatic step();
    @(posedge clk);
    #1;
  endtask

  initial begin
    step();
    rst_n = 1;
    step();
    if (tx_vld || done) $fatal(1, "not idle");
    data = 8'ha5;
    go = 1;
    step();
    data = 0;
    step();
    if (!tx_vld || held !== 8'ha5 || tx_data !== held || done)
      $fatal(1, "sender lost data during backpressure");
    tx_rdy = 1;
    #1 if (done !== 1'b1) $fatal(1, "completion not aligned with transfer");
    step();
    if (tx_vld || done) $fatal(1, "sent twice while go was high");
    go = 0;
    step();
    $display("PASS");
    $finish;
  end
endmodule
