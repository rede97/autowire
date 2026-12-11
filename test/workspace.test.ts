import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPortGroups } from "../src/core/connect.ts";
import {
	defaultToml,
	findWorkspace,
	hdxmlArgs,
	loadWorkspace,
} from "../src/workspace.ts";

function tempWorkspace(toml: string): string {
	const dir = mkdtempSync(join(tmpdir(), "aw_ws_test_"));
	const full = toml.includes("[workspace]")
		? toml
		: `[workspace]\nname = "test"\n\n${toml}`;
	writeFileSync(join(dir, "autowire.toml"), full);
	return dir;
}

describe("workspace", () => {
	test("default template parses and maps to minimal args", async () => {
		const dir = tempWorkspace(
			defaultToml("test")
				.replace('filelists = ["rtl/test.f"]', "filelists = []")
				.replace('walk_dirs = ["rtl"]', "walk_dirs = []"),
		);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.root).toBe(dir);
		expect(cfg.name).toBe("test");
		expect(cfg.indexDir).toBe(join(dir, ".autowire/hdxml"));
		expect(cfg.dumpDir).toBe(join(dir, "rtl/gen/connect"));
		expect(cfg.connectDir).toBe(join(dir, "rtl/gen/connect"));
		expect(cfg.simDir).toBe(join(dir, "rtl/gen/sim"));
		expect(cfg.dtsimConfig).toBe(join(dir, "dt/config/dtsim.config.ts"));
		expect(cfg.pluginsDir).toBe(join(dir, "rtl/gen/plugins"));
		expect(cfg.wishboneRegfileDir).toBe(
			join(dir, "rtl/gen/plugins/wishbone/regfile"),
		);
		expect(cfg.wishboneBusDir).toBe(join(dir, "rtl/gen/plugins/wishbone/bus"));
		expect(cfg.simUnits).toEqual([]);
		expect(cfg.wishboneExcelExport).toBeNull();
		expect(cfg.wishboneCExport).toBeNull();
		expect(cfg.wishboneUvmExport).toBeNull();
		expect(cfg.wishboneSvRegExport).toBeNull();
		expect(hdxmlArgs(cfg)).toEqual([
			"--output-dir",
			join(dir, ".autowire/hdxml"),
		]);
	});

	test("[connect.<id>] parses html + deps and resolves paths", async () => {
		const dir = tempWorkspace(`
[connect.a]
html = "connect/a.html"

[connect.b]
html = "connect/b.html"
deps = ["a"]
`);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.connectUnits).toEqual([
			{
				id: "a",
				html: join(dir, "connect/a.html"),
				deps: [],
				kind: "connect",
			},
			{
				id: "b",
				html: join(dir, "connect/b.html"),
				deps: ["a"],
				kind: "connect",
			},
		]);
	});

	test("[sim.<id>] parses and may deps connect ids", async () => {
		const dir = tempWorkspace(`
[connect.soc]
html = "connect/soc.html"
[sim.tb]
html = "sim/tb.html"
deps = ["soc"]
[workspace.dump]
connect_dir = "gen/connect"
sim_dir = "gen/sim"
`);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.simUnits).toEqual([
			{ id: "tb", html: join(dir, "sim/tb.html"), deps: ["soc"], kind: "sim" },
		]);
		expect(cfg.connectDir).toBe(join(dir, "gen/connect"));
		expect(cfg.simDir).toBe(join(dir, "gen/sim"));
	});

	test("[dtsim] config resolves relative to autowire.toml", async () => {
		const dir = tempWorkspace(`[dtsim]
config = "verification/config.ts"
`);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.dtsimConfig).toBe(join(dir, "verification/config.ts"));
	});

	test("connect deps must not include sim ids", async () => {
		const dir = tempWorkspace(`
[connect.a]
html = "a.html"
deps = ["tb"]
[sim.tb]
html = "tb.html"
`);
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"sim unit",
		);
	});

	test("flat [connect] html= list is rejected", async () => {
		const dir = tempWorkspace('[connect]\nhtml = ["a.html"]\n');
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"flat [connect] html",
		);
	});

	test("[connect.*] deps cycle is rejected", async () => {
		const dir = tempWorkspace(`
[connect.a]
html = "a.html"
deps = ["b"]
[connect.b]
html = "b.html"
deps = ["a"]
`);
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"cycle",
		);
	});

	test("[connect.*] unknown deps id is rejected", async () => {
		const dir = tempWorkspace(`
[connect.a]
html = "a.html"
deps = ["missing"]
`);
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"unknown id",
		);
	});

	test("analysis.* mapping: valued defines -> -D, keep_raw -> --keep-raw, numbers stringified", async () => {
		const dir = tempWorkspace(`
[analysis]
keep_raw = ["ENV_MACRO", "WIDTH"]
define_headers = ["include/defs.svh"]

[analysis.rtl]
walk_dirs = ["rtl"]
incdirs = ["rtl/include"]
exclude_filenames = ["tb_top.sv"]
exclude_dirs = ["dv"]

[analysis.defines]
SYNTHESIS = "1"
DEPTH = 16
`);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.keepRaw).toEqual(["ENV_MACRO", "WIDTH"]);
		expect(cfg.defines).toEqual({ SYNTHESIS: "1", DEPTH: "16" });
		expect(hdxmlArgs(cfg)).toEqual([
			"-w",
			join(dir, "rtl"),
			"--exclude-filenames",
			"tb_top.sv",
			"--exclude-dirs",
			"dv",
			"-I",
			join(dir, "rtl/include"),
			"--define-headers",
			join(dir, "include/defs.svh"),
			"-D",
			"DEPTH=16",
			"SYNTHESIS=1",
			"--keep-raw",
			"ENV_MACRO",
			"WIDTH",
			"--output-dir",
			join(dir, ".autowire/hdxml"),
		]);
	});

	test("empty define value is rejected and points to keep_raw", async () => {
		const dir = tempWorkspace('[analysis.defines]\nWIDTH = ""\n');
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"keep_raw",
		);
	});

	test("[analysis] hdxml_bin resolves against the workspace root; unset is null", async () => {
		const withBin = tempWorkspace('[analysis]\nhdxml_bin = "tools/hdxml"\n');
		const cfg = await loadWorkspace(join(withBin, "autowire.toml"));
		expect(cfg.hdxmlBin).toBe(join(withBin, "tools/hdxml"));
		const without = tempWorkspace("[analysis.rtl]\n");
		expect(
			(await loadWorkspace(join(without, "autowire.toml"))).hdxmlBin,
		).toBeNull();
	});

	test("[analysis] hdxml_bin must be a non-empty string", async () => {
		const dir = tempWorkspace("[analysis]\nhdxml_bin = 42\n");
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"hdxml_bin",
		);
	});

	test("findWorkspace searches upward from a subdirectory", () => {
		const dir = tempWorkspace("[analysis.rtl]\n");
		mkdirSync(join(dir, "a/b"), { recursive: true });
		expect(findWorkspace(join(dir, "a/b"))).toBe(join(dir, "autowire.toml"));
		expect(findWorkspace(tmpdir())).toBe(findWorkspace(tmpdir())); // must not throw
	});

	test("[plugins.wishbone] export/c/uvm/sv_reg resolve as optional paths", async () => {
		const dir = tempWorkspace(`
[plugins.wishbone]
export = "docs/regs.xlsx"
c = "fw/gen/wishbone"
uvm = "dv/ral"
sv_reg = "dv/sv_reg"
`);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.wishboneExcelExport).toBe(join(dir, "docs/regs.xlsx"));
		expect(cfg.wishboneCExport).toBe(join(dir, "fw/gen/wishbone"));
		expect(cfg.wishboneUvmExport).toBe(join(dir, "dv/ral"));
		expect(cfg.wishboneSvRegExport).toBe(join(dir, "dv/sv_reg"));
	});

	test("[plugins.wishbone] empty c= is rejected", async () => {
		const dir = tempWorkspace(`
[plugins.wishbone]
c = ""
`);
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"[plugins.wishbone] c",
		);
	});

	test("[plugins.wishbone] RTL dirs override independently and reject overlap", async () => {
		const dir = tempWorkspace(`
[plugins.wishbone]
regfile_dir = "rtl/leaves"
`);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.wishboneRegfileDir).toBe(join(dir, "rtl/leaves"));
		expect(cfg.wishboneBusDir).toBe(join(dir, "gen/plugins/wishbone/bus"));

		const bad = [
			`regfile_dir = "C:/abs"`,
			`regfile_dir = ""`,
			`regfile_dir = "same"\nbus_dir = "same"`,
			`regfile_dir = "gen/connect"`,
			`bus_dir = "gen/sim/nested"`,
		];
		for (const body of bad) {
			const badDir = tempWorkspace(`[plugins.wishbone]\n${body}\n`);
			await expect(
				loadWorkspace(join(badDir, "autowire.toml")),
			).rejects.toThrow(/regfile_dir|bus_dir|overlaps/);
		}
	});

	test("[regfile.*] is rejected in favor of [wishbone.*]", async () => {
		const dir = tempWorkspace(`
[regfile.smoke]
ts = "regs/smoke.ts"
`);
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"[regfile.*] is removed",
		);
	});

	test("[plugins.bus] is rejected in favor of [plugins.wishbone]", async () => {
		const dir = tempWorkspace(`
[plugins.bus]
c = "fw/gen/bus"
`);
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"[plugins.bus] is removed",
		);
	});

	test("type errors name the offending key", async () => {
		const dir = tempWorkspace('[analysis.rtl]\nwalk_dirs = "rtl"\n');
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"analysis.rtl.walk_dirs",
		);
	});

	test("[workspace] name is required", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aw_ws_test_"));
		writeFileSync(join(dir, "autowire.toml"), "[analysis.rtl]\n");
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"[workspace] name is required",
		);
	});

	test("[workspace] name must be a C-identifier", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aw_ws_test_"));
		writeFileSync(join(dir, "autowire.toml"), '[workspace]\nname = "1bad"\n');
		await expect(loadWorkspace(join(dir, "autowire.toml"))).rejects.toThrow(
			"must match",
		);
	});

	test("legacy top-level [dump] / [style] / [hdxml] are rejected", async () => {
		const d1 = tempWorkspace('[dump]\nplugins_dir = "gen/plugins"\n');
		await expect(loadWorkspace(join(d1, "autowire.toml"))).rejects.toThrow(
			"[workspace.dump]",
		);
		const d2 = tempWorkspace("[style]\nport_align = true\n");
		await expect(loadWorkspace(join(d2, "autowire.toml"))).rejects.toThrow(
			"[workspace.style]",
		);
		const d3 = tempWorkspace('[hdxml]\nbin = "x"\n');
		await expect(loadWorkspace(join(d3, "autowire.toml"))).rejects.toThrow(
			"[analysis] hdxml_bin",
		);
	});

	test("[workspace] port_groups: a list, workspace-relative, unset is empty", async () => {
		const dir = tempWorkspace(
			'[workspace]\nname = "test"\nport_groups = ["sot/clk.html"]\n',
		);
		mkdirSync(join(dir, "sot"), { recursive: true });
		writeFileSync(
			join(dir, "sot", "clk.html"),
			`<autowire>
				<aw-port-group name="clk_rst" comment="Clock / reset" match="^clk$" order="name">
					<aw-port-match match="^rst"></aw-port-match>
					<aw-port-match inst="u_tap"></aw-port-match>
				</aw-port-group>
				<aw-port-group name="scan" match="^scan_"></aw-port-group>
			</autowire>`,
		);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect(cfg.portGroupsHtml).toEqual([join(dir, "sot", "clk.html")]);
		// comment= is the banner; a group without one is bannered by its name.
		expect(await loadPortGroups(cfg)).toEqual(
			new Map([
				[
					"clk_rst",
					{
						name: "clk_rst",
						comment: "Clock / reset",
						selectors: [
							{ match: "^clk$", inst: null },
							{ match: "^rst", inst: null },
							{ match: null, inst: "u_tap" },
						],
						byName: true,
					},
				],
				[
					"scan",
					{
						name: "scan",
						comment: "scan",
						selectors: [{ match: "^scan_", inst: null }],
						byName: false,
					},
				],
			]),
		);
	});

	test("port_groups files merge in list order; a group in two files is an error", async () => {
		const dir = tempWorkspace(
			'[workspace]\nname = "test"\nport_groups = ["a.html", "b.html"]\n',
		);
		const a = join(dir, "a.html");
		const b = join(dir, "b.html");
		writeFileSync(
			a,
			`<autowire><aw-port-group name="Clock" match="^clk$"></aw-port-group></autowire>`,
		);
		writeFileSync(
			b,
			`<autowire><aw-port-group name="UART" match="^uart_"></aw-port-group></autowire>`,
		);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		expect([...(await loadPortGroups(cfg)).keys()]).toEqual(["Clock", "UART"]);
		// The same name twice: across files, then inside one file.
		writeFileSync(
			b,
			`<autowire>
				<aw-port-group name="UART" match="^uart_"></aw-port-group>
				<aw-port-group name="Clock" match="^clk$"></aw-port-group>
			</autowire>`,
		);
		await expect(loadPortGroups(cfg)).rejects.toThrow(
			`group "Clock" is defined in both ${a} and ${b}`,
		);
		writeFileSync(
			a,
			`<autowire>
				<aw-port-group name="A" match="^a"></aw-port-group>
				<aw-port-group name="A" match="^b"></aw-port-group>
			</autowire>`,
		);
		await expect(loadPortGroups(cfg)).rejects.toThrow(
			`group "A" is defined in both ${a} and ${a}`,
		);
	});

	test("port_groups: bad key, absolute path, missing file, no root, nameless group", async () => {
		const bad = tempWorkspace(
			'[workspace]\nname = "test"\nport_groups = "a.html"\n',
		);
		await expect(loadWorkspace(join(bad, "autowire.toml"))).rejects.toThrow(
			"must be a list",
		);
		const abs = tempWorkspace(
			'[workspace]\nname = "test"\nport_groups = ["C:/x.html"]\n',
		);
		await expect(loadWorkspace(join(abs, "autowire.toml"))).rejects.toThrow(
			"not absolute",
		);
		const dir = tempWorkspace(
			'[workspace]\nname = "test"\nport_groups = ["a.html"]\n',
		);
		const cfg = await loadWorkspace(join(dir, "autowire.toml"));
		await expect(loadPortGroups(cfg)).rejects.toThrow(
			`port-group library not found: ${join(dir, "a.html")}`,
		);
		writeFileSync(join(dir, "a.html"), "<html></html>");
		await expect(loadPortGroups(cfg)).rejects.toThrow("no <autowire> root");
		writeFileSync(
			join(dir, "a.html"),
			"<autowire><aw-port-group></aw-port-group></autowire>",
		);
		await expect(loadPortGroups(cfg)).rejects.toThrow(
			"aw-port-group without name",
		);
	});
});
