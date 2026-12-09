// Behavior check for Escape around one pop / push (docs/state/async-fsm.md §3.7): an
// escape leaves in the cycle its condition holds, withdraws the handshake, drops the
// popped value, and the outer Escape wins over the inner one.
module tb;
  logic clk = 1'b0, rst_n = 1'b0, halt = 1'b0, stop = 1'b0;
  logic q_vld = 1'b0, s_rdy = 1'b0;
  logic [3:0] q_data = 4'h0;
  logic q_rdy, s_vld, halted, stopped;
  logic [3:0] s_data, v;

  esc_one dut (.*);

  always #5 clk = ~clk;

  task automatic step();
    @(posedge clk);
    #1;
  endtask

  initial begin
    step();
    rst_n = 1'b1;
    step();
    // TAKE: rdy is up while no escape holds.
    if (q_rdy !== 1'b1) $fatal(1, "TAKE does not wait for a message");
    // The inner escape wins over a valid message and drops its value.
    stop = 1'b1;
    q_vld = 1'b1;
    q_data = 4'h9;
    #1 if (q_rdy !== 1'b0 || stopped !== 1'b1 || halted !== 1'b0)
      $fatal(1, "stop did not withdraw the pop");
    step();
    q_vld = 1'b0;
    if (v !== 4'h0) $fatal(1, "an escaped pop wrote its value");
    #1 if (stopped !== 1'b0) $fatal(1, "pulse longer than the move");
    stop = 1'b0;
    step();
    // Back in TAKE; the outer escape wins over the inner one.
    if (q_rdy !== 1'b1) $fatal(1, "not back in TAKE after STOP");
    halt = 1'b1;
    stop = 1'b1;
    #1 if (q_rdy !== 1'b0 || halted !== 1'b1 || stopped !== 1'b0)
      $fatal(1, "the outer escape did not win");
    step();
    stop = 1'b0;
    step();
    // Still in HALT: stop alone does not leave it.
    if (q_rdy !== 1'b0) $fatal(1, "HALT left without halt falling");
    halt = 1'b0;
    step();
    // A normal pop latches the value and moves on to SEND.
    q_vld = 1'b1;
    q_data = 4'h6;
    #1 if (q_rdy !== 1'b1 || halted !== 1'b0 || stopped !== 1'b0)
      $fatal(1, "a normal pop looks like an escape");
    step();
    q_vld = 1'b0;
    if (v !== 4'h6 || s_vld !== 1'b1 || s_data !== 4'h6) $fatal(1, "pop value not sent");
    // The escape withdraws the push although the peer is ready.
    stop = 1'b1;
    s_rdy = 1'b1;
    #1 if (s_vld !== 1'b0 || stopped !== 1'b1) $fatal(1, "stop did not withdraw the push");
    step();
    s_rdy = 1'b0;
    if (s_vld !== 1'b0 || q_rdy !== 1'b0) $fatal(1, "not in SEND_STOP");
    stop = 1'b0;
    step();
    // A full round without an escape.
    q_vld = 1'b1;
    q_data = 4'h3;
    step();
    q_vld = 1'b0;
    s_rdy = 1'b1;
    #1 if (s_vld !== 1'b1 || s_data !== 4'h3 || stopped !== 1'b0)
      $fatal(1, "a normal push looks like an escape");
    step();
    s_rdy = 1'b0;
    if (q_rdy !== 1'b1) $fatal(1, "not back in TAKE after SEND");
    $display("PASS");
    $finish;
  end
endmodule
