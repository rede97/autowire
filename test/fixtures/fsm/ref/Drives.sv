package drives_pkg;
  typedef enum logic [2:0] {
    IDLE,
    RUN,
    SEND,
    TAKE,
    ABORT_HOLD,
    FATAL_HOLD
  } drives_state_e;

  typedef struct packed {
    logic IDLE;
    logic RUN;
    logic SEND;
    logic TAKE;
    logic ABORT_HOLD;
    logic FATAL_HOLD;
  } drives_state_flags_t;

  function automatic drives_state_flags_t drives_decode_state(input drives_state_e value);
    drives_state_flags_t flags;
    flags = '0;
    case (value)
      IDLE: flags.IDLE = 1'b1;
      RUN: flags.RUN = 1'b1;
      SEND: flags.SEND = 1'b1;
      TAKE: flags.TAKE = 1'b1;
      ABORT_HOLD: flags.ABORT_HOLD = 1'b1;
      FATAL_HOLD: flags.FATAL_HOLD = 1'b1;
      default: ;
    endcase
    return flags;
  endfunction

  typedef struct packed {
    logic IDLE_to_RUN;
    logic keep_RUN;
    logic TAKE_to_IDLE;
  } drives_move_t;

  typedef struct packed {
    drives_state_flags_t enter;
    drives_state_flags_t leave;
    drives_move_t        move;
  } drives_action_t;

  function automatic drives_action_t drives_build_action(input drives_state_e cur, input drives_state_e nxt, input logic move);
    drives_action_t a;
    a = '0;
    if (move) begin
      a.enter = drives_decode_state(nxt);
      a.leave = drives_decode_state(cur);
      a.move.IDLE_to_RUN = a.leave.IDLE & a.enter.RUN;
      a.move.keep_RUN = a.leave.RUN & a.enter.RUN;
      a.move.TAKE_to_IDLE = a.leave.TAKE & a.enter.IDLE;
    end
    return a;
  endfunction
endpackage

package action_only_pkg;
  typedef enum logic [0:0] {
    START
  } action_only_state_e;

  typedef struct packed {
    logic START;
  } action_only_state_flags_t;

  function automatic action_only_state_flags_t action_only_decode_state(input action_only_state_e value);
    action_only_state_flags_t flags;
    flags = '0;
    case (value)
      START: flags.START = 1'b1;
      default: ;
    endcase
    return flags;
  endfunction

  typedef struct packed {
    action_only_state_flags_t enter;
    action_only_state_flags_t leave;
  } action_only_action_t;

  function automatic action_only_action_t action_only_build_action(input action_only_state_e cur, input action_only_state_e nxt, input logic move);
    action_only_action_t a;
    a = '0;
    if (move) begin
      a.enter = action_only_decode_state(nxt);
      a.leave = action_only_decode_state(cur);
    end
    return a;
  endfunction
endpackage

package move_only_pkg;
  typedef enum logic [0:0] {
    IDLE,
    RUN
  } move_only_state_e;

  typedef struct packed {
    logic IDLE;
    logic RUN;
  } move_only_state_flags_t;

  function automatic move_only_state_flags_t move_only_decode_state(input move_only_state_e value);
    move_only_state_flags_t flags;
    flags = '0;
    case (value)
      IDLE: flags.IDLE = 1'b1;
      RUN: flags.RUN = 1'b1;
      default: ;
    endcase
    return flags;
  endfunction
endpackage

module drives
  import drives_pkg::*;
