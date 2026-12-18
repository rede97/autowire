// Exercise the vector wrapper, including the packed channel payload.
module tb;
  logic clk = 0, rst_n = 0, tx_rdy = 0;
  logic tx_vld;
  logic [15:0] req = '0, tx_data, rsp, held;
  packet_ctl_wrap dut (.*);
  always #5 clk = ~clk;

  task automatic step();
    @(posedge clk);
    #1;
  endtask

  initial begin
    if ($bits(packet_pkg::packet_t) != 16) $fatal(1, "wrong packet width");
    step();
    rst_n = 1;
    req = 16'h955a;  // valid, IDLE: no transfer
    step();
    if (held !== 0 || tx_vld || rsp !== 0) $fatal(1, "accepted non-write");
    req = 16'hb55a;  // valid, WRITE, tag 0x15, data 0x5a
    step();
    req = '0;
    repeat (2) begin
      step();
      if (!tx_vld || tx_data !== 16'hb55a || held !== tx_data || rsp !== 0)
        $fatal(1, "payload lost during backpressure");
    end
    tx_rdy = 1;
    #1 if (rsp !== 16'hd55a) $fatal(1, "wrong ACK fields: %h", rsp);
    step();
    if (tx_vld || rsp !== 0 || held !== 16'h355a) $fatal(1, "bad pulse or partial update");
    $display("PASS");
    $finish;
  end
endmodule
