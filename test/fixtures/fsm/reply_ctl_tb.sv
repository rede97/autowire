// Check index vs mask, registered updates and the one-cycle reply pulse.
module tb;
  import reply_pkg::*;
  logic clk = 1'b0, rst_n = 1'b0, sbmsg_go = 1'b0;
  logic [7:0] sbmsg_rpl;
  logic [15:0] sbmsg_inner;

  reply_ctl dut (.*);
  always #5 clk = ~clk;

  task automatic step();
    @(posedge clk);
    #1;
  endtask

  task automatic request(input logic [7:0] mask, input logic [15:0] next_value);
    sbmsg_go = 1'b1;
    #1 if (sbmsg_rpl !== mask) $fatal(1, "reply %h, expected %h", sbmsg_rpl, mask);
    step();
    if (sbmsg_inner !== next_value || sbmsg_rpl !== '0)
      $fatal(1, "after request: inner %h, reply %h", sbmsg_inner, sbmsg_rpl);
    sbmsg_go = 1'b0;
    step();
  endtask

  initial begin
    step();
    rst_n = 1'b1;
    step();
    if (K_RETRAIN != 6 || K_ACTIVE != 0) $fatal(1, "expected bit indices");
    request(8'h40, 16'h0001);
    request(8'h01, 16'h0100);
    request(8'h40, 16'h0001);
    $display("PASS");
    $finish;
  end
endmodule