(
  // clock and reset
  input  logic          clk,
  input  logic          rst_n,
  // ports
  input  logic          ready,
  input  logic          write,
  input  logic          choose,
  input  logic          loop,
  input  logic          abort,
  input  logic          fatal,
  output logic          entered,
  output logic          selected,
  output logic          pulse,
  output logic [3:0]    saved,
  output logic          out_set,
  output logic [3:0]    out_next,
  output logic          q_vld,
  input  logic          q_rdy,
  output logic [3:0]    q_data,
  input  logic          p_vld,
  output logic          p_rdy,
  input  logic [3:0]    p_data,
  // exportState
  output logic          state_set_o,
  output drives_state_e state_next_o,
  output drives_state_e state_val_o
);
  drives_state_e state_val, state_next;
  logic          fn_gate_0, fn_gate_1, esc_abort, state_move;
  /* verilator lint_off UNUSEDSIGNAL */
  drives_action_t action;
  /* verilator lint_on UNUSEDSIGNAL */

  assign fn_gate_0 = drive_functions::gate(1'b1, 1'b0, ready);
  assign fn_gate_1 = drive_functions::gate(1'b1, 1'b0, write);

  // escape gates: a waiting vld / rdy is withdrawn while its gate holds
  assign esc_abort = fatal | abort;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE, RUN, SEND, TAKE, ABORT_HOLD:
        if (fatal) begin
          {state_move, state_next} = {1'b1, FATAL_HOLD};
        end else begin
          unique case (state_val)
            IDLE, RUN, SEND, TAKE:
              if (abort) begin
                {state_move, state_next} = {1'b1, ABORT_HOLD};
              end else begin
                unique case (state_val)
                  IDLE:
                    if (fn_gate_0) begin
                      {state_move, state_next} = {1'b1, RUN};
                    end
                  RUN:
                    if (!ready) begin
                      if (loop) begin
                        {state_move, state_next} = {1'b1, RUN};
                      end else begin
                        {state_move, state_next} = {1'b1, SEND};
                      end
                    end
                  SEND:
                    if (q_rdy) begin
                      {state_move, state_next} = {1'b1, TAKE};
                    end
                  TAKE:
                    if (p_vld) begin
                      {state_move, state_next} = {1'b1, IDLE};
                    end
                  default: ;
                endcase
              end
            ABORT_HOLD:
              if (!abort) begin
                {state_move, state_next} = {1'b1, IDLE};
              end
            default: ;
          endcase
        end
      FATAL_HOLD:
        if (!fatal) begin
          {state_move, state_next} = {1'b1, IDLE};
        end
      default:
        state_next = IDLE;
    endcase
  end

  assign action = drives_pkg::drives_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // entered.pulse()
  assign entered = action.move.IDLE_to_RUN;
  // selected.pulse()
  always_comb begin : comb_selected
    selected = 1'b0;
    if (action.move.IDLE_to_RUN) begin
      if (loop) begin
        selected = 1'b1;
      end
    end
  end
  // pulse.pulse()
  assign pulse = action.move.keep_RUN;
  // saved.set(5) / saved.set(6)
  always_ff @(posedge clk or negedge rst_n) begin : ff_saved
    if (!rst_n) begin
      saved <= 4'h0;
    end else begin
      if (action.move.IDLE_to_RUN) begin
        if (fn_gate_1) begin
          if (choose) begin
            saved <= 4'h5;
          end else begin
            saved <= 4'h6;
          end
        end
      end
    end
  end
  // out.set(5) / out.set(6) / out.set(r) / out.set(0) / out.set(15)
  always_comb begin : comb_out
    out_set  = 1'b0;
    out_next = 4'h0;
    unique case (1'b1)
      action.enter.FATAL_HOLD: begin
        out_set  = 1'b1;
        out_next = 4'hf;
      end
      action.enter.ABORT_HOLD: begin
        out_set  = 1'b1;
        out_next = 4'h0;
      end
      action.move.IDLE_to_RUN:
        if (fn_gate_1) begin
          if (choose) begin
            out_set  = 1'b1;
            out_next = 4'h5;
          end else begin
            out_set  = 1'b1;
            out_next = 4'h6;
          end
        end
      action.move.TAKE_to_IDLE:
        if (fn_gate_1) begin
          out_set  = 1'b1;
          out_next = p_data;
        end
      default: ;
    endcase
  end
  // q.push(saved.val)
  assign q_vld  = (state_val == SEND) & !esc_abort;
  assign q_data = saved;
  // p.pop()
  assign p_rdy  = (state_val == TAKE) & !esc_abort;

  // exportState
  assign state_set_o  = state_move;
  assign state_next_o = state_next;
  assign state_val_o  = state_val;
endmodule

module action_only
  import action_only_pkg::*;
(
  // clock and reset
  input  logic               clk,
  input  logic               rst_n,
  // ports
  input  logic               go,
  input  logic               retry,
  input  logic               act_en,
  input  logic               unrelated,
  output logic               fired,
  output logic               external_set,
  output logic [3:0]         external_next,
  output logic [3:0]         independent,
  // exportState
  output logic               state_set_o,
  output action_only_state_e state_next_o,
  output action_only_state_e state_val_o
);
  action_only_state_e state_val, state_next;
  logic               state_move;
  /* verilator lint_off UNUSEDSIGNAL */
  action_only_action_t action;
  /* verilator lint_on UNUSEDSIGNAL */

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      START:
        if (go | retry) begin
          {state_move, state_next} = {1'b1, START};
        end
      default:
        state_next = START;
    endcase
  end

  assign action = action_only_pkg::action_only_build_action(state_val, state_next, state_move);

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= START;
    end else begin
      state_val <= state_next;
    end
  end

  // fired.pulse()
  assign fired = action.enter.START;
  // external.set(3)
  always_comb begin : comb_external
    external_set  = 1'b0;
    external_next = 4'h0;
    if (action.enter.START) begin
      if (act_en) begin
        external_set  = 1'b1;
        external_next = 4'h3;
      end
    end
  end
  // independent.set(unrelated ? 9 : 4)
  always_ff @(posedge clk or negedge rst_n) begin : ff_independent
    if (!rst_n) begin
      independent <= 4'h0;
    end else if (action.enter.START) begin
      independent <= unrelated ? 4'h9 : 4'h4;
    end
  end

  // exportState
  assign state_set_o  = state_move;
  assign state_next_o = state_next;
  assign state_val_o  = state_val;
endmodule

module move_only
  import move_only_pkg::*;
(
  // clock and reset
  input  logic             clk,
  input  logic             rst_n,
  // ports
  input  logic             go,
  input  logic             again,
  // exportState
  output logic             state_set_o,
  output move_only_state_e state_next_o,
  output move_only_state_e state_val_o
);
  move_only_state_e state_val, state_next;
  logic             state_move;

  always_comb begin : comb_state
    {state_move, state_next} = {1'b0, state_val};
    unique case (state_val)
      IDLE:
        if (go) begin
          {state_move, state_next} = {1'b1, RUN};
        end
      RUN:
        if (!go) begin
          if (again) begin
            {state_move, state_next} = {1'b1, RUN};
          end else begin
            {state_move, state_next} = {1'b1, IDLE};
          end
        end
      default:
        state_next = IDLE;
    endcase
  end

  always_ff @(posedge clk or negedge rst_n) begin : ff_state
    if (!rst_n) begin
      state_val <= IDLE;
    end else begin
      state_val <= state_next;
    end
  end

  // exportState
  assign state_set_o  = state_move;
  assign state_next_o = state_next;
  assign state_val_o  = state_val;
endmodule
