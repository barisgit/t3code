/**
 * Views of the kind an extension publishes, built only from this package's builders: the shared
 * input of every client's contract test and of the gallery extension that shows them in a running
 * product. A story's `shows` lists texts that every client draws for it, so a client that drops
 * a node or a fallback's content fails by name; styling, geometry and fold state are the clients'
 * own tests. Texts only some clients draw (an action's label, a selection's detail) stay out of
 * `shows`.
 */

import type { NodeBuilder } from "../builders/view";
import {
	Badge,
	Code,
	Column,
	Disclosure,
	Divider,
	Form,
	type FormField,
	KeyValue,
	List,
	Log,
	Markdown,
	ProgressBar,
	Row,
	Semantic,
	Split,
	Table,
	Text,
	Tree,
} from "../index";

/** One gallery view. Its actions are callbacks: publish it through `buildView` or a surface. */
export interface GalleryStory {
	readonly id: string;
	readonly title: string;
	readonly root: NodeBuilder;
	/** Texts every client draws for this view. */
	readonly shows: readonly string[];
}

interface Entry {
	readonly id: string;
	readonly name: string;
	readonly children?: readonly Entry[];
}

const heading = (text: string) => new Text(text, { style: "heading" });
const noop = () => undefined;

const release = new Column([
	heading("Release 2.4.1"),
	new Row([
		new Badge("passed", { tone: "success" }),
		new Text("built from main", { emphasis: "dim" }),
	]),
	new KeyValue("Build", new Text("4m12s")),
	new KeyValue("Tests", new Text("1,284 passed, 0 failed")),
	new KeyValue("Deploy", new Text("staging", { tone: "warning" })),
	new Divider(),
	new ProgressBar(3, { max: 4, label: "Rollout" }),
]);

const context = new Column([
	new Text(
		[
			{ text: "Context ", emphasis: "strong" },
			{ text: "61k", tone: "warning" },
			{ text: " of 200k tokens" },
		],
		{},
	),
	new ProgressBar(
		[
			{ value: 12_000, label: "System prompt", color: "sky" },
			{ value: 31_000, label: "Messages", color: "green" },
			{ value: 18_000, label: "Tool results", color: "orange" },
		],
		{ max: 200_000 },
	),
	new Tree<Entry>(
		[
			{
				id: "tools",
				name: "Tools",
				children: [
					{ id: "read", name: "read" },
					{ id: "edit", name: "edit" },
				],
			},
			{ id: "skills", name: "Skills", children: [{ id: "review", name: "code-review" }] },
		],
		{
			id: "context-tree",
			row: (part) => part.name,
			children: (part) => part.children,
			collapsed: () => true,
			selectable: true,
		},
	),
	new Table(
		[
			{ key: "part", heading: "Part" },
			{ key: "tokens", heading: "Tokens" },
			{ key: "share", heading: "Share", align: "end" },
		],
		[
			{ part: "System prompt", tokens: 12_000, share: "6%" },
			{ part: "Messages", tokens: 31_000, share: "15.5%" },
		],
	),
]);

const report = new Column([
	new Markdown(
		"## Findings\n\nThe parser **drops** trailing commas.\n\n- Reproduced on main\n- Fixed in `parse.ts`\n",
	),
	new Code("const value = parse(input);", { language: "ts" }),
	new Log([
		{ id: "1", text: "compiling parser\n" },
		{ id: "2", text: "all checks green\n" },
	]),
]);

const tasks = [
	{ id: "t1", name: "Write the migration", note: "Waiting on review" },
	{ id: "t2", name: "Backfill the index", note: "Running" },
	{ id: "t3", name: "Remove the flag", note: "Blocked" },
];
const taskList = new List(tasks, {
	id: "tasks",
	row: (task) => task.name,
	detail: (task) => new Column([heading(task.name), new Text(task.note)]),
	selectable: true,
});
const taskPanes = new Split([taskList.size("40%"), taskList.selected({ none: "No task" })]);

const folders = new Tree<Entry>(
	[
		{
			id: "src",
			name: "src",
			children: [
				{ id: "main", name: "main.ts" },
				{ id: "util", name: "util.ts" },
			],
		},
		{ id: "docs", name: "docs" },
	],
	{
		id: "files",
		row: (entry) => entry.name,
		children: (entry) => entry.children,
		actions: (entry) => [{ id: "open", label: `Open ${entry.name}`, run: noop }],
		selectable: true,
	},
);

