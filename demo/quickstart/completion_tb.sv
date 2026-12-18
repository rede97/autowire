module tb;
  logic clk = 0, rst_n = 0;
  logic start = 0, ack = 0, fault = 0;
  logic launch, ok, failed;
  completion dut (.*);
  always #5 clk = ~clk;

  task automatic tick();
    @(posedge clk);
    #1;
  endtask

  task automatic request(input logic ack_in, fault_in);
    start = 1;
    #1;
    if ({launch, ok, failed} !== 3'b100) $fatal(1, "expected a single launch");
    tick();
    if ({launch, ok, failed} !== '0) $fatal(1, "result before response");
    tick();
    ack = ack_in;
    fault = fault_in;
    #1;
    $display("ack=%b fault=%b -> ok=%b failed=%b", ack, fault, ok, failed);
    if ({launch, ok, failed} !== (fault_in ? 3'b001 : 3'b010))
      $fatal(1, "wrong completion priority");
    tick();
    ack = 0;
    fault = 0;
    tick();
    if ({launch, ok, failed} !== '0) $fatal(1, "start held high caused a repeat");
    start = 0;
    tick();
  endtask

  initial begin
    tick();
    rst_n = 1;
    request(1, 0);
    request(0, 1);
    request(1, 1);
    $display("PASS");
    $finish;
  end
endmodule
