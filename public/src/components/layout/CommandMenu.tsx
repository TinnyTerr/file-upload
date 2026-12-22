import { Search, SunMoon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { isFeatureEnabled } from "../../config/featureFlags";
import { NAV_ITEMS } from "../../config/navigation";
import { hasPermission } from "../../config/permissions";
import { useAuth } from "../../features/auth/hooks/auth";
import { cn } from "../../lib/cn";
import { useTheme } from "../../providers/ThemeProvider";
import { Dialog, DialogContent, DialogTitle } from "../ui/dialog";

export function CommandMenu({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const { user } = useAuth();
	const { resolvedTheme, setTheme } = useTheme();
	const navigate = useNavigate();
	const { pathname } = useLocation();
	const [query, setQuery] = useState("");
	const [activeIndex, setActiveIndex] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				onOpenChange(!open);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [open, onOpenChange]);

	useEffect(() => {
		if (open) {
			setQuery("");
			setActiveIndex(0);
		}
	}, [open]);

	const items = useMemo(() => {
		const q = query.trim().toLowerCase();
		const navEntries = NAV_ITEMS.filter(
			(item) =>
				(!item.requires || hasPermission(user, item.requires)) &&
				(!item.feature || isFeatureEnabled(item.feature)),
		).map((item) => ({
			id: item.to,
			label: item.label,
			description: item.description,
			icon: item.icon,
			current: pathname.startsWith(item.to),
			run: () => navigate(item.to),
		}));

		const all = [
			...navEntries,
			{
				id: "toggle-theme",
				label:
					resolvedTheme === "dark"
						? "Switch to light mode"
						: "Switch to dark mode",
				description: "Toggle application color theme",
				icon: SunMoon,
				current: false,
				run: () => setTheme(resolvedTheme === "dark" ? "light" : "dark"),
			},
		];

		if (!q) return all;
		return all.filter(
			(entry) =>
				entry.label.toLowerCase().includes(q) ||
				entry.description.toLowerCase().includes(q),
		);
	}, [user, query, pathname, navigate, resolvedTheme, setTheme]);

	useEffect(() => {
		setActiveIndex((i) =>
			items.length === 0 ? 0 : Math.min(i, items.length - 1),
		);
	}, [items.length]);

	const runItem = (index: number) => {
		const entry = items[index];
		if (!entry) return;
		onOpenChange(false);
		entry.run();
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent hideClose className="max-w-lg gap-0 overflow-hidden p-0">
				<DialogTitle className="sr-only">Quick switcher</DialogTitle>
				<div className="flex items-center gap-2 border-b border-border px-3">
					<Search className="size-4 shrink-0 text-muted-foreground" />
					<input
						ref={inputRef}
						autoFocus
						value={query}
						onChange={(e) => {
							setQuery(e.target.value);
							setActiveIndex(0);
						}}
						onKeyDown={(e) => {
							if (e.key === "ArrowDown") {
								e.preventDefault();
								setActiveIndex((i) =>
									items.length ? (i + 1) % items.length : 0,
								);
							} else if (e.key === "ArrowUp") {
								e.preventDefault();
								setActiveIndex((i) =>
									items.length ? (i - 1 + items.length) % items.length : 0,
								);
							} else if (e.key === "Enter") {
								e.preventDefault();
								runItem(activeIndex);
							}
						}}
						placeholder="Jump to page or action…"
						className="h-11 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground"
						aria-label="Jump to page or action"
					/>
					<kbd className="shrink-0 rounded-sm border border-border bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
						ESC
					</kbd>
				</div>

				<div className="max-h-72 overflow-y-auto p-1">
					{items.length === 0 ? (
						<p className="px-3 py-6 text-center text-sm text-muted-foreground">
							No matching pages or actions.
						</p>
					) : (
						items.map((item, idx) => {
							const Icon = item.icon;
							const active = idx === activeIndex;
							return (
								<button
									key={item.id}
									type="button"
									onMouseEnter={() => setActiveIndex(idx)}
									onClick={() => runItem(idx)}
									className={cn(
										"flex w-full items-center gap-3 rounded-sm px-3 py-2 text-left text-sm transition-colors",
										active
											? "bg-secondary text-foreground"
											: "text-muted-foreground hover:bg-secondary/60",
									)}
								>
									<Icon className="size-4 shrink-0" />
									<div className="min-w-0 flex-1">
										<div className="flex items-center gap-2 font-medium text-foreground">
											<span>{item.label}</span>
											{item.current && (
												<span className="border border-border px-1 py-0.5 font-mono text-[10px] uppercase text-muted-foreground">
													Current
												</span>
											)}
										</div>
										<div className="truncate text-xs text-muted-foreground">
											{item.description}
										</div>
									</div>
								</button>
							);
						})
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}
