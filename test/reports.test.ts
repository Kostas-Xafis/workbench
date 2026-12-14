// The bridge a report page gets (reports.ts withBridge).
import { expect, test } from "bun:test";
import { withBridge } from "../src/reports";

test("a title with $ patterns reaches the page as it is", () => {
	for (const title of ["Budget: $' left", "Plan $& more", "Costs in $$", "Before $` after"]) {
		const html = withBridge("<html><head></head><body></body></html>", { id: 1, project: "demo", name: "x", title }, 1);
		const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
		expect(() => new Function(script)).not.toThrow();
		expect(script).toContain(JSON.stringify(title));
	}
});
