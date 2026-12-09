module tb;
  logic clk = 0, rst_n = 0;
  logic ready = 0, write = 0, choose = 0, loop = 0, abort = 0, fatal = 0;
  logic entered, selected, pulse, out_set;
  logic [3:0] saved, out_next, q_data, p_data = 0;
  logic q_vld, q_rdy = 0, p_vld = 0, p_rdy;
  logic state_set_o;
  logic [2:0] state_next_o, state_val_o;
  logic go = 0, again = 0, only_move;
  logic action_go = 0, action_retry = 0, act_en = 0, unrelated = 0, fired, action_external_set;
  logic [3:0] action_external_next, action_independent, expected_independent = 0;
  logic action_state_set, action_state_next, action_state_val;
  logic only_next, only_val;
  logic [3:0] expected_saved = 0;

  drives dut (.*);
  move_only observer (.clk, .rst_n, .go, .again,
    .state_set_o(only_move), .state_next_o(only_next), .state_val_o(only_val));
  always #5 clk = ~clk;
  action_only action_dut (.clk, .rst_n, .go(action_go), .retry(action_retry), .act_en, .unrelated,
    .fired, .external_set(action_external_set), .external_next(action_external_next),
    .independent(action_independent), .state_set_o(action_state_set),
    .state_next_o(action_state_next), .state_val_o(action_state_val));

  task automatic step;
    @(posedge clk); #1;
  endtask

  task automatic round(input logic w, c);
    ready = 0; write = w; choose = c; loop = 1;
    #1;
    if (state_set_o !== 0 || out_set !== 0 || entered !== 0 || selected !== 0)
      $fatal(1, "independent wait predicate did not block write");
    ready = 1; #1;
    if (state_set_o !== 1 || entered !== 1 || selected !== 1 || out_set !== (w === 1'b1))
      $fatal(1, "conditional write or independent post-join condition failed w=%b c=%b", w, c);
    if (w === 1'b1) begin
      expected_saved = c === 1'b1 ? 4'd5 : 4'd6;
      if (out_next !== expected_saved) $fatal(1, "nested conditional value failed");
    end
    step;
    if (saved !== expected_saved) $fatal(1, "Dff updated incorrectly");
    #1;
    if (state_set_o !== 0 || out_set !== 0 || entered !== 0)
      $fatal(1, "previous await predicate leaked into RUN");
    ready = 0; loop = 1; #1;
    if (state_set_o !== 1 || pulse !== 1 || state_next_o !== state_val_o || out_set !== 0)
      $fatal(1, "true self-loop lost move or gained a write");
    step; loop = 0; #1;
    if (state_set_o !== 1 || pulse !== 0 || out_set !== 0)
      $fatal(1, "normal RUN exit failed");
    step;
    if (q_vld !== 1 || q_data !== expected_saved || state_set_o !== 0)
      $fatal(1, "push did not hold the saved Dff value");
    write = 1; choose = ~c;
    step;
    if (q_vld !== 1 || out_set !== 0 || q_data !== expected_saved)
      $fatal(1, "push residency executed a conditional write");
    q_rdy = 1; #1;
    if (state_set_o !== 1) $fatal(1, "push handshake lost move");
    step; q_rdy = 0;
    if (p_rdy !== 1 || state_set_o !== 0) $fatal(1, "pop residency failed");
    p_data = 9; p_vld = 1; #1;
    if (out_set !== 1 || out_next !== 9 || state_set_o !== 1)
      $fatal(1, "pop result or fresh segment predicate failed");
    step; p_vld = 0;
    if (out_set !== 0 || state_set_o !== 0)
      $fatal(1, "pop conditional write persisted after move");
  endtask

  task automatic action_round(input logic g, r, a, u);
    action_go = g; action_retry = r; act_en = a; unrelated = u;
    #1;
    if (action_state_set !== ((g | r) === 1'b1) || fired !== ((g | r) === 1'b1))
      $fatal(1, "action-only branches changed wait or unconditional pulse");
    if (action_external_set !== (((g | r) === 1'b1) && (a === 1'b1)))
      $fatal(1, "external write condition changed");
    if (action_external_set && action_external_next !== 3)
      $fatal(1, "external write value changed");
    if ((g | r) === 1'b1) expected_independent = u === 1'b1 ? 9 : 4;
    step;
    if (action_independent !== expected_independent)
      $fatal(1, "independent Dff inherited action condition");
    action_go = 0; action_retry = 0; #1;
    if (action_external_set !== 0 || fired !== 0 || action_state_set !== 0)
      $fatal(1, "action-only self-loop leaked writes while waiting");
  endtask

  initial begin
    step; rst_n = 1; step;
    if (state_set_o !== 0 || only_move !== 0) $fatal(1, "reset emitted a move");
    go = 1; #1;
    if (only_move !== 1 || only_next !== 1) $fatal(1, "action-free move disappeared");
    step;
    if (only_move !== 0 || only_val !== 1) $fatal(1, "action-free residency emitted move");
    go = 0; again = 1; #1;
    if (only_move !== 1 || only_next !== only_val) $fatal(1, "action-free self-loop disappeared");
    step; again = 0; #1;
    if (only_move !== 1 || only_next !== 0) $fatal(1, "action-free return lost move");
    step;
    if (only_move !== 0) $fatal(1, "action-free idle emitted move");

    round(0, 0); round(0, 1); round(1, 0); round(1, 1);

    for (int g = 0; g < 2; g++) begin
      for (int r = 0; r < 2; r++) begin
        for (int a = 0; a < 2; a++) begin
          action_round(g[0], r[0], a[0], 0);
          action_round(g[0], r[0], a[0], 1);
        end
      end
    end

    // Both escape levels win over a ready push; the outer one wins the write.
    ready = 1; write = 1; choose = 1; step;
    ready = 0; loop = 0; step;
    if (q_vld !== 1) $fatal(1, "escape source did not reach SEND");
    abort = 1; fatal = 1; q_rdy = 1; #1;
    if (q_vld !== 0 || state_set_o !== 1 || out_set !== 1 || out_next !== 15)
      $fatal(1, "outer escape failed to withdraw push or win write");
    step; q_rdy = 0;
    if (out_set !== 0 || state_set_o !== 0) $fatal(1, "fatal catch re-entered itself");
    fatal = 0; abort = 0; #1;
    if (state_set_o !== 1 || out_set !== 0) $fatal(1, "catch return gained write");
    step;

    // An escape must also suppress a simultaneously ready pop and its returned value.
    ready = 1; write = 0; step;
    ready = 0; loop = 0; step;
    q_rdy = 1; step; q_rdy = 0;
    abort = 1; p_vld = 1; write = 1; p_data = 11; #1;
    if (p_rdy !== 0 || state_set_o !== 1 || out_set !== 1 || out_next !== 0)
      $fatal(1, "pop escape read dropped data or failed to clear");
    step; p_vld = 0; abort = 0; #1;
    if (out_set !== 0 || state_set_o !== 1) $fatal(1, "abort return gained write");
    step;

`ifndef VERILATOR
    round(1'bx, 1); round(1'bz, 1);
    round(1, 1'bx); round(1, 1'bz);
    write = 1; choose = 1; ready = 1'bx; #1;
    if (state_set_o !== 0 || out_set !== 0) $fatal(1, "X wait condition became enabled");
    ready = 1'bz; #1;
    if (state_set_o !== 0 || out_set !== 0) $fatal(1, "Z wait condition became enabled");
    ready = 0;
    $deposit(dut.state_val, 3'bxxx); #1;
    if (state_set_o !== 0 || out_set !== 0 || state_next_o !== 0)
      $fatal(1, "invalid state recovery emitted a move or write");
    step;
    if (state_val_o !== 0) $fatal(1, "invalid state did not recover");
    action_round(0, 1, 1'bx, 1);
    action_round(0, 1, 1'bz, 1);
    action_round(1'bx, 0, 1, 0);
    action_round(1'bz, 0, 1, 0);
`endif
    $display("PASS"); $finish;
  end
endmodule
