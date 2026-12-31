import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import type { SavedViewFilters } from "@crm/validation/saved-view";
import { Window } from "happy-dom";
import type { OnUrlUpdateFunction } from "nuqs/adapters/testing";
import { act, Component, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import type { TableQuery } from "@/components/data-table/use-table-query";

const DOM_GLOBALS = [
	"window",
	"document",
	"navigator",
	"location",
	"Node",
	"NodeFilter",
	"Element",
	"HTMLElement",
	"HTMLInputElement",
	"SVGElement",
	"DocumentFragment",
	"ShadowRoot",
	"Event",
	"CustomEvent",
	"MutationObserver",
	"ResizeObserver",
	"IntersectionObserver",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
] as const;

const FILTERED_VIEW: SavedViewFilters = {
	q: "",
	sort: "createdAt",
	dir: "desc",
	archived: false,
	filters: { "field:x": ["a"] },
};

const FILTERED_URL = `?fields=${encodeURIComponent('{"x":["a"]}')}`;

const CLOSED = { entity: null, dialogs: 0, crash: null };
const OPEN_ON_CONTACT = {
	entity: "contact",
	dialogs: 1,
	crash: null,
} as const;

const FLUSH_ATTEMPTS = 50;

async function flushUntil(predicate: () => boolean) {
	for (let attempt = 0; attempt < FLUSH_ATTEMPTS; attempt++) {
		if (predicate()) return;
		await act(async () => {
			await Promise.resolve();
		});
	}
}

async function loadModules() {
	const [client, adapter, table, contacts, records, sheet, trpc] =
		await Promise.all([
			import("react-dom/client"),
			import("nuqs/adapters/testing"),
			import("@/components/data-table/use-table-query"),
			import("@/app/(app)/[slug]/contacts/contacts-search-params"),
			import("@/components/crm/record-sheet/record-stack"),
			import("@/components/crm/fields/fields-sheet"),
			import("@/lib/trpc/client"),
		]);
	return {
		...client,
		...adapter,
		...table,
		...contacts,
		...records,
		...sheet,
		...trpc,
	};
}

type Modules = Awaited<ReturnType<typeof loadModules>>;

type Seen = {
	table: TableQuery<never>;
	sheet: ReturnType<Modules["useFieldsSheet"]>;
};

class CrashBoundary extends Component<
	{ children: ReactNode; onCrash: (message: string) => void },
	{ crashed: boolean }
> {
	state = { crashed: false };

	static getDerivedStateFromError() {
		return { crashed: true };
	}

	componentDidCatch(error: Error) {
		this.props.onCrash(error.message);
	}

	render() {
		return this.state.crashed ? null : this.props.children;
	}
}

describe("saved views and field filters next to the fields sheet", () => {
	const saved = new Map<string, PropertyDescriptor | undefined>();
	let dom: Window;
	let modules: Modules;
	let root: Root | null = null;

	function setGlobal(name: string, descriptor: PropertyDescriptor) {
		saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		Object.defineProperty(globalThis, name, {
			configurable: true,
			writable: true,
			...descriptor,
		});
	}

	beforeAll(async () => {
		dom = new Window({ url: "http://localhost/" });
		for (const name of DOM_GLOBALS) {
			setGlobal(name, {
				value: name === "window" ? dom : Reflect.get(dom, name),
			});
		}
		setGlobal("IS_REACT_ACT_ENVIRONMENT", { value: true });
		setGlobal("fetch", {
			value: async () => Response.json([{ result: { data: [] } }]),
		});
		modules = await loadModules();
	});

	afterEach(async () => {
		await act(async () => root?.unmount());
		root = null;
		document.body.replaceChildren();
	});

	afterAll(async () => {
		for (const [name, descriptor] of saved) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
		await dom.happyDOM.close();
	});

	async function mount(searchParams = "") {
		const {
			contactsSearchParams,
			createRoot,
			FieldsSheetHost,
			NuqsTestingAdapter,
			TRPCReactProvider,
			useFieldsSheet,
			useTableQuery,
		} = modules;

		let seen: Seen | null = null;
		let crash: string | null = null;
		let urlUpdated = Promise.withResolvers<void>();

		const onUrlUpdate: OnUrlUpdateFunction = () => urlUpdated.resolve();

		function Probe() {
			seen = {
				table: useTableQuery(contactsSearchParams),
				sheet: useFieldsSheet(),
			};
			return null;
		}

		function current(): Seen {
			if (!seen) throw new Error("The probe did not render");
			return seen;
		}

		const container = document.createElement("div");
		document.body.append(container);
		const mounted = createRoot(container);
		root = mounted;

		await act(async () =>
			mounted.render(
				<NuqsTestingAdapter
					hasMemory
					searchParams={searchParams}
					onUrlUpdate={onUrlUpdate}
				>
					<TRPCReactProvider>
						<Probe />
						<CrashBoundary
							onCrash={(message) => {
								crash = message;
							}}
						>
							<FieldsSheetHost />
						</CrashBoundary>
					</TRPCReactProvider>
				</NuqsTestingAdapter>,
			),
		);

		return {
			async change(update: (seen: Seen) => void) {
				urlUpdated = Promise.withResolvers<void>();
				await act(async () => {
					update(current());
					await urlUpdated.promise;
				});
			},
			fields: () => current().table.input.fields,
			sheet: () => ({
				entity: current().sheet.entity,
				dialogs: document.querySelectorAll('[role="dialog"]').length,
				crash,
			}),
		};
	}

	it("applies a view with a field filter and leaves the sheet closed", async () => {
		const page = await mount();

		await page.change(({ table }) => table.applyView(FILTERED_VIEW));

		expect(page.sheet()).toEqual(CLOSED);
		expect(page.fields()).toEqual({ x: ["a"] });
	});

	it("sets a field filter and leaves the sheet closed", async () => {
		const page = await mount();

		await page.change(({ table }) => table.query.setFilter("field:x", ["a"]));

		expect(page.sheet()).toEqual(CLOSED);
		expect(page.fields()).toEqual({ x: ["a"] });
	});

	it("opens and closes the sheet without touching an active field filter", async () => {
		const page = await mount();
		await page.change(({ table }) => table.query.setFilter("field:x", ["a"]));

		await page.change(({ sheet }) => sheet.open("contact"));

		await flushUntil(() => page.sheet().dialogs === OPEN_ON_CONTACT.dialogs);
		expect(page.sheet()).toEqual(OPEN_ON_CONTACT);
		expect(page.fields()).toEqual({ x: ["a"] });

		await page.change(({ sheet }) => sheet.close());

		await flushUntil(() => page.sheet().dialogs === CLOSED.dialogs);
		expect(page.sheet()).toEqual(CLOSED);
		expect(page.fields()).toEqual({ x: ["a"] });
	});

	it("loads an existing filtered URL as a table filter only", async () => {
		const page = await mount(FILTERED_URL);

		expect(page.fields()).toEqual({ x: ["a"] });
		expect(page.sheet()).toEqual(CLOSED);
	});
});
