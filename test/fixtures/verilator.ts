// Verilator --binary --timing runner for RTL simulation tests.
// Windows (MSYS2 UCRT64 on PATH): the perl wrapper `verilator` is not
// runnable, so call verilator_bin directly with VERILATOR_ROOT derived from
// its location and mingw32-make as MAKE.
import { test } from "bun:test";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const bin = Bun.which("verilator_bin") ?? Bun.which("verilator");
const make = Bun.which("make") ?? Bun.which("mingw32-make");

export const verilatorTest = bin && make ? test : test.skip;

function verilatorEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	if (make) env.MAKE = make;
	if (!env.VERILATOR_ROOT && bin) {
		const root = join(dirname(bin), "..", "share", "verilator");
		if (existsSync(join(root, "include", "verilated.mk")))
			env.VERILATOR_ROOT = root.replaceAll("\\", "/");
	}
	// verilated.mk runs `python3 verilator_includer`. On Windows the Store
	// alias `%LOCALAPPDATA%\Microsoft\WindowsApps\python3.exe` usually sits
	// before the UCRT64 bin dir and exits non-zero, so put verilator's own
	// bin dir (which carries the UCRT64 python3 / g++ / make) first.
	if (process.platform === "win32" && bin) {
		const binDir = dirname(bin);
		const key = Object.keys(env).find((k) => k.toLowerCase() === "path");
		const cur = key ? (env[key] ?? "") : "";
		env[key ?? "PATH"] = `${binDir};${cur}`;
	}
	return env;
}

export interface VerilatorRun {
	buildOk: boolean;
	buildLog: string;
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/** `verilator --lint-only -Wall`. DECLFILENAME / UNUSEDPARAM are template noise. */
export function verilatorLint(o: {
	top: string;
	sources: string[];
	args?: string[];
}): {
	exitCode: number | null;
	log: string;
} {
	const run = Bun.spawnSync({
		cmd: [
			bin ?? "verilator",
			"--lint-only",
			"-Wall",
			"-Wno-DECLFILENAME",
			"-Wno-UNUSEDPARAM",
			...(o.args ?? []),
			"--top-module",
			o.top,
			...o.sources,
		],
		env: verilatorEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		exitCode: run.exitCode,
		log: run.stdout.toString() + run.stderr.toString(),
	};
}

/** Build `sources` with top `top` into `dir`, then run the binary: once, or once per
 *  `runs` entry (its plusargs); the outputs are concatenated and the first non-zero
 *  exit code is returned. */
export function verilatorSim(o: {
	dir: string;
	top: string;
	sources: string[];
	args?: string[];
	runs?: string[][];
}): VerilatorRun {
	const env = verilatorEnv();
	const build = Bun.spawnSync({
		cmd: [
			bin ?? "verilator",
			"--binary",
			"--timing",
			"-j",
			"0",
			"--timescale",
			"1ns/1ps",
			"--top-module",
			o.top,
			"--Mdir",
			o.dir,
			"-Wno-fatal",
			"-Wno-lint",
			"-Wno-style",
			/* MinGW GCC 16 libstdc++ misses std::string symbols under C++20. */
			"-CFLAGS",
			"-std=c++17",
			...(o.args ?? []),
			...o.sources,
			"-o",
			`V${o.top}`,
		],
		env,
		stdout: "pipe",
		stderr: "pipe",
	});
	const buildLog = build.stdout.toString() + build.stderr.toString();
	if (build.exitCode !== 0)
		return { buildOk: false, buildLog, exitCode: null, stdout: "", stderr: "" };
	const exe = join(
		o.dir,
		`V${o.top}${process.platform === "win32" ? ".exe" : ""}`,
	);
	let exitCode: number | null = 0;
	let stdout = "";
	let stderr = "";
	for (const args of o.runs ?? [[]]) {
		const run = Bun.spawnSync({
			cmd: [exe, ...args],
			env,
			stdout: "pipe",
			stderr: "pipe",
		});
		if (exitCode === 0) exitCode = run.exitCode;
		stdout += run.stdout.toString();
		stderr += run.stderr.toString();
	}
	return { buildOk: true, buildLog, exitCode, stdout, stderr };
}
