// Shared connect-unit plumbing for `autowire check` and `autowire web`:
// author HTML loading (linkedom), cross-unit dep snapshots, and the ctx object
// the aw.js engine consumes. The checker/elaborator itself lives in out/web/aw.js
// (single source; the browser page and the server run the same code).

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { parseHTML } from "linkedom";
import type { LeafDb, LeafModule } from "../rtl/leaf.ts";
import type { ConnectUnit, WorkspaceConfig } from "../workspace.ts";
import type { PortGroupDef } from "./aw.ts";
import { parseConnectJson, parseConnectXml } from "./connectxml.ts";

export interface WrapperFacts {
	name: string;
	params: { name: string; value: string }[];
	ports: {
		name: string;
		dir: string;
		packed: string | null;
		unpacked: string | null;
		nettype: string | null;
	}[];
	imports: { package: string; symbol: string }[];
}

export interface EngineCtx {
	/** [style] from autowire.toml (param_inline, localparam_upper). */
	style: {
		paramInline: boolean;
		localparamUpper: boolean;
		netType: "logic" | "wire" | "auto";
	};
	unitId: string;
	unitKind: "connect" | "sim";
	unitDeps: string[];
	unitMods: Map<string, string>; // mod name → owning unit id (top-level mods)
	leaf: (mod: string) => LeafModule | null;
	wrapper: (mod: string) => WrapperFacts | null;
	/** Shared port-group library by group name; empty when none is configured. */
	portGroups: Map<string, PortGroupDef>;
}

/** Parse the port-group library ([workspace] port_groups): one or more HTML
 *  files, each an `<autowire>` root holding `aw-port-group` elements and
 *  nothing executable, merged in list order. A group name used in two
 *  files is an error: `base=` names one group, so it cannot be ambiguous.
 *  Selector legality (regex, inst) is the engine's check; this only reports
 *  what makes a group unidentifiable. */
export async function loadPortGroups(
	ws: WorkspaceConfig,
): Promise<Map<string, PortGroupDef>> {
	const lib = new Map<string, PortGroupDef>();
	const owner = new Map<string, string>();
	for (const path of ws.portGroupsHtml) {
		if (!pathInside(ws.root, path))
			throw new Error(`port-group library path escapes the workspace: ${path}`);
		let text: string;
		try {
			text = await readFile(path, "utf8");
		} catch {
			throw new Error(`port-group library not found: ${path}`);
		}
		const { document } = parseHTML(text);
		const root = document.querySelector("autowire");
		if (!root)
			throw new Error(`port-group library ${path}: no <autowire> root`);
		for (const g of root.querySelectorAll("aw-port-group")) {
			const name = g.getAttribute("name");
			if (!name)
				throw new Error(
					`port-group library ${path}: aw-port-group without name`,
				);
			const from = owner.get(name);
			if (from !== undefined)
				throw new Error(
					`port-group library: group "${name}" is defined in both ${from} and ${path}`,
				);
			owner.set(name, path);
			const selectors: PortGroupDef["selectors"] = [];
			const push = (el: Element): void => {
				const match = el.getAttribute("match");
				const inst = el.getAttribute("inst");
				if (match !== null || inst !== null) selectors.push({ match, inst });
			};
			push(g);
			for (const m of g.querySelectorAll("aw-port-match")) push(m);
			lib.set(name, {
				name,
				// The banner: comment= when the rule file gives one, else the name.
				comment: g.getAttribute("comment") ?? name,
				selectors,
				byName: g.getAttribute("order") === "name",
			});
		}
	}
	return lib;
}

export interface UnitDoc {
	unit: ConnectUnit;
	doc: Document;
}

/** Parse an author HTML file into a linkedom document (path guarded to the workspace). */
export async function loadUnitDoc(
	ws: WorkspaceConfig,
	unit: ConnectUnit,
): Promise<UnitDoc> {
	const path = resolve(ws.root, unit.html);
	if (!pathInside(ws.root, unit.html))
		throw new Error(`unit "${unit.id}": html path escapes the workspace`);
	if (!existsSync(path))
		throw new Error(`unit "${unit.id}": author HTML not found: ${unit.html}`);
	const text = await readFile(path, "utf8");
	const { document } = parseHTML(text);
	return { unit, doc: document };
}

/** True when `target` is `root` or a file inside it.
 *  A sibling prefix (`/a/proj` vs `/a/proj2`) does not count. */
export function pathInside(root: string, target: string): boolean {
	const base = resolve(root);
	const abs = resolve(base, target);
	const prefix = base.endsWith(sep) ? base : base + sep;
	return abs === base || abs.startsWith(prefix);
}

export interface UnitModIndex {
	/** Top-level aw-mod name → owning unit id. The first owner wins. */
	mods: Map<string, string>;
	/** Cross-unit duplicate aw-mod names. Same-unit duplicates stay in check. */
	errors: string[];
}

