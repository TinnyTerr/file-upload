/**
 * Pre-compiled HTML renderer for the API reference.
 *
 * `docs/api.md` is compiled to HTML at build time via `Bun.markdown.html`
 * (see `build.ts`), so the browser ships zero markdown parser and zero
 * runtime parsing cost.
 */

import { memo, useEffect, useMemo, useRef } from "react";
import { copyToClipboard } from "../../../lib/copy";

export interface MarkdownHeading {
	level: number;
	text: string;
	id: string;
}

/** Extracts h2/h3/h4 headings with IDs from Bun.markdown-compiled HTML. */
export function extractHeadings(html: string): MarkdownHeading[] {
	const headings: MarkdownHeading[] = [];
	const re = /<h([234])\s+id="([^"]+)">([\s\S]*?)<\/h\1>/g;
	for (const m of html.matchAll(re)) {
		const level = Number(m[1]);
		const id = m[2];
		const text = m[3].replace(/<[^>]+>/g, "").trim();
		headings.push({ level, text, id });
	}
	return headings;
}

const COPY_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`;
const CHECK_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="text-emerald-500"><path d="M20 6 9 17l-5-5"/></svg>`;

export const Markdown = memo(function Markdown({
	children,
}: {
	children: string;
}) {
	const containerRef = useRef<HTMLDivElement>(null);
	const markup = useMemo(() => ({ __html: children }), [children]);

	useEffect(() => {
		const root = containerRef.current;
		if (!root) return;

		const cleanups: Array<() => void> = [];
		for (const pre of root.querySelectorAll("pre")) {
			if (pre.dataset.copyAttached) continue;
			pre.dataset.copyAttached = "1";
			pre.classList.add("group", "relative");

			const btn = document.createElement("button");
			btn.type = "button";
			btn.title = "Copy snippet";
			btn.ariaLabel = "Copy snippet";
			btn.className =
				"absolute right-2 top-2 inline-flex size-7 items-center justify-center rounded-md border border-border/60 bg-background/80 text-muted-foreground opacity-0 backdrop-blur transition-opacity hover:bg-background hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100";
			btn.innerHTML = COPY_ICON_SVG;

			let timer: ReturnType<typeof setTimeout> | undefined;
			const onClick = async () => {
				const text =
					pre.querySelector("code")?.textContent ?? pre.textContent ?? "";
				await copyToClipboard(text);
				btn.innerHTML = CHECK_ICON_SVG;
				if (timer) clearTimeout(timer);
				timer = setTimeout(() => {
					btn.innerHTML = COPY_ICON_SVG;
				}, 1500);
			};

			btn.addEventListener("click", onClick);
			pre.appendChild(btn);
			cleanups.push(() => {
				btn.removeEventListener("click", onClick);
				if (timer) clearTimeout(timer);
			});
		}

		return () => {
			for (const fn of cleanups) fn();
		};
	}, []);

	return (
		<div
			ref={containerRef}
			className={[
				"space-y-4 text-sm leading-relaxed text-muted-foreground",
				"[&_h2]:mt-8 [&_h2]:scroll-mt-16 [&_h2]:border-b [&_h2]:border-border [&_h2]:pb-2 [&_h2]:text-lg [&_h2]:font-semibold [&_h2]:text-foreground",
				"[&_h3]:mt-6 [&_h3]:scroll-mt-16 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:text-foreground",
				"[&_h4]:mt-4 [&_h4]:scroll-mt-16 [&_h4]:text-sm [&_h4]:font-semibold [&_h4]:text-foreground",
				"[&_strong]:font-semibold [&_strong]:text-foreground",
				"[&_a]:text-primary [&_a]:underline [&_a]:underline-offset-2 hover:[&_a]:no-underline",
				"[&_:not(pre)>code]:rounded [&_:not(pre)>code]:bg-secondary/60 [&_:not(pre)>code]:px-1 [&_:not(pre)>code]:py-0.5 [&_:not(pre)>code]:font-mono [&_:not(pre)>code]:text-[0.85em] [&_:not(pre)>code]:text-foreground",
				"[&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:border [&_pre]:border-border [&_pre]:bg-secondary/40 [&_pre]:p-3 [&_pre]:pr-11 [&_pre]:font-mono [&_pre]:text-xs [&_pre]:leading-relaxed [&_pre]:text-foreground",
				"[&_ul]:list-disc [&_ul]:space-y-1 [&_ul]:pl-5",
				"[&_ol]:list-decimal [&_ol]:space-y-1 [&_ol]:pl-5",
				"[&_table]:w-full [&_table]:border-collapse [&_table]:text-left [&_table]:text-xs [&_table]:overflow-x-auto [&_table]:block",
				"[&_thead]:border-b [&_thead]:border-border [&_thead]:text-foreground",
				"[&_th]:px-3 [&_th]:py-2 [&_th]:font-semibold",
				"[&_td]:border-b [&_td]:border-border/50 [&_td]:px-3 [&_td]:py-2 [&_td]:align-top",
				"[&_blockquote]:border-l-2 [&_blockquote]:border-border [&_blockquote]:pl-4 [&_blockquote]:italic",
			].join(" ")}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: HTML is compiled at build time from checked-in docs/api.md via Bun.markdown.html
			dangerouslySetInnerHTML={markup}
		/>
	);
});