/** The fields of the settings form: a text, a boolean and a select input. */
export const SETTINGS_FIELDS: FormField[] = [
	{ id: "name", label: "Display name", input: "text", value: "Ada" },
	{ id: "notify", label: "Notify on finish", input: "boolean", value: true },
	{
		id: "theme",
		label: "Theme",
		input: "select",
		value: "dark",
		options: [
			{ value: "dark", label: "Dark" },
			{ value: "light", label: "Light" },
		],
	},
];

const settings = new Form(SETTINGS_FIELDS, {
	id: "settings",
	submit: { id: "save", label: "Save", run: noop },
	verb: "save",
});

/** The id a step answers with, `{ [STEP_CHOICES_ID]: itemId }`, when it holds `stepChoices`. */
export const STEP_CHOICES_ID = "change";

/** The first view of a multi-step command: choices that name their Enter verb and current value. */
export const stepChoices = new List(
	[
		{ id: "color", label: "Accent color", verb: "choose", value: "sky" },
		{ id: "settings", label: "Settings", verb: "edit", value: "Ada, dark" },
	],
	{
		id: STEP_CHOICES_ID,
		row: ({ label }) => label,
		verb: ({ verb }) => verb,
		trailing: ({ value }) => [new Text(value, { emphasis: "dim" })],
		selectable: true,
	},
);

const folds = new Column([
	new Disclosure("details", new Text("Show the build log"), new Text("step 3 of 3 finished")),
	new Semantic("gallery.chart.v1", { points: [1, 4, 9] }, { fallback: new Text("Chart: 1, 4, 9") }),
]);

const layout = new Column([
	new Row([
		new Text("Name", { emphasis: "strong" }).size(12),
		new Text("Status", { emphasis: "strong" }).size("fill"),
		new Text("Age", { emphasis: "strong" }).size(8),
	]),
	new Row([new Text("api").size(12), new Text("healthy").size("fill"), new Text("3d").size(8)]),
	new Row([
		new Text("worker").size(12),
		new Text("restarting").size("fill"),
		new Text("5m").size(8),
	]),
]);

/** The gallery, in the order a client lists it. */
export const GALLERY: readonly GalleryStory[] = [
	{
		id: "release",
		title: "Release summary",
		root: release,
		shows: ["Release 2.4.1", "passed", "Build", "1,284 passed, 0 failed", "staging", "Rollout"],
	},
	{
		id: "context",
		title: "Context view",
		root: context,
		shows: [
			"Context",
			"61k",
			"of 200k tokens",
			"System prompt",
			"Messages",
			"Tool results",
			"Tools",
			"Skills",
			"Share",
			"15.5%",
		],
	},
	{
		id: "report",
		title: "Markdown report",
		root: report,
		shows: [
			"Findings",
			"trailing commas",
			"Reproduced on main",
			"parse.ts",
			"parse(input)",
			"all checks green",
		],
	},
	{
		id: "tasks",
		title: "Tasks and detail",
		root: taskPanes,
		shows: ["Write the migration", "Backfill the index", "Remove the flag"],
	},
	{
		id: "files",
		title: "Nested tree",
		root: folders,
		shows: ["src", "main.ts", "util.ts", "docs"],
	},
	{
		id: "settings",
		title: "Form",
		root: settings,
		shows: ["Display name", "Notify on finish", "Theme"],
	},
	{
		id: "choices",
		title: "Command step choices",
		root: stepChoices,
		shows: ["Accent color", "Settings", "sky", "Ada, dark"],
	},
	{
		id: "folds",
		title: "Disclosure and fallback",
		root: folds,
		shows: ["Show the build log", "Chart: 1, 4, 9"],
	},
	{
		id: "layout",
		title: "Sized columns",
		root: layout,
		shows: ["Name", "Status", "api", "healthy", "worker", "restarting", "5m"],
	},
];

/** Every story as a list beside the selected one, the layout of a gallery overlay. */
export function galleryPanes(): Split {
	const stories = new List(GALLERY, {
		id: "gallery",
		row: (story) => story.title,
		detail: (story) => story.root,
		selectable: true,
	});
	return new Split([stories.size("30%"), stories.selected({ none: "No view" })]);
}