/** Top-level aw-mod names per unit (for cross-unit reference checks). */
export async function unitModNames(
	ws: WorkspaceConfig,
	units: ConnectUnit[],
): Promise<UnitModIndex> {
	const mods = new Map<string, string>();
	const errors: string[] = [];
	for (const u of units) {
		try {
			const { doc } = await loadUnitDoc(ws, u);
			for (const el of doc.querySelectorAll("autowire > aw-mod")) {
				const name = el.getAttribute("name");
				if (!name) continue;
				const prev = mods.get(name);
				if (prev === undefined) mods.set(name, u.id);
				else if (prev !== u.id)
					errors.push(
						`aw-mod "${name}" is declared by unit "${prev}" and unit "${u.id}"`,
					);
			}
		} catch {
			// Unreadable unit: its own check reports the file error.
		}
	}
	return { mods, errors };
}

/** Snapshot dir: fixed generated temp (docs/workspace/toml.md §4.1). */
export const connectDir = (ws: WorkspaceConfig) =>
	join(ws.root, ".autowire", "connect");

/** Wrapper facts from a dep unit's elaborated snapshot: the abstract XML
 *  sidecar (.autowire/connect/<id>.xml) is the only on-disk form. Returns []
 *  when the snapshot is missing (callers report "snapshot missing"). */
export async function loadDepWrappers(
	ws: WorkspaceConfig,
	depId: string,
): Promise<WrapperFacts[]> {
	const path = join(
		connectDir(ws),
		`${depId}.${ws.indexFormat === "json" ? "json" : "xml"}`,
	);
	if (!existsSync(path)) return [];
	const text = await readFile(path, "utf8");
	const mods =
		ws.indexFormat === "json" ? parseConnectJson(text) : parseConnectXml(text);
	return mods.map((m) => ({
		name: m.name,
		params: m.params,
		ports: m.ports.map((p) => ({
			name: p.name,
			dir: p.dir,
			packed: p.packed,
			unpacked: p.unpacked,
			nettype: p.nettype,
		})),
		imports: m.imports,
	}));
}

export interface BuiltCtx {
	ctx: EngineCtx;
	/** Snapshot-missing errors detected while resolving dep wrappers. */
	errors: string[];
	/** Pre-fetch every referenced leaf module so ctx.leaf stays synchronous. */
	prewarm: (doc: Document) => Promise<void>;
}

/** Build the engine ctx for one unit: leaf tables + dep snapshots + unit mods. */
/** Build the engine ctx for one unit: leaf tables + dep snapshots + unit mods. */
export async function buildEngineCtx(
	ws: WorkspaceConfig,
	unit: ConnectUnit,
	units: ConnectUnit[],
	leafDb: LeafDb,
	/** Pre-computed unitModNames result; computed here when omitted (per-call
	 *  fallback). Callers looping over units should compute it once — parsing
	 *  every unit's HTML per unit is O(units²). */
	unitMods?: UnitModIndex,
): Promise<BuiltCtx> {
	const errors: string[] = [];
	const index = unitMods ?? (await unitModNames(ws, units));
	errors.push(...index.errors);
	const mods = index.mods;
	const wrappers = new Map<string, WrapperFacts>();
	for (const dep of unit.deps) {
		const facts = await loadDepWrappers(ws, dep);
		if (facts.length === 0) {
			errors.push(
				`unit "${unit.id}" deps: snapshot for "${dep}" missing under .autowire/connect/ (render/dump "${dep}" first)`,
			);
		}
		for (const f of facts) wrappers.set(f.name, f);
	}
	const cache = new Map<string, LeafModule | null>();
	const leaf = (mod: string) => {
		// Sync facade for the engine; callers pre-warm via prewarmLeafs().
		return cache.get(mod) ?? null;
	};
	const ctx: EngineCtx = {
		style: {
			paramInline: ws.styleParamInline,
			localparamUpper: ws.styleLocalparamUpper,
			netType: ws.styleNetType,
		},
		unitId: unit.id,
		unitKind: unit.kind,
		unitDeps: unit.deps,
		unitMods: mods,
		leaf,
		wrapper: (mod) => wrappers.get(mod) ?? null,
		portGroups: await loadPortGroups(ws),
	};
	const prewarm = async (_doc: Document) => {
		// Every leaf, not only names already written in the HTML. on-init may
		// instantiate a module the static text never mentioned.
		try {
			for (const mod of await leafDb.all()) cache.set(mod.name, mod);
		} catch (error) {
			if (
				error instanceof Error &&
				"code" in error &&
				(error as NodeJS.ErrnoException).code === "ENOENT"
			)
				return;
			throw error;
		}
	};
	return { ctx, errors, prewarm };
}

/** Topo order of connect units (deps first); workspace load already rejects cycles. */
export function topoUnits(units: ConnectUnit[]): ConnectUnit[] {
	const byId = new Map(units.map((u) => [u.id, u]));
	const out: ConnectUnit[] = [];
	const done = new Set<string>();
	const visit = (u: ConnectUnit) => {
		if (done.has(u.id)) return;
		done.add(u.id);
		for (const d of u.deps) {
			const dep = byId.get(d);
			if (dep) visit(dep);
		}
		out.push(u);
	};
	for (const u of units) visit(u);
	return out;
}
