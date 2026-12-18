import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectPackFiles,
	decodePack,
	encodePack,
	ensureWishboneDsl,
	loadPack,
	unpackPack,
	wishboneDslDir,
} from "../src/cli/pack.ts";

describe("docs pack", () => {
	test("round trip keeps docs and every demo", async () => {
		const root = join(import.meta.dir, "..");
		const files = await collectPackFiles(root);
		expect(files.some((file) => file.path === "docs/cli.md")).toBe(true);
		expect(files.some((file) => file.path === "AGENTS.md")).toBe(true);
		expect(files.some((file) => file.path.startsWith("demo/soc/"))).toBe(true);
		expect(files.some((file) => file.path.startsWith("demo/hbm/"))).toBe(true);
		// ip/ ships only the filelist closure, with demo patches applied.
		expect(
			files.some((f) => f.path === "demo/soc/ip/picorv32/picorv32.v"),
		).toBe(true);
		expect(files.some((f) => f.path === "demo/soc/ip/sha256/sha256.v")).toBe(
			true,
		);
		expect(files.some((f) => f.path.startsWith("demo/soc/ip/sdspi/doc/"))).toBe(
			false,
		);
		expect(files.some((f) => f.path === "demo/soc/ip/picorv32/README.md")).toBe(
			false,
		);
		const sdspi = files.find(
			(f) => f.path === "demo/soc/ip/sdspi/rtl/spi/sdspi.v",
		);
		expect(new TextDecoder().decode(sdspi?.bytes)).toContain("(!dly_stb)");
		// Repo dtsim configs import src/dtsim/dsl; the pack points them at the
		// .dtsim/dsl copy next to the config instead.
		const text = (path: string) =>
			new TextDecoder().decode(files.find((f) => f.path === path)?.bytes);
		expect(text("demo/soc/dt/config/dtsim.config.ts")).toContain(
			'from "./.dtsim/dsl/index.ts"',
		);
		expect(text("demo/dtsim/dt/config/cases/hello.ts")).toContain(
			'from "../.dtsim/dsl/index.ts"',
		);
		expect(
			files.some(
				(f) =>
					/^demo\/[^/]+\/dt\/config\/.*\.ts$/.test(f.path) &&
					new TextDecoder().decode(f.bytes).includes("src/dtsim/"),
			),
		).toBe(false);
		const again = decodePack(encodePack(files));
		expect(again.map((file) => file.path)).toEqual(
			files.map((file) => file.path),
		);
		const dest = mkdtempSync(join(tmpdir(), "aw-docs-"));
		try {
			const written = await unpackPack(again, dest);
			expect(written.length).toBe(files.length);
			expect(await Bun.file(join(dest, "AGENTS.md")).text()).toContain(
				"Autowire",
			);
			expect(await Bun.file(join(dest, "docs/cli.md")).text()).toContain(
				"connect",
			);
			// Exec bits are not preserved by Windows unpacks; POSIX-only check.
			if (process.platform !== "win32") {
				const runSh = statSync(join(dest, "demo/soc/dt/vcs/run.sh"));
				expect(runSh.mode & 0o111).not.toBe(0);
				// Extensionless shebang scripts (demo/dtsim fake tools) too.
				const vcs = statSync(join(dest, "demo/dtsim/dt/bin/vcs"));
				expect(vcs.mode & 0o111).not.toBe(0);
			}
		} finally {
			rmSync(dest, { recursive: true, force: true });
		}
		// zstd-22 on the real ~11MB tree takes ~4s; default 5s timeout is too tight.
	}, 30000);
});

describe("wishbone dsl cache", () => {
	test("re-materializes every run and overwrites a stale file", async () => {
		const root = mkdtempSync(join(tmpdir(), "aw-dsl-"));
		try {
			const pack = await loadPack();
			const dslEntries = pack.filter((f) => f.path.startsWith("dsl/"));
			expect(dslEntries.length).toBeGreaterThan(0);

			// First run: the dir does not exist yet, so every entry is written.
			const first = await ensureWishboneDsl(root);
			expect(first.freshDir).toBe(true);
			expect(first.files.length).toBe(dslEntries.length);

			// Corrupt one on-disk copy to stand in for a stale/hand-edited cache.
			const entry = dslEntries.find((f) =>
				f.path.endsWith("wishbone-bus/dsl.ts"),
			);
			if (!entry) throw new Error("pack missing wishbone-bus/dsl.ts");
			const target = join(
				wishboneDslDir(root),
				entry.path.slice("dsl/".length),
			);
			await Bun.write(target, "// hand-edited garbage\n");

			const fsm = join(wishboneDslDir(root), "fsm");
			const old = ["dsl.mjs", "dsl.d.ts", "dsl.d.mts"].map((f) => join(fsm, f));
			for (const file of old)
				await Bun.write(file, "// obsolete generated file\n");

			// Second run: dir exists (freshDir false) but the stale file is still
			// overwritten back to the embedded pack bytes.
			const second = await ensureWishboneDsl(root);
			expect(second.freshDir).toBe(false);
			const restored = await Bun.file(target).text();
			expect(restored).toBe(new TextDecoder().decode(entry.bytes));
			for (const file of old) expect(await Bun.file(file).exists()).toBe(false);
			expect(await Bun.file(join(fsm, "dsl.ts")).text()).toBe(
				await Bun.file(
					join(import.meta.dir, "../src/plugins/fsm/dsl.ts"),
				).text(),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});
